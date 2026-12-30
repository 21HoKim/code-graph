/**
 * A run of several processes, in every language: a child made by `fork` writes a trace of its own, which goes on in the
 * calls of its parent's it was made in, and a process that ends without its main function returning (`_exit`, `exec`, a
 * daemon that closed every descriptor) leaves a whole one. A stop reaches all of them. And how their traces are read
 * together: names, what the run ended with, who talked to whom.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import type { Hook } from '../src/core/runtime/hooks';
import type { LiveUpdate } from '../src/core/runtime/live';
import { PauseSession } from '../src/core/runtime/pauses';
import { findProcesses, hasEnded, headerOf, processNames, readProcesses, traceFiles } from '../src/core/runtime/processes';
import { findEntries, runAndTrace, type RunInput } from '../src/core/runtime/runner';
import { PROCESS_FUNCTIONS } from '../src/core/runtime/shims';
import { recordedCalls, type RunTrace } from '../src/core/runtime/trace';
import { detectToolchain } from '../src/core/verify/toolchain';
import { atOnce } from '../src/shared/slices';
import { CACHE, lives } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const windows = process.platform === 'win32';
const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `cg-processes-${name}-`));

/**
 * One program, the same in each language. Its first argument says what it does:
 * - `children`: calls `child`, then makes five children, one after another, each of which calls it too and ends in
 *   another way, and prints their statuses
 * - `leave`: ends by `_exit(7)`, in the middle of a call
 * - `become`: runs itself again in its place, which ends with 3
 * - `background`: becomes a daemon (two forks, a session of its own, every descriptor closed), which works on after the
 *   program ended, and writes into the file named by the second argument which descriptor that file was given
 * - `forever`: a child that ends by itself, then another one, and a grandchild in a session of its own: these work until
 *   they are stopped
 */
interface Sample {
  lang: string;
  file: string;
  ok: boolean;
  text: string[];
}

const C_FAMILY = (cpp: boolean): string[] => {
  const std = cpp ? 'std::' : '';
  return [
    '#define _GNU_SOURCE',
    ...(cpp ? ['#include <cstdio>', '#include <cstdlib>', '#include <cstring>'] : ['#include <stdio.h>', '#include <stdlib.h>', '#include <string.h>']),
    '#include <fcntl.h>',
    '#include <sys/wait.h>',
    '#include <unistd.h>',
    ...(cpp
      ? ['namespace job {', 'struct Worker {', '  int by;', '  int work(int n) const { int s = 0; for (int i = 0; i < n; i++) s += i * by; return s; }', '};', '}', 'static int work(int n) { return job::Worker{1}.work(n); }']
      : ['static int work(int n) { int s = 0; for (int i = 0; i < n; i++) s += i; return s; }']),
    'static int child(int k) {',
    '  work(k);',
    '  if (k == 1) _exit(11);',
    `  if (k == 2) ${std}exit(12);`,
    '  if (k == 3) { execl("/no/such/program", "x", (char *)0); _exit(13); }',
    '  if (k == 4) execl("/bin/sh", "sh", "-c", "exit 14", (char *)0);',
    '  return 15;',
    '}',
    'static int each(void) {',
    '  child(0);',
    '  for (int k = 1; k <= 5; k++) {',
    '    pid_t p = fork();',
    '    if (p == 0) return child(k);',
    '    int st = 0;',
    '    waitpid(p, &st, 0);',
    `    ${std}printf("%d ", WIFEXITED(st) ? WEXITSTATUS(st) : -1);`,
    `    ${std}fflush(stdout);`,
    '  }',
    '  return 0;',
    '}',
    'static void leave(void) { work(2); _exit(7); }',
    'static int background(const char *log) {',
    '  if (fork() > 0) _exit(0);',
    '  setsid();',
    `  if (fork() > 0) ${std}exit(0);`,
    '  for (int fd = 0; fd < 2000; fd++) close(fd);',
    '  int out = open(log, O_CREAT | O_TRUNC | O_WRONLY, 0644);',
    '  char b[32];',
    `  int n = ${std}snprintf(b, sizeof b, "descriptor %d\\n", out);`,
    '  int s = work(4);',
    '  usleep(600000);', // a few live updates long
    '  return write(out, b, (size_t)n) == n ? s : 1;',
    '}',
    'static int forever(void) {',
    '  if (fork() == 0) { work(1); _exit(3); }',
    '  wait(0);',
    '  if (fork() == 0 && fork() == 0) setsid();',
    '  for (;;) { work(5); usleep(2000); }',
    '}',
    'int main(int argc, char **argv) {',
    '  const char *how = argc > 1 ? argv[1] : "";',
    `  if (!${std}strcmp(how, "children")) return each();`,
    `  if (!${std}strcmp(how, "leave")) leave();`,
    `  if (!${std}strcmp(how, "become")) { work(1); execl(argv[0], argv[0], "again", (char *)0); }`,
    `  if (!${std}strcmp(how, "again")) return work(3);`,
    `  if (!${std}strcmp(how, "background")) return background(argv[2]);`,
    `  if (!${std}strcmp(how, "forever")) return forever();`,
    '  return 1;',
    '}',
  ];
};

