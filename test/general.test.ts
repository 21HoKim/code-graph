/**
 * Fixes that cover a whole class of cases, not the one that showed it, checked the same way in every language:
 *
 * - `T x(a)` in C++: an object built from a member, a global, an enumerator or a macro; a declaration when every
 *   name is a type, wherever the names are declared (the linker decides what the file cannot)
 * - how a run ended: one rule for crashes, failures and stops, whatever signal or exit code says it, in C, C++ and
 *   Python, on this machine and in a container
 * - several definitions on one line, told apart by their column
 * - tables read by names from the code: no name is one of an object's built-in properties
 * - host ports a Compose project needs, held by a container or by a program on this machine
 * - heat on a busy machine: the tracer's cost stretched as much as the program's calls
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, sourceFiles, walk } from '../src/core/analysis/analyze';
import { busyHostPorts, conflictsWith, publishedPorts, type ComposeProject } from '../src/core/docker/compose';
import { endedByStop, endingOf, exitSignal, FAULT_SIGNALS, isStopSignal, signalName, STOP_SIGNALS, type Ending } from '../src/core/runtime/ending';
import { loadParsers } from '../src/core/analysis/extract';
import type { AnswerBook } from '../src/core/analysis/langserver';
import { instrumentSources } from '../src/core/runtime/instrument';
import type { CodeGraph, Relation } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { stopWay } from '../src/core/runtime/program';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import { mergeTraces } from '../src/core/runtime/merge';
import { busyStretch, parseTrace, type RunTrace } from '../src/core/runtime/trace';
import { ALL_LANGS, langsOf, type Lang, type LangOf } from '../src/shared/langs';
import { lookup, table } from '../src/shared/table';
import { noToolchain, sourceName, tc } from './toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');

function project(files: Record<string, string[]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-general-'));
  for (const [rel, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), lines.join('\n') + '\n');
  }
  return dir;
}

async function open(dir: string, answers?: (book: AnswerBook) => void): Promise<{ g: CodeGraph; session: AnalysisSession }> {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  let g = await session.analyze(walk(dir).files);
  if (answers) {
    answers(session.answers);
    g = session.link();
  }
  return { g, session };
}

/** `kind from → to` relations by qualified names, with their lines and confidence. */
function rels(g: CodeGraph, kind: Relation['kind'], to: string): string[] {
  const q = new Map(g.entities.map((e) => [e.id, e.qname]));
  return g.relations
    .filter((r) => r.kind === kind && q.get(r.to) === to)
    .flatMap((r) => (r.sites ?? []).map((s) => `${q.get(r.from)}:${s.line} ${r.conf}`))
    .sort();
}

