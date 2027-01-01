/**
 * How a traced program ends while its threads are in the middle of something, in every language: asked to (a stop signal,
 * or a file where there is none to send), or because its main function returns. Its trace is whole, with what tracing
 * cost it measured, and a program that takes the signal itself gets it as it does untraced.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import { detectToolchain } from '../src/core/verify/toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const windows = process.platform === 'win32';

/** A program in each language, in one file: every one does the same, and with the argument `once` ends after a few calls. */
interface Sample {
  lang: string;
  file: string;
  ok: boolean;
  /** Threads that make short calls and write to a file, for good: whenever it ends, some of it is being recorded. With the
   *  argument `leave` its main function returns after a while, the other threads as they are. */
  busy: string[];
  /** A thread of its own waits for SIGTERM; then the program says goodbye and returns. */
  waits: string[];
}

const C_BUSY = [
  '#include <pthread.h>',
  '#include <stdio.h>',
  'static volatile long sink;',
  'static int add(int a, int b) { return a + b; }',
  'static const char *name_of(int i) { return i % 2 ? "odd" : "even"; }',
  'static int limit;',
  'static void *work(void *arg) {',
  '  FILE *out = (FILE *)arg;',
  '  for (int i = 0; !limit || i < limit; i++) {',
  '    sink = sink + add(i, 1) + name_of(i)[0];',
  '    if (i % 100 == 0) { fputs(name_of(i), out); fflush(out); }',
  '  }',
  '  return 0;',
  '}',
  'int main(int argc, char **argv) {',
  "  int leave = argc > 1 && argv[1][0] == 'l';",
  '  limit = argc > 1 && !leave ? 10 : 0;',
  '  FILE *out = tmpfile();',
  '  if (!out) out = stdout;',
  '  pthread_t th[3];',
  '  for (int i = 0; i < 3; i++) pthread_create(&th[i], 0, work, out);',
  '  for (int i = 0; leave && i < 3000; i++) sink = sink + add(i, 2);',
  '  if (leave) return 0;',
  '  work(out);',
  '  for (int i = 0; i < 3; i++) pthread_join(th[i], 0);',
  '  return 0;',
  '}',
];

