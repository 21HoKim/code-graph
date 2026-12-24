/**
 * The workspace's C and C++ files with probes in them (instrument.ts), for a build to read instead: a folder of copies,
 * each where its file is in the workspace. A file is copied once a build needs it, with those it may include, and the copy
 * stays for the builds to come. Whether it still holds is told without parsing anything, by what it was made of:
 *   - the text of its file, and whether a C compiler reads it;
 *   - what the macros in the heads of its functions stand for, wherever the workspace defines them;
 *   - what the graph says of its functions, as far as that was asked.
 *
 * A function keeps its number while its copy stays. So a change to one file changes no other copy, and nothing that was
 * compiled of the others (buildcache.ts).
 *
 * In the folder:
 *   src/…          the copies
 *   sources.json   what they were made of; not there while copies are being changed, and without it none is believed
 * Node-only.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ofFamily, roleOf, type LangOf } from '../../shared/langs';
import { push } from '../../shared/table';
import type { SourceFile } from '../analysis/analyze';
import { attributeMacros } from '../analysis/extract/macros';
import type { CodeGraph, Entity } from '../analysis/model';
import { leave, put, readLeft, readText, remove, stateOf, stateSince } from '../files';
import { giveWay, inSlices } from '../giveway';
import { buildFolder, type BuildFolder } from './buildfolder';
import { FunctionTable } from './functiontable';
import { instrument } from './instrument';
import type { RunInput } from './runner';
import type { TraceFn } from './trace';

type Workspace = Pick<RunInput, 'files' | 'graph' | 'parsers' | 'buildDir' | 'workDir' | 'signal' | 'log'>;

/** What a file's text says to the others. */
interface Text {
  /** How the file was when it was read (`stateOf`); null when it may have changed meanwhile. */
  state: string | null;
  /** The text itself, in short: a file can be written anew and say the same. */
  digest: string;
  /** The macros it defines that can stand in the head of a function, with what they stand for. */
  macros: [name: string, body: string][];
  /** The files it names, each behind the sign that opens it: `"shapes/circle.h`, `<math.h`. */
  includes: string[];
}

/** A copy, and what was asked of the rest of the workspace for it, with the answers. */
interface Copy {
  /** How it was left. */
  state: string;
  lang: LangOf<'cc'>;
  cStyle: boolean;
  macros: [name: string, body: string | null][];
  methods: [line: number, col: number, is: boolean][];
  fns: [number: number, line: number, col: number, name: string][];
  skipped: [line: number, why: string][];
}

/** sources.json */
interface Noted {
  /** The script that made the copies: another one may make them otherwise. */
  by: string;
  files: [rel: string, text: Text, copy: Copy | null][];
}

interface Source {
  file: SourceFile & { lang: LangOf<'cc'> };
  text: Text;
  copy?: Copy;
}

/** Built by a C compiler: probes in C, without the runtime's C++ classes. */
const BUILT_AS_C: Readonly<Record<LangOf<'cc'>, boolean>> = { c: true, cpp: false };

/** The numbers of functions: one that nobody has any more is given again. */
class Numbers {
  private readonly taken = new Set<number>();
  /** All below it are taken. */
  private lowest = 0;

  keep(numbers: Iterable<number>): void {
    for (const n of numbers) this.taken.add(n);
  }

  take(count: number): number[] {
    return Array.from({ length: count }, () => {
      while (this.taken.has(this.lowest)) this.lowest++;
      this.taken.add(this.lowest);
      return this.lowest;
    });
  }
}

export class TracedSources {
  /** What is built of the copies is kept here too. */
  readonly folder: string;
  /** Where the copies are, each as its file is in the workspace. */
  readonly root: string;
  private readonly notes: string;
  private readonly sources = new Map<string, Source>();
  /** The files of this build, in the order their copies were there: those that were asked for, and what they may include. */
  private readonly wanted = new Map<string, number>();
  /** The workspace's files by their names alone, by their full paths, and by those of their copies (`alike`). */
  private readonly named = new Map<string, string[]>();
  private readonly byPath = new Map<string, string[]>();
  private readonly byCopy = new Map<string, string[]>();
  /** What the workspace defines a macro as; where it does so in several ways, all of them. */
  private readonly macros = new Map<string, string>();
  private readonly numbers = new Numbers();
  private readonly defs = new Map<string, Entity>();
  private readonly readByC: ReadonlySet<string>;
  /** Loaded with the first copy that is made: a build may need none. */
  private parsers?: ReturnType<Workspace['parsers']>;
  /** Copies are made one after the other: what a file includes is there when those asked for before it are. */
  private last: Promise<unknown> = Promise.resolve();
  /** sources.json no longer says how things are. */
  private changed = false;
  private closed = false;

