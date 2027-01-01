/**
 * Hooks that stop a running program: conditions (parse, the reference evaluator), the control file, where hooks are
 * placed, and the same program stopped the same way in C, C++ and Python (hook with a condition, the other thread
 * stopping too, one step, a hook on one call, the time stopped left out of the trace, the time limit waiting).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { FunctionTable } from '../src/core/runtime/functiontable';
import { controlText, evalCondition, newHookId, parseCondition, pct, placeHooks, unpct, type Hook } from '../src/core/runtime/hooks';
import { PauseSession, runningTimer, type Pause, type PauseState } from '../src/core/runtime/pauses';
import { findEntries, runAndTrace, type RunInput, type RunResult } from '../src/core/runtime/runner';
import { runEndpoints } from '../src/core/runtime/runio';
import type { ArgVal } from '../src/core/runtime/trace';
import { detectToolchain } from '../src/core/verify/toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `cc-hooks-${name}-`));

const rpn = (src: string): string[] => {
  const p = parseCondition(src);
  assert.ok('rpn' in p, `${src} parses`);
  return p.rpn;
};

describe('hook conditions', () => {
  it('reads the spelling of either language into the same postfix', () => {
    assert.deepEqual(rpn('n > 100'), ['a:n', 'n:100', '>']);
    assert.deepEqual(rpn('a < 0 or b < 0'), rpn('a < 0 || b < 0'));
    assert.deepEqual(rpn('not (mode == 2)'), rpn('!(mode == 2)'));
    assert.deepEqual(rpn('x == None'), rpn('x == NULL'));
    assert.deepEqual(rpn('x == nullptr'), ['a:x', 'nil', '==']);
    assert.deepEqual(rpn('flag == True'), rpn('flag == true'));
    assert.deepEqual(rpn('n == 10u'), ['a:n', 'n:10', '==']);
    assert.deepEqual(rpn('n == 0x10'), ['a:n', 'n:16', '==']);
    assert.deepEqual(rpn('n > -3'), ['a:n', 'n:-3', '>']);
    assert.deepEqual(rpn('len(buf) >= 4 && !done'), ['a:buf', 'len', 'n:4', '>=', 'a:done', '!', '&&']);
    assert.deepEqual(rpn('strlen(s) == size(v)'), ['a:s', 'len', 'a:v', 'len', '==']);
    // `x in s` is `s has x`, whatever the operands are
    assert.deepEqual(rpn('"ad" in name'), rpn('name has "ad"'));
    assert.deepEqual(rpn('"ad" in name'), ['a:name', 's:ad', 'has']);
    assert.deepEqual(rpn('(a or b) in (c)'), ['a:c', 'a:a', 'a:b', '||', 'has']);
    assert.deepEqual(rpn('n > 1 and ((a in b) in len(c))'), rpn('n > 1 and (len(c) has (b has a))'));
    assert.deepEqual(rpn('name contains "a b"'), ['a:name', 's:a%20b', 'has']);
    const p = parseCondition('n > 1 && name has "x"');
    assert.ok('names' in p && p.names.sort().join() === 'n,name');
    // any name is a variable's, also the names of an object's built-in properties
    for (const name of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) assert.deepEqual(rpn(`${name} > 1`), [`a:${name}`, 'n:1', '>'], name);
  });

  it('says where a condition cannot be read', () => {
    assert.deepEqual(parseCondition(''), { error: 'empty', at: 0 });
    assert.deepEqual(parseCondition('n >'), { error: 'unclosed', at: 3 });
    assert.deepEqual(parseCondition('(n > 1'), { error: 'unclosed', at: 6 });
    assert.deepEqual(parseCondition('n > 1 )'), { error: 'unexpected', at: 6 });
    assert.deepEqual(parseCondition('name == "abc'), { error: 'string', at: 8 });
    assert.deepEqual(parseCondition('n = 1'), { error: 'unexpected', at: 2 });
    assert.deepEqual(parseCondition('n > 1x'), { error: 'number', at: 4 });
    assert.deepEqual(parseCondition('-n > 1'), { error: 'unexpected', at: 0 });
  });

  it('decides on the values as the trace records them, the same for every language', () => {
    const c: ArgVal[] = [['n', 'i', '7'], ['name', 's', '"item7"', '0x10'], ['p', 'o', '0x55aa', '0x55aa'], ['v', 'c', 'size 3', '0x20', 3], ['q', 'n', 'null'], ['ok', 'b', 'true']];
    const py: ArgVal[] = [['n', 'i', '7'], ['name', 's', "'item7'"], ['p', 'o', 'Thing', '0x7f'], ['v', 'c', '[1, 2, 3]', '0x7e', 3], ['q', 'n', 'None'], ['ok', 'b', 'True']];
    const cases: [string, boolean][] = [
      ['n >= 7 && name has "7"', true],
      ['n > 7', false],
      ['name == "item7"', true],
      ['"tem" in name', true],
      ['name < "itez"', true],
      ['len(name) == 5', true],
      ['len(v) == 3 && v', true],
      ['q == None', true],
      ['q', false],
      ['!q && ok', true],
      ['ok == 1', true],
      ['n == "7"', false],
      ['n != "7"', true],
      ['missing == nil', true],
      ['missing > 0', false],
      ['p != nil', true],
      ['n > 6.5', true],
    ];
    for (const [cond, want] of cases) {
      assert.equal(evalCondition(rpn(cond), c), want, `C: ${cond}`);
      if (!cond.startsWith('p ')) assert.equal(evalCondition(rpn(cond), py), want, `Python: ${cond}`);
    }
    assert.equal(evalCondition(['a:n', '>'], c), false); // malformed: never holds
    assert.equal(evalCondition([], c), true);
  });

  it('writes words that survive the control file', () => {
    for (const s of ['a b', 'ünïcödé %20', 'tab\there', '"quoted"']) assert.equal(unpct(pct(s)), s);
    assert.equal(pct('a b/c.py'), 'a%20b/c.py');
  });

  it('writes the control file the runtimes read', () => {
    const text = controlText({
      seq: 3,
      hold: true,
      runs: 2,
      go: [{ tok: '12-ab', id: 4, step: true }],
      hooks: [
        { id: 'h1', by: 'number', callee: 5, caller: -1, rpn: ['a:n', 'n:3', '>'] },
        { id: 'h2', by: 'place', callee: { file: 'src/a b.py', line: 10, name: 'work', qual: 'Runner.work' }, rpn: [] },
      ],
    });
    assert.equal(
      text,
      'cgc 1 3\nhold 1\nrun 2\ngo 12-ab 4 1\nhook h1 c 5 -1 a:n n:3 >\nhook h2 py src/a%20b.py 10 work Runner.work - 0 - -\nend\n',
    );
  });
});

// ---------------------------------------------------------------------------
// the same program in every language
// ---------------------------------------------------------------------------

const C_PROGRAM = `#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static volatile int done;

int helper(int x) { return x * 2; }

int work(int n, const char *name) { return helper(n) + (int)strlen(name); }

int other(int n) { return work(n, "other"); }

int tick(int i) { return i + 1; }

void *ticker(void *arg) {
  int i = 0;
  (void)arg;
  while (!done) {
    i = tick(i);
    usleep(1000);
  }
  return 0;
}

int main(void) {
  pthread_t th;
  pthread_create(&th, 0, ticker, 0);
  usleep(20000);
  char name[16];
  int sum = 0;
  for (int n = 0; n < 10; n++) {
    snprintf(name, sizeof name, "item%d", n);
    sum += work(n, name);
  }
  sum += other(3);
  done = 1;
  pthread_join(th, 0);
  printf("sum %d\\n", sum);
  return 0;
}
`;

const CPP_PROGRAM = `#include <atomic>
#include <chrono>
#include <cstdio>
#include <string>
#include <thread>

static std::atomic<bool> done{false};

int helper(int x) { return x * 2; }

int work(int n, const std::string &name) { return helper(n) + (int)name.size(); }

int other(int n) { return work(n, "other"); }

int tick(int i) { return i + 1; }

void ticker() {
  int i = 0;
  while (!done) {
    i = tick(i);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
}

int main() {
  std::thread th(ticker);
  std::this_thread::sleep_for(std::chrono::milliseconds(20));
  int sum = 0;
  for (int n = 0; n < 10; n++) sum += work(n, "item" + std::to_string(n));
  sum += other(3);
  done = true;
  th.join();
  std::printf("sum %d\\n", sum);
  return 0;
}
`;

const PY_PROGRAM = `import threading
import time

done = False


def helper(x):
    return x * 2


def work(n, name):
    return helper(n) + len(name)


def other(n):
    return work(n, "other")


def tick(i):
    return i + 1


def ticker():
    i = 0
    while not done:
        i = tick(i)
        time.sleep(0.001)


def main():
    global done
    th = threading.Thread(target=ticker)
    th.start()
    time.sleep(0.02)
    total = 0
    for n in range(10):
        total += work(n, "item%d" % n)
    total += other(3)
    done = True
    th.join()
    print("sum %d" % total)


if __name__ == "__main__":
    main()
`;

const LANGS: { lang: string; file: string; text: string; ok: boolean }[] = [
  { lang: 'C', file: 'prog.c', text: C_PROGRAM, ok: !!tc.cc },
  { lang: 'C++', file: 'prog.cpp', text: CPP_PROGRAM, ok: !!tc.cxx },
  { lang: 'Python', file: 'prog.py', text: PY_PROGRAM, ok: !!tc.python },
];

async function analyzed(name: string, file: string, text: string): Promise<{ dir: string; g: CodeGraph; session: AnalysisSession; files: ReturnType<typeof walk>['files'] }> {
  const dir = tmp(name);
  fs.writeFileSync(path.join(dir, file), text);
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  return { dir, g, session, files };
}

const fnId = (g: CodeGraph, name: string): string => {
  const e = g.entities.find((x) => x.kind === 'function' && x.name === name);
  assert.ok(e, `function ${name}`);
  return e.id;
};

const argText = (p: Pause, name: string): string | undefined => p.args?.find((a) => a[0] === name)?.[2];

/**
 * Runs the program with hooks and a script of what to do at each stop (by its order): the pauses seen, in order,
 * and the run's result. `threads`: how many stop each time.
 */
