/**
 * Workspace analysis service: file discovery through VS Code, parsing on
 * worker threads, per-file cache, debounced incremental updates.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { AnalysisSession, DEFAULT_EXCLUDE_DIRS, LIST_LIMIT, statAll, type FileRef } from '../core/analysis/analyze';
import { readChanges } from '../core/analysis/changes';
import type { ChangeSet } from '../core/analysis/impact';
import type { CodeGraph, Diagnostic } from '../core/analysis/model';
import { addPath, isUnder } from '../core/analysis/partial';
import { ParsePool, defaultWorkerCount } from '../core/analysis/pool';
import { compileCommandsOf, readBuildTargets, type BuildTarget } from '../core/verify/buildinfo';
import { detectToolchain, loadCompileCommands, verifyWorkspace, type Toolchain } from '../core/verify/verify';
import type { RunTrace } from '../core/runtime/trace';
import type { VerifyInfo } from '../shared/protocol';
import { AnswerBook } from '../core/analysis/langserver';
import { FIRST_ROUND_MS, LanguageServers, type RefineHost } from './langserver';

const SOURCE_GLOB = '**/*.{c,h,cc,cpp,cxx,c++,hpp,hh,hxx,h++,ipp,inl,py,pyi}';
/** Workspace state: the folders analyzed while the workspace has more source files than `codeGraph.maxFiles`. */
const PATHS_KEY = 'codeGraph.analyzedPaths';
/** What language servers said, kept for the next session: `{ root, answers }` (AnswerBook.toJSON). */
const ANSWERS_KEY = 'codeGraph.languageServer.answers';

export interface AnalysisEvents {
  onProgress(done: number, total: number): void;
}

export class AnalysisService implements vscode.Disposable, RefineHost {
  private pool: ParsePool;
  private session?: AnalysisSession;
  private absOf = new Map<string, string>();
  private relOf = new Map<string, string>();
  private running?: Promise<CodeGraph>;
  /** `running`, then the first round of the language servers' answers (`analyze`). */
  private shown?: Promise<CodeGraph>;
  private rerun = false;
  /** Every source file found in the workspace, and those analyzed (all of them unless it has more than the limit). */
  private listed: FileRef[] = [];
  private entries: FileRef[] = [];
  /** Folders and files analyzed in a workspace over the limit, the one added last at the end (core/analysis/partial.ts). */
  private paths: string[];
  /** A file to show at the next analysis: in a workspace over the limit, analyzed with its folder if not yet. */
  private wanted?: string;
  private unitDiags = new Map<string, Diagnostic[]>();
  private toolchain?: { key: string; tc: Toolchain };
  graph?: CodeGraph;
  /** Latest compile-check result (merged over all units). */
  verified?: { diagnostics: Diagnostic[]; info: VerifyInfo };
  /** Latest runtime trace (survives closing the panel). */
  lastTrace?: { trace: RunTrace; notes: string[] };
  readonly log: vscode.OutputChannel;
  /** The user's language servers, asked what the analysis guessed (host/langserver.ts). */
  readonly servers: LanguageServers;
  private readonly noAnswers = new AnswerBook();

  constructor(private ctx: vscode.ExtensionContext) {
    this.paths = ctx.workspaceState.get<string[]>(PATHS_KEY, []);
    this.log = vscode.window.createOutputChannel('CodeGraph');
    const cfg = vscode.workspace.getConfiguration('codeGraph');
    const dist = vscode.Uri.joinPath(ctx.extensionUri, 'dist');
    this.pool = new ParsePool(
      vscode.Uri.joinPath(dist, 'wasm').fsPath,
      vscode.Uri.joinPath(dist, 'parseWorker.js').fsPath,
      defaultWorkerCount(cfg.get<number>('analysis.workers', 0)),
    );
    this.servers = new LanguageServers(ctx, this);
  }

  /** What language servers said about the guesses of the current session. */
  get answers(): AnswerBook {
    return this.session?.answers ?? this.noAnswers;
  }

  /** Resolves when the analysis under way, with the servers' first answers, is over (at once when none is). */
  async settled(): Promise<void> {
    await (this.shown ?? this.running)?.catch(() => undefined);
  }

  /** New answers from a language server: kept for the next session, for the files that will not have changed. */
  keepAnswers(): void {
    const s = this.session;
    if (s) void this.ctx.workspaceState.update(ANSWERS_KEY, { root: s.root, answers: s.answers.toJSON() });
  }

