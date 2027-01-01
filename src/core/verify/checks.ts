/**
 * The compile check: every source file checked by its language's own compiler or interpreter (checkers/), the problems
 * told by the paths of the graph; health.ts turns them into the red overlay. Node-only.
 *
 * What was found in a file holds as long as nothing it came of has changed: what the file is checked with, every file that
 * was read for it, the system's headers too, and every place where one that is missing was looked for. So a check does
 * what is due and no more, whoever changed the files, after a save as well as in the next session (workspace/kept.ts).
 * One change is not noticed: a file that is new and found before one that was read, where it is no header of the workspace.
 */
import * as crypto from 'crypto';
import * as path from 'path';
import { ALL_FAMILIES, FAMILIES, ofFamily, roleOf, type Family } from '../../shared/langs';
import { push } from '../../shared/table';
import type { SourceFile } from '../analysis/analyze';
import type { Diagnostic, VerifyInfo } from '../analysis/model';
import { digestOf } from '../digest';
import { ToolAnswers } from '../exec';
import { FileStates } from '../files';
import { inSlices } from '../giveway';
import { alike, namedByTools, relativeTo } from '../paths';
import { askMachineAnew } from './buildflags';
import { ccChecker } from './checkers/cc';
import type { Checker, Checking, FileOf, Found } from './checkers/checker';
import { pythonChecker } from './checkers/python';
import type { CompileCommand } from './compiledb';
import type { Toolchain } from './toolchain';

const CHECKERS: { readonly [F in Family]: Checker<F> } = { cc: ccChecker, py: pythonChecker };

export interface CheckInput {
  root: string;
  files: readonly SourceFile[];
  includePaths: readonly string[];
  toolchain: Toolchain;
  /** How the project's own build compiles its files: asked for when there are any that it may compile. */
  compileCommands?: () => Promise<readonly CompileCommand[] | undefined>;
  extraFlags?: readonly string[];
  timeoutMs?: number;
  /** Not only what is due: the tools are asked again which they are, and what has problems is checked again. */
  again?: boolean;
  /** How many of those that are due are checked: told only when there are any. */
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Absolute path → graph path (multi-root workspaces prefix the folder name). Default: relative to root. */
  relOf?: (abs: string) => string | undefined;
}

/** The problems of a workspace, and what was checked to find them. */
export interface Checked {
  /** The same as long as nothing else is found. */
  id: string;
  diagnostics: Diagnostic[];
  info: VerifyInfo;
}

/** What was found in some units, as the next session takes it back (`CompileChecks.restore`). */
export interface ChecksFound {
  /** Its name, and that of what was told before it, on whose files its numbers count; none: it is the first. */
  id: string;
  after?: string;
  /** Files they were checked with that no unit before them was, each as it was then. */
  files: SeenFile[];
  /** Of each unit its path, what it was checked with, with how many files, its problems, and what its checker remembers. */
  units: [unit: string, as: string, files: number, problems: Diagnostic[], own: unknown][];
  /** Which files these are, one unit's after the other's, by their numbers among the files of all that was found. */
  read: Uint32Array;
}

type SeenFile = [file: string, state: string];

/** What was found in a unit, and what it came of. */
interface Result {
  as: string;
  /** The files it was checked with, itself first, by their numbers in `CompileChecks.seen`. */
  read: Uint32Array;
  problems: Diagnostic[];
  own: unknown;
}

/** The state of a file that is not there, and that of one that may have changed while it was read: the next time it counts as another. */
const NONE = '';
const UNSURE = '?';

/** So many files are looked at before other work goes on. */
const SOME = 50;

export class CompileChecks {
  private readonly results = new Map<string, Result>();
  /** The files that units were checked with. One is there several times when units found it different. */
  private seen: SeenFile[] = [];
  private numbers = new Map<string, number>();
  /** So many of them are told (`onChecked`), the last ones with what has this name. */
  private told = 0;
  private last?: string;
  private answers = new ToolAnswers();
  /** The next check begins with nothing. */
  private anew = false;
  /** The newest check asked for, until it is taken; those under way; and how many wait for what they give. */
  private next?: CheckInput;
  private checking?: Promise<Checked>;
  private waiting = 0;
  /** Stops the one under way. */
  private stop = new AbortController();
  private closed = false;

