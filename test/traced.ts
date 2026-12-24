/** Programs written by a test, run and traced as Run & Trace does, and what there is to see in their traces. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AnalysisSession, sourceFiles, walk, type SourceFile } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace, type RunInput, type RunResult } from '../src/core/runtime/runner';
import type { RunTrace } from '../src/core/runtime/trace';
import { TracedSources } from '../src/core/runtime/tracedsources';
import { recordedRun, type ShownRun } from '../src/core/runtime/values';
import { unpack } from '../src/shared/pack';
import { tc } from './toolchain';

export const ROOT = path.resolve(__dirname, '..');
export const WASM = path.join(ROOT, 'dist', 'wasm');
export const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `cc-test-${name}-`));

/** Where all the tests' runs keep the runtime's own parts (`RunInput.cacheDir`): built once, not for each program. */
export const CACHE = path.join(os.tmpdir(), 'cc-test-cache');

/** What Run & Trace is asked for to run the first program there is, as it is run by default. */
export function askedOf(root: string, graph: CodeGraph, files: SourceFile[], includePaths: string[]): Omit<RunInput, 'workDir'> {
  const entry = findEntries(graph)[0];
  assert.ok(entry, `a program in ${files.map((f) => f.rel).join(', ')}`);
  return {
    root,
    graph,
    files,
    entry,
    args: [],
    toolchain: tc,
    includePaths,
    buildFlags: [],
    linkFlags: [],
    runtimeDir: path.join(ROOT, 'runtime'),
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
  };
}

/** The program `text`, in a folder of its own, analyzed and run. */
export async function traced(name: string, file: string, text: string, extra: Partial<RunInput> = {}): Promise<{ r: RunResult; g: CodeGraph }> {
  const dir = tmp(name);
  fs.writeFileSync(path.join(dir, file), text);
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  const r = await runAndTrace({ ...askedOf(dir, g, sourceFiles(files, g), session.includePaths), workDir: tmp(`${name}-run`), ...extra });
  assert.ok(r.ok, `${file} ran: ${r.notes.join('; ')}\n${r.output}`);
  return { r, g };
}

/** Copies of a workspace's files with probes in them, as a build would read them. */
export async function withProbes(graph: CodeGraph, files: SourceFile[]): Promise<TracedSources> {
  const sources = await TracedSources.open({ graph, files, parsers: () => loadParsers(WASM), workDir: tmp('probes') });
  await sources.addAll();
  await sources.close();
  return sources;
}

/** Whether a process goes on. One that has ended may stay in the system's table, when nobody asks how it ended (a zombie). */
export function lives(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'win32') return true;
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return /^[^Z]/.test(stdout.trim());
}

/** A trace as the view gets it (`RunCalls.trace`). */
export const traceIn = (bytes: ArrayBuffer): RunTrace => recordedRun(unpack<ShownRun>(bytes));

/** The calls of `add` in a run of `ADDS` (programs.ts): what it was given, and what it gave back. */
export function additions(tr: RunTrace): string[] {
  const add = tr.fns.findIndex((f) => /(^|[.:])add(@|$)/.test(f.id) || f.name === 'add');
  return tr.spans.fn.flatMap((fn, i) => (fn === add ? [`${tr.args[i].map((a) => a[2]).join(' + ')} = ${tr.rets[i]?.[1]}`] : []));
}

/** What a tracer writes of a program whose one function, in the first line of `main.py`, is called `calls` times. */
export const written = (name: string, calls: number, pid: number): string =>
  [
    { k: 'h', schema: 'code-graph-trace/1', lang: 'python', clock: 'ns', pid, mono: 0, wall: 1_000_000 },
    { k: 'f', id: 0, file: 'main.py', line: 1, name },
    { k: 't', id: 1, t: 0, name: 'main' },
    ...Array.from({ length: calls }, (_, i) => [
      ['c', i * 10 + 1, 1, 0],
      ['r', i * 10 + 5, 1, 0],
    ]).flat(),
    { k: 'end', t: calls * 10, exit: 0 },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');
