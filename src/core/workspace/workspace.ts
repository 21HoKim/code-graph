/**
 * All that is worked out of a workspace's source files: what each holds, the graph linked from it, what language
 * servers said about its guesses, the problems its compilers find, how it is built, what changed in it. The extension
 * asks for it (api.ts), on a thread of its own (thread.ts); nothing here knows of the editor or of threads.
 *
 * A save reads one file and links them all; the graph is then given as what changed since the one given before
 * (shared/graphpatch.ts).
 */
import * as fs from 'fs';
import type { With } from '../../shared/calls';
import { sendGraph, type GraphSent, type NumberedGraph } from '../../shared/graphpatch';
import { ALL_FAMILIES, familyOf } from '../../shared/langs';
import { AnalysisSession, sourceFiles, statAll, type FileRef, type SourceFile } from '../analysis/analyze';
import { readChanges } from '../analysis/changes';
import { graphJson } from '../analysis/graphfile';
import type { ChangeSet } from '../analysis/impact';
import { askInRounds, type LanguageOracle, type Question } from '../analysis/langserver';
import type { CodeGraph } from '../analysis/model';
import { pathsWith } from '../analysis/partial';
import { ParsePool } from '../analysis/pool';
import { compileCommandsOf, readBuildTargets } from '../verify/buildinfo';
import { CompileChecks, unitsAffectedBy, type Checked } from '../verify/checks';
import { databaseFiles, loadCompileCommands } from '../verify/compiledb';
import { checkedText, detectToolchain, type Toolchain } from '../verify/verify';
import type { Analysis, Build, CheckSettings, EditorCalls, Progress, Reading, ToolSettings, WorkspaceCalls } from './api';
import { Folders } from './folders';
import { Store } from './store';

export interface WorkspaceParts {
  /** The parsers, shipped beside the extension's scripts. */
  wasmDir: string;
  parseWorker: string;
  /** How many threads read files. */
  workers: number;
  /** A folder for what is kept for the next session (store.ts); left out: nothing is. */
  storage?: string;
}

/** The wait before a language server is asked something the first time, the second …: it may still be indexing. */
const WAITS_MS = [0, 3000, 10000, 30000];
/** How long the first graph waits for what they say. */
const FIRST_ROUND_MS = 2000;
/** What they said, in the store. */
const ANSWERS = 'language-servers';

/** The workspace as it was read last. */
interface Read {
  session: AnalysisSession;
  /** The files whose code was read, not their path alone. */
  files: readonly FileRef[];
  now: NumberedGraph;
  /** What a language server could tell more exactly. */
  questions: readonly Question[];
}

export class Workspace implements WorkspaceCalls {
  private readonly pool: ParsePool;
  private readonly store: Store;
  private folders = new Folders([]);
  /** Every source file there is, in the order they are read. */
  private listed: FileRef[] = [];
  private session?: AnalysisSession;
  /** The include folders the build files name. */
  private built: string[] = [];
  private read?: Read;
  private seq = 0;
  /** The graph given out last: who asks for the next one holds it, most often. */
  private given?: NumberedGraph;

  /** The newest reading asked for, until it is taken; the readings under way; and the asking of servers after one. */
  private next?: { ask: Reading; news?: (p: Progress) => void };
  private reading?: Promise<Analysis>;
  private asking?: AbortController;

  private readonly checks = new CompileChecks();
  private tools?: { for: string; found: Toolchain };
  private targets?: Promise<Build>;

  constructor(
    private readonly editor: EditorCalls,
    parts: WorkspaceParts,
  ) {
    this.pool = new ParsePool(parts.wasmDir, parts.parseWorker, parts.workers);
    this.store = new Store(parts.storage);
  }

  dispose(): void {
    this.asking?.abort();
    this.pool.dispose();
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
    if (ask.anew) session.invalidate();

    let files: readonly FileRef[];
    let graph: CodeGraph;
    if (all.length > ask.maxFiles) {
      const paths = ask.also === undefined ? ask.paths : pathsWith(ask.paths, ask.also, all, ask.maxFiles);
      graph = await session.analyzePartial(all, paths, ask.maxFiles, progress);
      const byPath = new Set(graph.files.filter((f) => f.partial).map((f) => f.path));
      files = all.filter((f) => !byPath.has(f.rel));
      const { total, limit, paths: kept, analyzed, dependencies, dropped } = graph.partial!;
      this.log(
        `${total} source files, more than codeGraph.maxFiles (${limit}): analyzed ${analyzed} under ${kept.join(', ') || '(nothing yet)'} ` +
          `and ${dependencies} they include or import${dropped?.length ? `; left out: ${dropped.join(', ')}` : ''}`,
      );
    } else {
      const entries = await statAll(all);
      files = entries;
      graph = await session.analyze(entries, progress);
    }
    const analysis = this.took(session, files, graph);
    const s = graph.stats;
    this.log(
      `[${new Date().toLocaleTimeString()}] ${s.files} files, ${s.functions} functions, ${s.relations} relations, ${s.resolvedCalls}/${s.callSites} calls resolved: ` +
        `parse ${s.parseMs} ms cpu, link ${s.linkMs} ms, total ${Date.now() - t0} ms`,
    );
    for (const w of graph.warnings ?? []) this.log('  warn: ' + w);
    return (await this.refine(ask, session)) ?? analysis;
  }

