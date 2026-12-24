/**
 * The workspace as the extension has it. Its files are found through VS Code and given, with the settings, to the
 * workspace's own thread (core/workspace/), which reads and links them, compiles and runs them and keeps what came of
 * it; here is what is asked of it for the views, and what only the editor knows.
 */
import * as vscode from 'vscode';
import { DEFAULT_EXCLUDE_DIRS, LIST_LIMIT } from '../core/analysis/analyze';
import type { ChangeSet } from '../core/analysis/impact';
import type { Diagnostic } from '../core/analysis/model';
import { addPath, isUnder } from '../core/analysis/partial';
import { defaultWorkerCount } from '../core/analysis/pool';
import type { Checked } from '../core/verify/checks';
import type { Analysis, CheckSettings, Progress, Recorded, RunCalls, ToolSettings, WorkspaceCalls } from '../core/workspace/api';
import { Folders } from '../core/workspace/folders';
import { RemoteWorkspace } from '../core/workspace/remote';
import type { GraphSent } from '../shared/graphpatch';
import { fileKind, SOURCE_ENDINGS } from '../shared/langs';
import { LanguageServers } from './langserver';

/** Every source file, for the file search here and the watcher in extension.ts. */
export const SOURCE_GLOB = `**/*.{${SOURCE_ENDINGS.join(',')}}`;
/** Workspace state: the folders analyzed while the workspace has more source files than `codeGraph.maxFiles`. */
const PATHS_KEY = 'codeGraph.analyzedPaths';

/** What was recorded last, by a run or in the files opened. The trace itself is the workspace's (`RunCalls.trace`). */
export interface LastTrace {
  recorded: Recorded;
  notes: string[];
  /** What went wrong in it. */
  problems: Diagnostic[];
}

