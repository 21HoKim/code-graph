/**
 * The heat examples (examples/<language>/features/heat/): where a run's time went. Timing test: see scripts/test.mjs.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import type { RunTrace } from '../src/core/runtime/trace';
import { detectToolchain } from '../src/core/verify/toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const ex = (lang: string, feature: string) => path.join(ROOT, 'examples', lang, 'features', feature);

async function run(dir: string): Promise<{ tr: RunTrace }> {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  const entry = findEntries(g)[0];
  assert.ok(entry, `entry point in ${dir}`);
  const r = await runAndTrace({
    root: dir,
    graph: g,
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
    entry,
    args: [],
    toolchain: tc,
    includePaths: session.includePaths,
    buildFlags: [],
    linkFlags: [],
    runtimeDir: path.join(ROOT, 'runtime'),
    workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cc-example-')),
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
  });
  assert.ok(r.trace, r.notes.join('\n'));
  return { tr: r.trace! };
}

/**
 * The heat example: `checksum` computes for about half the run, `readInput` and the log writer wait, `normalize` is
 * called very often and stays cool, and the time from `main` goes to `checksum`.
 *
 * Shares of wall-clock time hold on a machine that is not busy with other work: this file is a `.timing` test, run
 * after the others and alone (scripts/test.mjs). What load remains (a shared CI runner) stretches every call by its
 * waits for a CPU, the tracer's cost inside it too, and slows the CPU itself down for a while; the runtimes record how
 * long what the tracer does took meanwhile, and the cost taken out is stretched by as much (trace.ts `paceOf`,
 * `busyStretch`). What is left is noise that grows with that stretch — a function called a million times is hit by a
 * share of the machine's other work — so the bound grows with the stretch measured in the same run: one run, checked
 * whatever the load.
 *
 * `coolUnder`: on a machine to itself, a share of the run between `normalize`'s own time (under 1%) and what it would
 * show with the tracer's cost left in every call (C/C++: about 5%, Python: about 2%).
 */
async function checkHeat(lang: string, names: { read: string; writer: string }, coolUnder: number): Promise<void> {
  const { buildHeat, hotPaths, ranking } = await import('../src/core/runtime/heat');
  const name = (tr: RunTrace, fn: number) => (tr.fns[fn]?.name ?? '').split(/::|\./).pop();
  const tr = (await run(ex(lang, 'heat'))).tr;
  const h = buildHeat(tr)!;
  const fn = (n: string) => {
    const f = h.fns.find((x) => name(tr, x.fn) === n);
    assert.ok(f, n);
    return f;
  };
  const share = (n: string) => fn(n).self / h.span;
  const cpuOf = (n: string) => fn(n).cpu / Math.max(1, fn(n).self);
  const waits = Math.max(cpuOf(names.read), cpuOf(names.writer));
  for (const w of [names.read, names.writer]) assert.ok(cpuOf(w) < 0.3, `${w} waits: CPU ${fn(w).cpu} of ${fn(w).self}`);
  assert.ok(cpuOf('checksum') > 0.3 && cpuOf('checksum') > 3 * waits, `checksum computes: CPU ${fn('checksum').cpu} of ${fn('checksum').self}`);
  assert.ok(share('checksum') > 0.2, `checksum: ${share('checksum')} of the run`);
  assert.equal(name(tr, ranking(h, 'cpu')[0].fn), 'checksum');
  // Python's path starts in the module's own code, then main
  const paths = hotPaths(h, 4).map((p) => p.map((s) => name(tr, s.fn)).join(' → '));
  assert.ok(paths.some((p) => p.includes('main → checksum')), paths.join(' | '));
  if (process.platform === 'linux') assert.ok(h.stretch !== undefined && h.stretch >= 1, `the waits for a CPU are measured on Linux: ${h.stretch}`);
  const stretch = h.stretch ?? 1;
  assert.ok(share('normalize') < coolUnder * stretch, `normalize stays cool: ${share('normalize')} of the run (calls stretched ×${stretch.toFixed(2)} by a busy machine)`);
}

describe('heat examples (every language)', () => {
  it('C', { skip: !tc.cc || process.platform !== 'linux' }, () => checkHeat('c', { read: 'read_input', writer: 'log_writer' }, 0.03));
  it('C++', { skip: !tc.cxx || process.platform !== 'linux' }, () => checkHeat('cpp', { read: 'readInput', writer: 'run' }, 0.03));
  it('Python', { skip: !tc.python }, () => checkHeat('python', { read: 'read_input', writer: 'log_writer' }, 0.02));
});