describe('C++ `T x(a)`: an object built from any value, a declaration when every name is a type', () => {
  it('members, globals, enumerators and macros, declared in the file or in a header', async () => {
    const dir = project({
      'cfg.hpp': ['#pragma once', 'struct Cfg { int port; };', 'extern Cfg shared;', 'enum { PORT = 80 };', '#define BACKLOG 16', 'using Port = int;'],
      'srv.hpp': ['#pragma once', '#include "cfg.hpp"', 'struct Router { Router(Cfg c) {} Router(int p) {} };', 'class Srv {', ' public:', '  void go();', '  void inline_go() { Router r0(cfg_); }', ' private:', '  Cfg cfg_;', '};'],
      'srv.cpp': [
        '#include "srv.hpp"', // 1
        'Cfg shared;', // 2
        'void Srv::go() {', // 3
        '  Router r1(cfg_);', // 4 a member declared in the header
        '}', // 5
        'int main() {', // 6
        '  Router r2(shared);', // 7 a global of the header
        '  Router r3(PORT);', // 8 an enumerator of the header
        '  Router r4(BACKLOG);', // 9 a macro of the header
        '  Router r5(Cfg);', // 10 a declaration: Cfg is a type
        '  Router r6(Port);', // 11 a declaration: Port is an alias
        '  Router r7(from_lib);', // 12 declared nowhere in the workspace: taken for a value, less sure
        '  return 0;', // 13
        '}',
      ],
    });
    const { g } = await open(dir);
    // a member the linker finds in the header is as sure as one the file declares
    assert.deepEqual(rels(g, 'instantiate', 'Router'), ['Srv::go:4 exact', 'Srv::inline_go:7 exact', 'main:12 exact', 'main:7 exact', 'main:8 exact', 'main:9 exact'].sort());
    // what was guessed is listed for a language server
    assert.deepEqual(
      (g.questions ?? []).filter((q) => q.ask === 'kind').map((q) => `${q.file}:${q.line} ${q.name}`),
      ['srv.cpp:12 from_lib'],
    );
  });

  it('functions, named with all their scopes or some of them', async () => {
    const dir = project({
      'net.hpp': ['#pragma once', 'namespace net { int init(); namespace tls { int init(); } }'],
      'main.cpp': ['#include "net.hpp"', 'using namespace net;', 'struct Router { Router(int (*p)()) {} };', 'int main() {', '  Router a(net::init);', '  Router b(net::tls::init);', '  Router c(tls::init);', '  return 0;', '}'],
    });
    const { g } = await open(dir);
    assert.deepEqual(rels(g, 'instantiate', 'Router'), ['main:5 exact', 'main:6 exact', 'main:7 exact']);
    assert.deepEqual((g.questions ?? []).filter((q) => q.ask === 'kind'), []);
  });

  it('a language server says what a name is: its answer goes first', async () => {
    const dir = project({ 'main.cpp': ['struct Router { Router(int p) {} };', 'int main() {', '  Router a(lib_value);', '  Router b(LibType);', '  return 0;', '}'] });
    const { g } = await open(dir, (book) => {
      book.setKind('main.cpp', 'lib_value', 'value');
      book.setKind('main.cpp', 'LibType', 'type');
    });
    assert.deepEqual(rels(g, 'instantiate', 'Router'), ['main:3 exact']);
  });
});