  /** Told what each check has found, to be kept; undefined when nothing holds any more of what was told before. */
  onChecked?: (found: ChecksFound | undefined) => void;

  /** How many units something is known of. */
  get size(): number {
    return this.results.size;
  }

  /**
   * Checks what is due of `files`, and says what is known of all of them. The newest check asked for counts: while one is
   * under way, that begins no more files, the new one goes on from there, and all who asked get what it gives. Once all of
   * them want it stopped (`signal`) it is, and fails. What was found until then holds in any case.
   */
  async check(o: CheckInput): Promise<Checked> {
    const { signal } = o;
    signal?.throwIfAborted();
    if (this.closed) throw new Error('the session has ended');
    // (what is asked for once must not be lost with a check that is passed over)
    this.next = { ...o, again: o.again || this.next?.again };
    this.waiting++;
    const left = () => {
      if (!--this.waiting) this.stop.abort(signal?.reason);
    };
    signal?.addEventListener('abort', left);
    try {
      return await (this.checking ??= this.checks());
    } finally {
      signal?.removeEventListener('abort', left);
      if (!signal?.aborted) this.waiting--;
    }
  }

  private async checks(): Promise<Checked> {
    const t0 = performance.now();
    /** The units that were checked, those by a check that was passed over too. */
    const now = new Set<string>();
    let checked: Promise<Checked> | undefined;
    while (this.next) {
      const o = this.next;
      this.next = undefined;
      this.stop = new AbortController();
      checked = this.checkNow(o, this.stop.signal, t0, now);
      // (that one was stopped is no reason not to take the next)
      await checked.catch(() => undefined);
    }
    this.checking = undefined;
    return checked!;
  }

  /** Nothing that was found until now holds any more. */
  forget(): void {
    this.anew = true;
  }

  /** Stops the check there is. There is none after that. */
  async close(): Promise<void> {
    this.closed = true;
    this.next = undefined;
    this.stop.abort(new Error('the session has ended'));
    await this.checking?.catch(() => undefined);
  }

  private async checkNow(o: CheckInput, signal: AbortSignal, t0: number, checkedNow: Set<string>): Promise<Checked> {
    const { onProgress } = o;
    if (this.anew) this.clearAll();
    if (o.again) this.askAgain();
    this.answers.retry();
    const wanted = () => !this.next && !signal.aborted;

    const now = new FilesNow(o.files);
    const relOf = namedByTools(o.files, o.relOf ?? relativeTo(o.root));
    const same = await inSlices(this.compare(o.files, now));
    const notes = new Set<string>();
    const found: string[] = [];
    let total = 0;
    const planned = async <F extends Family>(family: F) => {
      const checker: Checker<F> = CHECKERS[family];
      const units = checker.units(ofFamily(o.files, family));
      if (!units.length) return [];
      const checking = await checker.begin(units, {
        ...o,
        signal,
        relOf,
        timeoutMs: o.timeoutMs ?? 60_000,
        answers: this.answers,
        wanted,
        note: (text) => void notes.add(text),
        found: (unit, what) => {
          this.know(unit, checking.as(unit, what.own) ?? '', what, now);
          found.push(unit.rel);
          checkedNow.add(unit.rel);
          onProgress?.(found.length, total);
        },
      });
      // (a tool that was stopped did not say what it is: nothing would seem to be as it was)
      signal.throwIfAborted();
      const due = await inSlices(this.due(units, checking, same, o.again));
      return [{ family, units, checking, check: () => checking.check(due), due: due.length }];
    };
    const plans = (await allOf(ALL_FAMILIES.map((f) => planned(f)))).flat();
    total = plans.reduce((n, p) => n + p.due, 0);
    if (total) onProgress?.(0, total);
    try {
      // one family after the other: each uses the whole machine
      for (const { due, check } of plans) if (due && wanted()) await check();
    } finally {
      this.tell(found);
    }
    signal.throwIfAborted();

    this.clearGone(o.files, now);
    const checked: VerifyInfo['checked'] = {};
    for (const { family, units, checking } of plans) {
      const known = units.flatMap((u) => this.results.get(u.rel) ?? []);
      if (known.length) checked[family] = known.length;
      for (const note of checking.notes(known.map((r) => r.own))) notes.add(note);
    }
    const diagnostics = once(o.files.flatMap((f) => this.results.get(f.rel)?.problems ?? []));
    const id = digestOf([diagnostics, checked, [...notes]]);
    return { id, diagnostics, info: { checked, now: checkedNow.size, notes: [...notes], ms: Math.round(performance.now() - t0) } };
  }