  /** The workspace linked again (with the language servers' answers so far); undefined while an analysis runs. */
  relink(): CodeGraph | undefined {
    if (this.running || !this.session) return undefined;
    const g = this.session.link();
    this.graph = g;
    return g;
  }

  dispose(): void {
    this.servers.dispose();
    this.pool.dispose();
    this.log.dispose();
  }

  /** Workspace-relative path used inside the graph (prefixed with folder name in multi-root workspaces). */
  rel(uri: vscode.Uri): string | undefined {
    return this.relOf.get(uri.fsPath) ?? this.computeRel(uri);
  }

  abs(rel: string): string | undefined {
    return this.absOf.get(rel);
  }

  private computeRel(uri: vscode.Uri): string | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return undefined;
    const r = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
    return (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? `${folder.name}/${r}` : r;
  }

  isSupported(uri: vscode.Uri): boolean {
    return uri.scheme === 'file' && /\.(c|h|cc|cpp|cxx|c\+\+|hpp|hh|hxx|h\+\+|ipp|inl|py|pyi)$/i.test(uri.fsPath);
  }

  invalidate(): void {
    this.session?.invalidate();
  }

  get root(): string {
    return this.session?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  }

  get includePaths(): string[] {
    return this.session?.includePaths ?? [];
  }

  /** Source files found under a workspace path in the last analysis. */
  filesUnder(rel: string): number {
    let n = 0;
    for (const f of this.listed) if (isUnder(f.rel, rel)) n++;
    return n;
  }

  /** How many source files are analyzed at once (`codeGraph.maxFiles`); a workspace with more is analyzed in part. */
  get maxFiles(): number {
    return Math.max(1, vscode.workspace.getConfiguration('codeGraph').get<number>('maxFiles', 3000));
  }

  /** Whether the last analysis covered only part of the workspace (more source files than `codeGraph.maxFiles`). */
  get partial(): boolean {
    return !!this.graph?.partial;
  }

  /**
   * Analyze `rel` (a folder or file) from the next analysis on, in a workspace with more source files than the limit;
   * the folders analyzed before stay as long as they fit with it, the oldest go first.
   */
  addAnalyzedPath(rel: string): void {
    this.setPaths(addPath(this.paths, rel));
  }

  /** Have `rel` analyzed at the next analysis of a workspace over the limit (with its folder when that fits). */
  wantFile(rel: string): void {
    this.wanted = rel;
  }

  private setPaths(paths: string[]): void {
    if (paths.length === this.paths.length && paths.every((p, i) => p === this.paths[i])) return;
    this.paths = paths;
    void this.ctx.workspaceState.update(PATHS_KEY, paths);
  }

  /** Source files of the last analysis with their language. */
  sourceFiles(): { abs: string; rel: string; lang: 'c' | 'cpp' | 'python' }[] {
    const out: { abs: string; rel: string; lang: 'c' | 'cpp' | 'python' }[] = [];
    const cpp = new Set(this.graph?.files.filter((f) => f.lang === 'cpp').map((f) => f.path));
    for (const e of this.entries) {
      if (/\.py$/i.test(e.rel)) out.push({ abs: e.abs, rel: e.rel, lang: 'python' });
      else if (/\.c$/i.test(e.rel)) out.push({ abs: e.abs, rel: e.rel, lang: 'c' });
      else if (!/\.pyi$/i.test(e.rel)) out.push({ abs: e.abs, rel: e.rel, lang: /\.h$/i.test(e.rel) && !cpp.has(e.rel) ? 'c' : 'cpp' });
    }
    return out;
  }

  private buildInfo?: Promise<{ targets: BuildTarget[]; from?: BuildTarget['from']; error?: string }>;

  /** The project's own programs (make dry run / CMake link files), cached until a build file changes. */
  buildTargets(): Promise<{ targets: BuildTarget[]; from?: BuildTarget['from']; error?: string }> {
    if (!vscode.workspace.isTrusted) return Promise.resolve({ targets: [] }); // make -n runs the makefile
    this.buildInfo ??= readBuildTargets(this.root, { compileCommands: loadCompileCommands(this.root) }).then(
      (r) => {
        if (r.targets.length) this.log.appendLine(`build: ${r.from} — ${r.targets.map((t) => t.name).join(', ')}`);
        if (r.error) this.log.appendLine(`build: make -n: ${r.error}`);
        return r;
      },
      (e: unknown) => {
        this.log.appendLine(`build: ${String((e as Error)?.message ?? e)}`);
        return { targets: [] };
      },
    );
    return this.buildInfo;
  }

