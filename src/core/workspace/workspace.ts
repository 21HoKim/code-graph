/**
 * All that is worked out of a workspace's source files: what each holds, the graph linked from it, what language
 * servers said about its guesses, the problems its compilers find, how it is built, what changed in it. The extension
 * asks for it (api.ts), on a thread of its own (thread.ts); nothing here knows of the editor or of threads.
 *
 * A save reads one file and links them all; the graph is then given as what changed since the one given before
 * (shared/graphpatch.ts). A workspace opened again as it was left is not read at all (kept.ts).
 */
import * as fs from 'fs';
import type { With } from '../../shared/calls';
import { sendGraph, type GraphSent } from '../../shared/graphpatch';
import { ALL_FAMILIES, familyOf } from '../../shared/langs';
import { Packed } from '../../shared/pack';
import { AnalysisSession, sourceFiles, statAll, type FileEntry, type FileRef, type Part } from '../analysis/analyze';
import { readChanges } from '../analysis/changes';
import { graphJson } from '../analysis/graphfile';
import type { ChangeSet } from '../analysis/impact';
import { askInRounds, type LanguageOracle } from '../analysis/langserver';
import type { CodeGraph } from '../analysis/model';
import { pathsWith } from '../analysis/partial';
import { ParsePool } from '../analysis/pool';
import { giveWay, inSlices } from '../giveway';
import { stateOf } from '../files';
import { compileCommandsOf, readBuildTargets, type BuildInfo } from '../verify/buildinfo';
import { checkedText, CompileChecks, type Checked } from '../verify/checks';
import { databaseFiles, loadCompileCommands, type CompileCommand } from '../verify/compiledb';
import { detectToolchain, type Toolchain } from '../verify/toolchain';
import type { Analysis, CheckSettings, EditorCalls, Progress, Reading, ToolSettings, WorkspaceCalls } from './api';
import { Folders } from './folders';
import { Kept, versionOf, type Linked } from './kept';
import { Runs, type Code, type CodeCalls, type RunParts } from './runs';

export interface WorkspaceParts extends RunParts {
  /** The script of the threads that read files, shipped beside the extension's. */
  parseWorker: string;
  /** How many threads read files. */
  workers: number;
  /** A folder for what is kept for the next session (kept.ts); left out: nothing is. */
  storage?: string;
}

/** The wait before a language server is asked something the first time, the second …: it may still be indexing. */
const WAITS_MS = [0, 3000, 10000, 30000];
/** How long the first graph waits for what they say, when they never said anything. */
const FIRST_ROUND_MS = 2000;

/** The workspace as it was read last: its graph, by its number. */
interface Read extends Linked {
  seq: number;
  session: AnalysisSession;
  /** The files whose code was read, not their path alone. */
  files: readonly FileRef[];
}

export class Workspace implements WorkspaceCalls, CodeCalls {
  readonly runs: Runs;
  private readonly pool: ParsePool;
  private readonly kept: Kept;
  private folders = new Folders([]);
  /** Every source file there is, in the order they are read. */
  private listed: FileRef[] = [];
  private session?: AnalysisSession;
  /** The include folders the build files name. */
  private built: string[] = [];
  private read?: Read;
  private seq = 0;
  /** What was read when a graph was given out last: who asks for the next one holds that, most often. */
  private given?: Read;
  private closed = false;

  /** The newest reading asked for, until it is taken; the readings under way; and the asking of servers after one. */
  private next?: { ask: Reading; news?: (p: Progress) => void };
  private reading?: Promise<Analysis>;
  private asking?: AbortController;

  private readonly checks = new CompileChecks();
  /** What the last session found is there. */
  private checksRestored?: Promise<void>;
  /** What the last check gave, to all who had asked. */
  private checked?: Checked;
  private tools?: { for: string; found: Toolchain };
  private targets?: Promise<BuildInfo>;
  /** The commands that the build wrote down, and in which files, as they were then. */
  private written?: { in: string; commands: CompileCommand[] | undefined };

  /** `running`: told which program a run has just started, and when it has ended (`HostCalls.running`). */
  constructor(
    private readonly editor: EditorCalls,
    parts: WorkspaceParts,
    running?: (pid: number | undefined) => unknown,
  ) {
    this.pool = new ParsePool(parts.wasmDir, parts.parseWorker, parts.workers);
    this.kept = new Kept(parts.storage, versionOf(parts));
    this.runs = new Runs(this, editor, parts, running);
  }