const SAMPLES: Sample[] = [
  {
    lang: 'C',
    file: 'prog.c',
    ok: !!tc.cc,
    busy: C_BUSY,
    waits: [
      '#include <pthread.h>',
      '#include <signal.h>',
      '#include <stdio.h>',
      '#include <unistd.h>',
      'static volatile int got;',
      'static int next(int i) { return i + 1; }',
      'static void *on_stop(void *arg) { int sig = 0; sigwait((sigset_t *)arg, &sig); got = sig; return 0; }',
      'int main(int argc, char **argv) {',
      '  sigset_t s;',
      '  (void)argv;',
      '  sigemptyset(&s);',
      '  sigaddset(&s, SIGTERM);',
      '  pthread_sigmask(SIG_BLOCK, &s, 0);',
      '  pthread_t th;',
      '  pthread_create(&th, 0, on_stop, &s);',
      '  if (argc > 1) pthread_kill(th, SIGTERM);',
      '  for (int i = 0; !got; i = next(i)) usleep(1000);',
      '  pthread_join(th, 0);',
      '  printf("bye %d\\n", (int)got);',
      '  return 0;',
      '}',
    ],
  },
  {
    lang: 'C++',
    file: 'prog.cpp',
    ok: !!tc.cxx,
    busy: [
      '#include <atomic>',
      '#include <cstdio>',
      '#include <string>',
      '#include <thread>',
      '#include <vector>',
      'static std::atomic<long> sink{0};',
      'static int limit;',
      'struct Adder {',
      '  int by = 1;',
      '  int add(int a) const { return a + by; }',
      '  std::string name(int i) const { return i % 2 ? "odd" : "even"; }',
      '};',
      'static void work(std::FILE *out) {',
      '  Adder a;',
      '  for (int i = 0; !limit || i < limit; i++) {',
      '    sink += a.add(i) + a.name(i)[0];',
      '    if (i % 100 == 0) { std::fputs(a.name(i).c_str(), out); std::fflush(out); }',
      '  }',
      '}',
      'int main(int argc, char **argv) {',
      "  const bool leave = argc > 1 && argv[1][0] == 'l';",
      '  limit = argc > 1 && !leave ? 10 : 0;',
      '  std::FILE *out = std::tmpfile();',
      '  if (!out) out = stdout;',
      '  std::vector<std::thread> th;',
      '  for (int i = 0; i < 3; i++) th.emplace_back(work, out);',
      '  Adder a;',
      '  for (int i = 0; leave && i < 3000; i++) sink += a.add(i);',
      '  if (leave) {',
      '    for (auto &t : th) t.detach();',
      '    return 0;',
      '  }',
      '  work(out);',
      '  for (auto &t : th) t.join();',
      '  return 0;',
      '}',
    ],
    waits: [
      '#include <atomic>',
      '#include <chrono>',
      '#include <csignal>',
      '#include <cstdio>',
      '#include <thread>',
      '#include <pthread.h>',
      'static std::atomic<int> got{0};',
      'static int next(int i) { return i + 1; }',
      'static void on_stop(sigset_t s) { int sig = 0; sigwait(&s, &sig); got = sig; }',
      'int main(int argc, char **) {',
      '  sigset_t s;',
      '  sigemptyset(&s);',
      '  sigaddset(&s, SIGTERM);',
      '  pthread_sigmask(SIG_BLOCK, &s, nullptr);',
      '  std::thread th(on_stop, s);',
      '  if (argc > 1) pthread_kill(th.native_handle(), SIGTERM);',
      '  for (int i = 0; !got; i = next(i)) std::this_thread::sleep_for(std::chrono::milliseconds(1));',
      '  th.join();',
      '  std::printf("bye %d\\n", got.load());',
      '  return 0;',
      '}',
    ],
  },
  {
    lang: 'Python',
    file: 'prog.py',
    ok: !!tc.python,
    busy: [
      'import os, sys, tempfile, threading',
      'LEAVE = sys.argv[1:] == ["leave"]',
      'LIMIT = 10 if sys.argv[1:] == ["once"] else 0',
      'def add(a, b):',
      '    return a + b',
      'def name_of(i):',
      '    return "odd" if i % 2 else "even"',
      'def work(out):',
      '    i = total = 0',
      '    while not LIMIT or i < LIMIT:',
      '        i += 1',
      '        total = add(total, len(name_of(i)))',
      '        if i % 100 == 0:',
      '            os.write(out, name_of(i).encode())',
      'if __name__ == "__main__":',
      '    f = tempfile.TemporaryFile()',
      '    for _ in range(3):',
      '        threading.Thread(target=work, args=(f.fileno(),), daemon=not LIMIT).start()',
      '    for i in range(3000 if LEAVE else 0):',
      '        add(i, 2)',
      '    if not LEAVE:',
      '        work(f.fileno())',
    ],
    waits: [
      'import signal, sys, threading, time',
      'got = 0',
      'def next_of(i):',
      '    return i + 1',
      'def on_stop():',
      '    global got',
      '    got = signal.sigwait({signal.SIGTERM})',
      'def main():',
      '    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})',
      '    th = threading.Thread(target=on_stop)',
      '    th.start()',
      '    if len(sys.argv) > 1:',
      '        signal.pthread_kill(th.ident, signal.SIGTERM)',
      '    i = 0',
      '    while not got:',
      '        i = next_of(i)',
      '        time.sleep(0.001)',
      '    th.join()',
      '    print("bye %d" % got)',
      'if __name__ == "__main__":',
      '    main()',
    ],
  },
];