  invalidateBuildInfo(): void {
    this.buildInfo = undefined;
  }

  toolchainFor(): Toolchain {
    const c = vscode.workspace.getConfiguration('codeGraph.verify');
    const pref = { cc: c.get<string>('cc', '') || undefined, cxx: c.get<string>('cxx', '') || undefined, python: c.get<string>('python', '') || undefined };
    const key = JSON.stringify(pref);
    if (this.toolchain?.key !== key) {
      const tc = detectToolchain(pref);
      this.toolchain = { key, tc };
      this.log.appendLine(`toolchain: cc=${tc.cc ?? '-'} (${tc.ccKind ?? '?'}), c++=${tc.cxx ?? '-'} (${tc.cxxKind ?? '?'}), python=${tc.python ?? '-'}`);
    }
    return this.toolchain.tc;
  }

  /**
   * Compile-check the workspace (or only `units`) with the real toolchain. Keeps per-unit results so a
   * save re-checks just the affected translation units.
   */
  async verify(opts: { units?: string[]; signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<{ diagnostics: Diagnostic[]; info: VerifyInfo }> {
    const cfg = vscode.workspace.getConfiguration('codeGraph.verify');
    const all = this.sourceFiles();
    const wanted = opts.units ? new Set(opts.units) : undefined;
    const files = wanted ? all.filter((f) => wanted.has(f.rel)) : all;
    const root = this.root;
    // the project's flags: compile_commands.json, else what its makefile passes (defines like -DNODE_A, -I…)
    let compileCommands = cfg.get<boolean>('useCompileCommands', true) ? loadCompileCommands(root) : undefined;
    if (!compileCommands && cfg.get<boolean>('useCompileCommands', true)) {
      const bt = await this.buildTargets();
      if (bt.targets.length) compileCommands = compileCommandsOf(bt.targets);
    }
    const r = await verifyWorkspace({
      root,
      files,
      includePaths: this.includePaths,
      toolchain: this.toolchainFor(),
      compileCommands,
      extraFlags: cfg.get<string[]>('extraFlags', []),
      timeoutMs: Math.max(5, cfg.get<number>('timeoutSeconds', 60)) * 1000,
      onProgress: opts.onProgress,
      signal: opts.signal,
      relOf: (abs) => this.relOf.get(abs) ?? this.computeRel(vscode.Uri.file(abs)),
    });
    if (opts.signal?.aborted) throw new Error('cancelled');
    const live = new Set(all.map((f) => f.rel));
    if (!wanted) this.unitDiags.clear();
    for (const f of files) this.unitDiags.delete(f.rel);
    for (const [u, d] of r.units) this.unitDiags.set(u, d);
    for (const u of this.unitDiags.keys()) if (!live.has(u)) this.unitDiags.delete(u);
    const seen = new Set<string>();
    const diagnostics: Diagnostic[] = [];
    for (const list of this.unitDiags.values())
      for (const d of list) {
        const k = `${d.file}:${d.line}:${d.col ?? 0}:${d.severity}:${d.message}`;
        if (!seen.has(k)) {
          seen.add(k);
          diagnostics.push(d);
        }
      }
    const prev = this.verified?.info;
    const info: VerifyInfo = wanted && prev
      ? { ...prev, cChecked: prev.cChecked || r.cChecked, pyChecked: prev.pyChecked || r.pyChecked, notes: r.notes.length ? r.notes : prev.notes, ms: r.ms }
      : { cChecked: r.cChecked, pyChecked: r.pyChecked, checkedC: r.checkedC, checkedPython: r.checkedPython, notes: r.notes, ms: r.ms };
    this.verified = { diagnostics, info };
    const errs = diagnostics.filter((d) => d.severity === 'error').length;
    this.log.appendLine(
      `verify${wanted ? ` (${files.length} units)` : ''}: ${r.checkedC} C/C++ units, ${r.checkedPython} Python files — ${errs} errors, ${diagnostics.length - errs} warnings in ${r.ms} ms`,
    );
    for (const n of r.notes) this.log.appendLine('  note: ' + n);
    return this.verified;
  }

  /** Translation units / Python files to re-check after `changed` files were saved (headers → every TU including them). */
  unitsAffectedBy(changed: string[]): string[] {
    const g = this.graph;
    const out = new Set<string>();
    const isUnit = (rel: string) => /\.(c|cc|cpp|cxx|c\+\+|py)$/i.test(rel);
    const includers = new Map<string, string[]>();
    for (const r of g?.relations ?? []) {
      if (r.kind !== 'include' || !r.from.startsWith('f:') || !r.to.startsWith('f:')) continue;
      const to = r.to.slice(2);
      (includers.get(to) ?? includers.set(to, []).get(to)!).push(r.from.slice(2));
    }
    const seen = new Set<string>();
    const stack = [...changed];
    while (stack.length) {
      const f = stack.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      if (isUnit(f)) out.add(f);
      for (const by of includers.get(f) ?? []) stack.push(by);
    }
    return [...out];
  }

  /** Errors that VS Code's language servers (C/C++, Pylance, clangd…) report for workspace sources. */
  editorDiagnostics(): Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const [uri, list] of vscode.languages.getDiagnostics()) {
      if (!this.isSupported(uri)) continue;
      const rel = this.rel(uri);
      if (!rel) continue;
      for (const d of list) {
        if (d.severity !== vscode.DiagnosticSeverity.Error) continue;
        out.push({
          file: rel,
          line: d.range.start.line + 1,
          col: d.range.start.character + 1,
          endLine: d.range.end.line + 1,
          severity: 'error',
          source: 'editor',
          message: `${d.message}${d.source ? ` (${d.source})` : ''}`,
        });
      }
    }
    return out;
  }