  dispose(): void {
    this.asking?.abort();
    this.pool.dispose();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.asking?.abort();
    if (this.read) this.kept.keepGraph(this.read.session, this.read);
    await Promise.all([this.runs.close(), this.checks.close().then(() => this.kept.written())]);
  }

  // ---------------------------------------------------------------- reading

  analyze(ask: Reading, w: With<Progress> = {}): Promise<Analysis> {
    // what is said once must not be lost with a reading that is passed over
    const over = this.next?.ask;
    this.next = { ask: { ...ask, files: ask.files ?? over?.files, also: ask.also ?? over?.also, anew: ask.anew || over?.anew }, news: w.news };
    this.asking?.abort();
    this.reading ??= this.readings().finally(() => (this.reading = undefined));
    return this.reading;
  }

  private async readings(): Promise<Analysis> {
    let read: Promise<Analysis> | undefined;
    while (this.next) {
      const { ask, news } = this.next;
      this.next = undefined;
      read = this.readAll(ask, (done, total) => news?.({ done, total }));
      // (that one failed is no reason not to take the next)
      await read.catch(() => undefined);
    }
    return read!;
  }

  private async readAll(ask: Reading, progress: (done: number, total: number) => void): Promise<Analysis> {
    const t0 = Date.now();
    this.folders = new Folders(ask.folders);
    if (ask.files) this.listed = ask.files.map((rel) => ({ rel, abs: this.folders.abs(rel)! })).sort((a, b) => (a.rel < b.rel ? -1 : 1));
    const all = this.listed;
    const session = await this.sessionOf(this.folders.root);
    if (!ask.servers) session.answers.clear();
    session.includePaths = [...new Set([...this.built, ...ask.includePaths])];
    if (ask.anew) {
      session.invalidate();
      this.checks.forget();
      this.tools = undefined;
    }

    const limit = ask.maxFiles;
    const part: Part | undefined = all.length > limit ? { all, limit, paths: ask.also === undefined ? ask.paths : pathsWith(ask.paths, ask.also, all, limit) } : undefined;
    const entries = part ? undefined : await statAll(all);
    const before = this.read ? undefined : await this.asKept(session, entries, part);
    if (!before) this.took(session, linkedOf(session, part ? await session.analyzePartial(all, part.paths, limit, progress) : await session.analyze(entries!, progress)));
    this.kept.tidy(session);
    this.tell(Date.now() - t0, before);
    return (await this.refine(ask, session)) ?? this.analysis();
  }

  private async sessionOf(root: string): Promise<AnalysisSession> {
    if (this.session?.root !== root) {
      const session = new AnalysisSession(root, this.pool);
      this.built = session.includePaths;
      this.targets = undefined;
      await this.kept.restore(session);
      this.session = session;
    }
    return this.session;
  }

  /** The graph the last session ended with, where it is the graph of the workspace as it is now: nothing has to be read. */
  private async asKept(session: AnalysisSession, entries: readonly FileEntry[] | undefined, part: Part | undefined): Promise<Linked | undefined> {
    const kept = await this.kept.graph();
    if (!kept) return undefined;
    const read = new Set(kept.read);
    if (!session.resume(entries ?? (await statAll(this.listed.filter((f) => read.has(f.rel)))), part)) return undefined;
    const linked = kept.isOf(session);
    if (linked) {
      this.took(session, linked);
      void this.getReady(this.read!);
    }
    return linked;
  }

  /** A graph was linked, or found as it was kept: it is the newest from now on. */
  private took(session: AnalysisSession, linked: Linked): void {
    const read = new Set(linked.read);
    this.read = { ...linked, seq: ++this.seq, session, files: this.listed.filter((f) => read.has(f.rel)) };
  }

  /** What there is to say of the workspace as it was read last. */
  private analysis(): Analysis {
    const { seq, about, session } = this.last;
    return { seq, ...about, includePaths: session.includePaths, compileCommands: databaseFiles(session.root).length > 0 };
  }

