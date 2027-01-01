/**
 * A stand-in for VS Code: it runs the extension as it is shipped (dist/extension.js), its threads included, without an
 * editor. It has what the extension uses of the editor and no more. A test does what a person would (`command`, `save`),
 * and has the page of a view start when it wants (`Page.starts`), which then holds the graph as the real one does.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { walk } from '../src/core/analysis/analyze';
import type * as Extension from '../src/extension';
import { receiveGraph, type NumberedGraph } from '../src/shared/graphpatch';
import type { HostMessage, WebviewMessage } from '../src/shared/protocol';
import type { Disk } from './disk';

const ROOT = path.resolve(__dirname, '..');
const BUNDLE = path.join(ROOT, 'dist', 'extension.js');

interface Disposable {
  dispose(): void;
}

/** Waits until there is something to see. */
export async function until<T>(what: string, look: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 30_000; ; await new Promise((goOn) => setTimeout(goOn, 5))) {
    const seen = look();
    if (seen) return seen;
    assert.ok(Date.now() < end, `waited for ${what}`);
  }
}

/** `vscode.EventEmitter`, and every event of the editor's own. */
class Emitter<T> {
  private readonly heard = new Set<(e: T) => unknown>();
  readonly event = (hear: (e: T) => unknown, _self?: unknown, into?: Disposable[]): Disposable => {
    this.heard.add(hear);
    const listening = { dispose: () => void this.heard.delete(hear) };
    into?.push(listening);
    return listening;
  };
  fire(e: T): void {
    for (const hear of this.heard) hear(e);
  }
  dispose(): void {
    this.heard.clear();
  }
}

/** `vscode.Uri`, of files. */
class Uri {
  readonly scheme = 'file';
  constructor(readonly fsPath: string) {}
  static file = (file: string): Uri => new Uri(file);
  static joinPath = (uri: Uri, ...more: string[]): Uri => new Uri(path.join(uri.fsPath, ...more));
  get path(): string {
    return this.fsPath;
  }
  toString(): string {
    return `file://${this.fsPath}`;
  }
}

/** A view the extension opened. Its page takes time to start, as it does in the editor: it is told nothing before. */
export class Page {
  /** What it was told, in order. */
  readonly told: HostMessage[] = [];
  /** The graph it holds. */
  held?: NumberedGraph;
  private readonly heard = new Emitter<WebviewMessage>();
  private readonly closed = new Emitter<void>();
  private started = false;
  private open = true;

  /** The view as the extension has it (`vscode.WebviewPanel`). */
  readonly panel: object;

  constructor() {
    const webview = {
      html: '',
      cspSource: 'here',
      asWebviewUri: (uri: Uri) => uri,
      onDidReceiveMessage: this.heard.event,
      postMessage: async (m: HostMessage) => this.hear(structuredClone(m)),
    };
    const isOpen = () => assert.ok(this.open, 'Webview is disposed');
    this.panel = {
      viewColumn: 2,
      visible: true,
      get webview() {
        isOpen();
        return webview;
      },
      reveal: isOpen,
      dispose: () => this.close(),
      onDidDispose: this.closed.event,
    };
  }

  private hear(m: HostMessage): boolean {
    assert.ok(this.started, `told ${m.type} before it was there`);
    this.told.push(m);
    if (m.type === 'graph') {
      const graph = receiveGraph(m, this.held);
      this.held = graph && { seq: m.seq, graph };
      if (!graph) this.says({ type: 'needGraph' });
    }
    return true;
  }

  /** Its script runs, for the first time or (the view was moved to another window) again. */
  starts(): this {
    this.started = true;
    this.held = undefined;
    this.says({ type: 'ready' });
    return this;
  }

  says(m: WebviewMessage): void {
    this.heard.fire(m);
  }

  get isClosed(): boolean {
    return !this.open;
  }

  /** The person closes it. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.closed.fire();
  }

  /** What it was told of these kinds, in order. */
  heardOf<K extends HostMessage['type']>(...types: K[]): Extract<HostMessage, { type: K }>[] {
    return this.told.filter((m): m is Extract<HostMessage, { type: K }> => (types as string[]).includes(m.type));
  }

  /** The `n`th graph it was told, once it was. */
  graphs(n: number) {
    return until(`graph ${n}`, () => this.heardOf('graph')[n - 1]);
  }
}

/**
 * What one session leaves to the next: `vscode.ExtensionContext.workspaceState`. A value is there at once; the editor
 * says later that it is kept (longer than a traced program takes to see what it is told: 50 ms).
 */
class Memento {
  private readonly kept = new Map<string, unknown>();
  get = (key: string, otherwise?: unknown): unknown => this.kept.get(key) ?? otherwise;
  update = (key: string, value: unknown): Promise<void> => {
    this.kept.set(key, value);
    return new Promise((goOn) => setTimeout(goOn, 100));
  };
}