async function runWith(
  name: string,
  lang: { file: string; text: string },
  hooks: (g: CodeGraph) => Hook[],
  act: (s: PauseSession, st: PauseState, nth: number) => void,
  { threads = 2, ...extra }: { threads?: number } & Partial<RunInput> = {},
): Promise<{ seen: Pause[][]; all: Pause[]; r: RunResult; g: CodeGraph }> {
  const { dir, g, session, files } = await analyzed(name, lang.file, lang.text);
  const seen: Pause[][] = [];
  const all = new Map<string, Pause>(); // every pause, in the order they came
  let acted = 0;
  const pauses: PauseSession = new PauseSession({
    graph: g,
    hooks: hooks(g),
    onChange: (st) => {
      for (const p of st.paused) if (!all.has(p.key)) all.set(p.key, p);
      // act once all the process's threads stopped (the ticker stops at its next call)
      const origin = st.paused.filter((p) => p.why !== 'hold');
      if (!origin.length || origin.length + st.paused.filter((p) => p.why === 'hold').length < threads) return;
      if (seen.length > acted) return;
      seen.push(st.paused);
      const n = acted++;
      setTimeout(() => act(pauses, st, n), 10);
    },
    intervalMs: 20,
  });
  const entry = findEntries(g)[0];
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
    workDir: tmp(`${name}-run`),
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 30000,
    maxEvents: 200000,
    values: true,
    live: () => undefined,
    pauses,
    ...extra,
  });
  assert.ok(r.ok, `${lang.file} ran: ${r.notes.join('; ')}\n${r.output}`);
  return { seen, all: [...all.values()], r, g };
}