  // ---------------------------------------------------------------- what is due

  /** Which of the files seen before are now as they were. */
  private *compare(files: readonly SourceFile[], now: FilesNow): Generator<void, boolean[]> {
    for (let i = 0; i < files.length; i += SOME) {
      now.look(files.slice(i, i + SOME).map((f) => f.abs));
      yield;
    }
    const same: boolean[] = [];
    for (const [file, state] of this.seen) if (same.push(now.stateOf(file) === state) % SOME === 0) yield;
    return same;
  }

  /** The units of which nothing is known that holds; what was known of them is forgotten. */
  private *due<F extends Family>(units: readonly FileOf<F>[], checking: Checking<F>, same: readonly boolean[], again = false): Generator<void, FileOf<F>[]> {
    const due: FileOf<F>[] = [];
    for (const [i, unit] of units.entries()) {
      if (i % SOME === SOME - 1) yield;
      const known = this.results.get(unit.rel);
      const as = checking.as(unit, known?.own);
      if (known?.as === as && !(again && known?.problems.length) && known?.read.every((n) => same[n])) continue;
      this.results.delete(unit.rel);
      if (as !== undefined) due.push(unit);
    }
    return due;
  }

  /** What is known of files that are not checked now, as only a part of the workspace is read, holds; not that of files that are gone. */
  private clearGone(files: readonly SourceFile[], now: FilesNow): void {
    const here = new Set(files.map((f) => f.rel));
    for (const [unit, { read }] of this.results) if (!here.has(unit) && now.stateOf(this.seen[read[0]][0]) === NONE) this.results.delete(unit);
  }

  // ---------------------------------------------------------------- what is known

  private know(unit: SourceFile, as: string, { problems, began, read, missed = [], unsure, own }: Found<unknown>, now: FilesNow): void {
    const files = new Set<number>();
    for (const file of [unit.abs, ...read]) files.add(this.numberNow(file, now, began));
    for (const place of missed) files.add(this.number(place, NONE));
    if (unsure) files.add(this.number('', UNSURE));
    this.results.set(unit.rel, { as, read: Uint32Array.from(files), problems, own });
  }

  /** The number of a file as it was read since `began`. */
  private numberNow(file: string, now: FilesNow, began: number): number {
    let n = now.numbers.get(file);
    if (n === undefined) {
      const state = now.stateOf(file, began);
      n = this.number(file, state);
      if (state !== UNSURE) now.numbers.set(file, n);
    }
    return n;
  }

  private number(file: string, state: string): number {
    const key = `${state}\0${file}`;
    let n = this.numbers.get(key);
    if (n === undefined) this.numbers.set(key, (n = this.seen.push([file, state]) - 1));
    return n;
  }

  private clearAll(): void {
    this.anew = false;
    this.results.clear();
    this.renumber();
    this.askAgain();
    this.onChecked?.(undefined);
  }

  private askAgain(): void {
    this.answers = new ToolAnswers();
    askMachineAnew();
  }