  /** For one build, until it is closed. */
  static async open(o: Workspace): Promise<TracedSources> {
    const sources = new TracedSources(o, await buildFolder(o.buildDir, path.join(o.workDir, 'build')));
    try {
      await inSlices(sources.recall());
      return sources;
    } catch (e) {
      sources.taken.release();
      if (o.buildDir === undefined) throw e;
      // (somebody holds a file there, say, or has made something else of it)
      o.log?.(`build: what was built before is of no use: ${String(e)}`);
      return TracedSources.open({ ...o, buildDir: undefined });
    }
  }

  private constructor(
    private readonly o: Workspace,
    private readonly taken: BuildFolder,
  ) {
    this.folder = taken.path;
    this.root = path.join(this.folder, 'src');
    this.notes = path.join(this.folder, 'sources.json');
    // definitions by where they start: file, line and column, so that several on one line (`void a() {} void b() {}`,
    // overloads, macros expanding to several) each get their own
    for (const e of o.graph.entities) if (e.kind === 'function' && e.def) this.defs.set(place(e.def.file, e.def.line, e.def.col), e);
    this.readByC = filesReadByC(o.graph);
  }

  copyOf(rel: string): string {
    return path.join(this.root, ...rel.split('/'));
  }

  // ---------------------------------------------------------------- what the last build left

  /** Every copy that no longer holds goes: a compiler would find it. */
  private *recall(): Generator<void> {
    const noted = new Map(this.noted().map((known) => [known[0], known]));
    const bodies = new Map<string, Set<string>>();
    for (const file of ofFamily(this.o.files, 'cc')) {
      const [, before, copy] = noted.get(file.rel) ?? [];
      const text = this.textOf(file, before);
      if (!text) continue;
      this.sources.set(file.rel, { file, text, copy: (text.digest === before?.digest && copy) || undefined });
      push(this.named, nameIn(file.rel), file.rel);
      push(this.byPath, alike(path.resolve(file.abs)), file.rel);
      push(this.byCopy, alike(this.copyOf(file.rel)), file.rel);
      for (const [name, body] of text.macros) (bodies.get(name) ?? bodies.set(name, new Set()).get(name)!).add(body);
      yield;
    }
    for (const [name, all] of bodies) this.macros.set(name, [...all].sort().join('\n'));
    for (const [rel, , copy] of noted.values()) {
      if (!copy) continue;
      const source = this.sources.get(rel);
      if (source?.copy && this.holds(source.file, source.copy)) this.numbers.keep(source.copy.fns.map(([number]) => number));
      else {
        this.changing();
        fs.rmSync(this.copyOf(rel), { force: true });
        if (source) source.copy = undefined;
      }
      yield;
    }
  }

  private noted(): Noted['files'] {
    const last = readLeft<Noted>(this.notes);
    if (last?.by === thisScript()) return last.files;
    this.changing();
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
    return [];
  }

  private textOf({ abs }: SourceFile, before: Text | undefined): Text | undefined {
    if (before?.state && before.state === stateOf(abs)) return before;
    const began = Date.now();
    const text = readText(abs, 'latin1');
    if (text === undefined) return undefined;
    this.changed = true;
    const state = stateSince(abs, began) ?? null;
    const digest = digestOf(text);
    return digest === before?.digest ? { ...before, state } : { state, digest, macros: [...attributeMacros(text)], includes: includesIn(text) };
  }

  private holds(file: Source['file'], { state, lang, cStyle, macros, methods }: Copy): boolean {
    return (
      state === stateOf(this.copyOf(file.rel)) &&
      lang === file.lang &&
      cStyle === this.isReadByC(file) &&
      macros.every(([name, body]) => (this.macros.get(name) ?? null) === body) &&
      methods.every(([line, col, is]) => this.isMethod(file.rel, line, col) === is)
    );
  }

  /** From now on until they are saved, the notes are not what the next build is to go by, should this one not end. */
  private changing(): void {
    this.changed = true;
    remove(this.notes);
  }