for (const L of LANGS) {
  describe(`hooks stop a ${L.lang} program`, { skip: !L.ok && `no ${L.lang} toolchain` }, () => {
    it('at a function when its condition holds, the other thread too; one step goes to the next call', async () => {
      const { seen, r, g } = await runWith(
        `cond-${L.lang}`,
        L,
        (g) => [{ id: 'h1', fn: fnId(g, 'work'), when: 'n >= 7 && name has "7"' }],
        (s, st, nth) => {
          const mine = st.paused.find((p) => p.why !== 'hold')!;
          if (nth === 0) setTimeout(() => s.step(mine.key), 600);
          else s.resume();
        },
      );
      assert.match(r.output, /sum 151/);
      assert.equal(seen.length, 2, 'stopped by the hook, then after one step');
      const [first, second] = seen;
      const hook = first.find((p) => p.why === 'hook')!;
      assert.equal(hook.hook, 'h1');
      assert.equal(hook.fn, fnId(g, 'work'));
      assert.equal(hook.at, 'call');
      assert.equal(argText(hook, 'n'), '7');
      assert.match(argText(hook, 'name') ?? '', /item7/);
      assert.deepEqual(hook.stack.slice(-2), [fnId(g, 'main'), fnId(g, 'work')]);
      assert.equal(hook.from, fnId(g, 'main'));
      // what the C/C++ extension's debugger is given to attach
      if (L.lang !== 'Python') assert.ok(hook.exe && path.isAbsolute(hook.exe) && fs.existsSync(hook.exe), `the program's file: ${hook.exe}`);
      const held = first.filter((p) => p.why === 'hold');
      assert.equal(held.length, 1, 'the ticker thread stopped too');
      assert.ok(held[0].stack.includes(fnId(g, 'ticker')) || held[0].fn === fnId(g, 'tick'), `held in the ticker: ${held[0].stack.join(' > ')} at ${held[0].fn}`);
      const step = second.find((p) => p.why === 'step')!;
      assert.ok(step, 'one step stopped again');
      assert.equal(step.fn, fnId(g, 'helper'));
      assert.equal(argText(step, 'x'), '7');
      assert.equal(step.th, hook.th);
      if (L.lang === 'Python') {
        const fr = hook.frames!;
        assert.equal(fr[0].fn, fnId(g, 'work'));
        assert.ok(fr[1].vars.some((v) => v[0] === 'total'), 'the caller\'s locals');
      }
      // the 600 ms stopped are in no call's time
      const tr = r.trace!;
      // the hooks' own files are the tracer's, not files the program uses
      const own = runEndpoints(tr).filter((e) => /(^|[\\/])(control|ev-[^\\/]*\.jsonl)$/.test(e.label));
      assert.deepEqual(own.map((e) => e.label), []);
      assert.ok(tr.durationNs < 500e6, `run without the time stopped: ${tr.durationNs / 1e6} ms`);
      assert.ok(r.notes.some((n) => /stopped by hooks 2×/.test(n)), r.notes.join('; '));
    });

    it('reads the arguments of the calls it watches when argument values are not recorded', async () => {
      const { seen, r, g } = await runWith(
        `noval-${L.lang}`,
        L,
        (g) => [{ id: 'h1', fn: fnId(g, 'work'), when: 'n >= 7 && name has "7"' }],
        (s) => s.resume(),
        { values: false },
      );
      assert.match(r.output, /sum 151/);
      assert.equal(seen.length, 1);
      const hook = seen[0].find((p) => p.why === 'hook')!;
      assert.equal(hook.fn, fnId(g, 'work'));
      assert.equal(argText(hook, 'n'), '7', JSON.stringify(hook));
      assert.ok(Object.values(r.trace!.args).every((a) => !a?.length), 'the trace itself has no values');
    });

    it('at one call (a wire) only, from the caller it names', async () => {
      const { seen, all, r, g } = await runWith(
        `wire-${L.lang}`,
        L,
        (g) => [{ id: 'w', fn: fnId(g, 'work'), from: fnId(g, 'other') }],
        (s) => s.resume(),
      );
      assert.match(r.output, /sum 151/);
      const show = (ps: Pause[]) => JSON.stringify(ps.map((p) => [p.why, p.th, p.at, p.fn, p.from]));
      assert.equal(seen.length, 1, JSON.stringify(seen.map(show)));
      // a pause let go holds no one: the threads that waited for it do not stop again on their way
      assert.equal(all.length, seen[0].length, show(all));
      const hook = seen[0].find((p) => p.why === 'hook')!;
      assert.equal(hook.from, fnId(g, 'other'));
      assert.equal(argText(hook, 'n'), '3');
      assert.match(argText(hook, 'name') ?? '', /other/);
    });

    for (const stopBy of ['signal', 'file'] as const) {
      it(`a stop (by ${stopBy}) while it is stopped ends it there, its trace whole`, { skip: stopBy === 'signal' && process.platform === 'win32' && 'no signal to send' }, async () => {
        const stop = new AbortController();
        const stopped = { from: 0, to: 0 };
        const { seen, r, g } = await runWith(
          `stop-${stopBy}-${L.lang}`,
          L,
          (g) => [{ id: 'h', fn: fnId(g, 'work') }],
          () => {
            stopped.from = Date.now();
            setTimeout(() => {
              stopped.to = Date.now();
              stop.abort();
            }, 600);
          },
          { finish: stop.signal, stopBy },
        );
        const ended = Date.now();
        assert.equal(seen.length, 1);
        assert.ok(ended - stopped.to < 15000);
        const tr = r.trace!;
        assert.equal(tr.exit.stopped, true, JSON.stringify(tr.exit));
        assert.equal(tr.exit.stopSignal, 'SIGTERM', `ended by the runtime, not killed: ${JSON.stringify(tr.exit)}`);
        const ran = new Set(tr.calls.filter(([, n]) => n > 0).map(([f]) => tr.fns[f].id));
        assert.ok(ran.has(fnId(g, 'work')), 'the call it stopped at is in the trace');
        assert.ok(!ran.has(fnId(g, 'helper')), 'nothing after it ran');
        assert.ok(tr.durationNs / 1e6 < stopped.to - stopped.from, `the time stopped is in no call's time: ${tr.durationNs / 1e6} ms`);
        assert.ok(tr.prof?.cal, 'what tracing costs a call was measured');
      });
    }

    it('the time limit waits while the program is stopped', async () => {
      const { seen, r } = await runWith(
        `limit-${L.lang}`,
        L,
        (g) => [{ id: 'h', fn: fnId(g, 'other') }],
        (s) => setTimeout(() => s.resume(), 2500),
        { timeoutMs: 2000 },
      );
      assert.equal(seen.length, 1);
      assert.ok(!r.notes.some((n) => /stopped after/.test(n)), r.notes.join('; '));
      assert.match(r.output, /sum 151/);
    });
  });
}