/** The program ready to be traced over and over (built by a first run, to its end): starts it, its trace going to `out`. */
async function traceable(s: Sample, src: string[], args: string[] = []): Promise<(out: string, env: Record<string, string>) => ReturnType<typeof spawn>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stops-'));
  fs.writeFileSync(path.join(dir, s.file), src.join('\n') + '\n');
  const events = '100000000'; // never past the limit: every call is written
  if (s.lang === 'Python') {
    const tracer = path.join(ROOT, 'runtime', 'python', 'cg_tracer.py');
    return (out, env) => spawn(tc.python!, ['-X', 'utf8', tracer, '--root', dir, '--out', out, '--max-events', events, path.join(dir, s.file), ...args], { env: { ...process.env, ...env } });
  }
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const files = walk(dir).files;
  const g = await session.analyze(files);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stops-work-'));
  const r = await runAndTrace({
    root: dir,
    graph: g,
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: s.lang === 'C' ? 'c' : 'cpp' })),
    entry: findEntries(g)[0],
    args: ['once'],
    toolchain: tc,
    includePaths: session.includePaths,
    buildFlags: [],
    linkFlags: [],
    runtimeDir: path.join(ROOT, 'runtime'),
    workDir,
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 60000,
    maxEvents: 10000,
    values: true,
  });
  assert.equal(r.trace?.exit.code, 0, `${r.notes.join('\n')}\n${r.output}`);
  const exe = path.join(workDir, windows ? 'prog.exe' : 'prog');
  return (out, env) => spawn(exe, args, { env: { ...process.env, CODE_GRAPH_TRACE: out, CODE_GRAPH_MAX_EVENTS: events, ...env } });
}

/** What Run & Trace gives a program it has asked to end, before it kills it (program.ts runProgram). */
const GRACE_MS = 2500;

interface Ended {
  /** How long it took, from being asked. */
  ms: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  lines: string[];
}

/** Starts the program, asks it to end once `ready` (its trace so far) says so (with no signal: lets it), and waits: 20 s is
 *  far more than it takes. */