  private async sessionOf(root: string): Promise<AnalysisSession> {
    if (this.session?.root !== root) {
      this.session = new AnalysisSession(root, this.pool);
      this.built = this.session.includePaths;
      this.targets = undefined;
      // what was said in an earlier session holds for the files that have not changed since (AnswerBook.read)
      this.session.answers.restore(await this.store.read(ANSWERS));
    }
    return this.session;
  }

  /** A graph was linked: it is the newest from now on. */
  private took(session: AnalysisSession, files: readonly FileRef[], linked: CodeGraph): Analysis {
    const { questions = [], ...graph } = linked;
    this.read = { session, files, questions, now: { seq: ++this.seq, graph } };
    return {
      seq: this.seq,
      partial: graph.partial,
      families: ALL_FAMILIES.filter((f) => graph.files.some((x) => familyOf(x.lang) === f)),
      guesses: questions.length,
      includePaths: session.includePaths,
      compileCommands: databaseFiles(session.root).length > 0,
    };
  }

  /**
   * Puts what was guessed to the language servers there are. The first graph waits for them a moment, so that it is
   * shown as it will stay; a later one does not, being what the one before was but for what was saved (`AnswerBook`).
   */
  private refine({ servers = [] }: Reading, session: AnalysisSession): Promise<Analysis | undefined> {
    const { files, questions } = this.read!;
    const asked = questions.filter((q) => servers.includes(familyOf(q.lang)));
    if (!asked.length || this.next) return Promise.resolve(undefined);
    const { signal } = (this.asking = new AbortController());
    const oracle: LanguageOracle = {
      tokenTypes: (file, at) => this.editor.tokenTypes({ file, at }),
      definition: (file, at) => this.editor.definition({ file, at }),
    };
    return askInRounds(asked, oracle, session.answers, this.lines(), {
      signal,
      waitsMs: WAITS_MS,
      firstMs: this.given ? 0 : FIRST_ROUND_MS,
      asked: () => void this.store.write(ANSWERS, session.answers),
      relink: () => this.took(session, files, session.link()),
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
    const { now } = this.last;
    const theirs = [now, this.given].find((g) => g && g.seq === held);
    this.given = now;
    return sendGraph(now, theirs);
  }

  async isRead(file: string): Promise<boolean> {
    return this.last.files.some((f) => f.rel === file);
  }

  async sources(): Promise<SourceFile[]> {
    return sourceFiles(this.last.files, this.last.now.graph);
  }

  async exportTo(file: string): Promise<void> {
    const { now, questions } = this.last;
    await fs.promises.writeFile(file, graphJson({ ...now.graph, questions: [...questions] }, 2));
  }

  /** In every folder that is in a git work tree; when none is, it fails with why the first is not. */
  async changes({ base = 'HEAD', mergeBase }: { base?: string; mergeBase: boolean }): Promise<ChangeSet> {
    const { session, now } = this.last;
    const found: ChangeSet[] = [];
    let why: unknown;
    for (const { abs: root, prefix } of this.folders.list) {
      try {
        found.push(await readChanges({ root, prefix, session, pool: this.pool, graph: now.graph, base, mergeBase }));
      } catch (e) {
        why ??= e;
        this.log(`change impact: ${root}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!found.length) throw why;
    return { base, label: found.at(-1)!.label, files: found.flatMap((f) => f.files), changes: found.flatMap((f) => f.changes) };
  }

  // ---------------------------------------------------------------- compiling

  async check({ units, settings }: { units?: string[]; settings: CheckSettings }, w: With<Progress> = {}): Promise<Checked> {
    const { session, files, now } = this.last;
    const { root, includePaths } = session;
    const checked = await this.checks.check(
      {
        root,
        includePaths,
        files: sourceFiles(files, now.graph),
        toolchain: await this.toolchain(settings.tools),
        compileCommands: settings.asBuilt ? await this.commands(root) : undefined,
        extraFlags: settings.extraFlags,
        timeoutMs: settings.timeoutMs,
        onProgress: (done, total) => w.news?.({ done, total }),
        signal: w.signal,
        relOf: (abs) => this.folders.rel(abs),
      },
      units && new Set(units),
    );
    const errors = checked.diagnostics.filter((d) => d.severity === 'error').length;
    this.log(
      `verify${units ? ` (${units.length} units)` : ''}: ${checkedText(checked.now.checked)}: ${errors} errors, ${checked.diagnostics.length - errors} warnings in ${checked.now.ms} ms`,
    );
    for (const n of checked.now.notes) this.log('  note: ' + n);
    return checked;
  }

  /** How the project's own build compiles its files: as it wrote it down, else as its makefile says (`-DNODE_A`, `-I…`). */
  private async commands(root: string) {
    const written = loadCompileCommands(root);
    if (written) return written;
    const { targets } = await this.build();
    return targets.length ? compileCommandsOf(targets) : undefined;
  }

  async affectedBy(saved: string[]): Promise<string[]> {
    return unitsAffectedBy(saved, this.last.now.graph);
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

  build(): Promise<Build> {
    const { root } = this.last.session;
    this.targets ??= readBuildTargets(root, { compileCommands: loadCompileCommands(root) }).then(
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