// one function per condition, all called with the same arguments: where each runtime stopped must be where the
// reference (hooks.ts evalCondition) says, on the arguments the trace recorded
const CONDITIONS = [
  'n > 2',
  'name has "b" && n != 4',
  'len(name) >= 4 or flag',
  '!flag && ratio < 0.5',
  'name == "abc"',
  'name < "b"',
  'ratio >= 1.5',
  'name == None',
];
const CALLS: [number, string | null, boolean, number][] = [
  [0, 'abc', false, 0.25],
  [3, 'b', true, 1.5],
  [4, 'xbz', false, 0.75],
  [5, 'zz', true, 2.0],
  [2, null, false, 0.0],
  [7, 'abcd', false, 0.5],
];

function conditionProgram(lang: 'C' | 'C++' | 'Python'): string {
  const k = CONDITIONS.map((_, i) => i);
  if (lang === 'Python') {
    const calls = CALLS.map(([n, s, f, r]) => k.map((i) => `    probe${i}(${n}, ${s === null ? 'None' : JSON.stringify(s)}, ${f ? 'True' : 'False'}, ${r})`).join('\n')).join('\n');
    return k.map((i) => `def probe${i}(n, name, flag, ratio):\n    return n\n\n\n`).join('') + `def main():\n${calls}\n\n\nif __name__ == "__main__":\n    main()\n`;
  }
  const calls = CALLS.map(([n, s, f, r]) => k.map((i) => `  probe${i}(${n}, ${s === null ? '0' : JSON.stringify(s)}, ${f ? 1 : 0}, ${r});`).join('\n')).join('\n');
  const head = lang === 'C' ? '#include <stdbool.h>\n' : '';
  return head + k.map((i) => `int probe${i}(int n, const char *name, bool flag, double ratio) { (void)name; (void)flag; (void)ratio; return n; }\n`).join('') + `int main() {\n${calls}\n  return 0;\n}\n`;
}

