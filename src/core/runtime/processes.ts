/**
 * The processes of a run: a program writes a trace, and so do every process it `fork`s and every instrumented program
 * it starts, each into a file of its own beside the first (`trace.jsonl`, `trace.jsonl.1`, …). Here are which files
 * those are, what each process is called and how they are read together, the same for a run on this machine, in a
 * container, while it runs (live.ts) and at its end. One timeline from all of them: merge.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CodeGraph } from '../analysis/model';
import { calibrationOf, readTrace, textOf, type ParseTraceOptions, type RunTrace } from './trace';

/** The first line of a trace: what its process says of itself. */
export type TraceHeader = Record<string, unknown>;

/** How many processes of a run can write a trace, where their files are told apart by a number alone (`cgt_open_new` in
 *  runtime/c/cg_trace.c, `_open_new` in runtime/python/cg_tracer.py: keep them in step). */
export const MAX_TRACES = 1000;

/** The trace files of a folder in the order they were made (`a.jsonl`, `a.jsonl.1`, …); none when there is no such folder. */
export function traceFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => /^(.*\.jsonl)(?:\.(\d+))?$/.exec(name))
    .filter((m) => m !== null)
    .map(([name, base, n]) => ({ name, base, n: Number(n ?? 0) }))
    .sort((a, b) => (a.base === b.base ? a.n - b.n : a.base < b.base ? -1 : 1))
    .map(({ name }) => path.join(dir, name));
}

/** A trace's header, from the text of its first line; undefined when that is none (cut off, another file). */
export function headerIn(line: string): TraceHeader | undefined {
  if (!/^\{"k": ?"h"/.test(line)) return undefined;
  try {
    return JSON.parse(line) as TraceHeader;
  } catch {
    return undefined;
  }
}

/** The header of a trace file: read alone, a trace can be long. */
export function headerOf(file: string): TraceHeader | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    // (it holds the program's arguments: as long as a system lets them be, and then some)
    for (let size = 4096, most = 8 << 20; size <= most; size *= 8) {
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, 0);
      const end = buf.subarray(0, n).indexOf(10);
      if (end >= 0 || n < size) return headerIn(buf.toString('utf8', 0, end < 0 ? n : end));
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether a trace is whole: it has its last record, so the process has ended. */
export function hasEnded(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const from = Math.max(0, fs.fstatSync(fd).size - buf.length);
      return /^\{"k": ?"end".*\n$/m.test(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, from)));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true; // no such file
  }
}

/** What a process is called: its program and its number, under `label` (its container) where there is one. */
export const processName = (label: string | undefined, h: TraceHeader | undefined): string =>
  `${label === undefined ? '' : label + '/'}${textOf(h?.exe) || textOf(h?.lang, 'program')}#${textOf(h?.pid, '?')}`;

/**
 * What the processes of one container are called, or those of this machine (`label` undefined): the container's name for
 * its only one, `api/server#12` and `server#12` where there are several.
 */
export function processNames(label: string | undefined, headers: readonly (TraceHeader | undefined)[]): string[] {
  if (headers.length === 1 && label !== undefined) return [label];
  const seen = new Map<string, number>();
  return headers.map((h) => {
    const name = processName(label, h);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n > 1 ? `${name} (${n})` : name; // a process that became another program (exec) keeps its number
  });
}

/** A process that left a trace. */
export interface TracedProcess {
  file: string;
  header: TraceHeader | undefined;
}

export interface ProcessTrace extends TracedProcess {
  trace: RunTrace;
  /** It was started by another of the processes read with it. */
  started: boolean;
}

const at = (h: TraceHeader | undefined): number => (typeof h?.mono === 'number' ? h.mono : 0);

/** The processes that wrote these traces, in the order they started. */
export function findProcesses(files: readonly string[]): TracedProcess[] {
  return files.map((file) => ({ file, header: headerOf(file) })).sort((a, b) => at(a.header) - at(b.header));
}

/**
 * Reads the traces of processes that ran on one machine (or in one container), as `findProcesses` has them. `how` says
 * how the files and functions one names are found, and how its runner saw it end.
 */
export function* readProcesses(list: readonly TracedProcess[], g: CodeGraph, how: (p: TracedProcess) => ParseTraceOptions): Generator<void, ProcessTrace[]> {
  const parents = new Set(list.map((p) => p.header?.ppid).filter((x) => typeof x === 'number'));
  /** The processes read so far that others may come from: number → when it started, what a traced call costs in it. */
  const known = new Map<number, { from: number; cal?: number[] }[]>();
  const out: ProcessTrace[] = [];
  for (const p of list) {
    const { file, header } = p;
    const text = fs.readFileSync(file, 'utf8');
    // numbers are given again: the last process of that number before this one
    const parent = known.get(Number(header?.ppid))?.at(-1);
    if (typeof header?.pid === 'number' && parents.has(header.pid)) {
      const own = { from: at(header), cal: calibrationOf(text) ?? parent?.cal };
      (known.get(header.pid) ?? known.set(header.pid, []).get(header.pid)!).push(own);
    }
    out.push({ file, header, trace: yield* readTrace(text, g, { ...how(p), cal: parent?.cal }), started: parent !== undefined });
  }
  return out;
}