export interface Session {
  /** The person does not trust the workspace. */
  untrusted?: boolean;
  /** Settings, by their whole names. */
  settings?: Record<string, unknown>;
  /** The session before: it left its state. */
  after?: VsCode;
  /** How often looking for files fails before it works. */
  searchFails?: number;
  /** What the person picks of what they are offered, in a list or beside a message; nothing: they wave it away. */
  picks?: (offered: string[]) => string | undefined;
  /** The files they choose when they are asked for some. */
  chooses?: () => string[];
  /** An extension with a language server that is installed, and where that says a call goes. */
  server?: { id: string; definition: (file: string, line: number) => { file: string; line: number } | undefined };
}

export class VsCode {
  /** The lines of the extension's log. */
  readonly log: string[] = [];
  /** The views opened, in order. */
  readonly pages: Page[] = [];
  /** What it said to the user in a box. */
  readonly said: string[] = [];
  /** The lines of the log of its runs. */
  readonly runLog: string[] = [];
  /** What it told the editor for menus and keys (`setContext`). */
  readonly contexts = new Map<string, unknown>();
  /** The documents it opened, in order. */
  readonly documents: string[] = [];
  private readonly extension: typeof Extension;
  private readonly commands = new Map<string, (...args: unknown[]) => unknown>();
  private readonly state: Memento;
  private readonly subscriptions: Disposable[] = [];
  private readonly saved = new Emitter<{ uri: Uri }>();
  private readonly created = new Emitter<Uri>();
  private readonly deleted = new Emitter<Uri>();
  private over = false;
  private searches = 0;

  constructor(
    private readonly disk: Disk,
    private readonly session: Session = {},
  ) {
    this.state = session.after?.state ?? new Memento();
    this.extension = load(this.api());
    const place = (kind: string) => new Uri(path.join(disk.storage, kind));
    const context = {
      subscriptions: this.subscriptions,
      extensionUri: new Uri(ROOT),
      storageUri: place('workspace'),
      globalStorageUri: place('global'),
      workspaceState: this.state,
      globalState: new Memento(),
    };
    this.extension.activate(context as unknown as Parameters<typeof Extension.activate>[0]);
  }

  /** Does what a person picks in the command palette (`codeGraph.` is not said), or on a file or folder in the explorer. */
  command(name: string, on?: string): Promise<unknown> {
    const args = on === undefined ? [] : [new Uri(path.join(this.disk.folder, on))];
    return Promise.resolve(this.commands.get(`codeGraph.${name}`)!(...args));
  }

  /** Opens a view, or shows what is asked for in the one there is: its page. */
  open(command = 'open', on?: string): Page {
    void this.command(command, on);
    return this.pages.at(-1)!;
  }

  save(rel: string, text: string): void {
    const isNew = !fs.existsSync(path.join(this.disk.folder, rel));
    this.disk.save(rel, text);
    const uri = new Uri(path.join(this.disk.folder, rel));
    if (isNew) this.created.fire(uri);
    this.saved.fire({ uri });
  }

  remove(rel: string): void {
    this.disk.remove(rel);
    this.deleted.fire(new Uri(path.join(this.disk.folder, rel)));
  }

  /** Closes the window, as the editor does: the extension is told, what it had is disposed of, and it is waited for. */
  async close(): Promise<void> {
    const over = this.extension.deactivate();
    for (const s of this.subscriptions) s.dispose();
    await over;
    this.over = true;
  }

  // ---------------------------------------------------------------- what the extension uses