async function stop(start: Awaited<ReturnType<typeof traceable>>, how: NodeJS.Signals[] | 'file', ready: (bytes: number) => boolean, delayMs: number): Promise<Ended> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stops-run-'));
  const out = path.join(dir, 'trace.jsonl');
  const stopFile = path.join(dir, 'stop');
  // followed while it runs, as in the editor: the tracer has threads of its own in the program
  const p = start(out, { CODE_GRAPH_LIVE: '1', ...(how === 'file' ? { CODE_GRAPH_STOP_FILE: stopFile } : {}) });
  try {
    let output = '';
    for (const s of [p.stdout, p.stderr]) s?.on('data', (d) => (output += String(d)));
    const ended = new Promise<Pick<Ended, 'code' | 'signal'>>((resolve, reject) => {
      p.on('error', reject);
      p.on('close', (code, signal) => resolve({ code, signal }));
    });
    const size = () => (fs.existsSync(out) ? fs.statSync(out).size : 0);
    for (let i = 0; i < 2000 && !ready(size()) && p.exitCode === null; i++) await sleep(10);
    await sleep(delayMs);
    const t0 = Date.now();
    if (how === 'file') fs.writeFileSync(stopFile, '');
    else for (const s of how) p.kill(s);
    const r = await Promise.race([ended, sleep(20000, undefined, { ref: false })]);
    assert.ok(r, `still running 20 s after it was asked to end; so far: ${output}`);
    return { ...r, ms: Date.now() - t0, output, lines: fs.readFileSync(out, 'utf8').split('\n').filter(Boolean) };
  } finally {
    p.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** The records of a whole trace: every line can be read, each thread's times go forward, one end, the last thing written. */
function whole(e: Ended): Map<string, Record<string, unknown>> {
  const records = new Map<string, Record<string, unknown>>();
  const last = new Map<number, number>();
  const kinds: string[] = [];
  for (const line of e.lines) {
    let x: unknown;
    try {
      x = JSON.parse(line);
    } catch {
      assert.fail(`a broken line of ${e.lines.length}: ${line.slice(0, 300)}`);
    }
    if (Array.isArray(x)) {
      const [, t, th] = x as [string, number, number];
      const before = last.get(th) ?? 0;
      assert.ok(t >= before, `thread ${th} goes back in time, from ${before}: ${line}`);
      last.set(th, t);
    } else {
      const r = x as Record<string, unknown>;
      kinds.push(String(r.k));
      records.set(String(r.k), r);
    }
  }
  assert.equal(kinds.filter((k) => k === 'end').length, 1, `one end record: ${kinds.join(' ')}`);
  assert.equal(kinds.at(-1), 'end', kinds.join(' '));
  return records;
}

describe('asked to end in the middle of recording, a program ends at once and its trace is whole (every language)', () => {
  for (const s of SAMPLES) {
    it(s.lang, { skip: !s.ok && `no ${s.lang} toolchain` }, async () => {
      const start = await traceable(s, s.busy);
      const took: number[] = [];
      const check = (e: Ended) => {
        const r = whole(e);
        took.push(e.ms);
        assert.ok(e.lines.length > 1000, 'stopped while it was writing its events');
        const stopped = s.lang === 'Python' ? r.get('end')?.stopped : r.get('stopped')?.sig;
        const cal = r.get('prof')?.cal as number[] | undefined;
        assert.ok(cal?.length === 5 && cal[1] > 0 && cal[3] > 0 && cal[4] > 0, `what tracing costs a call was measured: ${JSON.stringify(cal)}`);
        return stopped;
      };
      const busy = (bytes: number) => bytes > 300_000;
      for (let k = 0; k < 4; k++) {
        const e = await stop(start, 'file', busy, k * 7);
        assert.equal(check(e), 'SIGTERM');
        assert.equal(e.code, 143, `ended as a shell reports SIGTERM: ${JSON.stringify([e.code, e.signal, e.output])}`);
      }
      const signalled = windows ? 0 : 6; // no signal to send on Windows
      for (let k = 0; k < signalled; k++) {
        // also asked again and again before it is done
        const signals: NodeJS.Signals[] = k % 2 ? ['SIGTERM', 'SIGHUP', 'SIGINT'] : ['SIGTERM'];
        const e = await stop(start, signals, busy, k * 7);
        const by = check(e);
        assert.ok(signals.includes(by as NodeJS.Signals), String(by));
        const code = 128 + os.constants.signals[by as NodeJS.Signals];
        assert.ok(e.signal ? signals.includes(e.signal) : e.code === code, JSON.stringify([by, e.code, e.signal, e.output]));
      }
      // (a machine busy with other tests may hold one or two of them up)
      assert.ok(took.filter((ms) => ms > GRACE_MS).length <= 2, `ended before Run & Trace would have killed it: ${took.join(', ')} ms`);
    });
  }
});

describe('its main function returns while other threads are recorded: the trace is whole (every language)', () => {
  for (const s of SAMPLES) {
    it(s.lang, { skip: !s.ok && `no ${s.lang} toolchain` }, async () => {
      const start = await traceable(s, s.busy, ['leave']);
      for (let k = 0; k < 8; k++) {
        const e = await stop(start, [], () => true, 0);
        const r = whole(e);
        assert.deepEqual([e.code, e.output], [0, '']);
        assert.ok(e.lines.length > 6000, `the calls of main and more: ${e.lines.length}`);
        const cal = (r.get('prof')?.cal ?? []) as number[];
        assert.ok(cal.length === 5 && cal[1] > 0 && cal[4] > 0, `what tracing costs a call was measured: ${JSON.stringify(cal)}`);
      }
    });
  }
});

describe('a stop signal that a thread of the program waits for is the program\'s, traced or not (every language)', () => {
  for (const s of SAMPLES) {
    it(s.lang, { skip: windows ? 'no signals to wait for' : !s.ok && `no ${s.lang} toolchain` }, async () => {
      const start = await traceable(s, s.waits);
      for (let k = 0; k < 3; k++) {
        const e = await stop(start, ['SIGTERM'], (bytes) => bytes >= 0, 700 + k * 7);
        assert.match(e.output, /bye 15/, JSON.stringify([e.code, e.signal, e.output]));
        assert.equal(e.code, 0);
        const r = whole(e);
        assert.ok(!r.has('stopped') && !r.get('end')?.stopped, 'the program ended by itself');
      }
    });
  }
});
