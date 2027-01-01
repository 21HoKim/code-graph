/** The "circuit" webview panel. */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { peekLines, type Peek } from '../core/source/peek';
import { codeLines, type CodeLines } from '../core/source/lexical';
import { returnStatements, statementAt } from '../core/source/snippets';
import { liveForProc, type LiveUpdate } from '../core/runtime/live';
import { isUnder, normalizePath } from '../core/analysis/partial';
import type { Checked } from '../core/verify/checks';
import type { Analysis, Progress } from '../core/workspace/api';
import { languageNames, languageOf, type Lang } from '../shared/langs';
import type { CodeAsk, CodeSnip, HostMessage, LevelSetting, ViewSettings, WebviewMessage } from '../shared/protocol';
import type { AnalysisService } from './service';
import { currentTheme } from './theme';
import { debugPause, hooksNow, onHooksChanged, removeHooks, resumeRun, setHook, stepRun } from './hooks';

export const VIEW_TYPE = 'codeGraph.circuit';
/** Views of one process (container) of a trace: not restored after a reload (no serializer). */
const SCOPED_VIEW_TYPE = 'codeGraph.circuitOfProcess';

/** What the editor has for a file (unsaved edits included), else what is on disk; nothing for huge files. */
async function sourceText(abs: string): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === abs);
  if (open) return open.getText();
  try {
    const st = await fs.promises.stat(abs);
    if (st.size > 4 * 1024 * 1024) return undefined;
    return await fs.promises.readFile(abs, 'utf8');
  } catch {
    return undefined;
  }
}

/** Tabs to spaces, common indentation off, very long lines cut. */
function tidy(lines: string[], width = 140): string[] {
  const exp = lines.map((l) => {
    let o = '';
    for (const ch of l) o += ch === '\t' ? ' '.repeat(4 - (o.length % 4)) : ch;
    return o.trimEnd();
  });
  const ind = exp.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length);
  const cutAt = ind.length ? Math.min(...ind) : 0;
  return exp.map((l) => {
    const s = l.slice(cutAt);
    return s.length > width ? s.slice(0, width - 1) + '…' : s;
  });
}

/** Syntax colours in the editor's theme; the preview stays plain when the theme or the grammar is not at hand. */
async function colour(peek: Peek, lang: Lang | undefined, log: (line: string) => void): Promise<void> {
  if (!lang) return;
  try {
    // loaded with the first view, not with the extension: the grammars are big
    const { highlightLines } = await import('../core/source/highlight');
    const html = await highlightLines(peek.lines, lang, currentTheme(log));
    if (html) peek.html = html;
    else log('source preview colours: the theme could not be loaded — plain text');
  } catch (e) {
    log(`source preview colours: ${(e as Error)?.message ?? e} — plain text`);
  }
}

/** Load the grammars and find the theme while the view opens, so the first preview is not the slow one. */
async function warmPreview(log: (line: string) => void): Promise<void> {
  try {
    const { warmHighlighter } = await import('../core/source/highlight');
    currentTheme(log);
    await warmHighlighter();
  } catch (e) {
    log(`source preview colours: ${(e as Error)?.message ?? e}`);
  }
}

export function viewSettings(): ViewSettings {
  const c = vscode.workspace.getConfiguration('codeGraph');
  return {
    defaultLevel: c.get<LevelSetting>('defaultLevel', 'auto'),
    layout: c.get<'circuit' | 'network'>('layout', 'circuit'),
    flow: c.get<'run' | 'all' | 'focus' | 'off'>('flow.mode', 'run'),
    maxParticles: c.get<number>('flow.maxParticles', 2500),
    showGuesses: c.get<boolean>('showGuessedLinks', true),
    headerWrapsSource: c.get<boolean>('headerWrapsSource', true),
    lang: vscode.env.language,
    host: true,
    trusted: vscode.workspace.isTrusted,
  };
}