export class AnalysisService implements vscode.Disposable {
  private readonly remote: RemoteWorkspace;
  private folders = foldersNow();
  /** Every source file by its path in the graph, analyzed or not, as they were found last; and whether there may be others. */
  private files: ReadonlySet<string> = new Set();
  private found: Promise<ReadonlySet<string>> = Promise.resolve(this.files);
  private stale = true;
  /** Files changed since the last analysis began. */
  behind = false;
  /** The files that changed since they were asked for last, to be compile-checked. */
  private readonly unchecked = new Set<string>();
  /** The files the workspace was given last. */
  private given?: ReadonlySet<string>;
  /** Folders and files analyzed in a workspace over the limit, the one added last at the end (core/analysis/partial.ts). */
  private paths: string[];
  /** A file to show at the next analysis: in a workspace over the limit, analyzed with its folder if not yet. */
  private wanted?: string;
  private anew = false;
  private reading?: Promise<Analysis>;
  private closing?: Promise<void>;
  /** What the last analysis found; none yet, or the workspace's thread has ended since. */
  analysis?: Analysis;
  /** Latest compile-check result (of all files, those checked again and the others). */
  verified?: Checked;
  /** The trace there is; it survives closing the panel. */
  lastTrace?: LastTrace;
  readonly log = vscode.window.createOutputChannel('CodeGraph');
  private readonly servers: LanguageServers;
  private readonly refined = new vscode.EventEmitter<void>();
  /** Language servers said more about the workspace: there is a newer graph. */
  readonly onDidRefine = this.refined.event;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.paths = ctx.workspaceState.get<string[]>(PATHS_KEY, []);
    const servers = (this.servers = new LanguageServers(ctx, this));
    const dist = (...file: string[]) => vscode.Uri.joinPath(ctx.extensionUri, 'dist', ...file).fsPath;
    this.remote = new RemoteWorkspace(
      {
        tokenTypes: servers.tokenTypes,
        definition: servers.definition,
        refined: async (a) => {
          this.analysis = a;
          this.refined.fire();
        },
        confirmRestart,
        log: async (line) => this.log.appendLine(line),
      },
      dist('workspace.js'),
      {
        wasmDir: dist('wasm'),
        parseWorker: dist('parseWorker.js'),
        workers: defaultWorkerCount(settings().get<number>('analysis.workers', 0)),
        storage: ctx.storageUri?.fsPath,
        runtimeDir: dist('runtime'),
        scratch: (ctx.storageUri ?? ctx.globalStorageUri).fsPath,
        cache: vscode.Uri.joinPath(ctx.globalStorageUri, 'cache').fsPath,
      },
      (why) => {
        this.log.appendLine(`the workspace's thread ended: ${why.message}`);
        this.analysis = undefined;
        this.given = undefined;
        this.lastTrace = undefined;
      },
    );
    ctx.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.folders = foldersNow();
        this.filesChanged();
      }),
    );
  }

  private get workspace(): WorkspaceCalls {
    return this.remote.calls;
  }

  dispose(): void {
    void this.close();
  }

  /** The session ends: over once what the next one can use is written. */
  close(): Promise<void> {
    this.closing ??= this.remote.close().finally(() => {
      this.refined.dispose();
      this.log.dispose();
    });
    return this.closing;
  }

  // ---------------------------------------------------------------- files

  /** A file's path in the graph; undefined outside the workspace. */
  rel(uri: vscode.Uri): string | undefined {
    return uri.scheme === 'file' ? this.folders.rel(uri.fsPath) : undefined;
  }

  /** Where a source file of the workspace is on disk; undefined for any other path. */
  abs(rel: string): string | undefined {
    return this.files.has(rel) ? this.folders.abs(rel) : undefined;
  }

  isSupported(uri: vscode.Uri): boolean {
    return uri.scheme === 'file' && !!fileKind(uri.fsPath);
  }

  get root(): string {
    return this.folders.root;
  }

  /** Files were added or removed, or others are left out now: they are looked for again when they are next needed. */
  filesChanged(): void {
    this.stale = true;
    this.behind = true;
  }

  /** A file was saved: one that is not known yet is new. */
  saved(rel: string): void {
    this.behind = true;
    this.unchecked.add(rel);
    if (!this.files.has(rel)) this.filesChanged();
  }

  /** A file came or went. */
  listed(rel: string): void {
    this.unchecked.add(rel);
    this.filesChanged();
  }

  /** The files that changed since this was asked last: they are to be compile-checked. */
  takeUnchecked(): string[] {
    const changed = [...this.unchecked];
    this.unchecked.clear();
    return changed;
  }

  /** The path of every source file on disk, `codeGraph.exclude` left out, analyzed or not. */
  sourcePaths(): Promise<ReadonlySet<string>> {
    if (this.stale) {
      this.stale = false;
      const found = (this.found = this.find());
      found.then(
        (files) => {
          if (this.found === found) this.files = files;
        },
        () => this.filesChanged(),
      );
    }
    return this.found;
  }

  private async find(): Promise<ReadonlySet<string>> {
    const exclude = settings().get<string[]>('exclude', DEFAULT_EXCLUDE_DIRS.map((d) => `**/${d}/**`));
    const uris = await vscode.workspace.findFiles(SOURCE_GLOB, exclude.length ? `{${exclude.join(',')}}` : null, LIST_LIMIT);
    if (uris.length >= LIST_LIMIT) this.log.appendLine(`more than ${LIST_LIMIT} source files: the others are left out`);
    return new Set(uris.flatMap((u) => this.rel(u) ?? []));
  }

  /** Source files found under a workspace path. */
  filesUnder(rel: string): number {
    let n = 0;
    for (const f of this.files) if (isUnder(f, rel)) n++;
    return n;
  }

  // ---------------------------------------------------------------- analysis

  /** How many source files are analyzed at once (`codeGraph.maxFiles`); a workspace with more is analyzed in part. */
  get maxFiles(): number {
    return Math.max(1, settings().get<number>('maxFiles', 3000));
  }

  /** Whether the last analysis covered only part of the workspace (more source files than `codeGraph.maxFiles`). */
  get partial(): boolean {
    return !!this.analysis?.partial;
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

  /** The next analysis looks for every file and reads it, whether it changed or not. */
  invalidate(): void {
    this.anew = true;
    this.filesChanged();
  }

  /**
   * Analyze the workspace: what changed since the last time is read. It comes with what language servers say at once,
   * so that it is shown once as it will stay; what they say later is told (`onDidRefine`). Of several asked for at the
   * same time the last one counts, and all get it.
   */
  analyze(onProgress?: (p: Progress) => void): Promise<Analysis> {
    this.reading = this.read(onProgress);
    return this.reading;
  }

  private async read(onProgress?: (p: Progress) => void): Promise<Analysis> {
    this.behind = false;
    const files = await this.sourcePaths();
    const { wanted: also, anew, given } = this;
    this.wanted = undefined;
    this.anew = false;
    this.given = files;
    const a = await this.workspace.analyze(
      {
        folders: [...this.folders.list],
        files: files === given ? undefined : [...files],
        includePaths: settings().get<string[]>('cpp.includePaths', []),
        maxFiles: this.maxFiles,
        paths: this.paths,
        also,
        anew,
        servers: this.servers.families,
      },
      { news: onProgress },
    );
    this.analysis = a;
    // what no longer fits, or is gone, is forgotten
    if (a.partial) this.setPaths(a.partial.paths);
    this.servers.notices(a);
    return a;
  }

  /** The analysis under way, or the last one, or else one now. */
  async analyzed(): Promise<Analysis> {
    await this.reading?.catch(() => undefined);
    return this.analysis ?? this.analyze();
  }

  /** The newest graph, for a view that holds the one with this number (or none). */
  graph(held: number | undefined): Promise<GraphSent> {
    return this.workspace.graph(held);
  }

  /** Whether a file's code was analyzed, not its path alone (a workspace over the limit). */
  async isRead(rel: string): Promise<boolean> {
    return !this.partial || this.workspace.isRead(rel);
  }

  exportTo(file: string): Promise<void> {
    return this.workspace.exportTo(file);
  }

  // ---------------------------------------------------------------- compiling and running

  /** Its programs, to be run: only in a workspace that is trusted. */
  async runs(): Promise<RunCalls> {
    await this.analyzed();
    return this.workspace.runs;
  }

  invalidateBuildInfo(): void {
    if (this.analysis) void this.workspace.buildChanged();
  }

  /** Compile-check the workspace (or only `units`) with the real toolchain. */
  async verify({ units, signal, onProgress }: { units?: string[]; signal?: AbortSignal; onProgress?: (p: Progress) => void } = {}): Promise<Checked> {
    this.verified = await this.workspace.check({ units, settings: checkSettings() }, { signal, news: onProgress });
    return this.verified;
  }

  /** The source files to check again after these were saved: themselves, and those that include them. */
  affectedBy(saved: string[]): Promise<string[]> {
    return this.workspace.affectedBy(saved);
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

  // ---------------------------------------------------------------- git

  /** What changed against a git version in every workspace folder that is in a git work tree. */
  async changes(base: string | undefined, mergeBase: boolean): Promise<ChangeSet> {
    await this.analyzed();
    return this.workspace.changes({ base, mergeBase });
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
}

const settings = () => vscode.workspace.getConfiguration('codeGraph');

/** The compilers and the interpreter to use, where they are not to be looked for. */
export function toolSettings(): ToolSettings {
  const c = settings();
  const command = (key: string) => c.get<string>(key, '') || undefined;
  return { cc: command('verify.cc'), cxx: command('verify.cxx'), python: command('verify.python') };
}

function checkSettings(): CheckSettings {
  const c = settings();
  return {
    tools: toolSettings(),
    asBuilt: c.get<boolean>('verify.useCompileCommands', true),
    extraFlags: c.get<string[]>('verify.extraFlags', []),
    timeoutMs: Math.max(5, c.get<number>('verify.timeoutSeconds', 60)) * 1000,
  };
}

/** Asks before services of a Docker Compose project that are up are started again. */
async function confirmRestart(services: string[]): Promise<boolean> {
  const go = vscode.l10n.t('Restart with tracing');
  const pick = await vscode.window.showWarningMessage(
    vscode.l10n.t(
      '{0} of this Compose project are running. A running program cannot be traced in place: CodeGraph recreates them with tracing, and starts them again as they were when the trace is done.',
      services.join(', '),
    ),
    { modal: true },
    go,
  );
  return pick === go;
}

/** The folders opened: in a workspace of several, each file's path begins with its folder's name. */
function foldersNow(): Folders {
  const open = vscode.workspace.workspaceFolders ?? [];
  return new Folders(open.map((f) => ({ abs: f.uri.fsPath, prefix: open.length > 1 ? `${f.name}/` : '' })));
}
