/**
 * Node-side orchestration shared by the extension host and the CLI:
 * file discovery, compile_commands.json include paths, per-file caching.
 */
import * as fs from 'fs';
import * as path from 'path';
import { readComposeEnv } from '../docker/composeenv';
import { composeFilesOf, loadProjectConfig } from '../config';
import { includeFlagsOf } from '../verify/buildflags';
import { compileDatabases } from '../verify/compiledb';
import { fileKind, languageOf, roleOf, type Lang } from '../../shared/langs';
import { pack, Packed } from '../../shared/pack';
import { blankFacts } from './extract';
import { AnswerBook } from './langserver';
import { fileDependencies, link, type LinkOptions } from './link';
import type { CodeGraph, FileFacts, FileReading, PartialInfo } from './model';
import { dependenciesOf, planPartial, type PartialPlan } from './partial';
import { inBatches, type Batch, type ParsePool, type Progress } from './pool';

export const DEFAULT_EXCLUDE_DIRS = [
  'node_modules', '.git', '.hg', '.svn', 'build', 'out', 'dist', '.venv', 'venv', 'env', '__pycache__',
  '.mypy_cache', '.pytest_cache', '.tox', 'third_party', 'external', 'vendor', '.cache', '.idea', '.vscode',
  'site-packages',
];

/** A source file of the workspace: where it is on disk, and its path in the graph. */
export interface FileRef {
  abs: string;
  rel: string;
}

export interface FileEntry extends FileRef {
  mtimeMs: number;
  size: number;
}

/** A file whose code can be checked and run, with the language it is read in. */
export interface SourceFile extends FileRef {
  lang: Lang;
}

/** The files of `refs` that hold code (no stubs), each in the language the analysis read it in (`.h`: C or C++). */
export function sourceFiles(refs: readonly FileRef[], g: CodeGraph | undefined): SourceFile[] {
  const read = new Map(g?.files.map((f) => [f.path, f.lang]));
  return refs.flatMap(({ abs, rel }) => {
    const lang = read.get(rel) ?? languageOf(rel);
    return lang && roleOf(rel) !== 'stub' ? [{ abs, rel, lang }] : [];
  });
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** Most source files a workspace listing goes to (a partial analysis lists every file and analyzes some). */
export const LIST_LIMIT = 500_000;

/** Recursively list supported source files under `root`. */
export function walk(root: string, opts: { excludeDirs?: string[]; maxFiles?: number } = {}): { files: FileEntry[]; truncated: boolean } {
  const exclude = new Set(opts.excludeDirs ?? DEFAULT_EXCLUDE_DIRS);
  const max = opts.maxFiles ?? 5000;
  const files: FileEntry[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    ents.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!exclude.has(e.name) && !e.name.startsWith('cmake-build-')) stack.push(abs);
        continue;
      }
      if (!e.isFile() || !fileKind(e.name)) continue;
      try {
        const st = fs.statSync(abs);
        files.push({ abs, rel: toPosix(path.relative(root, abs)), mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* vanished */
      }
      if (files.length >= max) return { files, truncated: true };
    }
  }
  return { files, truncated: false };
}

/** Include directories (workspace-relative) from every compile_commands.json, as the compile check reads them, and conventional layouts. */
export function includeDirsFromCompileCommands(root: string): string[] {
  const dirs = new Set<string>();
  // thousands of commands name the same few folders: each is worked out once
  const named = new Map<string, Set<string>>();
  for (const { args, directory } of [...compileDatabases(root)].flat()) {
    const from = directory || root;
    let known = named.get(from);
    if (!known) named.set(from, (known = new Set()));
    for (const dir of includeFlagsOf(args)) {
      if (known.has(dir)) continue;
      known.add(dir);
      const rel = path.relative(root, path.resolve(from, dir));
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) dirs.add(toPosix(rel));
    }
  }
  // conventional layouts
  for (const d of ['include', 'inc', 'src']) if (fs.existsSync(path.join(root, d))) dirs.add(d);
  return [...dirs];
}

/** A file as it was when it was read: it holds what it held while it has the time and size it had. */
export interface FileRead {
  rel: string;
  mtimeMs: number;
  size: number;
  /** Of its text (`FileFacts.hash`); '' for one that could not be read. */
  hash: string;
}

/** Files read together, and what they hold, in the same order, as bytes (`FileFacts[]`, shared/pack.ts). */
export interface FilesRead {
  files: readonly FileRead[];
  bytes: Uint8Array<ArrayBuffer>;
}

/** What is known of a file: number `at` of those it was read with. */
interface Known extends FileRead {
  facts: Packed<FileFacts[]>;
  at: number;
}

/** Part of a workspace to analyze: the paths, the most recent last, and how many files at most (core/analysis/partial.ts). */
export interface Part {
  all: readonly FileRef[];
  paths: readonly string[];
  limit: number;
}