  private tell(ms: number, asKept: Linked | undefined): void {
    const { about, files, graph } = this.last;
    if (about.partial) {
      const { total, limit, paths, analyzed, dependencies, dropped } = about.partial;
      this.log(
        `${total} source files, more than codeGraph.maxFiles (${limit}): analyzed ${analyzed} under ${paths.join(', ') || '(nothing yet)'} ` +
          `and ${dependencies} they include or import${dropped?.length ? `; left out: ${dropped.join(', ')}` : ''}`,
      );
    }
    const at = `[${new Date().toLocaleTimeString()}]`;
    if (asKept) {
      this.log(`${at} ${files.length} files as they were at the end of the last session: ${ms} ms`);
      return;
    }
    const { stats: s, warnings = [] } = graph.value;
    this.log(`${at} ${s.files} files, ${s.functions} functions, ${s.relations} relations, ${s.resolvedCalls}/${s.callSites} calls resolved: parse ${s.parseMs} ms cpu, link ${s.linkMs} ms, total ${ms} ms`);
    for (const w of warnings) this.log('  warn: ' + w);
  }

  /** What the next save needs is read back of what was kept, and a parser started, while there is nothing else to do. */
  private async getReady(read: Read): Promise<void> {
    this.pool.getReady();
    const wanted = () => !this.closed && this.read === read;
    await giveWay();
    for (const work of [read.graph.read(), read.session.getReady()]) if (wanted()) await inSlices<unknown>(work, wanted);
  }

  /**
   * Puts what was guessed to the language servers there are. The first graph waits for them a moment, so that it is
   * shown as it will stay; one that is what they said before but for what was saved since (`AnswerBook`) does not.
   */
  private refine({ servers = [] }: Reading, session: AnalysisSession): Promise<Analysis | undefined> {
    if (!servers.length || this.next) return Promise.resolve(undefined);
    const asked = this.last.questions.value.filter((q) => servers.includes(familyOf(q.lang)));
    if (!asked.length) return Promise.resolve(undefined);
    const { signal } = (this.asking = new AbortController());
    const oracle: LanguageOracle = {
      tokenTypes: (file, at) => this.editor.tokenTypes({ file, at }),
      definition: (file, at) => this.editor.definition({ file, at }),
    };
    return askInRounds(asked, oracle, session.answers, this.lines(), {
      signal,
      waitsMs: WAITS_MS,
      firstMs: this.given || session.answers.size ? 0 : FIRST_ROUND_MS,
      asked: () => this.kept.keepAnswers(session),
      relink: () => {
        this.took(session, linkedOf(session, session.link()));
        return this.analysis();
      },
      refined: (a) => void this.editor.refined(a),
      log: (line) => this.log(`language server: ${line}`),
    });
  }

  /** The lines of files, each read when it is first asked for. */
  private lines(): (file: string, line: number) => string | undefined {
    const files = new Map<string, readonly string[]>();
    return (file, line) => {
      let lines = files.get(file);
      if (!lines) files.set(file, (lines = textOf(this.folders.abs(file)).split(/\r?\n/)));
      return lines[line - 1];
    };
  }

  // ---------------------------------------------------------------- what was read

  private get last(): Read {
    if (!this.read) throw new Error('the workspace has not been read yet');
    return this.read;
  }

  async graph(held: number | undefined): Promise<GraphSent> {
    const now = this.last;
    const theirs = [now, this.given].find((r) => r && r.seq === held);
    this.given = now;
    // (a copy, to hand over)
    if (!theirs) return { seq: now.seq, bytes: new Uint8Array(now.graph.bytes).buffer };
    return sendGraph({ seq: now.seq, graph: now.graph.value }, { seq: theirs.seq, graph: theirs.graph.value });
  }

  async isRead(file: string): Promise<boolean> {
    return this.last.files.some((f) => f.rel === file);
  }

  code(): Code {
    const { session, files, graph } = this.last;
    return { root: session.root, graph: graph.value, files: sourceFiles(files, graph.value), includePaths: session.includePaths };
  }

  async exportTo(file: string): Promise<void> {
    const { graph, questions } = this.last;
    await fs.promises.writeFile(file, graphJson({ ...graph.value, questions: [...questions.value] }, 2));
  }