const SAMPLES: Sample[] = [
  { lang: 'C', file: 'prog.c', ok: !!tc.cc, text: C_FAMILY(false) },
  { lang: 'C++', file: 'prog.cpp', ok: !!tc.cxx, text: C_FAMILY(true) },
  {
    lang: 'Python',
    file: 'prog.py',
    ok: !!tc.python,
    text: [
      'import os, sys, time',
      'def work(n):',
      '    return sum(range(n))',
      'def child(k):',
      '    work(k)',
      '    if k == 1:',
      '        os._exit(11)',
      '    if k == 2:',
      '        sys.exit(12)',
      '    if k == 3:',
      '        try:',
      '            os.execv("/no/such/program", ["x"])',
      '        except OSError:',
      '            os._exit(13)',
      '    if k == 4:',
      '        os.execl("/bin/sh", "sh", "-c", "exit 14")',
      '    return 15',
      'def each():',
      '    child(0)',
      '    for k in range(1, 6):',
      '        p = os.fork()',
      '        if p == 0:',
      '            return child(k)',
      '        st = os.waitpid(p, 0)[1]',
      '        print(st >> 8 if os.WIFEXITED(st) else -1, end=" ", flush=True)',
      '    return 0',
      'def leave():',
      '    work(2)',
      '    os._exit(7)',
      'def background(log):',
      '    if os.fork() > 0:',
      '        os._exit(0)',
      '    os.setsid()',
      '    if os.fork() > 0:',
      '        sys.exit(0)',
      '    for fd in range(2000):',
      '        try:',
      '            os.close(fd)',
      '        except OSError:',
      '            pass',
      '    out = os.open(log, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o644)',
      '    s = work(4)',
      '    time.sleep(0.6)',
      '    os.write(out, b"descriptor %d\\n" % out)',
      '    return s',
      'def forever():',
      '    if os.fork() == 0:',
      '        work(1)',
      '        os._exit(3)',
      '    os.wait()',
      '    if os.fork() == 0 and os.fork() == 0:',
      '        os.setsid()',
      '    while True:',
      '        work(5)',
      '        time.sleep(0.002)',
      'def command():', // (sys.orig_argv: from Python 3.10 on)
      '    try:',
      '        with open("/proc/self/cmdline") as f:',
      '            return f.read().split("\\0")[:-1]',
      '    except OSError:',
      '        return sys.orig_argv',
      'def main(how, *rest):',
      '    if how == "children":',
      '        return each()',
      '    if how == "leave":',
      '        leave()',
      '    if how == "become":',
      '        work(1)',
      '        os.execv(sys.executable, [*command()[:-1], "again"])',
      '    if how == "again":',
      '        return work(3)',
      '    if how == "background":',
      '        return background(*rest)',
      '    return forever()',
      'if __name__ == "__main__":',
      '    sys.exit(main(*sys.argv[1:]))',
    ],
  },
];