for (const L of LANGS) {
  describe(`hook conditions decide the same in ${L.lang}`, { skip: !L.ok && `no ${L.lang} toolchain` }, () => {
    it('stops where the reference says, on the recorded arguments', async () => {
      const lang = L.lang as 'C' | 'C++' | 'Python';
      const prog = { file: L.file, text: conditionProgram(lang) };
      const { seen, r, g } = await runWith(
        `conds-${L.lang}`,
        prog,
        (g) => CONDITIONS.map((when, i) => ({ id: `c${i}`, fn: fnId(g, `probe${i}`), when })),
        (s) => s.resume(),
        { threads: 1 },
      );
      const tr = r.trace!;
      const want: string[] = [];
      const fnOf = new Map(CONDITIONS.map((_, i) => [fnId(g, `probe${i}`), i]));
      for (let k = 0; k < tr.spans.t.length; k++) {
        const i = fnOf.get(tr.fns[tr.spans.fn[k]]?.id ?? '');
        if (i === undefined) continue;
        const args = tr.args[k] ?? [];
        const rp = parseCondition(CONDITIONS[i]);
        assert.ok('rpn' in rp);
        if (evalCondition(rp.rpn, args)) want.push(`c${i} ${args.map((a) => a[2]).join(' ')}`);
      }
      const got = seen.map((ps) => ps.find((p) => p.why === 'hook')!).map((p) => `${p.hook} ${(p.args ?? []).map((a) => a[2]).join(' ')}`);
      assert.deepEqual(got, want);
      assert.ok(want.length >= 12, `enough stops to tell: ${want.length}`);
    });
  });
}