describe('several definitions on one line, told apart by their column (C, C++)', () => {
  /** A program whose first line defines as many functions as it says. */
  const programs: Record<LangOf<'cc'>, { defines: number; src: string[] }> = {
    c: { defines: 2, src: ['static int one(int x) { return x; } static int two(int x) { return x * 2; }', 'int main(void) { return one(1) + two(2) - 5; }'] },
    cpp: { defines: 3, src: ['int f(int x) { return x; } int f(double x) { return 2; } int g() { return 3; }', 'int main() { return f(1) + f(2.0) + g() - 6; }'] },
  };
  for (const lang of langsOf('cc')) {
    it(lang, async () => {
      const { defines, src } = programs[lang];
      const file = sourceName('main', lang);
      const dir = project({ [file]: src });
      const { g } = await open(dir);
      const parsers = await loadParsers(WASM);
      const r = await instrumentSources({ graph: g, files: [{ abs: path.join(dir, file), rel: file, lang }], outDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cg-inst-')), parsers });
      const line1 = r.fns.filter((f) => f.line === 1);
      assert.equal(line1.length, defines);
      assert.equal(new Set(line1.map((f) => f.id)).size, line1.length, `each definition its own function: ${line1.map((f) => f.id).join(', ')}`);
      assert.ok(line1.every((f) => f.id), 'every probe mapped to an entity');
    });
  }
});

describe('how a run ended: one rule in every language and every way of running', () => {
  it('signals and exit codes as Compose, Docker and the runtimes write them', () => {
    assert.equal(signalName('TERM'), 'SIGTERM');
    assert.equal(signalName('15'), 'SIGTERM');
    assert.equal(signalName('sigquit'), 'SIGQUIT');
    assert.equal(signalName('nonsense'), undefined);
    assert.equal(exitSignal(143), 'SIGTERM');
    assert.equal(exitSignal(137), 'SIGKILL');
    assert.equal(exitSignal(-15), 'SIGTERM');
    assert.equal(exitSignal(1), undefined);
    assert.ok(isStopSignal('SIGHUP'));
    assert.ok(isStopSignal('SIGQUIT', ['QUIT']), 'a service stop_signal is a stop');
    assert.ok(!isStopSignal('SIGSEGV'));
  });

  it('endings', () => {
    const k = (e: Parameters<typeof endingOf>[0]) => endingOf(e).kind;
    assert.equal(k({ code: 0 }), 'ok');
    assert.equal(k({ code: 2 }), 'failed');
    assert.equal(k({ code: null, crash: 'SIGSEGV' }), 'crash');
    assert.equal(k({ code: null, crash: 'node-a: SIGSEGV', stopped: true }), 'crash', 'a fault is a crash whoever stopped the run');
    assert.equal(k({ code: null, crash: 'SIGTERM' }), 'stopped');
    assert.equal(k({ code: 143, stopped: true }), 'stopped');
    assert.equal(k({ code: 137, timedOut: true }), 'timedOut', 'the SIGKILL after a stop that took too long');
    assert.equal(k({ code: 131, stopped: true, stopSignal: 'SIGQUIT' }), 'stopped', "a service's own stop signal");
    assert.equal(k({ code: 131, stopped: true }), 'failed', 'SIGQUIT is no stop unless the service says so');
    assert.equal(k({ code: 129 }), 'stopped', 'SIGHUP from outside asks the program to end');
    assert.equal(k({ code: 137 }), 'failed', 'killed without being stopped: a failure');
    assert.ok(endedByStop({ code: null, signal: 'SIGTERM', stopped: true }));
    assert.equal(endingOf({ code: 143, stopped: true }).byYou, true);
    assert.deepEqual(endingOf({ code: 1, crash: 'ValueError' }), { kind: 'crash', detail: 'ValueError' }, 'an uncaught exception');
    assert.equal(k({ code: 1, crash: 'node-a: Term' }), 'crash', "an exception's name is no signal");
  });

  it('a signal that ended the program, whether its runner saw it or a container wrote it as its exit code', () => {
    const crash = (detail: string): Ending => ({ kind: 'crash', detail });
    const failed = (detail: string): Ending => ({ kind: 'failed', detail, bySignal: true });
    // signal, its exit code in a container, how the run ended; ... when CodeGraph had stopped it
    const cases: [string, number, Ending, Ending?][] = [
      ['SIGSEGV', 139, crash('SIGSEGV')],
      ['SIGABRT', 134, crash('SIGABRT')],
      ['SIGFPE', 136, crash('SIGFPE')],
      ['SIGPIPE', 141, failed('SIGPIPE')],
      ['SIGKILL', 137, failed('SIGKILL'), { kind: 'stopped', byYou: true }],
      ['SIGTERM', 143, { kind: 'stopped' }, { kind: 'stopped', byYou: true }],
    ];
    for (const [signal, code, ending, stopped = ending] of cases) {
      assert.deepEqual(endingOf({ code: null, signal }), ending, signal);
      assert.deepEqual(endingOf({ code }), ending, String(code));
      assert.deepEqual(endingOf({ code: null, signal, stopped: true }), stopped, `${signal}, stopped`);
      assert.deepEqual(endingOf({ code, stopped: true }), stopped, `${code}, stopped`);
    }
    assert.deepEqual(endingOf({ code: 139, stopSignal: 'SIGTERM' }), crash('SIGSEGV'), 'a service that has a stop signal, and was not stopped by it');
    assert.deepEqual(endingOf({ code: null, signal: 'SIGINFO' }), failed('SIGINFO'), 'a signal Linux does not have');
  });

  it('... and the codes Windows writes for them, read as signed or not', () => {
    for (const [code, detail] of [[0xc0000005, 'SIGSEGV'], [0xc00000fd, 'SIGSEGV'], [0xc0000094, 'SIGFPE'], [0xc000001d, 'SIGILL'], [0xc0000374, 'SIGABRT']] as const) {
      assert.deepEqual(endingOf({ code }), { kind: 'crash', detail });
      assert.deepEqual(endingOf({ code: code | 0 }), { kind: 'crash', detail });
    }
    assert.equal(endingOf({ code: 0xc000013a }).kind, 'stopped', 'Ctrl+C');
    assert.deepEqual(endingOf({ code: 0xc0000135 }), { kind: 'failed', detail: String(0xc0000135) }, 'a library that is missing: no signal');
  });

  it('the runtimes handle the signals named here', () => {
    const read = (f: string) => fs.readFileSync(path.join(ROOT, 'runtime', f), 'utf8');
    const names = (list: string | undefined) => [...new Set(list?.match(/\bSIG[A-Z]+\b/g))].sort();
    assert.deepEqual(names(/int sigs\[\] = \{(.*?)\n {2}\};/s.exec(read('c/cg_trace.c'))?.[1]), [...STOP_SIGNALS, ...FAULT_SIGNALS].sort());
    assert.deepEqual(names(/^STOP_SIGNALS = \((.*?)\)$/m.exec(read('python/cg_tracer.py'))?.[1]), [...STOP_SIGNALS].sort());
  });

  it('a run of several processes ends as the one that ended worst, told the same', () => {
    const g: CodeGraph = { schema: 1, root: 'x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] };
    const run = (exit: RunTrace['exit']) => parseTrace('{"k":"h","lang":"cpp"}', g, { exit });
    const ending = (...exits: RunTrace['exit'][]) => endingOf(mergeTraces(exits.map((exit, i) => ({ name: 'abc'[i], trace: run(exit) })), g, { command: 'all' }).exit);
    assert.deepEqual(ending({ code: 0 }, { code: 0 }), { kind: 'ok' });
    assert.deepEqual(ending({ code: 0 }, { code: 3 }), { kind: 'failed', detail: '3' });
    assert.deepEqual(ending({ code: 0 }, { code: null, signal: 'SIGKILL' }), { kind: 'failed', detail: 'SIGKILL', bySignal: true });
    assert.deepEqual(ending({ code: 0 }, { code: 3 }, { code: 139 }), { kind: 'crash', detail: 'c: SIGSEGV' });
    assert.deepEqual(ending({ code: 0 }, { code: null, signal: 'SIGSEGV', stopped: true }), { kind: 'crash', detail: 'b: SIGSEGV' });
  });

  it('a stop signal a runtime recorded ends no span in red (C/C++ record and Python end record alike)', () => {
    const g: CodeGraph = { schema: 1, root: 'x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] };
    const c = parseTrace(
      [
        '{"k":"h","lang":"cpp"}',
        '{"k":"t","id":1,"t":0,"name":"main"}',
        '["c",10,1,0,null,[]]',
        '["x",50,1,0,"SIGQUIT","stopped",0]',
        '{"k":"stopped","sig":"SIGQUIT","th":1}',
        '{"k":"end","t":60}',
      ].join('\n'),
      g,
      { fns: [{ id: 'cc:main', name: 'main' }], exit: { code: 131 } },
    );
    assert.equal(c.exceptions.length, 0);
    assert.equal(c.exit.stopSignal, 'SIGQUIT');
    assert.equal(endingOf(c.exit).kind, 'stopped');
    const py = parseTrace(['{"k":"h","lang":"python"}', '{"k":"end","t":60,"exit":129,"stopped":"SIGHUP"}'].join('\n'), g);
    assert.equal(py.exit.stopSignal, 'SIGHUP');
    assert.equal(endingOf(py.exit).kind, 'stopped');
    // on SIGINT Python raises an exception of its own, which leaves every function on its way
    const interrupted = ['{"k":"h","lang":"python"}', '["c",10,1,0,null,[]]', '["x",50,1,0,"KeyboardInterrupt","",3]'];
    const int = parseTrace([...interrupted, '{"k":"end","t":60,"exit":130,"stopped":"SIGINT"}'].join('\n'), g);
    assert.equal(int.exceptions.length, 0);
    assert.equal(endingOf(int.exit).kind, 'stopped');
    assert.equal(parseTrace([...interrupted, '{"k":"end","t":60,"exit":0}'].join('\n'), g).exceptions.length, 1, 'one the program caught, and went on');
  });

  it('a process of a container that is not its main one ends as its runtime says, where it knows', () => {
    const g: CodeGraph = { schema: 1, root: 'x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] };
    const ending = (end: string, exit: RunTrace['exit'] = { code: null }) => endingOf(parseTrace(`{"k":"h","lang":"python"}\n${end}`, g, { exit }).exit);
    assert.deepEqual(ending('{"k":"end","t":60,"exit":3}'), { kind: 'failed', detail: '3' });
    assert.deepEqual(ending('{"k":"end","t":60,"exit":1,"crash":"ValueError"}'), { kind: 'crash', detail: 'ValueError' });
    assert.deepEqual(ending(''), { kind: 'unknown' });
    assert.deepEqual(ending('{"k":"end","t":60,"exit":0}', { code: null, signal: 'SIGSEGV' }), { kind: 'crash', detail: 'SIGSEGV' }, 'a fault after the trace had ended');
  });

  // the runtimes: a program that is sent a stop signal ends as stopped, the same in C, C++ and Python; a service's own
  // stop signal (CODE_GRAPH_STOP_SIGNAL, from Compose's stop_signal) too. One that ends otherwise is told so, whether a
  // runtime saw it (an error no one caught) or not (a fault in code that calls none, a kill)
  const programs: Record<Lang, { file: string; error: string; src: string[] }> = {
    c: {
      file: 'main.c',
      error: 'SIGABRT',
      src: [
        '#include <signal.h>',
        '#include <stdlib.h>',
        '#include <string.h>',
        'static int is(const char *a, const char *b) { return strcmp(a, b) == 0; }',
        'static void work(const char *how) {',
        '  if (is(how, "hup")) raise(SIGHUP);',
        '  if (is(how, "usr1")) raise(SIGUSR1);',
        '  if (is(how, "kill")) raise(SIGKILL);',
        '  if (is(how, "fault")) { signal(SIGSEGV, SIG_DFL); raise(SIGSEGV); }',
        '  if (is(how, "error")) abort();',
        '}',
        'int main(int argc, char **argv) { work(argv[argc - 1]); return 0; }',
      ],
    },
    cpp: {
      file: 'main.cpp',
      error: 'SIGABRT',
      src: [
        '#include <csignal>',
        '#include <stdexcept>',
        '#include <string>',
        'static void work(const std::string &how) {',
        '  if (how == "hup") std::raise(SIGHUP);',
        '  if (how == "usr1") std::raise(SIGUSR1);',
        '  if (how == "kill") std::raise(SIGKILL);',
        '  if (how == "fault") { std::signal(SIGSEGV, SIG_DFL); std::raise(SIGSEGV); }',
        '  if (how == "error") throw std::runtime_error("bad value");',
        '}',
        'int main(int argc, char **argv) { work(argv[argc - 1]); return 0; }',
      ],
    },
    python: {
      file: 'main.py',
      error: 'ValueError',
      src: [
        'import os, signal, sys',
        'def work(how):',
        '    if how == "error":',
        '        raise ValueError("bad value")',
        '    os.kill(os.getpid(), getattr(signal, "SIG" + {"fault": "segv"}.get(how, how).upper()))',
        'if __name__ == "__main__":',
        '    work(sys.argv[1])',
      ],
    },
  };
  for (const lang of ALL_LANGS) {
    const p = programs[lang];
    it(`${lang}: a stop signal, a service's own, a fault, a kill, an error no one caught`, { skip: noToolchain(lang) || process.platform !== 'linux' }, async () => {
      const dir = project({ [p.file]: p.src });
      const { g, session } = await open(dir);
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stop-')); // built once
      const run = async (how: string, env?: Record<string, string>) => {
        const r = await runAndTrace({
          root: dir,
          graph: g,
          files: sourceFiles(walk(dir).files, g),
          entry: findEntries(g)[0],
          args: [how],
          toolchain: tc,
          includePaths: session.includePaths,
          buildFlags: [],
          linkFlags: [],
          runtimeDir: path.join(ROOT, 'runtime'),
          workDir,
          cacheDir: CACHE,
          parsers: () => loadParsers(WASM),
          timeoutMs: 20000,
          maxEvents: 10000,
          values: true,
          env,
        });
        assert.ok(r.trace, r.notes.join('\n'));
        return r.trace;
      };
      const hup = await run('hup');
      assert.deepEqual(endingOf(hup.exit), { kind: 'stopped' }, JSON.stringify(hup.exit));
      assert.equal(hup.exceptions.length, 0, 'no red span');
      const own = await run('usr1', { CODE_GRAPH_STOP_SIGNAL: 'SIGUSR1' });
      assert.deepEqual(endingOf(own.exit), { kind: 'stopped' }, JSON.stringify(own.exit));
      assert.equal(own.exit.stopSignal, 'SIGUSR1');
      assert.deepEqual(endingOf((await run('fault')).exit), { kind: 'crash', detail: 'SIGSEGV' });
      assert.deepEqual(endingOf((await run('kill')).exit), { kind: 'failed', detail: 'SIGKILL', bySignal: true });
      assert.deepEqual(endingOf((await run('error')).exit), { kind: 'crash', detail: p.error });
    });
  }
});

describe('a stop asked by file, as on Windows: the run ends as stopped, its trace whole (every language)', () => {
  // where a program cannot be sent SIGTERM (Windows), the runtimes end it when a file appears (program.ts StopWay)
  const programs: Record<Lang, { file: string; src: string[] }> = {
    c: { file: 'main.c', src: ['static volatile long n;', 'static void work(void) { for (int i = 0; i < 100000; i++) n += i; }', 'int main(void) { for (;;) work(); }'] },
    cpp: { file: 'main.cpp', src: ['static volatile long n;', 'static void work() { for (int i = 0; i < 100000; i++) n = n + i; }', 'int main() { for (;;) work(); }'] },
    python: { file: 'main.py', src: ['import time', 'def work():', '    time.sleep(0.01)', 'if __name__ == "__main__":', '    while True:', '        work()'] },
  };
  it('is the way on Windows only', () => {
    assert.equal(stopWay('win32'), 'file');
    assert.equal(stopWay('linux'), 'signal');
    assert.equal(stopWay('darwin'), 'signal');
  });
  for (const lang of ALL_LANGS) {
    const p = programs[lang];
    it(lang, { skip: noToolchain(lang) }, async () => {
      const dir = project({ [p.file]: p.src });
      const { g, session } = await open(dir);
      // stopped once it is busy: the first update of the live view that counts calls (a slow start or build is no stop)
      const stop = new AbortController();
      const r = await runAndTrace({
        root: dir,
        graph: g,
        files: sourceFiles(walk(dir).files, g),
        entry: findEntries(g)[0],
        args: [],
        toolchain: tc,
        includePaths: session.includePaths,
        buildFlags: [],
        linkFlags: [],
        runtimeDir: path.join(ROOT, 'runtime'),
        workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stopfile-')),
        cacheDir: CACHE,
        parsers: () => loadParsers(WASM),
        timeoutMs: 60000,
        maxEvents: 10000,
        values: true,
        finish: stop.signal,
        stopBy: 'file',
        live: (u) => {
          if (u.calls > 0) stop.abort();
        },
      });
      const tr = r.trace;
      assert.ok(tr, `${r.notes.join('\n')}\n${r.output}`);
      assert.equal(endingOf(tr.exit).kind, 'stopped', JSON.stringify(tr.exit));
      assert.equal(tr.exit.stopSignal, 'SIGTERM');
      assert.equal(tr.exit.timedOut, false, 'ended by the runtime, not killed');
      const work = tr.fns?.findIndex((f) => f.name === 'work') ?? -1;
      assert.ok((tr.calls.find((c) => c[0] === work)?.[1] ?? 0) > 0, 'its calls counted');
      assert.ok(tr.prof?.cal, 'its tracing cost calibrated, as at a stop by signal');
    });
  }
});

describe('tables read by names from the code (every language)', () => {
  it('table() and lookup(): only their own rows', () => {
    const t = table<number>({ a: 1 });
    assert.equal(lookup(t, 'a'), 1);
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) assert.equal(lookup(t, name), undefined, name);
    t['__proto__'] = 2;
    assert.equal(lookup(t, '__proto__'), 2, 'a row named __proto__ is a row');
  });

  it('members named like built-in properties are members, in C, C++ and Python', async () => {
    const dir = project({
      'a.c': ['struct s { int constructor; int __proto__; };', 'int main(void) { struct s v = {0}; return v.constructor; }'],
      'b.cpp': ['struct T { int toString; int __proto__; void run() { toString = 1; } };'],
      'c.py': ['class P:', '    def __init__(self):', '        self.constructor = 1', '        self.__proto__ = 2'],
    });
    const { g } = await open(dir);
    const fields = (name: string) => g.entities.find((e) => e.kind === 'class' && e.name === name)?.fields?.map((f) => f.name);
    assert.deepEqual(fields('s'), ['constructor', '__proto__']);
    assert.deepEqual(fields('T'), ['toString', '__proto__']);
    assert.deepEqual(fields('P'), ['constructor', '__proto__']);
  });
});

describe('host ports a Compose project needs', () => {
  const projectOf = (ports: { published: string; protocol?: string }[]): ComposeProject => ({ name: 'shop', services: { api: { ports } } }) as ComposeProject;

  it("docker ps's Ports column: single ports and ranges, IPv4 and IPv6", () => {
    assert.deepEqual(publishedPorts('0.0.0.0:8000-8002->8000-8002/tcp, :::8000-8002->8000-8002/tcp, 0.0.0.0:53->53/udp').sort(), ['53/udp', '8000/tcp', '8001/tcp', '8002/tcp']);
  });

  it('a range a container publishes clashes with any port in it', () => {
    const c = conflictsWith(projectOf([{ published: '8001' }]), [{ name: 'old', project: 'other', ports: publishedPorts('0.0.0.0:8000-8002->8000-8002/tcp') }]);
    assert.deepEqual(c, [{ service: 'api', what: 'host port 8001/tcp', container: 'old', project: 'other' }]);
  });

  it('a port a program on this machine holds, which no container lists', async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      const p = projectOf([{ published: String(port) }]);
      const busy = await busyHostPorts(p, [], {});
      assert.ok(busy.has(`${port}/tcp`), 'found busy');
      assert.deepEqual(conflictsWith(p, [], busy), [{ service: 'api', what: `host port ${port}/tcp` }]);
      // held by a container: named as the container, not looked for on the machine
      assert.equal((await busyHostPorts(p, [{ name: 'x', ports: [`${port}/tcp`] }], {})).size, 0);
      // Docker on another machine: the ports of this one say nothing
      assert.equal((await busyHostPorts(p, [], { DOCKER_HOST: 'tcp://10.0.0.2:2376' })).size, 0);
    } finally {
      srv.close();
    }
  });
});

describe('heat on a busy machine: the tracer cost stretched as much as the calls', () => {
  it('busyStretch weighs each thread by its calls', () => {
    const calls = new Map([
      [1, 100],
      [2, 300],
      [3, 0],
    ]);
    // thread 1 alone on its CPU, thread 2 waited as long as it ran, thread 3 made no calls
    assert.equal(busyStretch([[1, 0, 0, 1000, 0], [2, 0, 0, 1000, 1000], [3, 0, 0, 10, 1000]], calls), (100 * 1 + 300 * 2) / 400);
    assert.equal(busyStretch([[1, 0, 0]], calls), 1, 'not known (not Linux): no stretch');
  });

  it('the cost taken out of a function stretches with the machine, its CPU time does not', () => {
    const g: CodeGraph = { schema: 1, root: 'x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] };
    const text = (wait: number) =>
      [
        '{"k":"h","lang":"cpp"}',
        '{"k":"t","id":1,"t":0,"name":"main"}',
        '["c",0,1,0,null,[]]',
        '["r",1000000,1,0]',
        // fns: [fid, calls, self, total, outer, outerIn, max, maxIn, cpu, written, min]
        `{"k":"prof","fns":[[0,1000,${100000 + 1000 * 50 * (1 + wait)},0,0,0,0,0,100000,0,60]],"edges":[[-1,0,1000,0,0,0]],"threads":[[1,100000,0,1000000,${1000000 * wait}]],"cpu":true,"every":5000000,"cal":[50,50,50,50]}`,
        '{"k":"end","t":1000000}',
      ].join('\n');
    for (const wait of [0, 1, 2]) {
      const tr = parseTrace(text(wait), g, { fns: [{ id: 'cc:f', name: 'f' }] });
      const [, , self, , , cpu] = tr.prof!.fns[0];
      assert.equal(tr.prof!.stretch, 1 + wait);
      assert.equal(self, 100000, `with the machine ${1 + wait}× busier, the function's own time stays`);
      assert.ok(cpu > 0, 'its CPU time is not taken out by the stretched cost');
    }
  });
});