  private api(): object {
    const nothing = { dispose: () => undefined };
    const never = () => nothing;
    const { settings = {}, server, picks = () => undefined, chooses } = this.session;
    const says = async (text: string, ...offered: unknown[]) => {
      this.said.push(text);
      return picks(offered.filter((o) => typeof o === 'string'));
    };
    const logged = (lines: string[]) => (line: string) => (assert.ok(!this.over, `logged after the end: ${line}`), lines.push(line));
    return {
      Uri,
      EventEmitter: Emitter,
      Disposable: { from: (...all: Disposable[]) => ({ dispose: () => all.forEach((d) => d.dispose()) }) },
      Position: class {
        constructor(
          readonly line: number,
          readonly character: number,
        ) {}
      },
      RelativePattern: class {},
      ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
      DiagnosticSeverity: { Error: 0 },
      ProgressLocation: { Window: 10, Notification: 15 },
      StatusBarAlignment: { Right: 2 },
      ViewColumn: { Beside: -2, One: 1, Two: 2, Nine: 9 },
      env: { language: 'en' },
      extensions: { all: [], getExtension: (id: string) => (id === server?.id ? {} : undefined) },
      l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d)\}/g, (_, n: string) => String(args[Number(n)])) },
      languages: { getDiagnostics: () => [], onDidChangeDiagnostics: never },
      commands: {
        registerCommand: (name: string, run: (...args: unknown[]) => unknown) => {
          this.commands.set(name, run);
          return nothing;
        },
        executeCommand: async (name: string, ...args: unknown[]) => {
          if (name === 'vscode.executeDefinitionProvider') return this.definition(args as [Uri, { line: number }]);
          if (name === 'setContext') return void this.contexts.set(String(args[0]), args[1]);
          return this.commands.get(name)?.(...args);
        },
      },
      window: {
        activeColorTheme: { kind: 2 },
        visibleTextEditors: [],
        createOutputChannel: (name: string) => {
          const log = logged(name === 'CodeGraph' ? this.log : this.runLog);
          return { ...nothing, append: log, appendLine: log, clear: () => undefined, show: () => undefined };
        },
        createStatusBarItem: () => ({ ...nothing, show: () => undefined, hide: () => undefined }),
        createWebviewPanel: () => {
          this.pages.push(new Page());
          return this.pages.at(-1)!.panel;
        },
        onDidChangeActiveColorTheme: never,
        onDidChangeActiveTextEditor: never,
        onDidChangeTextEditorSelection: never,
        registerWebviewPanelSerializer: never,
        registerWebviewViewProvider: never,
        setStatusBarMessage: (text: string) => (this.said.push(text), nothing),
        showErrorMessage: says,
        showInformationMessage: says,
        showWarningMessage: says,
        showOpenDialog: async () => chooses?.().map(Uri.file),
        showQuickPick: async (items: { label: string }[], { canPickMany = false } = {}) => {
          const label = picks(items.map((i) => i.label));
          const picked = items.filter((i) => i.label === label);
          return canPickMany ? picked : picked[0];
        },
        showTextDocument: async (uri: Uri) => void this.documents.push(uri.fsPath),
        withProgress: async (_: object, work: (progress: object, token: object) => unknown) => work({ report: () => undefined }, { onCancellationRequested: never }),
      },
      workspace: {
        isTrusted: !this.session.untrusted,
        textDocuments: [],
        workspaceFolders: [{ uri: new Uri(this.disk.folder), name: path.basename(this.disk.folder), index: 0 }],
        getConfiguration: (section: string) => ({ get: (key: string, otherwise?: unknown) => settings[`${section}.${key}`] ?? otherwise }),
        findFiles: async () => {
          assert.ok(++this.searches > (this.session.searchFails ?? 0), 'no files can be looked for yet');
          return walk(this.disk.folder).files.map((f) => new Uri(f.abs));
        },
        openTextDocument: async (uri: Uri) => ({ uri }),
        createFileSystemWatcher: (glob: unknown) => {
          const those = (all: Emitter<Uri>) => (hear: (uri: Uri) => unknown) => all.event((uri) => isMeant(glob, uri) && hear(uri));
          return { ...nothing, onDidChange: never, onDidCreate: those(this.created), onDidDelete: those(this.deleted) };
        },
        onDidChangeConfiguration: never,
        onDidChangeWorkspaceFolders: never,
        onDidGrantWorkspaceTrust: never,
        onDidSaveTextDocument: this.saved.event,
      },
    };
  }

  private definition([uri, at]: [Uri, { line: number }]): object[] {
    const to = this.session.server!.definition(path.relative(this.disk.folder, uri.fsPath).split(path.sep).join('/'), at.line + 1);
    return to ? [{ uri: new Uri(path.join(this.disk.folder, to.file)), range: { start: { line: to.line - 1 } } }] : [];
  }
}

// (a glob of files by their endings, `*.{c,h}` in any folder; the others mean none here)
const isMeant = (glob: unknown, uri: Uri): boolean => typeof glob === 'string' && !!/^\*\*\/\*\.\{(.*)\}$/.exec(glob)?.[1].split(',').includes(path.extname(uri.fsPath).slice(1));

/** The extension as if it was loaded just now: what its modules remember is of this session alone. */
function load(vscode: object): typeof Extension {
  const module = { exports: {} as typeof Extension };
  const theirs = createRequire(BUNDLE);
  const run = vm.runInThisContext(Module.wrap(fs.readFileSync(BUNDLE, 'utf8')), { filename: BUNDLE, importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }) as (...args: unknown[]) => void;
  run(module.exports, (name: string) => (name === 'vscode' ? vscode : (theirs(name) as unknown)), module, BUNDLE, path.dirname(BUNDLE));
  return module.exports;
}