/**
 * The debuggers "Debug" attaches with (src/host/hooks.ts: CodeLLDB, or the C/C++ extension with gdb on Linux and lldb
 * on macOS), here from their command lines, each asked for every thread's stack.
 */
/** Debuggers attached by hand: every thread's stack, the command read from a file (a command line's quoting differs by system). */
const DEBUGGERS: { name: string; on: NodeJS.Platform[]; command: string; stacks: (pid: number, script: string) => string[] }[] = [
  { name: 'gdb', on: ['linux', 'win32'], command: 'thread apply all bt', stacks: (pid, script) => ['-p', String(pid), '-batch', '-nx', '-x', script] },
  { name: 'lldb', on: ['linux', 'darwin', 'win32'], command: 'thread backtrace all', stacks: (pid, script) => ['-p', String(pid), '--batch', '-s', script] },
];

for (const D of DEBUGGERS) {
  const usable = D.on.includes(process.platform) && spawnSync(D.name, ['--version']).status === 0;
  for (const L of LANGS.filter((x) => x.lang !== 'Python')) {
    const why = !D.on.includes(process.platform) ? `${D.name} attaches here on ${D.on.join(', ')}` : !usable ? `${D.name} does not run here` : !L.ok && `no ${L.lang} compiler`;
    describe(`${D.name} attaches to a stopped ${L.lang} program`, { skip: why }, () => {
      it('sees the thread where the hook stopped it', async () => {
        let bt = '';
        const { seen, r } = await runWith(
          `${D.name}-${L.lang}`,
          L,
          (g) => [{ id: 'h', fn: fnId(g, 'other') }],
          (s, st) => {
            const p = st.paused.find((x) => x.why === 'hook')!;
            const script = path.join(tmp(`${D.name}-${L.lang}-script`), 'stacks');
            fs.writeFileSync(script, `${D.command}\n`);
            const out = spawnSync(D.name, D.stacks(p.pid, script), { encoding: 'utf8', timeout: 60000 });
            bt = out.stdout + out.stderr;
            s.resume();
          },
        );
        assert.equal(seen.length, 1);
        assert.match(bt, /\bother\b/, bt);
        assert.match(r.output, /sum 151/);
      });
    });
  }
}