  /**
   * What changed against a git version in every workspace folder that is in a git work tree (folders that are not
   * are skipped; none at all: an error saying why).
   */
  async changes(base: string | undefined, mergeBase: boolean): Promise<ChangeSet> {
    const graph = this.graph ?? (await this.analyze());
    const session = this.session!;
    const folders = vscode.workspace.workspaceFolders ?? [];
    const many = folders.length > 1;
    const out: ChangeSet = { base: base ?? 'HEAD', label: base ?? 'HEAD', files: [], changes: [] };
    let first: Error | undefined;
    for (const f of folders.length ? folders : [{ uri: vscode.Uri.file(this.root), name: '' }]) {
      try {
        const cs = await readChanges({ root: f.uri.fsPath, prefix: many ? `${f.name}/` : '', session, pool: this.pool, graph, base, mergeBase });
        out.label = cs.label;
        out.files.push(...cs.files);
        out.changes.push(...cs.changes);
      } catch (e) {
        first ??= e as Error;
        this.log.appendLine(`change impact: ${f.name || f.uri.fsPath}: ${(e as Error).message}`);
      }
    }
    if (first && !out.files.length && !out.changes.length) throw first;
    return out;
  }

  /** The checked-out branch ('' when detached or not in git). */
  async currentBranch(): Promise<string> {
    const { execFile } = await import('child_process');
    return new Promise<string>((resolve) => execFile('git', ['branch', '--show-current'], { cwd: this.root }, (err, out) => resolve(err ? '' : out.trim())));
  }

