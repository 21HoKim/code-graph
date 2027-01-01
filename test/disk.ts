/**
 * A workspace on disk for tests: files that are saved, added and removed, and what its graph has to be, whoever worked
 * it out: the one that reading all of them at once gives.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import type { Reading } from '../src/core/workspace/api';
import type { WorkspaceParts } from '../src/core/workspace/workspace';
import type { Lang } from '../src/shared/langs';
import type { Guessed } from './programs';

/** What the build made, with the parsers in it. */
export const DIST = path.resolve(__dirname, '..', 'dist');
const WASM = path.join(DIST, 'wasm');

/** Folders with files in them, which are saved, added and removed. */
export class Disk {
  readonly folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-workspace-'));

  /** Every save is later than the one before, however quickly they follow each other: 10 s, from `time` on (in seconds). */
  constructor(files: Record<string, string> = {}, private time = Date.now() / 1000) {
    for (const [rel, text] of Object.entries(files)) this.save(rel, text);
  }

  static of(program: readonly { rel: string; text: string }[]): Disk {
    return new Disk(Object.fromEntries(program.map((f) => [f.rel, f.text])));
  }

  save(rel: string, text: string): void {
    const file = path.join(this.folder, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    this.time += 10;
    fs.utimesSync(file, this.time, this.time);
    this.foldersOf(file);
  }

  /** Removes it where there is one. */
  removed(rel: string): void {
    if (fs.existsSync(path.join(this.folder, rel))) this.remove(rel);
  }

  /** The folders above a file that have just changed, because something came or went, did so when it did. */
  private foldersOf(file: string): void {
    for (let at = path.dirname(file); at.length >= this.folder.length; at = path.dirname(at))
      if (Math.abs(Date.now() - fs.statSync(at).mtimeMs) < 5000) fs.utimesSync(at, this.time, this.time);
  }

  text(rel: string): string {
    return fs.readFileSync(path.join(this.folder, rel), 'utf8');
  }

  add(rel: string, text: string): void {
    this.save(rel, this.text(rel) + text);
  }

  remove(rel: string): void {
    const file = path.join(this.folder, rel);
    fs.rmSync(file);
    this.time += 10;
    this.foldersOf(file);
  }

  get files(): string[] {
    return walk(this.folder).files.map((f) => f.rel);
  }

  /** A folder of its own, beside the one with its files (in it, what is there would be taken for files of the workspace). */
  private beside(kind: string): string {
    return `${this.folder}-${kind}`;
  }

  /** For what is kept from one session to the next. */
  get storage(): string {
    return path.join(this.beside('kept'), 'here');
  }

  /** What a workspace of these files works with: without threads of its own to read them with, and without keeping anything. */
  get parts(): WorkspaceParts {
    return {
      wasmDir: WASM,
      parseWorker: path.join(DIST, 'parseWorker.js'),
      workers: 0,
      runtimeDir: path.join(DIST, 'runtime'),
      scratch: this.beside('scratch'),
      cache: this.beside('cache'),
    };
  }

  /** One of the files in it (store.ts). */
  kept(name: string): string {
    return path.join(this.storage, `${name}.kept`);
  }

  /** What the extension says of it, to have it read. */
  reading(more: Partial<Reading> = {}): Reading {
    return { folders: [{ abs: this.folder, prefix: '' }], files: this.files, includePaths: [], maxFiles: 5000, paths: [], servers: [], ...more };
  }
}

/** A graph as JSON, but for what is another each time it is made. */
export function saysThe(g: CodeGraph): unknown {
  const { generatedAt: _, questions: _q, stats, ...rest } = g;
  return JSON.parse(JSON.stringify({ ...rest, stats: { ...stats, parseMs: 0, linkMs: 0 } }));
}

/** The graph that reading all the files at once gives. */
export async function atOnce(disk: Disk): Promise<unknown> {
  return saysThe(await new AnalysisSession(disk.folder, new ParsePool(WASM, undefined, 0)).analyze(walk(disk.folder).files));
}

/** A function no program here has, with a mistake that a compile check finds and without. */
export const ONE_MORE: Readonly<Record<Lang, { wrong: string; right: string }>> = {
  c: { wrong: 'int one_more(void) { return missing; }\n', right: 'int one_more(void) { return 1; }\n' },
  cpp: { wrong: 'int one_more() { return missing; }\n', right: 'int one_more() { return 1; }\n' },
  python: { wrong: 'def one_more(:\n    pass\n', right: 'def one_more():\n    pass\n' },
};

export const linesOf = ({ files }: Guessed) => Object.fromEntries(Object.entries(files).map(([rel, lines]) => [rel, lines.join('\n') + '\n']));
/** How sure the graph is of the call that could only be guessed, and what it calls. */
export function called(g: CodeGraph, { call }: Guessed): [string, string][] {
  const names = new Map(g.entities.map((e) => [e.id, e.qname]));
  return g.relations.filter((r) => r.kind === 'call' && r.sites?.some((s) => s.file === call.file && s.line === call.line)).map((r) => [names.get(r.to)!, r.conf]);
}
