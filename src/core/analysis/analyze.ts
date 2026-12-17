/**
 * Node-side orchestration shared by the extension host and the CLI:
 * file discovery, compile_commands.json include paths, per-file caching.
 */
import * as fs from 'fs';
import * as path from 'path';
import { readComposeEnv } from '../docker/composeenv';
import { composeFilesOf, loadProjectConfig } from '../config';
import { languageOf } from './extract';
import { AnswerBook } from './langserver';
import { fileDependencies, link, type LinkOptions } from './link';
import type { CodeGraph, FileFacts, FileReading, PartialInfo } from './model';
import { dependenciesOf, planPartial } from './partial';
import type { ParsePool, Progress } from './pool';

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

/** What is known of a file that is not analyzed: its path, and its language by the extension. */
export function pathOnlyFacts(rel: string): FileFacts {
  return { path: rel, lang: languageOf(rel) ?? 'cpp', lines: 0, hash: '', entities: [], calls: [], includes: [], imports: [], usingNamespaces: [], parseMs: 0 };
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
      if (!e.isFile() || !languageOf(e.name)) continue;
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

/** Include directories (workspace-relative) from compile_commands.json, if present. */
export function includeDirsFromCompileCommands(root: string): string[] {
  const candidates = ['compile_commands.json', 'build/compile_commands.json', 'out/compile_commands.json'];
  try {
    for (const d of fs.readdirSync(root)) if (d.startsWith('cmake-build-')) candidates.push(`${d}/compile_commands.json`);
  } catch {
    /* ignore */
  }
  const dirs = new Set<string>();
  for (const c of candidates) {
    const p = path.join(root, c);
    if (!fs.existsSync(p)) continue;
    try {
      const db = JSON.parse(fs.readFileSync(p, 'utf8')) as { directory: string; command?: string; arguments?: string[] }[];
      for (const entry of db.slice(0, 5000)) {
        const args = entry.arguments ?? (entry.command ?? '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
        for (let i = 0; i < args.length; i++) {
          let a = args[i].replace(/^["']|["']$/g, '');
          let dir: string | undefined;
          if (a === '-I' || a === '-isystem' || a === '-iquote') dir = args[++i];
          else if (a.startsWith('-I')) dir = a.slice(2);
          else if (a.startsWith('-isystem')) dir = a.slice(8);
          if (!dir) continue;
          a = path.resolve(entry.directory ?? root, dir.replace(/^["']|["']$/g, ''));
          const rel = path.relative(root, a);
          if (!rel.startsWith('..') && !path.isAbsolute(rel)) dirs.add(toPosix(rel));
        }
      }
    } catch {
      /* malformed: ignore */
    }
  }
  // conventional layouts
  for (const d of ['include', 'inc', 'src']) if (fs.existsSync(path.join(root, d))) dirs.add(d);
  return [...dirs];
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  facts: FileFacts;
}

/** Keeps per-file facts between runs so that saving one file re-parses one file. */
export class AnalysisSession {
  private cache = new Map<string, CacheEntry>();
  /** Set while only part of the workspace is analyzed: the files known by their path, and how each was read. */
  private partial?: { pathOnly: FileFacts[]; files: Map<string, FileReading>; info: PartialInfo };
  includePaths: string[];
  /** What a language server said about the guesses of earlier links (core/analysis/langserver.ts); empty in the CLI. */
  readonly answers = new AnswerBook();

  constructor(
    public readonly root: string,
    private pool: ParsePool,
    includePaths?: string[],
  ) {
    this.includePaths = includePaths ?? includeDirsFromCompileCommands(root);
  }

  /** Analyze every file of `entries`. */
  async analyze(entries: FileEntry[], onProgress?: Progress): Promise<CodeGraph> {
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
    const pathOnly = new Map(others.map((f) => [f.rel, pathOnlyFacts(f.rel)]));
    const read = plan.files.flatMap((f) => this.cache.get(f.rel)?.facts ?? []);
    const opts = { root: path.basename(this.root), includePaths: this.includePaths };
    const wanted = new Set(dependenciesOf(fileDependencies([...read, ...pathOnly.values()], opts), analyzed, limit));
    await this.parse(await statAll(others.filter((f) => wanted.has(f.rel))), progress);
    const deps = new Set([...wanted].filter((rel) => this.cache.has(rel)));
    this.keepOnly(new Set([...analyzed, ...deps]));
    const files = new Map<string, FileReading>();
    for (const f of others) {
      files.set(f.rel, deps.has(f.rel) ? 'dependency' : 'skipped');
      if (deps.has(f.rel)) pathOnly.delete(f.rel);
    }
    this.partial = {
      pathOnly: [...pathOnly.values()],
      files,
      info: {
        total: all.length,
        limit,
        paths: plan.paths,
        analyzed: analyzed.size,
        dependencies: deps.size,
        ...(plan.dropped.length ? { dropped: plan.dropped } : {}),
      },
    };
    return this.link();
  }

  /** What was analyzed when only part of the workspace is (undefined: all of it). */
  get partialInfo(): PartialInfo | undefined {
    return this.partial?.info;
  }

  link(): CodeGraph {
    return link([...this.facts(), ...(this.partial?.pathOnly ?? [])], this.linkOptions());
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
  private async parse(entries: FileEntry[], onProgress?: Progress): Promise<number> {
    const todo = entries.filter((e) => !fresh(this.cache.get(e.rel), e));
    const parsed = await this.pool.parse(todo, onProgress);
    // a file read again may have changed: what a server said about it no longer holds
    for (const e of todo) this.answers.forget(e.rel);
    parsed.forEach((facts, i) => this.cache.set(todo[i].rel, { mtimeMs: todo[i].mtimeMs, size: todo[i].size, facts }));
    return todo.length;
  }

  /** Forget the facts of files not in `live`. */
  private keepOnly(live: ReadonlySet<string>): void {
    for (const k of [...this.cache.keys()]) if (!live.has(k)) this.cache.delete(k);
  }

  /** Facts of every file, as last analyzed. */
  facts(): FileFacts[] {
    return [...this.cache.values()].map((c) => c.facts);
  }

  /**
   * The workspace linked with some files as they are in another version (a git commit): `replace` maps a path to
   * its facts there, or to null when the file does not exist there. Paths only in `replace` are added.
   */
  linkWith(replace: ReadonlyMap<string, FileFacts | null>): CodeGraph {
    const facts = [...this.cache.entries()].filter(([rel]) => !replace.has(rel)).map(([, c]) => c.facts);
    for (const f of replace.values()) if (f) facts.push(f);
    for (const f of this.partial?.pathOnly ?? []) if (!replace.has(f.path)) facts.push(f);
    return link(facts, this.linkOptions());
  }

  invalidate(rel?: string): void {
    if (rel) this.cache.delete(rel);
    else this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

function fresh(c: CacheEntry | undefined, e: FileEntry): boolean {
  return !!c && c.mtimeMs === e.mtimeMs && c.size === e.size;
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