export type VerifyMode = 'onOpenAndSave' | 'onOpen' | 'manual';
export const verifyMode = (): VerifyMode => vscode.workspace.getConfiguration('codeGraph.verify').get<VerifyMode>('mode', 'onOpenAndSave');

/** Something to bring into view: a file, a file or folder opened in the whole picture, a folder drawn alone. */
type Place = Extract<HostMessage, { type: 'focusFile' | 'revealPath' | 'showFolder' }>;

export class CircuitPanel implements vscode.Disposable {
  static current?: CircuitPanel;
  /** One view per process (container) of the current trace, by process name. */
  static scoped = new Map<string, CircuitPanel>();
  /** Set for a view of one process: the trace it shows is that process's part of the current one. */
  private scope?: string;
  private disposables: vscode.Disposable[] = [];
  /** The page is there to be told things; what is said before waits for it. */
  private ready = false;
  private queue: Exclude<HostMessage, { type: 'graph' }>[] = [];
  /** The page has started and waits for its first graph; it has been sent one since. */
  private opening = false;
  private open = false;
  /** What to bring into view once there is a graph to show it in, the last of each kind. */
  private readonly places = new Map<Place['type'], Place>();
  /** The number of the graph the view holds: the next one is sent as what changed since. */
  private held?: number;
  /** The graphs asked for so far are sent. */
  private graphs: Promise<void> = Promise.resolve();
  /** Change impact on: the git version it compares with (recomputed after every analysis). */
  private changeBase?: { base: string; mergeBase: boolean };
  /** The comparison turned off last, for Back in the view to bring back. */
  private lastChangeBase?: { base: string; mergeBase: boolean };
  /** The view is closed: nothing is worked out for it any more. */
  private readonly closed = new AbortController();
  /** The outcome of the compile check that the view shows (`Checked.id`), and whether it shows that one is under way. */
  private shownCheck?: string;
  private checking = false;
  /** Snippets for the details panel, from files of the analyzed graph only. */
  private async code(asks: CodeAsk[]): Promise<(CodeSnip[] | null)[]> {
    const sources = new Map<string, CodeLines | undefined>();
    const out: (CodeSnip[] | null)[] = [];
    for (const a of asks) {
      if (a.what === 'text') {
        // a signature or member list put together by the view: colours only
        const lines = (a.text ?? '').split('\n').slice(0, 60);
        const peek: Peek = { first: 1, lines, more: false };
        await colour(peek, a.lang, this.note);
        out.push([{ first: 1, last: lines.length, lines, html: peek.html }]);
        continue;
      }
      if (!sources.has(a.file)) {
        const abs = this.service.abs(a.file);
        const text = abs && a.lang ? await sourceText(abs) : undefined;
        sources.set(a.file, text === undefined || !a.lang ? undefined : codeLines(text, a.lang));
      }
      const src = sources.get(a.file);
      if (!src) {
        out.push(null);
        continue;
      }
      const snips =
        a.what === 'returns' ? returnStatements(src, a.lines ?? []) : [statementAt(src, a.line)].filter((s): s is NonNullable<typeof s> => !!s);
      const shown: CodeSnip[] = [];
      for (const s of snips) {
        const c: CodeSnip = { first: s.first, last: s.last, lines: tidy(s.lines) };
        const peek: Peek = { first: c.first, lines: c.lines, more: false };
        await colour(peek, languageOf(a.file), this.note);
        c.html = peek.html;
        shown.push(c);
      }
      out.push(shown);
    }
    return out;
  }

  /** A line in the CodeGraph output channel. */
  private readonly note = (line: string): void => this.service.log.appendLine(line);

