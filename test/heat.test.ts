import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import { HEAT_LEVELS, buildHeat, heatLevel, hotPaths, ranking, waitOf } from '../src/core/runtime/heat';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace, type RunInput } from '../src/core/runtime/runner';
import { parseTrace, type RunTrace } from '../src/core/runtime/trace';
import { mergeTraces, processTrace } from '../src/core/runtime/merge';
import { detectToolchain } from '../src/core/verify/toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const native = !!(tc.cc && tc.cxx);
const py = !!tc.python;
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `cc-heat-${name}-`));
const EMPTY: CodeGraph = { root: '/w', files: [], entities: [], relations: [], stats: { files: 0, functions: 0, callSites: 0, resolvedCalls: 0 } } as unknown as CodeGraph;

/** A Python-shaped trace: `main` calls `leaf` 1000 times; times in ns, as a runtime would write them. */
function sample(prof: Record<string, unknown> | null, end = 140_000): string {
  const lines: unknown[] = [
    { k: 'h', schema: 'code-graph-trace/1', lang: 'python', root: '/w', clock: 'ns', pid: 7 },
    { k: 'f', id: 0, file: 'app.py', line: 1, name: 'main', q: 'main' },
    { k: 'f', id: 1, file: 'app.py', line: 5, name: 'leaf', q: 'leaf' },
    { k: 't', id: 1, name: 'MainThread', t: 0 },
    ['c', 0, 1, 0, null],
    ['c', 1000, 1, 1, null],
    ['r', 1100, 1, 1, null],
    ['r', end, 1, 0, null],
  ];
  if (prof) lines.push({ k: 'prof', ...prof });
  lines.push({ k: 'agg', calls: [[0, 1], [1, 1000]], edges: [[-1, 0, 1, 1], [0, 1, 1, 1000]] }, { k: 'end', t: end });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

// raw, as measured: leaf's 1000 calls 100 µs in all (50 ns each of them tracing), main's own 40 µs (30 µs of it the
// tracing around the calls it made), CPU measured per call
const PROF = {
  fns: [
    [0, 1, 40_000, 140_000, 1, 1000, 140_000, 1000, 30_000, 1, 140_000],
    [1, 1000, 100_000, 100_000, 1000, 0, 300, 0, 90_000, 1000, 80],
  ],
  edges: [
    [-1, 0, 1, 140_000, 1000, 1],
    [0, 1, 1000, 100_000, 0, 1000],
  ],
  threads: [[1, 120_000, 5000]],
  cpu: true,
  every: 0,
  cal: [60, 100, 50, 80],
};

describe('heat: the profile a runtime writes', () => {
  it('takes what tracing cost out of every call: written calls their own cost, inner calls the run’s mix', () => {
    const tr = parseTrace(sample(PROF), EMPTY);
    const p = tr.prof!;
    assert.ok(p, 'profile read');
    const row = (name: string) => p.fns.find((r) => tr.fns[r[0]].name === name)!;
    // leaf: every call written (50 ns inside each): 100 µs − 1000 × 50 ns
    assert.deepEqual(row('leaf').slice(1), [1000, 50_000, 50_000, 250, 40_000]);
    // main: 50 ns for its own call, 30 ns around each call it made (80 − 50); its total also loses its calls' 80 ns
    assert.deepEqual(row('main').slice(1), [1, 9950, 59_950, 59_950, 0]);
    // what a call costs its caller adds up: main's total is its self plus leaf's total
    assert.equal(row('main')[3], row('main')[2] + row('leaf')[3]);
    assert.deepEqual(p.edges.map((e) => [e[0], e[1], e[2], e[3]]), [
      [-1, 0, 1, 59_950],
      [0, 1, 1000, 50_000],
    ]);
    assert.deepEqual(p.cal, [60, 100]);
    assert.equal(p.cpu, true);
    // what tracing cost the thread: its callbacks' own time, and the calibrated cost of its 1001 calls
    assert.deepEqual(p.threads, [[1, 120_000, 5000 + 1001 * 80]]);
  });

  it('a call shorter than the calibration says the machine was slower then: the calibration shrinks', () => {
    const slow = { ...PROF, fns: [PROF.fns[0], [1, 1000, 100_000, 100_000, 1000, 0, 300, 0, 90_000, 1000, 30]] };
    const p = parseTrace(sample(slow), EMPTY).prof!;
    // 30 ns observed against 60 ns calibrated: half of every calibrated cost, written calls included
    assert.deepEqual(p.cal, [30, 50]);
    assert.equal(p.fns.find((r) => r[0] === 1)![2], 100_000 - 1000 * 25);
  });

  it('what tracing costs a call took longer in the run than when it was calibrated: the time of the events that were only counted tells by how much', () => {
    // one takes 40 ns when calibrated, `each` in the run, whose thread waited for a CPU for `waited` of the time it had one
    const leaf = (each: number, waited = 0, events = 20_000) => {
      const threads = [[1, 120_000, 5000, 100_000, 100_000 * waited, events, events * each]];
      const { fns, cal, pace } = parseTrace(sample({ ...PROF, cal: [...PROF.cal, 40], threads }), EMPTY).prof!;
      const [, , self, , , cpu] = fns.find((r) => r[0] === 1)!;
      return { self, cpu, cal, pace };
    };
    assert.deepEqual(leaf(40), { self: 50_000, cpu: 40_000, cal: [60, 100], pace: 1 }, 'at the same speed');
    assert.deepEqual(leaf(60), { self: 25_000, cpu: 15_000, cal: [90, 150], pace: 1.5 }, 'a slower processor: more is taken out of both');
    assert.deepEqual(leaf(30), { self: 62_500, cpu: 52_500, cal: [45, 75], pace: 0.75 }, 'a faster one: less');
    assert.deepEqual(leaf(40, 0.5), { self: 25_000, cpu: 25_000, cal: [90, 150], pace: 1 }, 'waits for a CPU: more, but not of the CPU time (which is never more than all of it)');
    assert.deepEqual(leaf(60, 0, 100), { self: 50_000, cpu: 40_000, cal: [60, 100], pace: undefined }, 'too few events to tell');
  });

  it('heat: shares of the run, fixed levels, CPU and waiting, the path the time takes', () => {
    const h = buildHeat(parseTrace(sample(PROF), EMPTY))!;
    assert.equal(h.exact, true);
    assert.equal(h.wall, 140_000);
    assert.equal(h.span, 140_000 - 5000 - 1001 * 80, 'shares are of the run without the tracer');
    const [leaf, main] = h.fns;
    assert.equal(leaf.self, 50_000);
    assert.equal(waitOf(leaf), 10_000);
    assert.equal(waitOf(main), 9950);
    assert.deepEqual(ranking(h, 'total').map((r) => r.self), [9950, 50_000], 'main first by total time');
    assert.deepEqual(hotPaths(h).map((p) => p.map((s) => s.fn)), [[0, 1]], 'from the start into main, then into leaf');
    assert.deepEqual([0.0099, 0.01, 0.03, 0.1, 0.25, 0.5, 3.9].map(heatLevel), [0, 1, 2, 3, 4, 5, 5]);
    assert.equal(HEAT_LEVELS.length, 5);
  });

  it('a trace without a profile is timed from its recorded calls, and says so', () => {
    const h = buildHeat(parseTrace(sample(null), EMPTY))!;
    assert.equal(h.exact, false);
    assert.equal(h.span, h.wall);
    assert.equal(h.cpu, false);
    const main = h.fns.find((r) => r.fn === 0)!;
    assert.deepEqual([main.self, main.total, h.byFn.get(1)!.calls], [139_900, 140_000, 1000]);
  });

  it('travels with traces of several processes and is cut out again per process', () => {
    const a = parseTrace(sample(PROF), EMPTY);
    const b = parseTrace(sample({ ...PROF, cpu: false }), EMPTY);
    const both = mergeTraces(
      [
        { name: 'one', trace: a },
        { name: 'two', trace: b },
      ],
      EMPTY,
      { command: 'compose' },
    );
    assert.equal(both.prof!.fns.length, 4);
    const h = buildHeat(both)!;
    const leaf = h.fns.find((r) => both.fns[r.fn].name === 'leaf')!;
    assert.equal(leaf.calls, 2000);
    assert.equal(leaf.cpu, -1, 'CPU time unknown in one process: unknown in all');
    const two = processTrace(both, 'two', EMPTY)!;
    assert.equal(two.prof!.fns.length, 2);
    assert.equal(two.prof!.cpu, false);
    assert.ok(two.prof!.fns.every((r) => r.length === 6));
  });
});

async function run(dir: string, extra: Partial<RunInput> = {}): Promise<RunTrace> {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  const r = await runAndTrace({
    root: dir,
    graph: g,
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
    entry: findEntries(g)[0],
    args: [],
    toolchain: tc,
    includePaths: session.includePaths,
    buildFlags: [],
    linkFlags: [],
    runtimeDir: path.join(ROOT, 'runtime'),
    workDir: tmp('run'),
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
    ...extra,
  });
  assert.ok(r.trace, r.notes.join('\n'));
  return r.trace!;
}

const fnHeat = (tr: RunTrace, name: string) => {
  const h = buildHeat(tr)!;
  const fn = tr.fns.findIndex((f) => f.name === name);
  return { h, f: h.byFn.get(fn)! };
};

/**
 * The CPU time recorded for a function that computes is the one it measured of itself (ns, all it prints): its time from
 * start to end would depend on what else the machine does.
 */
const computed = (cpu: number, output: string): void => {
  const used = Number(output);
  assert.ok(used > 0 && cpu > used * 0.6 && cpu < used * 1.6, `it used ${used} ns of a CPU, recorded ${cpu}`);
};

/** The runtime's clock tells moments less than a microsecond apart: many calls are shorter than that. */
const fineClock = (tr: RunTrace): void => {
  const times = [...tr.spans.t];
  assert.ok(times.some((t) => t % 1000 !== 0), `not all in whole microseconds: ${times.slice(0, 10).join(', ')} ns`);
};

describe('heat: measured by the runtimes', () => {
  it('C: computing and waiting are told apart, and the tracing cost is calibrated', { skip: !native || process.platform !== 'linux' }, async () => {
    const dir = tmp('c');
    fs.writeFileSync(
      path.join(dir, 'main.c'),
      [
        '#include <stdio.h>',
        '#include <time.h>',
        '#include <unistd.h>',
        'static volatile unsigned long sink;',
        'static void busy(void) {',
        '  struct timespec a, b;',
        '  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &a);',
        '  for (unsigned long i = 0; i < 300000000UL; i++) sink += i;',
        '  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &b);',
        '  printf("%lld", (b.tv_sec - a.tv_sec) * 1000000000LL + b.tv_nsec - a.tv_nsec);',
        '}',
        'static void nap(void) { usleep(300 * 1000); }',
        'int main(void) { busy(); nap(); return 0; }',
      ].join('\n'),
    );
    const tr = await run(dir);
    assert.ok(tr.prof?.cal && tr.prof.cal[1] > 0, 'calibrated');
    const busy = fnHeat(tr, 'busy').f;
    const nap = fnHeat(tr, 'nap').f;
    computed(busy.cpu, tr.output);
    assert.ok(nap.self > 250e6 && nap.cpu < nap.self * 0.3, `nap waits: ${nap.cpu} of ${nap.self}`);
  });

  it('C: the CPU time of a thread counts to its end, however short it is', { skip: !native || process.platform !== 'linux' }, async () => {
    const dir = tmp('c-threads');
    fs.writeFileSync(
      path.join(dir, 'main.c'),
      [
        '#include <pthread.h>',
        '#include <stdio.h>',
        '#include <time.h>',
        'static volatile unsigned long sink;',
        'static void busy(void) { for (unsigned long i = 0; i < 1000000UL; i++) sink += i; }',
        'static void *work(void *arg) {',
        '  struct timespec used;',
        '  busy();',
        '  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &used);',
        '  *(long *)arg = used.tv_nsec;',
        '  return 0;',
        '}',
        'int main(void) {',
        '  for (int i = 0; i < 8; i++) {',
        '    pthread_t th;',
        '    long ns = 0;',
        '    pthread_create(&th, 0, work, &ns);',
        '    pthread_join(th, 0);',
        '    printf("%ld ", ns);',
        '  }',
        '  return 0;',
        '}',
      ].join('\n'),
    );
    const tr = await run(dir);
    const used = tr.output.trim().split(' ').map(Number);
    const seen = tr.prof!.threads.filter(([th]) => th !== 1).map(([, cpu]) => cpu);
    assert.equal(seen.length, 8);
    used.forEach((ns, i) => assert.ok(seen[i] > ns * 0.5, `thread ${i + 2} used ${ns} ns, recorded ${seen[i]}`));
  });

  it('C: a run stopped in the middle still counts the calls it was in', { skip: !native }, async () => {
    const dir = tmp('c-stop');
    fs.writeFileSync(
      path.join(dir, 'main.c'),
      [
        '#include <unistd.h>',
        'static void turn(void) { usleep(20 * 1000); }',
        'static void serve(void) { for (;;) turn(); }',
        'int main(void) { serve(); return 0; }',
      ].join('\n'),
    );
    const tr = await run(dir, { timeoutMs: 1500 });
    const { h, f } = fnHeat(tr, 'serve');
    assert.ok(f.total > 0.8e9 && f.total <= h.wall, `serve ran until stopped: ${f.total} of ${h.wall}`);
    fineClock(tr);
  });

  it('Python: CPU time per call, waiting told apart, a stopped call counted, the cost calibrated', { skip: !py }, async () => {
    const dir = tmp('py');
    fs.writeFileSync(
      path.join(dir, 'app.py'),
      [
        'import time',
        '',
        'def busy():',
        '    t = 0',
        '    used = time.thread_time()',
        '    for i in range(2_000_000):',
        '        t += i % 7',
        '    print(round((time.thread_time() - used) * 1e9), flush=True)',
        '    return t',
        '',
        'def nap():',
        '    time.sleep(0.3)',
        '',
        'def serve():',
        '    while True:',
        '        time.sleep(0.02)',
        '',
        'def main():',
        '    busy()',
        '    nap()',
        '    serve()',
        '',
        'if __name__ == "__main__":',
        '    main()',
      ].join('\n'),
    );
    const tr = await run(dir, { timeoutMs: 3000 });
    assert.ok(tr.prof?.cal && tr.prof.cal[1] > 0, 'calibrated');
    const busy = fnHeat(tr, 'busy').f;
    const nap = fnHeat(tr, 'nap').f;
    const { h, f: serve } = fnHeat(tr, 'serve');
    computed(busy.cpu, tr.output);
    assert.ok(nap.self > 250e6 && nap.cpu < nap.self * 0.3, `nap waits: ${nap.cpu} of ${nap.self}`);
    assert.ok(serve.total > 0.5e9 && serve.total <= h.wall, `serve ran until stopped: ${serve.total} of ${h.wall}`);
    fineClock(tr);
  });
});