  private tell(units: readonly string[]): void {
    if (this.onChecked && units.length) this.onChecked(this.found(units));
  }

  /** What is known of these units, with the files that are not told yet. */
  private found(units: Iterable<string>): ChecksFound {
    const { last: after, seen, told } = this;
    const id = (this.last = crypto.randomUUID());
    this.told = seen.length;
    const known = Array.from(units, (unit) => ({ unit, ...this.results.get(unit)! }));
    const read = new Uint32Array(known.reduce((n, r) => n + r.read.length, 0));
    let at = 0;
    for (const r of known) {
      read.set(r.read, at);
      at += r.read.length;
    }
    return { id, after, files: seen.slice(told), units: known.map((r) => [r.unit, r.as, r.read.length, r.problems, r.own]), read };
  }

  /** All that is known, as if one check had found it. */
  everything(): ChecksFound {
    this.renumber();
    return this.found(this.results.keys());
  }

  /** Lets go of the files that no unit was checked with any more. */
  private renumber(): void {
    const before = this.seen;
    this.seen = [];
    this.numbers = new Map();
    for (const result of this.results.values()) result.read = result.read.map((n) => this.number(...before[n]));
    this.told = 0;
    this.last = undefined;
  }

  /** Takes back what an earlier session found (`onChecked`), in the order it was told. */
  restore(found: Iterable<ChecksFound>): void {
    for (const { id, after, files, units, read } of found) {
      // (two sessions kept what they found in one place at the same time: that of the first counts)
      if (after !== this.last) continue;
      this.last = id;
      for (const [file, state] of files) this.number(file, state);
      let at = 0;
      for (const [unit, as, n, problems, own] of units) this.results.set(unit, { as, read: read.subarray(at, (at += n)), problems, own });
    }
    this.told = this.seen.length;
  }
}

/** How files are at the time of a check. */
class FilesNow {
  /** The numbers of those that units were checked with this time. */
  readonly numbers = new Map<string, number>();
  private readonly states = new FileStates();
  /** The workspace's headers by their names, and a word for each such list. */
  private readonly headers = new Map<string, string[]>();
  private readonly words = new Map<string, string>();

  constructor(files: readonly SourceFile[]) {
    for (const { abs } of files) if (roleOf(abs) === 'header') push(this.headers, alike(path.basename(abs)), abs);
  }

  look(files: Iterable<string>): void {
    this.states.look(files);
  }

  /**
   * How a file is, or was when it was read since `began`. A header is looked for by its name in one folder after the other,
   * so it also counts as another one when the workspace has others of its name than before: a new one may be found first.
   */
  stateOf(file: string, began?: number): string {
    const state = this.states.of(file, began);
    if (state === undefined) return began === undefined ? NONE : UNSURE;
    const name = alike(path.basename(file));
    const all = this.headers.get(name);
    if (!all || (all.length === 1 && all[0] === file)) return state;
    let word = this.words.get(name);
    if (!word) this.words.set(name, (word = digestOf(all, 8)));
    return `${state} ${word}`;
  }
}

/** What all of them give; the first failure is thrown when all are over, so that nothing goes on behind the next check's back. */
async function allOf<T>(all: readonly Promise<T>[]): Promise<T[]> {
  await Promise.allSettled(all);
  return Promise.all(all);
}

/** Each problem once: all units that include a header report what is wrong in it. */
function once(problems: readonly Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return problems.filter((d) => {
    const k = `${d.file}:${d.line}:${d.col ?? 0}:${d.severity}:${d.message}`;
    return !seen.has(k) && seen.add(k);
  });
}

/** What a check covered, in words: `12 C/C++ units, 3 Python files`. */
export function checkedText(checked: VerifyInfo['checked'], separator = ', '): string {
  const parts = ALL_FAMILIES.flatMap((f) => (checked[f] === undefined ? [] : [`${checked[f]} ${FAMILIES[f].name} ${FAMILIES[f].checks}`]));
  return parts.join(separator) || 'nothing checked';
}
