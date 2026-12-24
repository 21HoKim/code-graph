import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import { instrumentSources } from '../src/core/runtime/instrument';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { libraryDirs, readMakeTargets } from '../src/core/verify/buildinfo';
import { findEntries, runAndTrace, type RunInput, type RunResult } from '../src/core/runtime/runner';
import { selectUnits } from '../src/core/runtime/runners/cc';
import { parseTrace } from '../src/core/runtime/trace';
import { mergeTraces, processTrace } from '../src/core/runtime/merge';
import { detectToolchain } from '../src/core/verify/verify';
import { ALL_LANGS, LANGS, type Lang } from '../src/shared/langs';
import { noToolchain, sourceName } from './toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `cc-test-${name}-`));
/** Number pairs in order (the default sort compares them as text: [0, 10] before [0, 2]). */
const byPair = (a: readonly number[], b: readonly number[]) => a[0] - b[0] || a[1] - b[1];

async function analyze(dir: string): Promise<{ g: CodeGraph; session: AnalysisSession; files: ReturnType<typeof walk>['files'] }> {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  return { g: await session.analyze(files), session, files };
}

async function trace(dir: string, entryFile?: string, args: string[] = [], extra: Partial<RunInput> = {}): Promise<{ r: RunResult; g: CodeGraph }> {
  const { g, session, files } = await analyze(dir);
  const entries = findEntries(g);
  const entry = entryFile ? entries.find((e) => e.file === entryFile)! : entries[0];
  assert.ok(entry, `entry point in ${dir}`);
  const r = await runAndTrace({
    root: dir,
    graph: g,
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
    entry,
    args,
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
  return { r, g };
}

/** How a program ends untraced, built by the toolchain Run & Trace uses: the signal that ended it, or its exit code. */
function untraced(dir: string, file: string): { signal: NodeJS.Signals | null; code: number | null } {
  const out = tmp('untraced');
  try {
    const exe = path.join(out, process.platform === 'win32' ? 'program.exe' : 'program');
    const b = spawnSync(file.endsWith('.c') ? tc.cc! : tc.cxx!, [path.join(dir, file), '-o', exe], { encoding: 'utf8' });
    assert.equal(b.status, 0, b.stderr);
    const r = spawnSync(exe, [], { encoding: 'utf8', timeout: 20_000 });
    return { signal: r.signal, code: r.status };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

describe('trace parsing', () => {
  it('builds nested spans from out-of-order per-thread lines', () => {
    const text = [
      '{"k":"h","schema":"code-graph-trace/1","lang":"cpp","clock":"ns"}',
      '{"k":"t","id":2,"t":50,"name":"thread-2"}',
      '["c",60,2,1,null,[["n","i","3"]]]',
      '["r",90,2,1]',
      '{"k":"t","id":1,"t":0,"name":"main"}',
      '["c",10,1,0,null,[]]',
      '["c",20,1,1,"0x10",[["n","i","1"]]]',
      '["r",30,1,1]',
      '["r",100,1,0]',
      '{"k":"end","t":120,"events":6,"dropped":0}',
    ].join('\n');
    const g: CodeGraph = { schema: 1, root: 'x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] };
    const tr = parseTrace(text, g, { fns: [{ id: 'cc:main', name: 'main' }, { id: 'cc:work', name: 'work' }] });
    assert.deepEqual(tr.spans.t, [10, 20, 60]);
    assert.deepEqual(tr.spans.end, [100, 30, 90]);
    assert.deepEqual(tr.spans.parent, [-1, 0, -1]);
    assert.deepEqual(tr.spans.depth, [0, 1, 0]);
    assert.equal(tr.selfs[1], '0x10');
    assert.deepEqual(tr.args[2], [['n', 'i', '3']]);
    assert.equal(tr.threads.find((t) => t.id === 2)?.entry, 1);
  });

  /** A Python trace of `main`, `outer` and `inner`: the events between its first and last record. */
  const python = (events: string[]) => {
    const empty: CodeGraph = { schema: 1, root: 'x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] };
    const fns = ['main', 'outer', 'inner'].map((name, id) => JSON.stringify({ k: 'f', id, file: 'app.py', line: 1 + 10 * id, name }));
    return parseTrace(['{"k":"h","schema":"code-graph-trace/1","lang":"python","clock":"ns"}', '{"k":"t","id":1,"t":0,"name":"MainThread"}', ...fns, ...events, '{"k":"end","t":1000,"events":9,"dropped":0}'].join('\n'), empty);
  };
  const calls = ['["c",10,1,0,[]]', '["c",20,1,1,[]]', '["c",30,1,2,[]]'];

  it('an exception whose type is not known (Python before 3.12) is one on its way through the functions it leaves', () => {
    const caught = python([...calls, '["x",40,1,2,null,null,25]', '["x",41,1,1,null,null,15]', '["c",50,1,2,[]]', '["x",60,1,2,null,null,26]', '["r",70,1,0,["n","None"]]']);
    assert.deepEqual(
      caught.exceptions.map((x) => [caught.fns[x.fn].name, x.type, x.msg, x.line]),
      [['inner', '', '', 25], ['inner', '', '', 26]],
      'the first left inner and outer; the second is another',
    );
    assert.deepEqual(caught.rets, { 0: ['n', 'None'] }, 'a call that an exception ends returns nothing');
  });

  it('... and named by the traceback when nothing catches it', () => {
    const died = python([
      ...calls,
      '["x",40,1,2,null,null,25]',
      '["r",41,1,1,["n","None"]]',
      '["c",50,1,1,[]]',
      '["c",60,1,2,[]]',
      '["x",70,1,2,null,null,26]',
      '["x",71,1,1,null,null,16]',
      '["x",72,1,0,null,null,6]',
      '{"k":"exc","t":80,"th":1,"type":"ValueError","msg":"no","frames":[[0,6],[1,16],[2,26]],"uncaught":true}',
    ]);
    assert.deepEqual(
      died.exceptions.map((x) => [died.fns[x.fn].name, x.type, x.msg, !!x.uncaught]),
      [['inner', 'ValueError', 'no', true], ['inner', '', '', false]],
      'the one caught before it stays unknown',
    );
  });

  it('reads a trace of many different exceptions in a time that grows with their number', () => {
    const n = 100_000;
    const events = Array.from({ length: n }, (_, i) => `["c",${10 * i},1,2,[]]\n["x",${10 * i + 5},1,2,"KeyError","'${i}'",25]`);
    const from = Date.now();
    assert.equal(python(events).exceptions.length, n);
    assert.ok(Date.now() - from < 6000, `${Date.now() - from} ms`); // about 0.3 s; 19 s when each was compared with all before it
  });
});

describe('traces of several processes', () => {
  const g: CodeGraph = { root: '/x', files: [], entities: [], relations: [] } as unknown as CodeGraph;
  const fns = [
    { id: 'a', name: 'main' },
    { id: 'b', name: 'serve' },
  ];
  const one = (pid: number, mono: number, self: string) =>
    parseTrace(
      [
        `{"k":"h","schema":"code-graph-trace/1","lang":"cpp","clock":"ns","pid":${pid},"mono":${mono},"exe":"node"}`,
        '{"k":"t","id":1,"t":0,"name":"main"}',
        `["c",10,1,0,"${self}",[]]`,
        `["c",20,1,1,"${self}",[]]`,
        '["r",30,1,1]',
        `["c",40,1,1,"${self}",[]]`,
        '["r",50,1,1]',
        '["r",60,1,0]',
      ].join('\n'),
      g,
      { fns },
    );

  it('lines processes up on one clock and keeps their threads and objects apart', () => {
    const a = one(1, 1_000_000, '0x10');
    const b = one(1, 1_000_015, '0x10');
    assert.equal(a.clock?.mono, 1_000_000);
    const m = mergeTraces(
      [
        { name: 'node-b', trace: b },
        { name: 'node-a', trace: a },
      ],
      g,
      { command: 'compose' },
    );
    // node-a started first: it comes first
    assert.deepEqual(
      m.threads.map((t) => t.name),
      ['node-a · main', 'node-b · main'],
    );
    assert.deepEqual(
      m.procs?.map((p) => [p.name, p.threads]),
      [
        ['node-a', [1]],
        ['node-b', [2]],
      ],
    );
    assert.deepEqual(
      m.threads.map((t) => t.id),
      [1, 2],
    );
    assert.equal(m.spans.t.length, 6);
    // node-a started 15 ns earlier: its calls come first on the common clock
    assert.deepEqual(m.spans.t.slice(0, 3), [10, 20, 25]);
    for (let i = 1; i < m.spans.t.length; i++) assert.ok(m.spans.t[i] >= m.spans.t[i - 1]);
    for (let i = 0; i < m.spans.t.length; i++) if (m.spans.parent[i] >= 0) assert.equal(m.spans.th[m.spans.parent[i]], m.spans.th[i]);
    // the same address in two processes is two objects
    assert.deepEqual(m.objects.map((o) => o.id).sort(), ['node-a/0x10', 'node-b/0x10']);
    assert.deepEqual(m.calls.sort(byPair), [
      [0, 2],
      [1, 4],
    ]);
  });

  it('cuts one process out again, on the same clock, for a view per container', () => {
    const m = mergeTraces(
      [
        { name: 'node-b', trace: one(1, 1_000_015, '0x10') },
        { name: 'node-a', trace: one(1, 1_000_000, '0x20') },
      ],
      g,
      { command: 'compose' },
    );
    const b = processTrace(m, 'node-b', g)!;
    assert.equal(b.command, 'node-b');
    assert.equal(b.procs, undefined);
    assert.deepEqual(
      b.threads.map((t) => [t.id, t.name]),
      [[2, 'main']],
    );
    assert.deepEqual(b.spans.t, [25, 35, 55]);
    assert.deepEqual(b.spans.parent, [-1, 0, 0]);
    assert.ok(b.spans.th.every((th) => th === 2));
    assert.equal(b.durationNs, m.durationNs, 'the views share one time axis');
    assert.deepEqual(b.objects.map((o) => o.id), ['node-b/0x10']);
    assert.deepEqual(b.calls.sort(byPair), [
      [0, 1],
      [1, 2],
    ]);
    assert.equal(processTrace(m, 'nope', g), undefined);
  });
});

describe('library folders of a link', () => {
  it('reads -L and every spelling of -rpath, leaves out system and missing folders', () => {
    const dir = tmp('libdirs');
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((x) => (fs.mkdirSync(path.join(dir, x)), path.join(dir, x)));
    assert.deepEqual(
      libraryDirs([
        `-L${a}`,
        '-L',
        b,
        `-Wl,-rpath,${c}${path.delimiter}${a}`,
        '-Wl,-rpath',
        `-Wl,${d}`,
        `-Wl,--rpath=${e}`,
        '-L/usr/lib/x86_64-linux-gnu',
        '-L/usr/lib64',
        `-L${path.join(dir, 'missing')}`,
        '-Wl,-rpath,$ORIGIN',
        '-lboost_json',
      ], a),
      [a, b, c, d, e],
    );
  });
});

describe('C/C++ instrumentation', () => {
  it('inserts probes on the brace line, skips constexpr, knows when `this` exists', async () => {
    const dir = tmp('inst');
    fs.writeFileSync(
      path.join(dir, 'a.cpp'),
      [
        'struct S {',
        '  static int count() { return 1; }',
        '  int get(const S& o, int* p, double d) const { return o.v + *p + (int)d; }',
        '  constexpr int k() const { return 3; }',
        '  int v = 0;',
        '};',
        'int S_helper(int n) {',
        '  return n;',
        '}',
        'int main() { S s; int x = 1; return s.get(s, &x, 2.0) + S::count() + S_helper(1); }',
      ].join('\n'),
    );
    const { g, files } = await analyze(dir);
    const out = path.join(dir, 'out');
    const r = await instrumentSources({ files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: 'cpp' as const })), outDir: out, graph: g, parsers: await loadParsers(WASM) });
    const text = fs.readFileSync(path.join(out, 'a.cpp'), 'utf8');
    const lines = text.split('\n');
    // the program keeps its 10 lines; the tracer's calibration (compiled as the program is) follows on one line
    assert.equal(lines.length, 12, 'line numbers are preserved');
    assert.match(lines[9], /^int main\(\) \{ ::cgt::scope cgt_s_\(\d+u\);/);
    assert.match(lines[10], /^\/\* CodeGraph Run & Trace: the tracer's calibration.*cgt_cal_probed_\(cgt_ll x\) \{ ::cgt::scope cgt_s_\(CGT_CAL_FN\); ::cgt::arg\("x", x, 0\);.*CGT_OWN_CTOR_BEGIN_ static void .*cgt_cal_set\(cgt_cal_plain_, cgt_cal_probed_\); \} CGT_OWN_CTOR_END_$/);
    assert.equal(lines[11], '');
    assert.match(lines[1], /cgt_s_\(\d+u\)/, 'static member: no this');
    assert.match(lines[2], /cgt_s_\(\d+u, this\);.*::cgt::arg\("o", o, 1\);.*::cgt::arg\("p", p, 0\);.*::cgt::arg\("d", d, 0\)/);
    assert.doesNotMatch(lines[3], /cgt/, 'constexpr is left alone');
    // the arguments are in: where a hook stops the call (runtime/c/cg_hook.c)
    assert.match(lines[6], /cgt_s_\((\d+)u\); ::cgt::arg\("n", n, 0\); \(void\)cgt_at\(\1u\);$/);
    // each own `return e;` records its value first, on the same line
    assert.match(lines[2], /CGT_RETURN\(0, \( o\.v \+ \*p \+ \(int\)d\)\);/);
    assert.match(lines[7], /^  CGT_RETURN_NAME\(0, n\);$/, 'a name: returned as written, so it can still be moved');
    assert.match(lines[3], /return 3;/, 'constexpr: left alone');
    assert.equal(r.fns.length, 4);
    assert.ok(r.skipped.some((s) => s.why === 'constexpr'));
    assert.ok(r.fns.every((f) => f.id), 'every probe maps to an entity');
  });

  it('adds the tracer\'s calibration once, to the file with the program\'s main, in the style of its language', async () => {
    const dir = tmp('inst-cal');
    fs.writeFileSync(path.join(dir, 'util.c'), 'int twice(int n) { return 2 * n; }\n');
    fs.writeFileSync(path.join(dir, 'main.c'), 'int twice(int n);\nint main(void) { return twice(0); }\n');
    fs.writeFileSync(path.join(dir, 'other.c'), 'static int main_like(void) { return 0; }\n');
    const { g, files } = await analyze(dir);
    const out = path.join(dir, 'out');
    await instrumentSources({ files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: 'c' as const })), outDir: out, graph: g, parsers: await loadParsers(WASM) });
    const main = fs.readFileSync(path.join(out, 'main.c'), 'utf8').split('\n');
    assert.equal(main.length, 4, 'two lines of the program, the calibration, the final newline');
    assert.match(main[2], /cgt_cal_probed_\(cgt_ll x\) \{ __attribute__\(\(cleanup\(cgt_cleanup_\), unused\)\) unsigned cgt_f_ = \(cgt_enter\(CGT_CAL_FN, 0\), cgt_arg_i\(/);
    assert.match(main[2], /do \{ cgt_ll cgt_r_ = \(x\); cgt_ret_i\(/, 'the C return probe');
    for (const f of ['util.c', 'other.c']) assert.doesNotMatch(fs.readFileSync(path.join(out, f), 'utf8'), /cgt_cal/, f);
  });

  it('functions whose head has macros or an #if get probes that compile, whatever the macros stand for', async () => {
    const probes = async (file: string, source: string[]): Promise<Map<string, string>> => {
      const dir = tmp('inst-heads');
      fs.writeFileSync(path.join(dir, file), source.join('\n') + '\n');
      const { g, files } = await analyze(dir);
      const out = path.join(dir, 'out');
      const lang = file.endsWith('.c') ? ('c' as const) : ('cpp' as const);
      const r = await instrumentSources({ files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang })), outDir: out, graph: g, parsers: await loadParsers(WASM) });
      const lines = fs.readFileSync(path.join(out, file), 'utf8').split('\n');
      assert.deepEqual(r.fns.filter((f) => !f.id), [], 'every probe maps to an entity');
      // each function by the name in its probe's line, without the file's own text
      return new Map([...r.fns.map((f) => [f.name, lines[f.line! - 1]] as const), ...r.skipped.map((s) => [source[s.line - 1], `skipped: ${s.why}`] as const)]);
    };
    const c = await probes('a.c', [
      '#define API __attribute__((visibility("default")))',
      '#define RO const',
      '#define ALIAS API',
      'static int API plain(int n) { return n; }',
      'static RO char *text(int n) { return n ? "a" : "b"; }',
      'ALIAS char *known(char *s) { return s; }',
      'static LIBRARY_ATTR char *unknown(char *s) { return s; }',
      '#ifdef WIDE',
      'int wide(int a, int b)',
      '#else',
      'int wide(int a)',
      '#endif',
      '{ return a; }',
      '#ifdef WIDE',
      'int open_twice(int a, int b) {',
      '#else',
      'int open_twice(int a) {',
      '#endif',
      '  return a;',
      '}',
      'int after(int a) { return a; }',
    ]);
    assert.match(c.get('plain')!, /cgt_arg_i\("n", .*do \{ int cgt_r_ = \( n\); cgt_ret_i/, 'arguments and the value returned');
    assert.match(c.get('text')!, /cgt_arg_i\("n", .*\{ return n \? "a" : "b"; \}|cgt_at\(\d+u\)\); return n \? "a" : "b"; \}/, 'const char * by a macro: the value would go through a char *');
    assert.match(c.get('known')!, /do \{ char \* cgt_r_ = \( s\); cgt_ret_s/, 'a macro that stands for another');
    assert.match(c.get('unknown')!, /cgt_arg_s\("s", .*cgt_at\(\d+u\)\); return s; \}/, 'a macro of a library may stand for const');
    assert.equal(c.get('int open_twice(int a) {'), 'skipped: #if around its {');
    assert.match(c.get('after')!, /cgt_arg_i\("a"/);
    const cpp = await probes('a.cpp', [
      '#define CONST_FN constexpr',
      '#define SHARED static',
      '#define EXPORT',
      'class EXPORT Shape {',
      ' public:',
      '  Shape(int n) : n_(n) {}',
      '  CONST_FN int fixed() const { return 3; }',
      '  LIB_CONSTEXPR int also_fixed() const { return 3; }',
      '  SHARED int count() { return 1; }',
      '  int area() const REQUIRES(mu_) { return n_; }',
      '  explicit operator bool() const { return n_ > 0; }',
      '  operator const int &() const { return n_; }',
      '  friend int peek(const Shape &s) { return s.n_; }',
      '  EXPORT int late(int k);',
      ' private:',
      '  int n_ GUARDED_BY(mu_);',
      '};',
      'int Shape::late(int k) { return k; }',
    ]);
    assert.match(cpp.get('Shape::Shape')!, /n_\(\(cgt_enter\(\d+u, this\)/);
    assert.equal(cpp.get('  CONST_FN int fixed() const { return 3; }'), 'skipped: constexpr');
    assert.equal(cpp.get('  LIB_CONSTEXPR int also_fixed() const { return 3; }'), 'skipped: constexpr');
    assert.match(cpp.get('Shape::count')!, /cgt_s_\(\d+u\);/, 'static by a macro: no this');
    assert.match(cpp.get('Shape::area')!, /cgt_s_\(\d+u, this\);.*CGT_RETURN_NAME\(0, n_\);/);
    assert.match(cpp.get('Shape::operator bool')!, /cgt_s_\(\d+u, this\);.*CGT_RETURN\(0, \( n_ > 0\)\);/);
    assert.match(cpp.get('Shape::operator const int&')!, /cgt_s_\(\d+u, this\);.*CGT_RETURN_NAME\(1, n_\);/);
    assert.match(cpp.get('peek')!, /cgt_s_\(\d+u\); ::cgt::arg\("s", s, 1\);/, 'a friend has no this');
    assert.match(cpp.get('Shape::late')!, /cgt_s_\(\d+u, this\);/);
  });

  it('selects the translation units main needs (and not other mains)', async () => {
    const { g, files } = await analyze(path.join(ROOT, 'examples', 'cpp/router'));
    const main = g.entities.find((e) => e.name === 'main')!;
    const units = selectUnits(g, main, files);
    assert.ok(units.includes('src/main.cpp'));
    assert.ok(units.includes('src/net/router.cpp'));
    assert.ok(units.includes('src/crc/crc32.c'), 'C unit reached through calls');
  });
});

const native = !!(tc.cc && tc.cxx);
const py = !!tc.python;
/** The runtime sees who starts each thread through its pthread_create trampoline; on Windows that is guessed from the code. */
const parentsSeen = process.platform !== 'win32';
/** The C++ compiler finds this header (the network sample needs OpenSSL's). */
const hasHeader = (h: string) => !!tc.cxx && spawnSync(tc.cxx, ['-fsyntax-only', '-x', 'c++', '-'], { input: `#include <${h}>\n`, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
const ssl = hasHeader('openssl/evp.h');

describe('Run & Trace (C++ threads)', { skip: !native }, () => {
  it('records rx/tx threads, values and the shared router/queue', async () => {
    const { r } = await trace(path.join(ROOT, 'examples', 'cpp/router'));
    assert.ok(r.ok, r.notes.join('\n'));
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0);
    // threads are listed as they first ran: rx may start after some tx threads
    assert.deepEqual(
      tr.threads.map((t) => t.name).sort(),
      ['main', 'rxLoop', 'txLoop #1', 'txLoop #2', 'txLoop #3', 'txLoop #4'],
    );
    assert.equal(tr.threads[0].name, 'main');
    assert.ok(tr.threads.slice(1).every((t) => t.parent === 1), 'worker threads were started by main');
    assert.ok(tr.fns.every((f) => f.id), 'all probes map to entities');
    const shared = tr.objects.filter((o) => o.threads.length > 1).map((o) => o.label);
    assert.ok(shared.includes('Router') && shared.includes('PacketQueue'), shared.join(', '));
    const add = tr.fns.findIndex((f) => f.id.endsWith('RouteTable::add'));
    const span = tr.spans.fn.indexOf(add);
    assert.deepEqual(tr.args[span].map((a) => a[0]), ['prefix', 'length', 'port']);
  });
});

describe('Run & Trace (C producer/consumer)', { skip: !native }, () => {
  it('sees the ring buffer shared by both threads', async () => {
    const workDir = tmp('run');
    const { r } = await trace(path.join(ROOT, 'examples', 'c/ringbuf'), undefined, [], { workDir });
    const tr = r.trace!;
    // thousands of calls fill the per-thread buffers: they go to the file in whole lines, never interleaved
    const lines = fs.readFileSync(path.join(workDir, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean);
    assert.ok(lines.length > 2000, `${lines.length} lines`);
    assert.deepEqual(lines.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }), []);
    assert.equal(tr.exit.code, 0);
    assert.deepEqual(tr.threads.map((t) => t.name).sort(), ['consumer', 'main', 'producer']);
    const rb = tr.objects.find((o) => o.label.includes('ringbuf'));
    assert.ok(rb && rb.threads.length === 3, tr.objects.map((o) => `${o.label} ${o.threads.length}`).join(', '));
    for (const th of parentsSeen ? tr.threads.filter((t) => t.name !== 'main') : []) {
      assert.equal(th.parent, 1, `${th.name}: started by main (seen by the runtime)`);
      assert.equal(tr.fns[th.by!]?.name, 'main');
    }
  });
});

describe('Run & Trace (who started each thread)', { skip: !native }, () => {
  it('C++: every thread knows its parent and the function that started it, also through a pointer', { skip: !parentsSeen && 'no thread-start trampoline on Windows' }, async () => {
    const dir = tmp('spawn');
    fs.writeFileSync(
      path.join(dir, 'main.cpp'),
      [
        '#include <thread>',
        '#include <pthread.h>',
        'using namespace std;',
        'struct Server {',
        '  void init() { thread(&Server::heartbeat, this).detach(); thread t(&Server::acceptLoop, this); t.join(); }',
        '  void acceptLoop() { thread h(&Server::handle, this, 1); h.join(); }',
        '  void heartbeat() {}',
        '  void handle(int s) {}',
        '};',
        'void hidden() {}',
        'void (*pick())();',
        'void viaPointer() { void (*fp)() = pick(); std::thread t(fp); t.join(); }',
        'void (*pick())() { return &hidden; }',
        'void* cworker(void*) { return nullptr; }',
        'int main() {',
        '  Server s;',
        '  s.init();',
        '  viaPointer();',
        '  pthread_t p;',
        '  pthread_create(&p, nullptr, cworker, nullptr);',
        '  pthread_join(p, nullptr);',
        '  this_thread::sleep_for(chrono::milliseconds(50));',
        '}',
      ].join('\n'),
    );
    const { r, g } = await trace(dir);
    assert.ok(r.ok, r.notes.join('\n'));
    const tr = r.trace!;
    const fn = (i: number | undefined) => (i === undefined ? undefined : tr.fns[i]?.name);
    const byName = new Map(tr.threads.map((t) => [fn(t.entry), t]));
    const expect: [string, string, string][] = [
      ['Server::heartbeat', 'main', 'Server::init'],
      ['Server::acceptLoop', 'main', 'Server::init'],
      ['Server::handle', 'Server::acceptLoop', 'Server::acceptLoop'],
      ['hidden', 'main', 'viaPointer'],
      ['cworker', 'main', 'main'],
    ];
    for (const [entry, parentEntry, by] of expect) {
      const th = byName.get(entry);
      assert.ok(th, `a thread runs ${entry}`);
      assert.equal(fn(tr.threads.find((t) => t.id === th.parent)?.entry), parentEntry, `${entry}: parent thread`);
      assert.equal(fn(th.by), by, `${entry}: started in`);
    }
    // the analysis cannot see which function `fp` holds; the run adds the spawn wire
    const id = (q: string) => g.entities.find((e) => e.qname === q)!.id;
    assert.ok(!g.relations.some((x) => x.kind === 'spawn' && x.to === id('hidden')));
    const { augmentGraph } = await import('../src/webview/traceview');
    const more = augmentGraph(g, tr).relations.find((x) => x.kind === 'spawn' && x.from === id('viaPointer') && x.to === id('hidden'));
    assert.equal(more?.via, 'runtime');
  });

  it('the runtime also builds without the thread-start trampoline (static programs)', () => {
    const out = path.join(tmp('rt'), 'rt.o');
    const res = spawnSync(tc.cc!, ['-O2', '-Wall', '-Werror', '-DCGT_NO_INTERPOSE', '-c', path.join(ROOT, 'runtime', 'c', 'cg_trace.c'), '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  });
});

describe('Run & Trace (calls in a return)', { skip: !native }, () => {
  // `return g(x);` can be compiled as a jump (sibling call) at -O2; the probe's exit event keeps f's frame
  // open, so g still runs inside f.
  for (const [file, src] of [
    ['main.c', '#include <stdio.h>\nint g(int x) { return x + 1; }\nint f(int x) { return g(x); }\nint main(void) { printf("%d\\n", f(1)); return 0; }\n'],
    ['main.cpp', '#include <cstdio>\nint g(int x) { return x + 1; }\nint f(int x) { return g(x); }\nint main() { std::printf("%d\\n", f(1)); return 0; }\n'],
  ]) {
    it(`${file}: g runs inside f at -O2`, async () => {
      const dir = tmp('ret');
      fs.writeFileSync(path.join(dir, file), src);
      const { r } = await trace(dir, undefined, [], { buildFlags: ['-O2'] });
      const tr = r.trace!;
      assert.equal(tr.exit.code, 0);
      const name = (i: number) => tr.fns[tr.spans.fn[i]]?.name;
      const gi = tr.spans.fn.findIndex((_, i) => name(i) === 'g');
      assert.ok(gi >= 0, 'g ran');
      assert.equal(name(tr.spans.parent[gi]), 'f');
    });
  }
});

describe('Run & Trace (return values, every language)', () => {
  // `return e;` records the value before returning it, as Python's tracer does; what cannot be summarised, or
  // whose type the code does not write (`auto`, a template parameter), returns without a value
  const rets = (tr: NonNullable<RunResult['trace']>) => {
    const out = new Map<string, unknown>();
    tr.spans.fn.forEach((f, i) => {
      const name = tr.fns[f]?.name ?? '?';
      if (!out.has(name)) out.set(name, tr.rets[i] ? tr.rets[i].slice(0, 2) : null);
    });
    return out;
  };

  it('C', { skip: !native }, async () => {
    const dir = tmp('rets-c');
    fs.writeFileSync(
      path.join(dir, 'main.c'),
      [
        '#include <stdbool.h>',
        '#include <stdint.h>',
        '#include <stdio.h>',
        'struct point { int x, y; };',
        'enum color { RED, GREEN };',
        'static int add(int a, int b) { return a + b; }',
        'static double half(double v) { return v / 2; }',
        'static bool positive(int v) { return v > 0; }',
        'static const char *label(void) { return "label"; }',
        'static struct point *first(struct point *ps) { return &ps[0]; }',
        'static struct point make(int x) { struct point p = {x, x}; return p; }',
        'static enum color pick(int g) { return g ? GREEN : RED; }',
        'static uint32_t mask(uint32_t v) { return v & 0xffu; }',
        'static void nothing(int early) { if (early) return; }',
        'static int multi(int v) {',
        '  return v',
        '         + 1 /* a comment */',
        '         + 2;',
        '}',
        'int main(void) {',
        '  struct point ps[1] = {{1, 2}};',
        '  int t = add(1, 2) + (int)half(3.0) + positive(2) + (label()[0] == 1) + first(ps)->x + make(1).x + pick(1) + (int)mask(0x1ff) + multi(1);',
        '  nothing(1);',
        '  printf("%d\\n", t);',
        '  return 0;',
        '}',
      ].join('\n'),
    );
    const { r } = await trace(dir);
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0, r.notes.join('\n'));
    const v = rets(tr);
    assert.deepEqual(v.get('add'), ['i', '3']);
    assert.deepEqual(v.get('half'), ['d', '1.5']);
    assert.deepEqual(v.get('positive'), ['b', 'true']);
    assert.deepEqual(v.get('label'), ['s', 'label']);
    assert.equal((v.get('first') as string[])[0], 'o', 'a pointer: its address');
    assert.deepEqual(v.get('pick'), ['i', '1']);
    assert.deepEqual(v.get('mask'), ['i', '255']);
    assert.deepEqual(v.get('multi'), ['i', '4'], 'a return over several lines');
    assert.deepEqual(v.get('main'), ['i', '0']);
    assert.equal(v.get('make'), null, 'a struct by value: nothing to summarise');
    assert.equal(v.get('nothing'), null);
  });

  it('C++', { skip: !native }, async () => {
    const dir = tmp('rets-cpp');
    fs.writeFileSync(
      path.join(dir, 'main.cpp'),
      [
        '#include <cstdio>',
        '#include <memory>',
        '#include <string>',
        '#include <vector>',
        'struct Point { int x, y; };',
        'struct Only { std::unique_ptr<int> p; };',
        'struct Counter {',
        '  int n = 0;',
        '  Counter &bump() { n++; return *this; }',
        '  int &slot() { return n; }',
        '};',
        'int add(int a, int b) { return a + b; }',
        'int same(int v) { return v; }',
        'std::unique_ptr<int> boxed(int v) { auto p = std::make_unique<int>(v); return p; }',
        'Only only() { Only o; o.p = std::make_unique<int>(1); return o; }',
        'std::string greet(const std::string &who) { return "hi " + who; }',
        'const char *label() { return "label"; }',
        'const char *none(int how) { if (how == 1) return 0; if (how == 2) return NULL; if (how == 3) return (0); return nullptr; }',
        'std::vector<int> list() { std::vector<int> v{1, 2, 3}; return v; }',
        'int at(Point p) { return p.x; }',
        'template <class T> T ident(T v) { return v; }',
        'auto deduced() { return 7; }',
        'auto trailing() -> double { return 2.5; }',
        'Point braced() { return {1, 2}; }',
        'void nothing(bool early) { if (early) return; }',
        'int viaLambda(int v) {',
        '  auto f = [](int x) { return x + 1; };',
        '  return f(v);',
        '}',
        'int main() {',
        '  Counter c;',
        '  int t = add(1, 2) + same(3) + *boxed(4) + *only().p + (int)greet("a").size() + (int)(label()[0] == 1) +',
        '          (int)list().size() + at(Point{1, 2}) + ident(1) + deduced() + (int)trailing() + braced().x + viaLambda(1) + c.bump().bump().n + c.slot();',
        '  for (int how = 0; how < 4; how++) t += none(how) != nullptr;',
        '  nothing(true);',
        '  std::printf("%d\\n", t);',
        '  return 0;',
        '}',
      ].join('\n'),
    );
    const { r } = await trace(dir);
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0, r.notes.join('\n'));
    const v = rets(tr);
    assert.deepEqual(v.get('add'), ['i', '3']);
    assert.deepEqual(v.get('same'), ['i', '3'], 'a name');
    assert.equal((v.get('boxed') as string[])[0], 'o', 'a move-only local returned by name: still moved, its pointer recorded');
    assert.deepEqual(v.get('only'), ['o', '{…}'], 'an object by value');
    assert.deepEqual(v.get('greet'), ['s', 'hi a']);
    assert.deepEqual(v.get('label'), ['s', 'label'], 'an array decays to its first element');
    assert.deepEqual(v.get('list'), ['c', 'size 3']);
    assert.deepEqual(v.get('trailing'), ['d', '2.5']);
    assert.deepEqual(v.get('viaLambda'), ['i', '2'], "the lambda's return is the lambda's");
    assert.equal((v.get('Counter::bump') as string[])[0], 'o', 'a reference: the object it refers to');
    assert.deepEqual(v.get('Counter::slot'), ['i', '2']);
    for (const f of ['ident', 'deduced', 'braced', 'nothing']) assert.equal(v.get(f), null, `${f}: no value recorded`);
    // an object passed by value is a copy: no address, nothing more to say (not `null`)
    const at = tr.spans.fn.findIndex((f) => tr.fns[f]?.name === 'at');
    assert.deepEqual(tr.args[at]?.[0]?.slice(0, 3), ['p', 'o', '{…}']);
  });

  it('Python', { skip: !py }, async () => {
    const dir = tmp('rets-py');
    fs.writeFileSync(path.join(dir, 'main.py'), ['def add(a, b):', '    return a + b', '', 'def nothing():', '    return', '', 'if __name__ == "__main__":', '    add(1, 2)', '    nothing()'].join('\n'));
    const { r } = await trace(dir);
    const v = rets(r.trace!);
    assert.deepEqual(v.get('add'), ['i', '3']);
    assert.deepEqual(v.get('nothing'), ['n', 'None']);
  });

  it('Python: a call that an exception ends has no value, one that a generator goes on with no arguments', { skip: !py }, async () => {
    const dir = tmp('raised-py');
    fs.writeFileSync(
      path.join(dir, 'main.py'),
      [
        'def fails(n):',
        '    raise ValueError("no %d" % n)',
        '',
        'def passes(n):',
        '    fails(n)',
        '',
        'def tried(n):',
        '    try:',
        '        passes(n)',
        '    except ValueError:',
        '        return None',
        '',
        'def numbers(n):',
        '    for i in range(n):',
        '        yield i',
        '',
        'def total(n):',
        '    return sum(i for i in numbers(n))',
        '',
        'if __name__ == "__main__":',
        '    tried(1)',
        '    total(2)',
      ].join('\n'),
    );
    const { r } = await trace(dir);
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0, r.output);
    const v = rets(tr);
    assert.deepEqual([v.get('fails'), v.get('passes'), v.get('tried')], [null, null, ['n', 'None']]);
    // which exception it was, a Python before 3.12 does not say
    const named = spawnSync(tc.python!, ['-c', 'import sys; print(hasattr(sys, "monitoring"))'], { encoding: 'utf8' }).stdout.trim() === 'True';
    assert.deepEqual(tr.exceptions.map((x) => [tr.fns[x.fn].name, x.type, x.msg, x.line]), [['fails', ...(named ? ['ValueError', 'no 1'] : ['', '']), 2]]);
    const resumed = tr.spans.fn.flatMap((f, i) => (tr.fns[f].name === 'numbers' ? [tr.args[i]?.map((a) => a.slice(0, 3)) ?? null] : []));
    assert.deepEqual(resumed, [[['n', 'i', '2']], null, null], 'called once, gone on with twice');
  });
});

/**
 * A program that says a long text, and bytes that are no characters: as an argument, as the name of a file, and (where
 * what ends a program says anything) as what ends it.
 */
const ODD_TEXTS: Readonly<Record<Lang, string[]>> = {
  c: [
    '#include <stdio.h>',
    '#include <stdlib.h>',
    'static const char *say(const char *text) { return text; }',
    'int main(void) {',
    `  say("a${'가나다라마바사'.repeat(9)}");`,
    '  say("a\\xff" "b");',
    '  FILE *f = fopen("\\xff.txt", "w");',
    '  if (f) fclose(f);',
    '  abort();',
    '}',
  ],
  cpp: [
    '#include <cstdio>',
    '#include <stdexcept>',
    '#include <string>',
    'static std::string say(const std::string &text) { return text; }',
    'int main() {',
    `  say("a${'가나다라마바사'.repeat(9)}");`,
    '  say("a\\xff" "b");',
    '  if (FILE *f = std::fopen("\\xff.txt", "w")) std::fclose(f);',
    '  throw std::runtime_error("a\\xff" "b");',
    '}',
  ],
  python: [
    'import os',
    '',
    'def say(text):',
    '    return text',
    '',
    'if __name__ == "__main__":',
    `    say("a${'가나다라마바사'.repeat(9)}")`,
    '    say(b"a\\xffb".decode("utf-8", "surrogateescape"))',
    '    try:',
    '        open(os.fsdecode(b"\\xff.txt"), "w").close()',
    '    except (OSError, UnicodeError):',
    '        pass  # a system that has no such name',
    '    raise ValueError(b"a\\xffb".decode("utf-8", "surrogateescape"))',
  ],
};

describe('Run & Trace (long texts, and texts that are none)', () => {
  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: a long text is cut between two characters, and what is no text costs no more than itself`, { skip: noToolchain(lang) }, async () => {
      const dir = tmp(`texts-${lang}`);
      fs.writeFileSync(path.join(dir, sourceName('main', lang)), ODD_TEXTS[lang].join('\n'));
      const { r } = await trace(dir);
      const tr = r.trace!;
      assert.ok(tr.exit.crash, `the trace has its end: ${JSON.stringify(tr.exit)}\n${r.notes.join('\n')}`);
      const say = tr.fns.findIndex((f) => f.name === 'say');
      const said = tr.spans.fn.flatMap((f, i) => (f === say ? [[tr.args[i][0][2], tr.rets[i]?.[1]]] : []));
      assert.equal(said.length, 2);
      for (const text of said[0]) assert.match(text!, /^'?a[가나다라마바사]{10,47}'?…$/);
      for (const text of said[1]) assert.match(text!, /^'?a(\ufffd|\\udcff)b'?$/);
      // (the names of files are recorded on Linux in every language)
      if (process.platform === 'linux') assert.ok(tr.io?.eps.some((e) => /[^\x20-\x7e]\.txt$/.test(e.addr)), JSON.stringify(tr.io?.eps));
    });

  it('Python: a value costs a call what is shown of it, however large it is', { skip: !py }, async () => {
    const dir = tmp('large-py');
    fs.writeFileSync(
      path.join(dir, 'main.py'),
      [
        'import time',
        '',
        'def look(value):',
        '    pass',
        '',
        'if __name__ == "__main__":',
        '    text = "x" * 20_000_000',
        '    values = [text, [text, 1], {"k": text}, (text.encode(),), [7 ** 200_000]]',
        '    began = time.perf_counter()',
        '    for _ in range(50):',
        '        for value in values:',
        '            look(value)',
        '    print("took", round((time.perf_counter() - began) * 1000))',
      ].join('\n'),
    );
    const { r } = await trace(dir);
    const shown = [1, 2, 3, 4, 5].map((call) => r.trace!.args[call][0].slice(1, 3));
    assert.deepEqual(shown.map(([kind]) => kind), ['s', 'c', 'c', 'c', 'c']);
    assert.deepEqual(shown.map(([, text]) => text), [`'${'x'.repeat(48)}'…`, `['${'x'.repeat(57)}…`, `{'k': '${'x'.repeat(52)}…`, 'tuple[1]', 'list[1]']);
    const took = Number(/took (\d+)/.exec(r.output)![1]);
    assert.ok(took < 500, `${took} ms for 250 calls`); // (written out in full: 20 ms and more for each)
  });
});

describe('Run & Trace (functions whose head a parser does not know)', { skip: !native }, () => {
  /** The calls of a run as `caller→callee(args) = value`, each once, in the order they first ran. */
  const calls = (tr: NonNullable<RunResult['trace']>) => {
    const name = (i: number) => (i < 0 ? '' : (tr.fns[tr.spans.fn[i]]?.name ?? '?'));
    const value = (v: readonly unknown[] | undefined) => (v ? (v[0] === 'o' ? 'object' : String(v[1])) : '');
    return [
      ...new Set(
        tr.spans.fn.map((_, i) => {
          const args = (tr.args[i] ?? []).map((a) => value(a.slice(1))).join(', ');
          return `${name(tr.spans.parent[i])}→${name(i)}(${args})${tr.rets[i] ? ' = ' + value(tr.rets[i]) : ''}`;
        }),
      ),
    ];
  };
  const run = async (file: string, source: string[], buildFlags: string[] = []) => {
    const dir = tmp('heads');
    fs.writeFileSync(path.join(dir, file), source.join('\n') + '\n');
    const { r } = await trace(dir, undefined, [], { buildFlags });
    assert.deepEqual(r.notes.filter((n) => /probes|failed/.test(n)), [], r.output);
    assert.equal(r.trace!.exit.code, 0, r.output);
    return calls(r.trace!);
  };

  it('C: macros before, in and after a head, and an #if in it', async () => {
    const lines = [
      '#include <stdio.h>',
      '#define NOINLINE __attribute__((noinline))',
      '#define USED __attribute__((used))',
      '#define RO const',
      'static int NOINLINE twice(int n) { return 2 * n; }',
      'NOINLINE USED static RO char *label(int n) { return n ? "one" : "none"; }',
      'static int (guarded)(int n) { return n + 1; }',
      '#ifdef WIDE',
      'static int width(int n, int by)',
      '#else',
      'static int width(int n)',
      '#endif',
      '{',
      '  return twice(n);',
      '}',
      '#ifdef WIDE',
      'int main(int argc, char **argv, char **env)',
      '#else',
      'int main(void)',
      '#endif',
      '{',
      '  printf("%s %d\\n", label(1), guarded(1));',
      '#ifdef WIDE',
      '  return width(3, 1) - 6;',
      '#else',
      '  return width(3) - 6;',
      '#endif',
      '}',
    ];
    const expected = ['→main()', 'main→label(1)', 'main→guarded(1) = 2', 'main→width()', 'width→twice(3) = 6'];
    // evaluated in any order: the arguments of a call
    assert.deepEqual((await run('main.c', lines)).sort(), [...expected].sort());
    assert.deepEqual((await run('main.c', lines, ['-DWIDE'])).sort(), [...expected].sort(), 'built with the branch that was not read');
  });

  it('C++: annotated classes, conversions, friends defined in a class, an #if among the initializers', async () => {
    const lines = [
      '#include <string>',
      '#define EXPORT __attribute__((visibility("default")))',
      '#define GUARDED_BY(x)',
      '#define SHARED static',
      '#define FIXED constexpr',
      'class EXPORT Box {',
      ' public:',
      '#ifdef WIDE',
      '  explicit Box(int n) : w_(n), n_(n) {}',
      '#else',
      '  explicit Box(int n) : n_(n) {}',
      '#endif',
      '  Box(int n, int k)',
      '#ifdef WIDE',
      '      : w_(k), n_(n)',
      '#else',
      '      : n_(n)',
      '#endif',
      '  {',
      '    n_ += k;',
      '  }',
      '  explicit operator bool() const { return n_ > 0; }',
      '  operator std::string() const { return "box"; }',
      '  operator const int &() const { return n_; }',
      '  SHARED int count() { return 1; }',
      '  FIXED int fixed() const { return 3; }',
      '  friend bool operator==(const Box &a, const Box &b) { return a.n_ == b.n_; }',
      '  EXPORT int late(int k);',
      ' private:',
      '#ifdef WIDE',
      '  int w_ = 0;',
      '#endif',
      '  int n_ GUARDED_BY(mu_);',
      '};',
      'int Box::late(int k) { return k + 1; }',
      'int main() {',
      '  Box a(2);',
      '  const Box b(1, 1);',
      '  const int &n = b;',
      '  const std::string s = b;',
      '  constexpr int f = 3;',
      '  return a && a == b && n == 2 && s == "box" && Box::count() == 1 && a.fixed() == f && a.late(1) == 2 ? 0 : 1;',
      '}',
    ];
    const expected = [
      '→main() = 0',
      'main→Box::Box(2)',
      'main→Box::Box(1, 1)',
      'main→Box::operator const int&() = 2',
      'main→Box::operator std::string() = box',
      'main→Box::operator bool() = true',
      'main→operator==(object, object) = true',
      'main→Box::count() = 1',
      'main→Box::late(1) = 2',
    ];
    assert.deepEqual(await run('main.cpp', lines), expected);
    assert.deepEqual(await run('main.cpp', lines, ['-DWIDE']), expected, 'built with the branches that were not read');
  });
});

/**
 * Threads at the same time, one after another and still there at the end.
 * - Four threads, all at once, call one function `CROWD` times each, and each of the functions `WIDE` once. What such a
 *   thread keeps for itself alone (thread-local) is cleaned up as it ends, by a function of the program's: `bye`.
 * - `RELAY` threads, one after another, call one function once each. The program says how much memory (kB) it has before
 *   and after them (0: the system does not tell).
 * - One more is in the middle of a call (`stay`) when the program ends.
 */
const CROWD = 20_000;
const RELAY = 2_000;
const WIDE = Array.from({ length: 1200 }, (_, i) => `wide${i}`);
const THREADS: Readonly<Record<Lang, string[]>> = {
  c: [
    '#include <pthread.h>',
    '#include <stdio.h>',
    'static pthread_key_t own;',
    'static pthread_mutex_t shut = PTHREAD_MUTEX_INITIALIZER;',
    'static int inside;',
    'static int leaf(int n) { return n + 1; }',
    'static void bye(void *kept) { (void)kept; }',
    'static void once(void) {}',
    ...WIDE.map((fn) => `static void ${fn}(void) {}`),
    'static void *spin(void *arg) {',
    '  pthread_setspecific(own, &own);',
    `  for (int i = 0; i < ${CROWD}; i++) leaf(i);`,
    ...WIDE.map((fn) => `  ${fn}();`),
    '  return arg;',
    '}',
    'static void *brief(void *arg) {',
    '  once();',
    '  return arg;',
    '}',
    'static void *stay(void *arg) {',
    '  __atomic_store_n(&inside, 1, __ATOMIC_RELEASE);',
    '  pthread_mutex_lock(&shut);',
    '  return arg;',
    '}',
    'static long memory(void) {',
    '  char line[256];',
    '  long kb = 0;',
    '  FILE *f = fopen("/proc/self/status", "r");',
    '  while (f && fgets(line, sizeof line, f)) sscanf(line, "VmRSS: %ld", &kb);',
    '  if (f) fclose(f);',
    '  return kb;',
    '}',
    'int main(void) {',
    '  pthread_t th[4];',
    '  pthread_key_create(&own, bye);',
    '  for (int i = 0; i < 4; i++) pthread_create(&th[i], 0, spin, 0);',
    '  for (int i = 0; i < 4; i++) pthread_join(th[i], 0);',
    '  long before = memory();',
    `  for (int i = 0; i < ${RELAY}; i++) {`,
    '    pthread_create(&th[0], 0, brief, 0);',
    '    pthread_join(th[0], 0);',
    '  }',
    '  printf("memory %ld %ld\\n", before, memory());',
    '  pthread_mutex_lock(&shut);',
    '  pthread_create(&th[0], 0, stay, 0);',
    '  while (!__atomic_load_n(&inside, __ATOMIC_ACQUIRE)) {}',
    '  return 0;',
    '}',
  ],
  cpp: [
    '#include <atomic>',
    '#include <cstdio>',
    '#include <fstream>',
    '#include <mutex>',
    '#include <string>',
    '#include <thread>',
    '#include <vector>',
    'static std::mutex shut;',
    'static std::atomic<bool> inside{false};',
    'static int leaf(int n) { return n + 1; }',
    'static void bye() {}',
    'static void once() {}',
    ...WIDE.map((fn) => `static void ${fn}() {}`),
    'struct Kept {',
    '  int n = 0;',
    '  ~Kept() { bye(); }',
    '};',
    'thread_local Kept own;',
    'static void spin() {',
    '  own.n++;',
    `  for (int i = 0; i < ${CROWD}; i++) leaf(i);`,
    ...WIDE.map((fn) => `  ${fn}();`),
    '}',
    'static void brief() { once(); }',
    'static void stay() {',
    '  inside = true;',
    '  shut.lock();',
    '}',
    'static long memory() {',
    '  long kb = 0;',
    '  std::ifstream status("/proc/self/status");',
    '  for (std::string line; std::getline(status, line);) std::sscanf(line.c_str(), "VmRSS: %ld", &kb);',
    '  return kb;',
    '}',
    'int main() {',
    '  std::vector<std::thread> all;',
    '  for (int i = 0; i < 4; i++) all.emplace_back(spin);',
    '  for (auto &th : all) th.join();',
    '  long before = memory();',
    `  for (int i = 0; i < ${RELAY}; i++) std::thread(brief).join();`,
    '  std::printf("memory %ld %ld\\n", before, memory());',
    '  shut.lock();',
    '  std::thread(stay).detach();',
    '  while (!inside) {}',
    '}',
  ],
  python: [
    'import sys',
    'import threading',
    '',
    'own = threading.local()',
    'inside = threading.Event()',
    '',
    'def leaf(n):',
    '    return n + 1',
    '',
    'def bye():',
    '    pass',
    '',
    'def once():',
    '    pass',
    '',
    ...WIDE.flatMap((fn) => [`def ${fn}():`, '    pass', '']),
    'class Kept:',
    '    def __del__(self):',
    '        bye()',
    '',
    'def spin():',
    '    own.kept = Kept()',
    `    for i in range(${CROWD}):`,
    '        leaf(i)',
    ...WIDE.map((fn) => `    ${fn}()`),
    '',
    'def brief():',
    '    once()',
    '',
    'def stay():',
    '    inside.set()',
    '    threading.Event().wait()',
    '',
    'def memory():',
    '    try:',
    '        with open("/proc/self/status") as status:',
    '            return next(int(line.split()[1]) for line in status if line.startswith("VmRSS"))',
    '    except OSError:',
    '        return 0',
    '',
    'if __name__ == "__main__":',
    '    sys.setswitchinterval(1e-3)  # one thread after another, every hundred calls or so (less is no wait at all on Windows)',
    '    threads = [threading.Thread(target=spin) for _ in range(4)]',
    '    for t in threads:',
    '        t.start()',
    '    for t in threads:',
    '        t.join()',
    '    before = memory()',
    `    for _ in range(${RELAY}):`,
    '        t = threading.Thread(target=brief)',
    '        t.start()',
    '        t.join()',
    '    print("memory", before, memory())',
    '    threading.Thread(target=stay, daemon=True).start()',
    '    inside.wait()',
  ],
};

describe('Run & Trace (threads: at the same time, one after another, still there at the end)', () => {
  for (const lang of ALL_LANGS)
    for (const [how, maxEvents] of [
      ['kept', 1_000_000],
      ['only counted, past the events kept', 1000],
    ] as const)
      it(`${LANGS[lang].name}: every call is there, ${how}; an ended thread leaves nothing in memory`, { skip: noToolchain(lang) }, async () => {
        const dir = tmp(`threads-${lang}`);
        fs.writeFileSync(path.join(dir, sourceName('main', lang)), THREADS[lang].join('\n'));
        const { r } = await trace(dir, undefined, [], { maxEvents });
        const tr = r.trace!;
        for (const [name, threads, each] of [
          ['spin', 4, 1],
          ['leaf', 4, CROWD],
          ['bye', 4, 1],
          ['once', RELAY, 1],
          ['stay', 1, 1],
        ] as const) {
          const fn = tr.fns.findIndex((f) => f.name === name);
          const all = threads * each;
          assert.deepEqual(tr.edges.filter(([, to]) => to === fn).map(([, , , n]) => n), Array(threads).fill(each), `${name}, by each thread`);
          assert.equal(new Map(tr.calls).get(fn), all, `${name}, in all`);
          assert.equal(tr.prof!.fns.find(([f]) => f === fn)?.[1], all, `${name}, timed`);
          if (!tr.truncated) assert.equal(tr.spans.fn.filter((f) => f === fn).length, all, `${name}, recorded`);
        }
        const madeBy = (name: string) => tr.edges.filter(([, to]) => tr.fns[to].name === name).map(([, , th]) => th);
        const crowd = madeBy('spin').sort((a, b) => a - b);
        assert.deepEqual(madeBy('bye').sort((a, b) => a - b), crowd, 'as the thread it is of');
        const wide = tr.edges.filter(([, to]) => tr.fns[to].name.startsWith('wide'));
        assert.deepEqual(
          wide.map(([from, to, th, n]) => `${tr.fns[from]?.name} → ${tr.fns[to].name}, thread ${th}: ${n}`).sort(),
          WIDE.flatMap((fn) => crowd.map((th) => `spin → ${fn}, thread ${th}: 1`)).sort(),
          'however many functions a thread calls',
        );
        assert.equal(tr.prof!.threads.length, 1 + 4 + RELAY + 1, 'the time of each thread');
        const [, before, after] = /memory (\d+) (\d+)/.exec(r.output)!.map(Number);
        assert.ok(after - before < RELAY, `${after - before} kB for ${RELAY} threads`);
      });
});

describe('Run & Trace (the same functions in every Python)', () => {
  // before 3.12 a comprehension runs as a function of its own; before 3.11 a function knows its own name alone
  it('a comprehension is part of the function it is in; methods, inner functions and lambdas have their full names', { skip: !py }, async () => {
    const dir = tmp('names-py');
    fs.writeFileSync(
      path.join(dir, 'main.py'),
      [
        'def double(x):',
        '    return x * 2',
        '',
        'class Cart:',
        '    class Line:',
        '        def price(self):',
        '            return double(3)',
        '    def total(self):',
        '        return self.Line().price()',
        '',
        'def make():',
        '    def inner(x):',
        '        return double(x)',
        '    return inner(1) + (lambda x: double(x))(2)',
        '',
        'def builds(xs):',
        '    a = [double(x) for x in xs]',
        '    b = {double(x) for x in xs}',
        '    c = {x: double(x) for x in xs}',
        '    return len(a) + len(b) + len(c) + sum(double(x) for x in xs)',
        '',
        'if __name__ == "__main__":',
        '    Cart().total()',
        '    make()',
        '    builds([1, 2])',
      ].join('\n'),
    );
    const { r } = await trace(dir);
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0, r.output);
    assert.deepEqual([...new Set(tr.spans.fn.map((f) => tr.fns[f].name))].sort(), [
      '<module>', 'Cart', 'Cart.Line', 'Cart.Line.price', 'Cart.total',
      'builds', 'builds.<locals>.<genexpr>', 'double', 'make', 'make.<locals>.<lambda>', 'make.<locals>.inner',
    ]);
    const callers = tr.edges.filter(([, to]) => tr.fns[to].name === 'double').map(([from, , , n]) => `${tr.fns[from].name} ×${n}`);
    assert.deepEqual(callers.sort(), ['Cart.Line.price ×1', 'builds ×6', 'builds.<locals>.<genexpr> ×2', 'make.<locals>.<lambda> ×1', 'make.<locals>.inner ×1']);
  });

  it('a module read again has the functions it had; functions made as the program runs, however many, are not of it', { skip: !py }, async () => {
    const dir = tmp('again-py');
    fs.writeFileSync(path.join(dir, 'shapes.py'), ['def side(n):', '    return n', '', 'def area(n):', '    return side(n) * side(n)', ''].join('\n'));
    fs.writeFileSync(
      path.join(dir, 'main.py'),
      [
        'import importlib',
        'import shapes',
        '',
        'def makes(n):',
        '    exec("def made(): return %d" % n, made)',
        '    return made["made"]()',
        '',
        'made = {}',
        '',
        'if __name__ == "__main__":',
        '    for n in range(3):',
        '        shapes.area(n)',
        '        importlib.reload(shapes)',
        '    print(sum(makes(n) for n in range(40000)))',
        '    shapes.area(3)',
      ].join('\n'),
    );
    const { r } = await trace(dir, 'main.py', [], { maxEvents: 1000 });
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0, r.output);
    const calls = new Map(tr.calls);
    assert.deepEqual(
      tr.fns.map((f, i) => `${f.file}:${f.name} ×${calls.get(i) ?? 0}`).sort(),
      ['main.py:<genexpr> ×40001', 'main.py:<module> ×1', 'main.py:makes ×40000', 'shapes.py:<module> ×4', 'shapes.py:area ×4', 'shapes.py:side ×8'],
    );
  });
});

describe('Run & Trace (build system)', { skip: !native }, () => {
  const PAIR = path.join(ROOT, 'examples', 'compose/net-pair');

  it('builds the makefile program with its defines and libraries, and runs it where make links it', { skip: !ssl && 'needs the OpenSSL headers' }, async () => {
    const { targets } = await readMakeTargets(PAIR);
    const target = targets.find((t) => t.name === 'node-b')!;
    const { r } = await trace(PAIR, 'src/main.cpp', [], { target, timeoutMs: 2500 });
    assert.ok(r.ok, [...r.notes, ...r.buildDiagnostics.map((d) => `${d.file}:${d.line}: ${d.message}`)].join('\n'));
    const ran = new Set(r.trace!.spans.fn.map((f) => r.trace!.fns[f]?.id ?? ''));
    // reading ../cfg/node-b.conf only works from src/, where make links node-b
    assert.ok([...ran].some((id) => id.endsWith('Config::load')), 'config loaded');
    assert.ok([...ran].some((id) => id.endsWith('Server::run')), 'ran as node-b');
  });

  it('runs a program whose libraries load libraries of their own from the same folder', { skip: process.platform === 'win32' && 'a library path is for ELF and Mach-O loaders' }, async () => {
    // liba.so needs libb.so: with -Wl,-rpath written as a RUNPATH (Ubuntu, Debian …) the loader finds
    // liba for the program but not libb for liba, unless the folder is on the library path
    const lib = tmp('libs');
    fs.writeFileSync(path.join(lib, 'b.c'), 'int b(void) { return 7; }\n');
    fs.writeFileSync(path.join(lib, 'a.c'), 'int b(void);\nint a(void) { return b() + 1; }\n');
    const cc = (args: string[]) => assert.equal(spawnSync(tc.cc!, args, { cwd: lib, encoding: 'utf8' }).status, 0, args.join(' '));
    cc(['-shared', '-fPIC', '-o', 'libb.so', 'b.c']);
    cc(['-shared', '-fPIC', '-o', 'liba.so', 'a.c', '-L.', '-lb']);
    const dir = tmp('libuser');
    fs.writeFileSync(path.join(dir, 'main.c'), '#include <stdio.h>\nint a(void);\nint main(void) {\n  printf("a=%d\\n", a());\n  return 0;\n}\n');
    fs.writeFileSync(path.join(dir, 'makefile'), `app: main.c\n\t${tc.cc} -o app main.c -L${lib} -Wl,-rpath,${lib} -la\n`);
    const { targets } = await readMakeTargets(dir);
    const { r } = await trace(dir, 'main.c', [], { target: targets.find((t) => t.name === 'app')!, timeoutMs: 5000 });
    assert.ok(r.ok, [...r.notes, r.output].join('\n'));
    assert.equal(r.trace!.exit.code, 0);
    assert.match(r.trace!.output, /a=8/);
  });

  it('guesses the library when a link without build info misses its symbols', { skip: !ssl && 'needs the OpenSSL headers' }, async () => {
    const { r } = await trace(PAIR, 'src/main.cpp', [], { buildFlags: ['-DNODE_B'], timeoutMs: 2500 });
    assert.ok(r.ok, r.notes.join('\n'));
    assert.ok(r.notes.some((n) => n.includes('-lcrypto') && n.includes('OpenSSL')), r.notes.join('\n'));
  });

  it('a C program is linked as C++ once the link asks for a unit in C++ that nothing in its code led to', async () => {
    const dir = tmp('late');
    // (a function that is called through a pointer: its unit is found by the symbol that is missing)
    fs.writeFileSync(path.join(dir, 'main.c'), 'void hello(void);\n\nint main(void) {\n  void (*say)(void) = hello;\n  say();\n  return 0;\n}\n');
    fs.writeFileSync(path.join(dir, 'hello.cpp'), '#include <iostream>\n#include <string>\n\nextern "C" void hello(void) { std::cout << std::string(3, \'x\') << std::endl; }\n');
    const { r } = await trace(dir, 'main.c');
    assert.ok(r.ok, [...r.notes, r.output].join('\n'));
    assert.match(r.output, /xxx/);
    assert.deepEqual(r.trace!.spans.fn.map((f) => r.trace!.fns[f].name), ['main', 'hello']);
  });
});

describe('Run & Trace (failures)', () => {
  it('C++ crash: the function that crashed turns red, with the stack of every thread', { skip: !native }, async () => {
    const dir = tmp('crash');
    fs.writeFileSync(
      path.join(dir, 'main.cpp'),
      ['#include <vector>', 'int pick(const std::vector<int>& v, int i) {', '  return v.at(i);', '}', 'int main() {', '  std::vector<int> v{1, 2};', '  return pick(v, 5);', '}'].join('\n'),
    );
    const { r } = await trace(dir);
    const tr = r.trace!;
    assert.equal(tr.exit.crash, 'SIGABRT');
    assert.equal(r.runtimeDiagnostics.length, 1);
    const d = r.runtimeDiagnostics[0];
    assert.equal(d.target, 'cc:pick');
    assert.match(d.message, /out_of_range/);
    assert.deepEqual(tr.exceptions[0].frames?.map(([f]) => tr.fns[f].name), ['main', 'pick']);
  });

  for (const [lang, file] of [['C', 'main.c'], ['C++', 'main.cpp']] as const) {
    it(`${lang}: a crash the C library's heap reports (memory freed twice) ends the run at once, recorded as it ends untraced`, { skip: !native }, async (t) => {
      // glibc: a block too big for the per-thread cache, which free finds already free holding the heap's lock; the
      // tracer ending the trace in the abort's signal handler must not wait on that lock (it hung until the time
      // limit). How the heap ends the program is the system's: SIGABRT from glibc, SIGTRAP from macOS on Apple silicon
      // for a block this small, an exception no handler sees on Windows
      const dir = tmp('heap');
      fs.writeFileSync(
        path.join(dir, file),
        ['#include <stdlib.h>', '#include <string.h>', 'void corrupt(char *p) {', '  free(p);', '  free(p);', '}', 'int main(void) {', '  char *a = (char *)malloc(5000), *b = (char *)malloc(5000);', '  memset(a, 1, 5000);', '  corrupt(a);', '  free(b);', '  return 0;', '}'].join('\n'),
      );
      const plain = untraced(dir, file);
      if (!plain.signal) return t.skip(`the heap here ends the program without a signal (exit code ${plain.code})`);
      const { r } = await trace(dir);
      const tr = r.trace!;
      assert.equal(tr.exit.timedOut, false, 'ended by the crash, not by the time limit');
      assert.equal(tr.exit.crash, plain.signal, `untraced, it ends by ${plain.signal}`);
      assert.deepEqual(tr.exceptions[0].frames?.map(([f]) => tr.fns[f].name), ['main', 'corrupt']);
    });

    // the instruction a failed check runs: __builtin_trap() on ARM, the heap's checks on macOS, an assertion that
    // calls __debugbreak(); POSIX sends SIGTRAP, Windows raises a breakpoint exception (recorded as SIGTRAP)
    it(`${lang}: a trap ends the run as a crash, recorded where it happened`, { skip: (!native || !['x64', 'ia32', 'arm64'].includes(process.arch)) && 'needs a C/C++ compiler for x86 or 64-bit ARM' }, async () => {
      const dir = tmp('trap');
      fs.writeFileSync(
        path.join(dir, file),
        ['#include <stdio.h>', 'void check(int ok) {', '  if (!ok) {', '#if defined(__x86_64__) || defined(__i386__)', '    __asm__ __volatile__("int3");', '#else', '    __asm__ __volatile__("brk #0x1");', '#endif', '  }', '}', 'int main(void) {', '  puts("checking");', '  check(0);', '  return 0;', '}'].join('\n'),
      );
      const { r } = await trace(dir);
      const tr = r.trace!;
      assert.equal(tr.exit.timedOut, false, 'ended by the trap, not by the time limit');
      assert.equal(tr.exit.crash, 'SIGTRAP', `${JSON.stringify(tr.exit)}\n${r.output}`);
      assert.deepEqual(tr.exceptions[0].frames?.map(([f]) => tr.fns[f].name), ['main', 'check']);
      assert.ok(r.runtimeDiagnostics.some((d) => d.target === 'cc:check' && /trap/.test(d.message)), 'the function that trapped is marked');
    });
  }

  it('build errors come back as diagnostics instead of a trace', { skip: !native }, async () => {
    const { r } = await trace(path.join(ROOT, 'examples', 'cpp/features/problems'));
    assert.equal(r.ok, false);
    assert.ok(r.buildDiagnostics.some((d) => d.file === 'src/sensor.cpp' && d.line === 17));
  });

  it('Python: uncaught exception in a thread and in main, with values and returns', { skip: !py }, async () => {
    const dir = tmp('py');
    fs.writeFileSync(
      path.join(dir, 'app.py'),
      [
        'import threading',
        '',
        'def average(xs):',
        '    return sum(xs) / len(xs)',
        '',
        'def worker(box):',
        '    box.append(average([]))',
        '',
        'def report(box):',
        '    return len(box)',
        '',
        'def main():',
        '    box = []',
        '    t = threading.Thread(target=worker, args=(box,), name="calc")',
        '    t.start()',
        '    t.join()',
        '    print(average([1, 2, 3]), report(box))',
        '',
        'if __name__ == "__main__":',
        '    main()',
      ].join('\n'),
    );
    const { r } = await trace(dir);
    const tr = r.trace!;
    assert.equal(tr.exit.code, 0, 'the thread dies, the program does not');
    assert.deepEqual(tr.threads.map((t) => t.name), ['MainThread', 'calc']);
    assert.equal(tr.threads[1].parent, 1);
    assert.equal(tr.fns[tr.threads[1].by!]?.name, 'main', 'started in main()');
    const avg = tr.fns.findIndex((f) => f.name === 'average');
    const ok = tr.spans.fn.findIndex((f, i) => f === avg && tr.spans.th[i] === 1);
    assert.deepEqual(tr.args[ok][0].slice(0, 3), ['xs', 'c', '[1, 2, 3]']);
    assert.deepEqual(tr.rets[ok].slice(0, 2), ['d', '2.0']);
    assert.equal(r.runtimeDiagnostics.length, 1);
    assert.match(r.runtimeDiagnostics[0].message, /ZeroDivisionError.*calc/);
    assert.equal(r.runtimeDiagnostics[0].line, 4);
    const box = tr.objects.find((o) => o.label === '[]' || o.label.startsWith('list'));
    assert.ok(box && box.threads.length === 2, 'the list handed to the thread is followed across both threads');
  });
});