  /** In every folder that is in a git work tree; when none is, it fails with why the first is not. */
  async changes({ base = 'HEAD', mergeBase }: { base?: string; mergeBase: boolean }): Promise<ChangeSet> {
    const { session, graph } = this.last;
    const found: ChangeSet[] = [];
    let why: unknown;
    for (const { abs: root, prefix } of this.folders.list) {
      try {
        found.push(await readChanges({ root, prefix, session, pool: this.pool, graph: graph.value, base, mergeBase }));
      } catch (e) {
        why ??= e;
        this.log(`change impact: ${root}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!found.length) throw why;
    return { base, label: found.at(-1)!.label, files: found.flatMap((f) => f.files), changes: found.flatMap((f) => f.changes) };
  }

  // ---------------------------------------------------------------- compiling

  async check({ settings, again }: { settings: CheckSettings; again?: boolean }, w: With<Progress> = {}): Promise<Checked> {
    const { root, includePaths, files } = this.code();
    await (this.checksRestored ??= this.kept.restoreChecks(this.checks));
    if (again) this.tools = undefined;
    const checked = await this.checks.check({
      root,
      includePaths,
      files,
      toolchain: await this.toolchain(settings.tools),
      compileCommands: settings.asBuilt ? () => this.commands() : undefined,
      extraFlags: settings.extraFlags,
      timeoutMs: settings.timeoutMs,
      again,
      onProgress: (done, total) => w.news?.({ done, total }),
      signal: w.signal,
      relOf: (abs) => this.folders.rel(abs),
    });
    if (this.checked !== checked) this.tellChecked((this.checked = checked));
    return checked;
  }

  private tellChecked({ diagnostics, info }: Checked): void {
    const errors = diagnostics.filter((d) => d.severity === 'error').length;
    this.log(`verify: ${checkedText(info.checked)}: ${errors} errors, ${diagnostics.length - errors} warnings in ${info.ms} ms (${info.now} checked this time)`);
    for (const n of info.notes) this.log('  note: ' + n);
  }

  /** How the project's own build compiles its files: as it wrote it down, else as its makefile says (`-DNODE_A`, `-I…`). */
  private async commands(): Promise<CompileCommand[]> {
    return this.compileCommands() ?? compileCommandsOf((await this.build()).targets);
  }

  compileCommands(): CompileCommand[] | undefined {
    const { root } = this.last.session;
    const files = databaseFiles(root).map((file) => `${file} ${stateOf(file)}`).join('\n');
    if (this.written?.in !== files) this.written = { in: files, commands: loadCompileCommands(root) };
    return this.written.commands;
  }

  async toolchain(settings: ToolSettings): Promise<Toolchain> {
    const key = JSON.stringify(settings);
    if (this.tools?.for !== key) {
      const found = detectToolchain(settings);
      this.tools = { for: key, found };
      this.log(`toolchain: cc=${found.cc ?? '-'} (${found.ccKind ?? '?'}), c++=${found.cxx ?? '-'} (${found.cxxKind ?? '?'}), python=${found.python ?? '-'}`);
    }
    return this.tools.found;
  }

  build(): Promise<BuildInfo> {
    const { root } = this.last.session;
    this.targets ??= readBuildTargets(root, { compileCommands: this.compileCommands() }).then(
      (r) => {
        if (r.targets.length) this.log(`build: ${r.from}: ${r.targets.map((t) => t.name).join(', ')}`);
        if (r.error) this.log(`build: make -n: ${r.error}`);
        return r;
      },
      (e: unknown) => {
        this.log(`build: ${e instanceof Error ? e.message : String(e)}`);
        return { targets: [] };
      },
    );
    return this.targets;
  }

  async buildChanged(): Promise<void> {
    this.targets = undefined;
  }

  private log(line: string): void {
    void this.editor.log(line);
  }
}

function textOf(abs: string | undefined): string {
  try {
    return abs ? fs.readFileSync(abs, 'utf8') : '';
  } catch {
    return '';
  }
}

/** The graph the session linked just now. */
function linkedOf(session: AnalysisSession, { questions = [], ...graph }: CodeGraph): Linked {
  return {
    graph: Packed.of(graph),
    questions: Packed.of(questions),
    about: { partial: graph.partial, families: ALL_FAMILIES.filter((f) => graph.files.some((x) => familyOf(x.lang) === f)), guesses: questions.length },
    read: graph.files.filter((f) => f.partial !== 'skipped').map((f) => f.path),
    madeOf: session.madeOf(),
    edition: session.answers.edition,
  };
}