describe('hooks: the control file, placing and the time limit', () => {
  it('tells the programs what it could not write the first time', async () => {
    // on Windows a file cannot be replaced while a program has it open, as the runtimes do every 50 ms to read it
    const dir = tmp('control');
    const control = path.join(dir, 'control');
    const g = { files: [], entities: [], relations: [] } as unknown as CodeGraph;
    const s = new PauseSession({ graph: g, hooks: [], onChange: () => undefined, intervalMs: 5 });
    s.begin(dir);
    try {
      assert.match(fs.readFileSync(control, 'utf8'), /^cgc 1 1\n(.*\n)*run 0\n/);
      fs.rmSync(control);
      fs.mkdirSync(control); // nothing can take its place now
      s.resume();
      s.tick();
      fs.rmdirSync(control);
      for (let i = 0; i < 400 && !fs.existsSync(control); i++) await new Promise((done) => setTimeout(done, 5));
      assert.match(fs.readFileSync(control, 'utf8'), /^cgc 1 2\n(.*\n)*run 1\n/, 'the resume reached it');
    } finally {
      s.end();
    }
    assert.ok(!fs.existsSync(control), 'gone with the run');
  });

  it('places C/C++ hooks by function ids, Python ones by where the function is', async () => {
    const { g } = await analyzed('place', 'prog.py', PY_PROGRAM);
    const work = fnId(g, 'work');
    const { hooks, unplaced } = placeHooks(
      [
        { id: 'a', fn: work, when: 'n > 1' },
        { id: 'b', fn: work, when: 'n >' },
        { id: 'c', fn: 'nope' },
        { id: 'd', fn: work, off: true },
      ],
      g,
      undefined,
    );
    assert.deepEqual(unplaced, ['b', 'c']);
    assert.equal(hooks.length, 1);
    assert.deepEqual(hooks[0], { id: 'a', by: 'place', callee: { file: 'prog.py', line: 11, name: 'work', qual: 'prog.work' }, caller: undefined, rpn: ['a:n', 'n:1', '>'] });
    const functions = new FunctionTable([
      { id: 'cc:main', name: 'main' },
      { id: 'cc:work', name: 'work' },
      { id: 'cc:work', name: 'work' },
    ]);
    const c = placeHooks([{ id: 'x', fn: 'cc:work', from: 'cc:main' }], { ...g, entities: [{ id: 'cc:work', kind: 'function', name: 'work', qname: 'work', lang: 'c', def: { file: 'a.c', line: 1 } }, { id: 'cc:main', kind: 'function', name: 'main', qname: 'main', lang: 'c', def: { file: 'a.c', line: 5 } }] } as CodeGraph, functions);
    assert.deepEqual(c.hooks.map((h) => (h.by === 'number' ? [h.callee, h.caller] : [])), [[1, 0], [2, 0]]);
    assert.equal(newHookId([{ id: 'h1', fn: '' }, { id: 'h3', fn: '' }]), 'h2');
  });

  it('counts only the time the program runs', async () => {
    let paused = true;
    let fired = 0;
    const t0 = Date.now();
    await new Promise<void>((done) => {
      runningTimer(300, () => paused, () => {
        fired = Date.now() - t0;
        done();
      });
      setTimeout(() => (paused = false), 400);
    });
    assert.ok(fired >= 650, `fired after ${fired} ms`);
  });
});