  /** The next build may have them. */
  async close(): Promise<void> {
    this.closed = true;
    await this.last;
    if (this.changed) {
      const files = Array.from(this.sources, ([rel, { text, copy }]): Noted['files'][number] => [rel, text, copy ?? null]);
      leave(this.notes, { by: thisScript(), files } satisfies Noted);
    }
    this.taken.release();
  }

  // ---------------------------------------------------------------- what this build needs

  /** Over once there is a copy of each of these files and of all they may include, unless the run is cancelled. */
  add(rels: readonly string[]): Promise<void> {
    const made = this.last.then(() => this.copy([...rels]));
    // (whoever waits for these is told of a failure)
    this.last = made.catch(() => undefined);
    return made;
  }

  /** The same for every file. */
  addAll(): Promise<void> {
    return this.add([...this.sources.keys()]);
  }

  private async copy(rels: string[]): Promise<void> {
    while (rels.length && !this.closed && !this.o.signal?.aborted) {
      const rel = rels.pop()!;
      const source = this.sources.get(rel);
      if (!source || this.wanted.has(rel)) continue;
      if (!source.copy) {
        await giveWay();
        source.copy = await this.make(source.file);
      }
      this.wanted.set(rel, this.wanted.size);
      for (const include of source.text.includes) rels.push(...this.meant(rel, include));
    }
  }

  private async make(file: Source['file']): Promise<Copy | undefined> {
    const { rel, abs, lang } = file;
    const text = readText(abs, 'latin1');
    if (text === undefined) return undefined;
    const cStyle = this.isReadByC(file);
    const macros = new Map<string, string | null>();
    const methods: Copy['methods'] = [];
    this.parsers ??= this.o.parsers();
    const parser = await (await this.parsers).of(lang);
    const made = instrument(parser, { text, lang, cStyle, isHeader: isHeader(rel) }, {
      macro: (name) => {
        const body = this.macros.get(name);
        macros.set(name, body ?? null);
        return body;
      },
      isMethod: (line, col) => {
        const is = this.isMethod(rel, line, col);
        methods.push([line, col, is]);
        return is;
      },
      numbers: (count) => this.numbers.take(count),
    });
    this.changing();
    const copy = this.copyOf(rel);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    // (a compiler that is at work already may come across it)
    put(copy, made.text, 'latin1');
    return {
      state: stateOf(copy) ?? '',
      lang,
      cStyle,
      macros: [...macros],
      methods,
      fns: made.fns.map((f) => [f.number, f.line, f.col, f.name]),
      skipped: made.skipped.map((s) => [s.line, s.why]),
    };
  }

  /** Compilers read these for a unit. A copy among them that the last build left belongs to this one too: only a macro may name it. */
  found(read: readonly string[]): void {
    for (const rel of this.among(read)) if (!this.wanted.has(rel) && this.sources.get(rel)!.copy) this.wanted.set(rel, this.wanted.size);
  }

  /** How many files have a copy by now. */
  get ready(): number {
    return this.wanted.size;
  }

  /** The files of the workspace that compilers read, themselves or their copies. */
  private among(read: readonly string[]): string[] {
    return read.flatMap((file) => this.byCopy.get(alike(file)) ?? this.byPath.get(alike(file)) ?? []);
  }

  /**
   * Those that a compiler read where they are, as they had no copy yet when it began (`ready`): a macro names them, or a
   * file that is none of the workspace's.
   */
  missed(read: readonly string[], ready: number): string[] {
    return read.flatMap((file) => this.byPath.get(alike(file)) ?? []).filter((rel) => (this.wanted.get(rel) ?? ready) >= ready);
  }

  /** The files an include in `from` may mean: the one beside it when it is in quotes, else each whose path ends so. */
  private meant(from: string, include: string): readonly string[] {
    const written = path.posix.normalize(nameOf(include).replaceAll('\\', '/'));
    const beside = path.posix.join(path.posix.dirname(from), written);
    if (include.startsWith('"') && this.sources.has(beside)) return [beside];
    const end = alike(`/${written.replace(/^(?:\.\.\/)+/, '')}`);
    return (this.named.get(nameIn(written)) ?? []).filter((rel) => alike(`/${rel}`).endsWith(end));
  }

  /**
   * Where the workspace has files with the name of one of these, or of one that they ask for: as long as this is the same,
   * a compiler that read them finds no others.
   */
  namesakes(read: readonly string[]): string {
    const names = new Set(read.map(nameIn));
    for (const rel of this.among(read)) for (const include of this.sources.get(rel)!.text.includes) names.add(nameIn(nameOf(include)));
    return digestOf([...names].flatMap((name) => this.named.get(name) ?? []).sort().join('\n'));
  }