async function traced(s: Sample, args: string[], extra: (g: CodeGraph) => Partial<RunInput> = () => ({})): Promise<{ tr: RunTrace; notes: string[]; output: string; g: CodeGraph }> {
  const dir = tmp(s.lang.replace(/\W/g, 'x'));
  fs.writeFileSync(path.join(dir, s.file), s.text.join('\n') + '\n');
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  const r = await runAndTrace({
    root: dir,
    graph: g,
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
    entry: findEntries(g)[0],
    args,
    toolchain: tc,
    includePaths: session.includePaths,
    buildFlags: [],
    linkFlags: [],
    runtimeDir: path.join(ROOT, 'runtime'),
    workDir: tmp('work'),
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 60000,
    maxEvents: 200000,
    values: true,
    ...extra(g),
  });
  assert.ok(r.trace, `${r.notes.join('\n')}\n${r.output}`);
  return { tr: r.trace, notes: r.notes, output: r.output, g };
}

/** How often each process called each function, by name, and the calls it only goes on in ("in"). */
function byProcess(tr: RunTrace): { code: number | null; calls: Record<string, number>; within: string[] }[] {
  const name = (i: number) => tr.fns[tr.spans.fn[i]].name;
  const inherited = new Set(tr.spans.inherited);
  const of = (threads: readonly number[]) => {
    const calls = new Map<string, number>();
    const within: string[] = [];
    tr.spans.th.forEach((th, i) => {
      if (!threads.includes(th)) return;
      if (inherited.has(i)) within.push(name(i));
      else calls.set(name(i), (calls.get(name(i)) ?? 0) + 1);
    });
    return { calls: Object.fromEntries(calls), within };
  };
  if (!tr.procs) return [{ code: tr.exit.code, ...of(tr.threads.map((t) => t.id)) }];
  return tr.procs.map((p) => ({ code: p.exit.code, ...of(p.threads) }));
}

const calls = (tr: RunTrace, name: string): number => tr.calls.filter(([f]) => tr.fns[f].name === name).reduce((sum, [, n]) => sum + n, 0);