  static show(ctx: vscode.ExtensionContext, service: AnalysisService): CircuitPanel {
    if (CircuitPanel.current) {
      CircuitPanel.current.panel.reveal(undefined, true);
    } else {
      const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'CodeGraph', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, CircuitPanel.options(ctx));
      CircuitPanel.current = new CircuitPanel(panel, ctx, service);
    }
    return CircuitPanel.current;
  }

  /** The circuit view, and those of one process each. */
  static get all(): CircuitPanel[] {
    return [...(CircuitPanel.current ? [CircuitPanel.current] : []), ...CircuitPanel.scoped.values()];
  }

  /** The latest update of the run followed live right now. */
  static liveNow?: LiveUpdate;

  /** A live update: the circuit view gets all of it, each container's view its part. */
  static publishLive(u: LiveUpdate): void {
    CircuitPanel.liveNow = u;
    for (const p of CircuitPanel.all) p.post({ type: 'live', state: 'tick', update: p.scope ? liveForProc(u, p.scope) : u });
  }

  /** The run followed live is over. A view that has its trace by now has gone from the one to the other. */
  static endLive(): void {
    CircuitPanel.liveNow = undefined;
    for (const p of CircuitPanel.all) p.post({ type: 'live', state: 'end' });
  }

  static isScopedOpen(name: string): boolean {
    return CircuitPanel.scoped.has(name);
  }

  /** A view of one process (container) of the current trace, in `column`. */
  static showScoped(ctx: vscode.ExtensionContext, service: AnalysisService, name: string, column: vscode.ViewColumn): CircuitPanel {
    const open = CircuitPanel.scoped.get(name);
    if (open) {
      open.panel.reveal(column, true);
      return open;
    }
    const panel = vscode.window.createWebviewPanel(SCOPED_VIEW_TYPE, `CodeGraph · ${name}`, { viewColumn: column, preserveFocus: true }, CircuitPanel.options(ctx));
    const p = new CircuitPanel(panel, ctx, service, name);
    CircuitPanel.scoped.set(name, p);
    return p;
  }

  /** There is another trace now, or none: over once every view has been given it, or its part of it. */
  static async publishTrace(): Promise<void> {
    await Promise.all(CircuitPanel.all.map((p) => p.postTrace()));
  }

  /** The trace there is, or this view's part of it. A view of one process closes when it has none. */
  private async postTrace(): Promise<void> {
    // (a page that starts gets it after the graph)
    if (!this.open) return;
    const { service, scope } = this;
    const last = service.lastTrace;
    try {
      const trace = last && (await (await service.runs()).trace(scope));
      // there is another one meanwhile, which is on its way
      if (service.lastTrace !== last) return;
      if (trace || !scope) this.post({ type: 'trace', trace: trace ?? null, notes: last?.notes, scope });
      // opened while the run is followed live: its trace comes when the run ends
      else if (!CircuitPanel.liveNow) this.panel.dispose();
    } catch (e) {
      this.note(`the trace could not be shown: ${String(e)}`);
    }
  }

  static revive(panel: vscode.WebviewPanel, ctx: vscode.ExtensionContext, service: AnalysisService): void {
    panel.webview.options = CircuitPanel.options(ctx);
    CircuitPanel.current = new CircuitPanel(panel, ctx, service);
  }

  private static options(ctx: vscode.ExtensionContext): vscode.WebviewOptions & vscode.WebviewPanelOptions {
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'webview')],
    };
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private ctx: vscode.ExtensionContext,
    private service: AnalysisService,
    scope?: string,
  ) {
    this.scope = scope;
    panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.png');
    panel.webview.html = this.html();
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m: WebviewMessage) => this.onMessage(m)),
      onHooksChanged((h) => this.post({ type: 'hooks', ...h })),
    );
    // the code is read while the page starts, which is told if that fails (`opened`)
    if (!scope && (!service.analysis || service.behind)) this.analyze().then(undefined, () => undefined);
  }

  dispose(): void {
    // (nothing can be said to it any more)
    this.ready = false;
    this.closed.abort();
    if (CircuitPanel.current === this) CircuitPanel.current = undefined;
    if (this.scope && CircuitPanel.scoped.get(this.scope) === this) CircuitPanel.scoped.delete(this.scope);
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }

  get visible(): boolean {
    return this.panel.visible;
  }

  post(m: Exclude<HostMessage, { type: 'graph' }>): void {
    if (this.ready) {
      void this.panel.webview.postMessage(m);
      return;
    }
    // keep only the latest message of each kind while the webview boots
    const key = (x: HostMessage) =>
      x.type === 'diagnostics' ? 'diagnostics:' + x.set : x.type === 'task' ? 'task:' + x.task : x.type === 'live' ? 'live:' + x.state : x.type;
    this.queue = this.queue.filter((q) => key(q) !== key(m) || m.type === 'error');
    this.queue.push(m);
  }

  /** Brings a file or folder into view, as soon as there is a graph to show it in. */
  private bring(place: Place): void {
    if (this.open) this.post(place);
    else this.places.set(place.type, place);
  }

  /** The newest graph with the settings as they are now, once the view is there to take it (it gets it as it starts). */
  postGraph(): Promise<void> {
    // one after the other: each is told by the one before
    this.graphs = this.graphs.then(() => this.sendGraph()).catch((e: unknown) => this.note(`the graph could not be shown: ${String(e)}`));
    return this.graphs;
  }

  private async sendGraph(): Promise<void> {
    if (!this.ready) return;
    const { held } = this;
    const graph = await this.service.graph(held);
    // the view started anew meanwhile: it holds none, and has asked for one
    if (!this.ready || this.held !== held) return;
    this.held = graph.seq;
    const reason = this.open ? 'update' : 'initial';
    const delivered = this.panel.webview.postMessage({ type: 'graph', ...graph, settings: viewSettings(), reason } satisfies HostMessage);
    this.open = true;
    for (const place of this.places.values()) this.post(place);
    this.places.clear();
    // not delivered (the view is being disposed): the next one goes whole
    if (!(await delivered) && this.held === graph.seq) this.held = undefined;
  }

  /**
   * Compile-checks what is due, and shows what is found. `asked` for by the user, it says that it does, and checks what
   * has problems once more; else the view hears of it only when there is something to check, or something else to show.
   */
  async verify(asked = false): Promise<void> {
    const { signal } = this.closed;
    if (!vscode.workspace.isTrusted) {
      if (asked) this.postCheck('error', { message: vscode.l10n.t('Compile checks are disabled in untrusted workspaces.') });
      return;
    }
    try {
      await this.service.analyzed();
      if (asked) this.postCheck('start');
      const r = await this.service.verify({ again: asked, signal, onProgress: (p) => this.postCheck('progress', p) });
      if (asked || r.id !== this.shownCheck) this.postChecked(r);
      if (this.checking) this.postCheck('done');
    } catch (e) {
      if (signal.aborted) return;
      const msg = String((e as Error)?.message ?? e);
      this.service.log.appendLine('verify failed: ' + ((e as Error)?.stack ?? msg));
      this.postCheck('error', { message: msg });
    }
  }

  private postCheck(state: 'start' | 'progress' | 'done' | 'error', more: Partial<Progress> & { message?: string } = {}): void {
    this.checking = state === 'start' || state === 'progress';
    this.post({ type: 'task', task: 'verify', state, ...more });
  }

  private postChecked({ id, diagnostics, info }: Checked): void {
    this.shownCheck = id;
    this.post({ type: 'diagnostics', set: 'compile', diagnostics, info });
  }

  postEditorDiagnostics(): void {
    const on = vscode.workspace.getConfiguration('codeGraph.verify').get<string>('editorDiagnostics', 'off') === 'errors';
    this.post({ type: 'diagnostics', set: 'editor', diagnostics: on ? this.service.editorDiagnostics() : [] });
  }

  /** Compile-checks what has changed: when a view opens, and with each save, as far as the user wants that. */
  private async checkSaved(): Promise<void> {
    const mode = verifyMode();
    if (mode === 'onOpenAndSave' || (mode === 'onOpen' && !this.service.verified)) await this.verify();
  }

  /** Change impact: compare with a git version (asked for when `pick`, or the one chosen before). */
  async showChanges(pick: boolean): Promise<void> {
    // (git runs the commands that a repository's own settings name)
    if (!vscode.workspace.isTrusted) {
      this.post({ type: 'changes', changes: null, error: vscode.l10n.t('Change impact is disabled in untrusted workspaces.') });
      return;
    }
    if (pick || !this.changeBase) {
      const choice = await this.pickBase();
      if (!choice) return;
      this.changeBase = choice;
    }
    await this.postChanges();
  }

  private async postChanges(): Promise<void> {
    const want = this.changeBase;
    if (!want) return;
    try {
      const changes = await this.service.changes(want.base, want.mergeBase);
      if (this.changeBase === want) this.post({ type: 'changes', changes });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      this.service.log.appendLine('change impact failed: ' + msg);
      this.changeBase = undefined;
      this.post({ type: 'changes', changes: null, error: msg });
    }
  }

  private async pickBase(): Promise<{ base: string; mergeBase: boolean } | undefined> {
    type Item = vscode.QuickPickItem & { base?: string; mergeBase?: boolean };
    const refs = await this.service.refs();
    const current = await this.service.currentBranch();
    const main = refs.filter((r) => /^(origin\/)?(main|master|dev|develop)$/.test(r) && r !== current).slice(0, 3);
    const items: Item[] = [
      { label: '$(git-commit) ' + vscode.l10n.t('Uncommitted changes'), description: vscode.l10n.t('against the last commit (HEAD)'), base: 'HEAD', mergeBase: false },
      ...main.map((r) => ({
        label: '$(git-pull-request) ' + vscode.l10n.t('This branch against {0}', r),
        description: vscode.l10n.t('since it left {0}: what a pull request into it changes', r),
        base: r,
        mergeBase: true,
      })),
      { label: '$(git-branch) ' + vscode.l10n.t('Another branch, tag or commit…') },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: vscode.l10n.t('CodeGraph: compare with which version?') });
    if (!pick) return undefined;
    if (pick.base) return { base: pick.base, mergeBase: !!pick.mergeBase };
    const ref = await vscode.window.showQuickPick(refs, { placeHolder: vscode.l10n.t('Branch or tag (or press Escape to type a commit)') });
    const typed = ref ?? (await vscode.window.showInputBox({ prompt: vscode.l10n.t('Commit, branch or tag to compare with') }));
    return typed?.trim() ? { base: typed.trim(), mergeBase: false } : undefined;
  }

  focusFile(rel: string): void {
    this.bring({ type: 'focusFile', file: rel });
  }

  /** Focus on a file; in a workspace analyzed in part, the file (with its folder) is analyzed first when it is not. */
  async showFile(rel: string): Promise<void> {
    this.service.wantFile(rel);
    await this.told(async () => {
      // (the first analysis of a view that opens takes it in)
      if (!this.service.analysis) await this.service.analyzed();
      if (!(await this.service.isRead(rel))) await this.refresh();
      this.focusFile(rel);
    });
  }

  /**
   * Draw only one folder of the workspace (the explorer's "Show Folder in CodeGraph"). The view analyzes it first
   * when the workspace is analyzed in part and nothing in it is yet (core/analysis/partial.ts), as it does for a
   * folder picked inside it.
   */
  showFolder(path: string): void {
    this.bring({ type: 'showFolder', path: normalizePath(path) });
  }

  /**
   * Analyze a folder or file next, in a workspace analyzed in part (double-clicked in the view, or picked in the
   * explorer); the view then opens it with the other parts folded. In a workspace analyzed whole it is only shown.
   * `explorer`: asked from outside the view, so a refusal is said in a message box too.
   */
  async analyzePath(path: string, explorer = false): Promise<void> {
    const rel = normalizePath(path);
    const { analysis } = this.service;
    // the first analysis of a view that opens takes the path in
    if (!analysis) this.service.addAnalyzedPath(rel);
    await this.told(async () => {
      const { partial } = analysis ?? (await this.service.analyzed());
      if (!partial) this.bring({ type: 'revealPath', path: rel });
      // (the view opens the part analyzed last itself)
      else if (analysis || !partial.paths.some((p) => isUnder(rel, p))) await this.addPath(rel, explorer);
    });
  }

  private async addPath(rel: string, explorer: boolean): Promise<void> {
    const files = this.service.filesUnder(rel);
    const max = this.service.maxFiles;
    const refuse = (message: string) => {
      this.post({ type: 'error', message });
      if (explorer) void vscode.window.showWarningMessage(message);
    };
    if (!files) return refuse(vscode.l10n.t('CodeGraph: no {0} source files in {1}', languageNames(vscode.env.language), rel || '.'));
    if (files > max) {
      this.bring({ type: 'revealPath', path: rel });
      return refuse(vscode.l10n.t('CodeGraph: {0} has {1} source files, more than codeGraph.maxFiles ({2}) — pick a folder inside it.', rel || '.', files, max));
    }
    this.service.addAnalyzedPath(rel);
    await this.refresh();
  }

  /** Analyzes the workspace; the view and the status bar say how far that is. */
  private analyze(): Thenable<Analysis> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CodeGraph' }, (progress) =>
      this.service.analyze(({ done, total }) => {
        progress.report({ message: `${done}/${total}` });
        this.post({ type: 'progress', done, total });
      }),
    );
  }

  /** The page has started: it gets the graph as soon as there is one, and all there is to say of it. */
  private async opened(): Promise<void> {
    this.opening = true;
    try {
      await this.service.analyzed();
      await this.postGraph();
    } finally {
      this.opening = false;
    }
    // grammars and theme ready before the first hover
    void warmPreview(this.note);
    const { verified, lastTrace } = this.service;
    if (verified) this.postChecked(verified);
    if (lastTrace && !this.scope) this.post({ type: 'diagnostics', set: 'runtime', diagnostics: lastTrace.problems });
    if (lastTrace || this.scope) void this.postTrace();
    if (this.changeBase) void this.postChanges();
    this.postEditorDiagnostics();
    this.post({ type: 'hooks', ...hooksNow() });
    if (!this.scope) await this.checkSaved();
  }

  /** Analyzes what changed since the last time (or all of it anew), and shows it. */
  async refresh(anew = false): Promise<void> {
    if (anew) this.service.invalidate();
    await this.told(async () => {
      await this.analyze();
      if (!this.open) {
        // (a page that starts gets all this then; one that started when the code could not be read, now)
        if (this.ready && !this.opening) await this.opened();
        return;
      }
      await this.postGraph();
      if (this.changeBase) void this.postChanges();
      await this.checkSaved();
    });
  }

  /** The view says why what was asked of it failed. */
  private async told(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      this.service.log.appendLine('analysis failed: ' + ((e as Error)?.stack ?? msg));
      this.post({ type: 'error', message: msg });
    }
  }

  private async onMessage(m: WebviewMessage): Promise<void> {
    switch (m.type) {
      case 'ready': {
        this.ready = true;
        // a view (re)loaded holds no graph
        this.open = false;
        this.held = undefined;
        this.shownCheck = undefined;
        const q = this.queue;
        this.queue = [];
        for (const msg of q) this.post(msg);
        await this.told(() => this.opened());
        break;
      }
      case 'needGraph':
        this.held = undefined;
        await this.postGraph();
        break;
      case 'changes':
        // off: the view turned it off itself (perhaps for a what-if of its own), nothing to send back
        if (m.off) {
          this.lastChangeBase = this.changeBase ?? this.lastChangeBase;
          this.changeBase = undefined;
        } else if (m.resume) {
          // Back in the view brought a comparison back: the one turned off last, kept up to date again
          this.changeBase = this.changeBase ?? this.lastChangeBase;
          await this.postChanges();
        } else await this.showChanges(m.pick || !this.changeBase);
        break;
      case 'verify':
        await this.verify(true);
        break;
      case 'runTrace':
        await vscode.commands.executeCommand(m.again && this.service.lastTrace?.recorded.inContainers ? 'codeGraph.runCompose' : 'codeGraph.runTrace');
        break;
      case 'loadTrace':
        await vscode.commands.executeCommand('codeGraph.loadTrace');
        break;
      case 'clearTrace':
        // closing the trace of one process's view closes that view
        if (this.scope) this.panel.dispose();
        else await vscode.commands.executeCommand('codeGraph.clearTrace');
        break;
      case 'splitTrace':
        await vscode.commands.executeCommand('codeGraph.splitTrace', m.proc);
        break;
      case 'stopRun':
        await vscode.commands.executeCommand('codeGraph.stopRun');
        break;
      case 'setHook':
        await setHook(m.hook);
        break;
      case 'removeHooks':
        await removeHooks(m.ids);
        break;
      case 'resume':
        resumeRun();
        break;
      case 'step':
        stepRun(m.key);
        break;
      case 'debugPause':
        await debugPause(m.key);
        break;
      case 'replay':
        // views of one run play together: the containers' calls line up across them
        for (const p of CircuitPanel.all) if (p !== this) p.post({ type: 'replay', t: m.t, playing: m.playing, speed: m.speed });
        break;
      case 'peek': {
        // only files of the analyzed graph: the view cannot ask for anything else on disk
        const abs = this.service.abs(m.file);
        const text = abs ? await sourceText(abs) : undefined;
        const peek = text === undefined ? null : peekLines(text, m.line, { endLine: m.endLine, count: m.count, lead: m.count === 1 ? 0 : 4 });
        // grammars still loading (first hover right after opening): the plain lines now, the colours after
        const h = peek ? await import('../core/source/highlight') : undefined;
        const lang = languageOf(m.file);
        if (peek && lang && !h?.highlighterReady()) this.post({ type: 'peek', req: m.req, peek: { ...peek }, final: false });
        if (peek) await colour(peek, lang, this.note);
        this.post({ type: 'peek', req: m.req, peek, final: true });
        break;
      }
      case 'code':
        this.post({ type: 'code', req: m.req, items: await this.code(m.items.slice(0, 80)) });
        break;
      case 'open': {
        const abs = this.service.abs(m.file);
        if (!abs) return;
        const line = Math.max(0, m.line - 1);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        // keep the circuit visible: use another editor group, or open one beside it
        const other = vscode.window.visibleTextEditors.find((e) => e.viewColumn !== this.panel.viewColumn)?.viewColumn;
        const beside = this.panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
        await vscode.window.showTextDocument(doc, {
          viewColumn: other ?? beside,
          selection: new vscode.Range(line, 0, line, 0),
          preserveFocus: false,
        });
        break;
      }
      case 'reanalyze':
        await this.refresh(true);
        break;
      case 'analyzePath':
        await this.analyzePath(m.path);
        break;
      case 'exportGraph':
        await vscode.commands.executeCommand('codeGraph.exportGraph');
        break;
    }
  }

  private html(): string {
    const w = this.panel.webview;
    const base = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview');
    const js = w.asWebviewUri(vscode.Uri.joinPath(base, 'main.js'));
    const css = w.asWebviewUri(vscode.Uri.joinPath(base, 'main.css'));
    const n = randomUUID();
    const csp = [
      `default-src 'none'`,
      `img-src ${w.cspSource} data:`,
      `style-src ${w.cspSource} 'unsafe-inline'`,
      `font-src ${w.cspSource}`,
      `script-src 'nonce-${n}' ${w.cspSource}`,
      `worker-src blob:`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>CodeGraph</title>
</head>
<body data-lang="${vscode.env.language}">
<div id="app"></div>
<script nonce="${n}" src="${js}"></script>
</body>
</html>`;
  }
}