/** Keeps per-file facts between runs so that saving one file re-parses one file. */
export class AnalysisSession {
  private known = new Map<string, Known>();
  /** Set while only part of the workspace is analyzed: the files known by their path, and how each was read. */
  private partial?: { pathOnly: FileFacts[]; files: Map<string, FileReading>; info: PartialInfo };
  includePaths: string[];
  /** What a language server said about the guesses of earlier links (core/analysis/langserver.ts); empty in the CLI. */
  readonly answers = new AnswerBook();
  /** Hears of the files as they are read, to give them back to the next session (`restore`). */
  onRead?: (read: FilesRead) => void;

  constructor(
    public readonly root: string,
    private pool: ParsePool,
    includePaths?: string[],
  ) {
    this.includePaths = includePaths ?? includeDirsFromCompileCommands(root);
  }

  /** Analyze every file of `entries`. */
  async analyze(entries: readonly FileEntry[], onProgress?: Progress): Promise<CodeGraph> {
    this.partial = undefined;
    this.keepOnly(new Set(entries.map((e) => e.rel)));
    await this.parse(entries, onProgress);
    return this.link();
  }

  /**
   * Analyze part of the workspace (see core/analysis/partial.ts): the files of `all` under `paths` (the most recent last), as
   * many paths as fit under `limit` files, and the files those include or import, up to `limit` more. The other
   * files are in the graph by their path only. `all` needs no modification times: only the files parsed are stat'ed.
   */
  async analyzePartial(all: readonly FileRef[], paths: readonly string[], limit: number, onProgress?: Progress): Promise<CodeGraph> {
    const plan = planPartial(all, paths, limit);
    const analyzed = new Set(plan.files.map((f) => f.rel));
    // one progress bar over both rounds of parsing
    let before = 0;
    const progress: Progress = (done, total) => onProgress?.(before + done, before + total);
    before = await this.parse(await statAll(plan.files), progress);
    // what the analyzed files include or import, resolved over the whole workspace (the other files by their path)
    const others = all.filter((f) => !analyzed.has(f.rel));
    const read = plan.files.flatMap((f) => this.factsOf(f.rel) ?? []);
    const opts = { root: path.basename(this.root), includePaths: this.includePaths };
    const wanted = new Set(dependenciesOf(fileDependencies([...read, ...others.map((f) => blankFacts(f.rel))], opts), analyzed, limit));
    await this.parse(await statAll(others.filter((f) => wanted.has(f.rel))), progress);
    const deps = new Set([...wanted].filter((rel) => this.known.has(rel)));
    this.keepOnly(new Set([...analyzed, ...deps]));
    this.partial = partOf({ all, paths, limit }, plan, deps);
    return this.link();
  }

  /** What was analyzed when only part of the workspace is (undefined: all of it). */
  get partialInfo(): PartialInfo | undefined {
    return this.partial?.info;
  }

  link(): CodeGraph {
    return this.linkWith(new Map());
  }

  private linkOptions(): LinkOptions {
    const p = this.partial;
    return {
      root: path.basename(this.root),
      includePaths: this.includePaths,
      composeEnv: readComposeEnv(this.root, composeFilesOf(loadProjectConfig(this.root).config)),
      ...(p ? { partial: { files: p.files, info: p.info } } : {}),
      ...(this.answers.size ? { answers: this.answers } : {}),
    };
  }

  /** Parse the entries whose cached facts are missing or older than the file; returns how many it parsed. */
  private async parse(entries: readonly FileEntry[], onProgress?: Progress): Promise<number> {
    const todo = entries.filter((e) => !fresh(this.known.get(e.rel), e));
    const { onRead } = this;
    const keep = ({ files, facts }: Batch<FileEntry>) => {
      // (the bytes first: once they are read they are let go of)
      const { bytes } = facts;
      onRead!({ files: files.map((f, i) => readAs(f, facts.value[i])), bytes });
    };
    const batches = await this.pool.read(todo, { onProgress, keep: onRead && keep });
    this.answers.read(batches.flatMap(({ facts }) => facts.value.map((now) => ({ now, before: this.factsOf(now.path) }))));
    for (const { files, facts } of batches) this.know(files.map((f, i) => readAs(f, facts.value[i])), facts);
    return todo.length;
  }

  private know(files: readonly FileRead[], facts: Packed<FileFacts[]>): void {
    files.forEach((f, at) => this.known.set(f.rel, { ...f, facts, at }));
  }

  /** Forget the facts of files not in `live`, and what a server said about them. */
  private keepOnly(live: ReadonlySet<string>): void {
    for (const k of this.known.keys()) if (!live.has(k)) this.known.delete(k);
    this.answers.keepOnly(live);
  }

  private factsOf(rel: string): FileFacts | undefined {
    const known = this.known.get(rel);
    return known && known.facts.value[known.at];
  }

  /** Facts of every file, as last analyzed. */
  facts(): FileFacts[] {
    return [...this.known.values()].map((k) => k.facts.value[k.at]);
  }