for (const s of SAMPLES) {
  /** Around `main`: a Python module's own code is a call too. */
  const outer = s.lang === 'Python' ? ['<module>', 'main'] : ['main'];
  /** What a call of `work` is: C++ goes on to a member function. */
  const work: Record<string, number> = s.lang === 'C++' ? { work: 1, 'job::Worker::work': 1 } : { work: 1 };
  /** The status of a child that calls `exit` or returns from `main`, in its own trace: of the C libraries, glibc alone
   *  tells it to what is registered for the end. */
  const told = (code: number): number | null => (s.lang === 'Python' || process.platform === 'linux' ? code : null);

  describe(`the processes of a ${s.lang} program`, { skip: (!s.ok && `no ${s.lang} toolchain`) || (windows && 'no fork') }, () => {
    it('each writes a trace of its own, whole however it ended, in the calls it was made in', async () => {
      const { tr, output } = await traced(s, ['children']);
      assert.match(output, /11 12 13 14 15/);
      assert.equal(tr.exit.code, 0);
      const child = { calls: { child: 1, ...work }, within: [...outer, 'each'] };
      assert.deepEqual(byProcess(tr), [
        { code: 0, calls: { ...Object.fromEntries(outer.map((f) => [f, 1])), each: 1, ...child.calls }, within: [] },
        { code: 11, ...child },
        { code: told(12), ...child },
        { code: 13, ...child },
        { code: null, ...child }, // another program from then on: how that ended is not its own
        { code: told(15), ...child },
      ]);
      // each call is counted once, and the calls the children go on in are their parent's
      assert.deepEqual(['main', 'each', 'child', 'work'].map((f) => calls(tr, f)), [1, 1, 6, 6]);
      assert.equal(recordedCalls(tr.spans), tr.spans.t.length - 5 * (outer.length + 1));
      const wire = (a: string, b: string) => {
        const on = (rows: number[][]) => rows.filter(([x, y]) => tr.fns[x]?.name === a && tr.fns[y].name === b);
        return { calls: on(tr.edges).reduce((n, e) => n + e[3], 0), timed: on(tr.prof!.edges).reduce((n, e) => n + e[2], 0) };
      };
      assert.deepEqual(wire('each', 'child'), { calls: 6, timed: 6 }, 'the call that made it, on the wire from its caller');
      assert.deepEqual(wire('child', 'work'), { calls: 6, timed: 6 });
      assert.deepEqual(wire('main', 'each'), { calls: 1, timed: 1 });
      // one timeline: a child begins while its parent is in `each`, and after the child before it
      const starts = tr.procs!.map((p) => Math.min(...tr.spans.th.flatMap((th, i) => (p.threads.includes(th) ? [tr.spans.t[i]] : []))));
      assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
      assert.ok(tr.prof!.fns.every((f) => f[2] >= 0 && f[3] >= 0), 'no time of a call is below nothing');
      assert.ok(tr.procs!.every((p, i) => p.name === tr.procs![0].name.replace(/#\d+$/, `#${p.pid}`) && p.pid !== tr.procs![(i + 1) % 6].pid), tr.procs!.map((p) => p.name).join());
    });

    it('a program that ends by _exit has its end, and one that becomes another goes on as that', async () => {
      const left = await traced(s, ['leave']);
      assert.deepEqual([left.tr.exit.code, left.tr.procs, calls(left.tr, 'leave'), calls(left.tr, 'work')], [7, undefined, 1, 1]);
      assert.ok(left.tr.prof?.cal, 'what tracing costs a call was measured');
      const became = await traced(s, ['become']);
      assert.equal(became.tr.exit.code, 3);
      assert.deepEqual(byProcess(became.tr).map((p) => [p.calls.main, p.calls.work, p.within.length]), [[1, 1, 0], [1, 1, 0]]);
      const [a, b] = became.tr.procs!;
      assert.equal(a.pid, b.pid, 'the same process');
      assert.equal(b.name, `${a.name} (2)`);
    });

    it('a daemon is followed to its end, live too, and gets the descriptors it would get untraced', async () => {
      const log = path.join(tmp('log'), 'log.txt');
      const updates: LiveUpdate[] = [];
      const { tr } = await traced(s, ['background', log], () => ({ live: (u) => updates.push(u) }));
      assert.equal(fs.readFileSync(log, 'utf8'), 'descriptor 0\n');
      assert.equal(tr.exit.code, 0, "the program's own end, not its daemon's");
      assert.deepEqual(byProcess(tr).map((p) => [p.code, p.calls.work ?? 0]), [[0, 0], [told(0), 0], [told(6), 1]]);
      // it closed every descriptor there may be: the runtime's files are none of the program's
      const daemon = tr.procs!.at(-1)!.name;
      const shown = updates.flatMap((u) => u.procs?.filter((p) => p.name === daemon) ?? []);
      assert.ok(shown.some((p) => p.calls > 0 && p.threads === 1 && !p.ended), JSON.stringify(shown));
    });

    it('a stop reaches every one that runs, whatever session it is in; one that had ended by itself was not stopped', async () => {
      const { tr, notes } = await traced(s, ['forever'], () => ({ timeoutMs: 1500 }));
      assert.ok(notes.some((n) => /stopped after/.test(n)), notes.join('; '));
      const [first, over, ...others] = tr.procs!;
      assert.deepEqual([over.exit.code, over.exit.timedOut, over.exit.stopSignal], [3, undefined, undefined], JSON.stringify(over));
      assert.equal(others.length, 2);
      for (const p of [first, ...others]) {
        assert.equal(p.exit.timedOut, true, JSON.stringify(p));
        assert.equal(p.exit.stopSignal, 'SIGTERM', `ended by the runtime, its trace whole: ${JSON.stringify(p)}`);
        assert.ok(!lives(p.pid!), `${p.name} runs on`);
      }
      assert.ok(byProcess(tr).every((p) => p.code === 3 || p.calls.work > 10), JSON.stringify(byProcess(tr)));
    });

    it('the live view and hooks follow a child as they do its parent', async () => {
      const updates: LiveUpdate[] = [];
      const seen: { proc?: string; fn: string; stack: string[] }[] = [];
      const { tr, g } = await traced(s, ['children'], (graph) => {
        const child = graph.entities.find((e) => e.kind === 'function' && e.name === 'child')!.id;
        const hooks: Hook[] = [{ id: 'h', fn: child, when: 'k == 5' }];
        const pauses: PauseSession = new PauseSession({
          graph,
          hooks,
          intervalMs: 20,
          onChange: (st) => {
            const at = st.paused.find((p) => p.why === 'hook');
            if (!at || seen.length) return;
            seen.push({ proc: at.proc, fn: at.fn, stack: at.stack });
            setTimeout(() => pauses.resume(), 700); // a few live updates long
          },
        });
        return { pauses, live: (u) => updates.push(u) };
      });
      assert.equal(seen.length, 1);
      const id = (name: string) => g.entities.find((e) => e.kind === 'function' && e.name === name)!.id;
      assert.deepEqual([seen[0].fn, seen[0].stack.slice(-3)], [id('child'), [id('main'), id('each'), id('child')]]);
      const last = tr.procs!.at(-1)!;
      assert.equal(last.exit.code, told(15));
      assert.equal(seen[0].proc, last.name, 'the stopped thread says which process it is in');
      const names = new Set(updates.flatMap((u) => u.procs?.map((p) => p.name) ?? []));
      assert.ok(names.has(last.name), [...names].join());
    });
  });
}

describe('a C program on Windows that ends without returning from main', { skip: !windows && 'Windows only' }, () => {
  const text = [
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    '#include <windows.h>',
    'static int work(int n) { return n * 2; }',
    'int main(int argc, char **argv) {',
    '  work(1);',
    '  const char *how = argc > 1 ? argv[1] : "";',
    '  if (!strcmp(how, "_exit")) _exit(7);',
    '  if (!strcmp(how, "ExitProcess")) ExitProcess(8);',
    '  return 1;',
    '}',
  ];
  for (const [how, code] of [['_exit', 7], ['ExitProcess', 8]] as const)
    it(how, { skip: !tc.cc && 'no C toolchain' }, async () => {
      const { tr } = await traced({ lang: 'C', file: 'prog.c', ok: true, text }, [how]);
      assert.deepEqual([tr.exit.code, calls(tr, 'work')], [code, 1]);
      assert.ok(tr.prof?.cal, 'its end is written: what tracing costs a call was measured');
    });
});

describe('the traces of several processes', () => {
  const graph = { root: '/x', files: [], entities: [], calls: [], includes: [], diagnostics: [] } as unknown as CodeGraph;
  const header = (h: Record<string, unknown>) => JSON.stringify({ k: 'h', schema: 'code-graph-trace/1', lang: 'c', root: '/x', clock: 'ns', ...h });
  const write = (dir: string, name: string, lines: unknown[]): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
    return file;
  };
  const f = { k: 'f', id: 0, name: 'f', file: 'a.c', line: 1 };
  const cal = [100, 100, 100, 20, 30, 10, 5];

  it('are found in the order they were made, and their first line is read however long it is', () => {
    const dir = tmp('files');
    for (const n of ['trace.jsonl.10', 'trace.jsonl', 'trace.jsonl.2', 'stop', 'trace.json', 'other.jsonl']) fs.writeFileSync(path.join(dir, n), '');
    assert.deepEqual(traceFiles(dir).map((x) => path.basename(x)), ['other.jsonl', 'trace.jsonl', 'trace.jsonl.2', 'trace.jsonl.10']);
    assert.deepEqual(traceFiles(path.join(dir, 'none')), []);
    const long = write(dir, 'long.jsonl', [header({ pid: 3, argv: ['x'.repeat(100000)] }), f]);
    assert.equal(headerOf(long)?.pid, 3);
    assert.equal(headerOf(write(dir, 'cut.jsonl', ['{"k":"h","pid":']))?.pid, undefined);
    assert.equal(headerOf(path.join(dir, 'none.jsonl')), undefined);
  });

  it('are named after their program and number, in the container they ran in where there is one', () => {
    const h = (exe: string, pid: number) => ({ k: 'h', exe, pid, lang: 'c' });
    assert.deepEqual(processNames(undefined, [h('server', 12)]), ['server#12']);
    assert.deepEqual(processNames('api', [h('server', 12)]), ['api']);
    assert.deepEqual(processNames('api', [h('server', 12), h('server', 13)]), ['api/server#12', 'api/server#13']);
    // a process that became another program (or itself again) keeps its number
    assert.deepEqual(processNames(undefined, [h('a', 12), h('a', 12), h('b', 12)]), ['a#12', 'a#12 (2)', 'b#12']);
    assert.deepEqual(processNames(undefined, [{ k: 'h', lang: 'python', pid: 5 }, undefined]), ['python#5', 'program#?']);
  });

  it('a child has the cost of a traced call from its parent, which measured it', () => {
    const dir = tmp('cal');
    const prof = { k: 'prof', fns: [[0, 2, 1000, 1000, 500, 1000, 2, 400, 0, 1]], edges: [[-1, 0, 2, 1000, 0, 2]], threads: [[1, 900]] };
    const events = [f, { k: 't', id: 1, name: 'main' }, ['c', 10, 1, 0], ['r', 500, 1, 0], ['c', 600, 1, 0], ['r', 1100, 1, 0]];
    const parent = write(dir, 'trace.jsonl', [header({ pid: 10, ppid: 1, mono: 1000, wall: 5000 }), ...events, { ...prof, cal }, { k: 'end', t: 1200, exit: 0 }]);
    const child = write(dir, 'trace.jsonl.1', [header({ pid: 11, ppid: 10, mono: 1100, wall: 5100 }), ...events, prof, { k: 'end', t: 1200, exit: 0 }]);
    const read = atOnce(readProcesses(findProcesses([child, parent]), graph, () => ({})));
    assert.deepEqual(read.map((p) => [p.header?.pid, p.started]), [[10, false], [11, true]]);
    assert.ok(read[0].trace.prof?.cal);
    assert.deepEqual(read[1].trace.prof?.cal, read[0].trace.prof?.cal);
  });

  it('a process has ended once its trace has its last record, by whichever runtime', () => {
    const dir = tmp('ended');
    const long = Array.from({ length: 400 }, (_, i) => ['c', i, 1, 0]);
    const over = write(dir, 'trace.jsonl', [header({ pid: 1 }), ...long, { k: 'end', t: 500, exit: 0 }]);
    assert.ok(hasEnded(over));
    fs.writeFileSync(over, fs.readFileSync(over, 'utf8').replace('"k":"end"', '"k": "end"'));
    assert.ok(hasEnded(over), 'as Python writes it');
    assert.ok(!hasEnded(write(dir, 'trace.jsonl.1', [header({ pid: 2 }), ...long])));
    fs.writeFileSync(over, fs.readFileSync(over, 'utf8').slice(0, -1));
    assert.ok(!hasEnded(over), 'it is just writing it');
  });
});

describe('what the C runtime stands in for so that every process has a whole trace', () => {
  it('is what traced programs export, and nothing else', () => {
    const src = fs.readFileSync(path.join(ROOT, 'runtime', 'c', 'cg_proc.c'), 'utf8');
    const defined = [...src.matchAll(/^CGT_STAND_IN (?:__attribute__\(\(noreturn\)\) )?\w+ (\w+)\(/gm)].map((m) => m[1]);
    // closing and moving descriptors: cg_io.c's where it follows them (IO_FUNCTIONS)
    const descriptors = ['close', 'dup2'];
    assert.deepEqual(defined.filter((n) => !descriptors.includes(n)).sort(), [...PROCESS_FUNCTIONS].sort());
    assert.deepEqual(defined.filter((n) => descriptors.includes(n)), descriptors);
  });
});