  /** Branches and tags to compare with, the likely main line first. */
  async refs(): Promise<string[]> {
    const { execFile } = await import('child_process');
    const list = await new Promise<string>((resolve) =>
      execFile('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags'], { cwd: this.root }, (err, out) => resolve(err ? '' : out)),
    );
    const refs = list.split('\n').map((r) => r.trim()).filter((r) => r && !r.endsWith('/HEAD'));
    const rank = (r: string) => (/^(origin\/)?(main|master)$/.test(r) ? 0 : /^(origin\/)?(dev|develop|development)$/.test(r) ? 1 : r.includes('/') ? 3 : 2);
    return refs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }

  /**
   * Analyze (or re-analyze) the workspace. Concurrent calls coalesce. The graph comes with the language servers'
   * first answers when they come in time (FIRST_ROUND_MS), so that it is shown once as it will stay; answers that
   * come later are sent as a refined graph (LanguageServers.onDidRefine).
   */
  analyze(events?: AnalysisEvents): Promise<CodeGraph> {
    if (this.running) {
      this.rerun = true;
      return this.shown ?? this.running;
    }
    this.running = (async () => {
      try {
        let g: CodeGraph;
        do {
          this.rerun = false;
          g = await this.run(events);
        } while (this.rerun);
        this.graph = g;
        return g;
      } finally {
        this.running = undefined;
      }
    })();
    // refined where a language server can tell: what it says at once is in the graph shown, the rest follows
    const shown = (this.shown = this.running.then(async (g) => (await this.servers.refine(g, FIRST_ROUND_MS)) ?? g));
    void shown.finally(() => {
      if (this.shown === shown) this.shown = undefined;
    }).catch(() => undefined);
    return shown;
  }

  /** Every source file of the workspace, `codeGraph.exclude` left out (found, not analyzed). */
  private findSources(): Thenable<vscode.Uri[]> {
    const exclude = vscode.workspace.getConfiguration('codeGraph').get<string[]>('exclude', DEFAULT_EXCLUDE_DIRS.map((d) => `**/${d}/**`));
    return vscode.workspace.findFiles(SOURCE_GLOB, exclude.length ? `{${exclude.join(',')}}` : null, LIST_LIMIT);
  }

  /** Workspace paths of every source file on disk now, analyzed or not (the sidebar's folder list). */
  async sourcePaths(): Promise<string[]> {
    const out: string[] = [];
    for (const u of await this.findSources()) {
      const rel = u.scheme === 'file' ? this.computeRel(u) : undefined;
      if (rel) out.push(rel);
    }
    return out;
  }

  private async run(events?: AnalysisEvents): Promise<CodeGraph> {
    const t0 = Date.now();
    const folders = vscode.workspace.workspaceFolders ?? [];
    const root = folders[0]?.uri.fsPath ?? process.cwd();
    const cfg = vscode.workspace.getConfiguration('codeGraph');
    const max = this.maxFiles;
    // every source file, so that a workspace over the limit can be shown whole (most of it by path) and analyzed in part
    const uris = await this.findSources();
    const listed: FileRef[] = [];
    this.absOf.clear();
    this.relOf.clear();
    for (const u of uris) {
      const rel = u.scheme === 'file' ? this.computeRel(u) : undefined;
      if (!rel) continue;
      listed.push({ abs: u.fsPath, rel });
      this.absOf.set(rel, u.fsPath);
      this.relOf.set(u.fsPath, rel);
    }
    listed.sort((a, b) => a.rel.localeCompare(b.rel));
    this.listed = listed;
    if (!this.session || this.session.root !== root) {
      const extra = cfg.get<string[]>('cpp.includePaths', []);
      this.session = new AnalysisSession(root, this.pool);
      // what the servers said in an earlier session, about files that have not changed since (AnswerBook.read)
      const kept = this.ctx.workspaceState.get<{ root?: string; answers?: unknown }>(ANSWERS_KEY);
      if (kept?.root === root && cfg.get<boolean>('languageServer.enabled', true)) this.session.answers.restore(kept.answers);
      if (extra.length) this.session.includePaths = [...new Set([...this.session.includePaths, ...extra])];
    }
    const progress = (d: number, t: number) => events?.onProgress(d, t);
    let g: CodeGraph;
    const want = this.wanted;
    this.wanted = undefined;
    if (listed.length > max) {
      if (want !== undefined && !this.paths.some((p) => isUnder(want, p)) && listed.some((f) => f.rel === want)) {
        const dir = want.includes('/') ? want.slice(0, want.lastIndexOf('/')) : '';
        this.addAnalyzedPath(dir && this.filesUnder(dir) <= max ? dir : want);
      }
      g = await this.session.analyzePartial(listed, this.paths, max, progress);
      const part = g.partial!;
      // what no longer fits, or is gone, is forgotten
      this.setPaths(part.paths);
      const notRead = new Set(g.files.filter((f) => f.partial).map((f) => f.path));
      this.entries = listed.filter((f) => !notRead.has(f.rel));
      this.log.appendLine(
        `${part.total} source files, more than codeGraph.maxFiles (${max}): analyzed ${part.analyzed} under ${part.paths.join(', ') || '(nothing yet)'} ` +
          `and ${part.dependencies} they include or import${part.dropped?.length ? `; left out: ${part.dropped.join(', ')}` : ''}`,
      );
    } else {
      const entries = await statAll(listed);
      this.entries = entries;
      g = await this.session.analyze(entries, progress);
    }
    const s = g.stats;
    this.log.appendLine(
      `[${new Date().toLocaleTimeString()}] ${s.files} files${uris.length >= LIST_LIMIT ? ' (listing stopped at its limit)' : ''}, ${s.functions} functions, ` +
        `${s.relations} relations, ${s.resolvedCalls}/${s.callSites} calls resolved — parse ${s.parseMs} ms cpu, link ${s.linkMs} ms, total ${Date.now() - t0} ms`,
    );
    for (const w of g.warnings ?? []) this.log.appendLine('  warn: ' + w);
    return g;
  }
}