  private isReadByC({ rel, lang }: Source['file']): boolean {
    return BUILT_AS_C[lang] || (isHeader(rel) && this.readByC.has(rel));
  }

  private isMethod(file: string, line: number, col: number): boolean {
    const e = this.definition(file, line, col);
    return e?.sub === 'method' ? !!e.decl && !e.flags?.includes('static') : e?.sub === 'ctor' || e?.sub === 'dtor';
  }

  /** (a graph from an older version has no columns: the first definition on the line) */
  private definition(file: string, line: number, col: number): Entity | undefined {
    return this.defs.get(place(file, line, col)) ?? this.defs.get(place(file, line));
  }

  // ---------------------------------------------------------------- what came of it

  /** The functions of this build's files that have a probe. */
  functions(): FunctionTable {
    const fns: TraceFn[] = [];
    const numbers: number[] = [];
    for (const [rel, copy] of this.made()) {
      for (const [number, line, col, name] of copy.fns) {
        const e = this.definition(rel, line, col);
        fns.push({ id: e?.id ?? '', name: e?.qname ?? name, file: rel, line });
        numbers.push(number);
      }
    }
    return new FunctionTable(fns, numbers);
  }

  /** The functions that have none, and why. */
  skipped(): { file: string; line: number; why: string }[] {
    return this.made().flatMap(([file, copy]) => copy.skipped.map(([line, why]) => ({ file, line, why })));
  }

  /** For the log. */
  summary(): string {
    const copies = this.made();
    const [functions, skipped] = [copies.reduce((n, [, c]) => n + c.fns.length, 0), copies.reduce((n, [, c]) => n + c.skipped.length, 0)];
    return `${functions} functions of ${copies.filter(([, c]) => c.fns.length).length} files${skipped ? ` (${skipped} skipped)` : ''}`;
  }

  /** The copies of this build's files, each with its file's place in the workspace. */
  copies(): [rel: string, copy: string][] {
    return this.made().map(([rel]) => [rel, this.copyOf(rel)]);
  }

  private made(): [rel: string, copy: Copy][] {
    return [...this.sources].flatMap(([rel, { copy }]): [string, Copy][] => (copy && this.wanted.has(rel) ? [[rel, copy]] : []));
  }
}

/** Where a definition starts; without a column, its line. */
const place = (file: string, line: number, col?: number): string => (col === undefined ? `${file}:${line}` : `${file}:${line}:${col}`);

const isHeader = (rel: string): boolean => roleOf(rel) === 'header';

/** As file systems know a path that do not tell `Shape.h` from `shape.h`. */
const alike = (file: string): string => file.toLowerCase();

/** The last part of a path. */
const nameIn = (file: string): string => alike(file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1));

/** What an include names, without the sign that opens it. */
const nameOf = (include: string): string => include.slice(1);

const digestOf = (text: string): string => crypto.createHash('sha256').update(text, 'latin1').digest('base64url');

/** This script as it was built, or installed. */
const thisScript = (): string => `${__filename} ${stateOf(__filename)}`;

/** The files a text includes, or asks for (`__has_include`): each as it is written, behind the sign that opens it. */
function includesIn(text: string): string[] {
  const all = text.matchAll(/^[ \t]*#[ \t]*(?:include|include_next|import)[ \t]*(["<][^">\n]+)|\b__has_include(?:_next)?[ \t]*\([ \t]*(["<][^">\n]+)/gm);
  return [...new Set(Array.from(all, (m) => m[1] ?? m[2]))];
}

/** The files reachable through #include from any C translation unit: they must stay valid C. */
function filesReadByC(g: CodeGraph): Set<string> {
  const included = new Map<string, string[]>();
  for (const r of g.relations) if (r.kind === 'include' && r.from.startsWith('f:') && r.to.startsWith('f:')) push(included, r.from.slice(2), r.to.slice(2));
  const seen = new Set<string>();
  const stack = ofFamily(g.files, 'cc').filter((f) => BUILT_AS_C[f.lang] && roleOf(f.path) === 'source').map((f) => f.path);
  while (stack.length) {
    for (const file of included.get(stack.pop()!) ?? []) {
      if (seen.has(file)) continue;
      seen.add(file);
      stack.push(file);
    }
  }
  return seen;
}