  /**
   * The workspace linked with some files as they are in another version (a git commit): `replace` maps a path to
   * its facts there, or to null when the file does not exist there. Paths only in `replace` are added.
   */
  linkWith(replace: ReadonlyMap<string, FileFacts | null>): CodeGraph {
    const facts = [...this.facts(), ...(this.partial?.pathOnly ?? [])].filter((f) => !replace.has(f.path));
    for (const f of replace.values()) if (f) facts.push(f);
    // by their paths, so that the graph is the same in whatever order the files were found, read or made
    return link(facts.sort((a, b) => (a.path < b.path ? -1 : 1)), this.linkOptions());
  }

  invalidate(rel?: string): void {
    if (rel) this.known.delete(rel);
    else this.known.clear();
  }

  get size(): number {
    return this.known.size;
  }

  // ---------------------------------------------------------------- from one session to the next

  /**
   * Take back what an earlier session read (`onRead`, the newest last) and what language servers said in it
   * (`AnswerBook.toJSON`): it holds for the files that have not changed since. Nothing is looked at before it is needed.
   */
  restore(read: Iterable<FilesRead>, answers: unknown): void {
    this.answers.restore(answers);
    for (const { files, bytes } of read) this.know(files, Packed.from(bytes));
    // one that could not be read may be now
    for (const [rel, { hash }] of this.known) if (!hash) this.known.delete(rel);
    this.answers.read([...this.known.values()].map(({ rel, hash }) => ({ now: { path: rel, hash } })));
  }

  /** What is known of the files, for `restore`. */
  *everythingRead(): Generator<FilesRead> {
    for (const files of inBatches([...this.known.values()])) yield { files, bytes: new Uint8Array(pack(files.map((k) => k.facts.value[k.at]))) };
  }

  /**
   * Have the files analyzed that `analyze`, or `analyzePartial` for a part, would analyze, of which these are all that
   * have to be read: when what they hold is known, there is nothing to do but to link them. Whether that is so.
   */
  resume(files: readonly FileEntry[], part?: Part): boolean {
    if (!files.every((e) => fresh(this.known.get(e.rel), e))) return false;
    const read = new Set(files.map((f) => f.rel));
    this.keepOnly(read);
    this.partial = undefined;
    if (part) {
      const plan = planPartial(part.all, part.paths, part.limit);
      const analyzed = new Set(plan.files.map((f) => f.rel));
      this.partial = partOf(part, plan, new Set([...read].filter((rel) => !analyzed.has(rel))));
    }
    return true;
  }

  /** What a session holds back of what it knows until it is needed (`restore`), a little at a time. */
  *getReady(): Generator<void> {
    for (const facts of new Set([...this.known.values()].map((k) => k.facts))) yield* facts.read();
  }

  /** All that its graph is made of but what language servers said, in words: where it is the same, the graph is too. */
  madeOf(): string {
    const { root, includePaths, composeEnv, partial } = this.linkOptions();
    const files = [...this.known.values()].map(({ rel, mtimeMs, size }) => [rel, mtimeMs, size] as const).sort(([a], [b]) => (a < b ? -1 : 1));
    return JSON.stringify([root, includePaths, [...(composeEnv ?? [])], files, partial && [partial.info, [...partial.files]]]);
  }
}

/** What the graph is told of the files besides those `plan` picks for a part, of which these are read too. */
function partOf({ all, limit }: Part, plan: PartialPlan<FileRef>, deps: ReadonlySet<string>) {
  const analyzed = new Set(plan.files);
  const others = all.filter((f) => !analyzed.has(f));
  return {
    pathOnly: others.filter((f) => !deps.has(f.rel)).map((f) => blankFacts(f.rel)),
    files: new Map(others.map((f): [string, FileReading] => [f.rel, deps.has(f.rel) ? 'dependency' : 'skipped'])),
    info: {
      total: all.length,
      limit,
      paths: plan.paths,
      analyzed: analyzed.size,
      dependencies: deps.size,
      ...(plan.dropped.length ? { dropped: plan.dropped } : {}),
    },
  };
}

const readAs = ({ rel, mtimeMs, size }: FileEntry, { hash }: FileFacts): FileRead => ({ rel, mtimeMs, size, hash });

function fresh(known: FileRead | undefined, e: FileEntry): boolean {
  return !!known && known.mtimeMs === e.mtimeMs && known.size === e.size;
}

/** The files with their modification time and size; files that vanished are left out. */
export async function statAll(files: readonly FileRef[]): Promise<FileEntry[]> {
  const out = await Promise.all(
    files.map(async (f) => {
      try {
        const st = await fs.promises.stat(f.abs);
        return { abs: f.abs, rel: f.rel, mtimeMs: st.mtimeMs, size: st.size };
      } catch {
        return undefined;
      }
    }),
  );
  return out.filter((e): e is FileEntry => !!e);
}
