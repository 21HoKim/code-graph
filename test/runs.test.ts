/**
 * The programs of a workspace as the extension has them run (core/workspace/runs.ts): what is told of a run while it goes
 * on and of its end, that the trace the view gets as bytes is all that was recorded, that one run at a time is under way,
 * and that no program outlives its run, the workspace or the workspace's thread. How a program is run and traced is
 * tested by itself (trace.test.ts, live.test.ts, hooks.test.ts, stops.test.ts, compose.test.ts).
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { Diagnostic } from '../src/core/analysis/model';
import type { Hook } from '../src/core/runtime/hooks';
import type { Pause } from '../src/core/runtime/pauses';
import { recordedCalls, type RunTrace } from '../src/core/runtime/trace';
import type { EditorCalls, RunAsk, RunCalls, RunNews } from '../src/core/workspace/api';
import { RemoteWorkspace } from '../src/core/workspace/remote';
import { Workspace } from '../src/core/workspace/workspace';
import { ALL_LANGS, LANGS, type Lang } from '../src/shared/langs';
import { DIST, Disk } from './disk';
import { ADDS, isBuilt } from './programs';
import { noToolchain, sourceName, tc } from './toolchain';
import { additions, traceIn, written } from './traced';
import { until } from './vscode';

const windows = process.platform === 'win32';

/** The extension's side: it says no to a restart, and hears which programs run. */
class Editor implements EditorCalls {
  readonly asked: string[][] = [];
  /** Each program that was started, and whether it has ended. */
  readonly programs: { pid: number; ended: boolean }[] = [];
  tokenTypes = async () => undefined;
  definition = async () => undefined;
  refined = async () => undefined;
  log = async () => undefined;
  confirmRestart = async (services: string[]) => {
    this.asked.push(services);
    return false;
  };
  running = (pid: number | undefined) => {
    if (pid !== undefined) this.programs.push({ pid, ended: false });
    else this.programs.at(-1)!.ended = true;
  };
}

function lives(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // (one whose end nobody has asked for yet is no program any more)
    return windows || !/^State:\s*Z/m.test(process.platform === 'linux' ? fs.readFileSync(`/proc/${pid}/status`, 'utf8') : '');
  } catch {
    return false;
  }
}

async function open(t: TestContext, disk: Disk): Promise<{ workspace: Workspace; runs: RunCalls; editor: Editor }> {
  const editor = new Editor();
  const workspace = new Workspace(editor, disk.parts, editor.running);
  t.after(async () => {
    await workspace.close();
    workspace.dispose();
  });
  await workspace.analyze(disk.reading());
  return { workspace, runs: workspace.runs, editor };
}

const adds = (lang: Lang) => new Disk({ [sourceName('main', lang)]: ADDS[lang] });

/** What the extension asks for with the settings as they are; `args`: `endless` for a program that goes on until it is ended. */
async function asking(runs: RunCalls, args: string[] = [], more: Partial<RunAsk> = {}): Promise<RunAsk> {
  const [entry] = await runs.entries();
  const { cc, cxx, python } = tc;
  return { entry, args, env: {}, buildFlags: [], linkFlags: [], timeoutMs: 60_000, maxEvents: 200_000, values: true, io: true, tools: { cc, cxx, python }, asBuilt: true, hooks: [], ...more };
}

async function traceOf(runs: RunCalls, process?: string): Promise<RunTrace | undefined> {
  const bytes = await runs.trace(process);
  return bytes && traceIn(bytes);
}

for (const lang of ALL_LANGS)
  describe(`${LANGS[lang].name}: a program of the workspace`, { skip: noToolchain(lang) }, () => {
    it('runs to its end, is followed there, and all it recorded is in the bytes of its trace', async (t) => {
      const { runs, editor } = await open(t, adds(lang));
      const news: RunNews[] = [];
      const end = await runs.run(await asking(runs), { news: (n) => news.push(n) });
      assert.match(end!.output, /sum 3/);
      assert.deepEqual(end!.runtimeDiagnostics, []);
      const trace = (await traceOf(runs))!;
      assert.deepEqual(additions(trace), ['0 + 0 = 0', '0 + 1 = 1', '1 + 2 = 3']);
      const { exit, ...recorded } = end!.recorded!;
      assert.deepEqual(recorded, { threads: trace.threads.length, calls: recordedCalls(trace.spans), processes: [], inContainers: false });
      assert.deepEqual([exit.code, trace.exit.code], [0, 0]);
      // what it did, in order; the hooks are followed from its start
      assert.equal(news[0].is, 'pauses');
      const stages = [...new Set(news.flatMap((n) => (n.is === 'stage' ? [n.stage] : [])))];
      assert.deepEqual(stages, isBuilt(lang) ? ['build', 'run', 'trace'] : ['run', 'trace']);
      assert.ok(news.some((n) => n.is === 'log'));
      assert.deepEqual(editor.programs.map((p) => p.ended), [true]);
    });

    it('is followed while it goes on, stops where it is told to and recorded what it did until then', async (t) => {
      const { runs, editor } = await open(t, adds(lang));
      let live = 0;
      const run = runs.run(await asking(runs, ['endless']), {
        news: (n) => {
          if (n.is === 'live') live = n.update.calls;
        },
      });
      await until('its calls', () => live > 3);
      await runs.finish();
      const end = await run;
      assert.equal(end!.recorded!.exit.stopped, true);
      assert.ok(end!.recorded!.calls > 3);
      assert.deepEqual(additions((await traceOf(runs))!).slice(0, 3), ['0 + 0 = 0', '0 + 1 = 1', '1 + 2 = 3']);
      assert.ok(!lives(editor.programs[0].pid));
    });

    it('one at a time: a newer run ends the one before, and begins once that one is over', async (t) => {
      const { runs, editor } = await open(t, adds(lang));
      const first = runs.run(await asking(runs, ['endless']));
      await until('the first program', () => editor.programs.length);
      // of two asked for at once the last one counts
      const passed = runs.run(await asking(runs, ['endless']));
      let before: boolean | undefined;
      const last = runs.run(await asking(runs), { news: () => (before ??= lives(editor.programs[0].pid)) });
      assert.deepEqual([await first, await passed], [undefined, undefined]);
      assert.match((await last)!.output, /sum 3/);
      assert.equal(before, false, 'nothing is done for it while the first one runs');
      assert.deepEqual(editor.programs.map((p) => p.ended), [true, true], 'the one in between was never started');
    });

    it('cancelled: nothing comes of it, the trace is that of the run before', async (t) => {
      const { runs, editor } = await open(t, adds(lang));
      assert.equal(await traceOf(runs), undefined);
      await runs.run(await asking(runs));
      const run = runs.run(await asking(runs, ['endless']));
      await until('the second program', () => editor.programs.length === 2);
      await runs.cancel();
      assert.equal(await run, undefined);
      assert.ok(!lives(editor.programs[1].pid));
      assert.equal(additions((await traceOf(runs))!).length, 3);
      await runs.clear();
      assert.equal(await traceOf(runs), undefined);
    });

    it('stops at a hook set while it runs, goes on one step at a time, and to its end once there is none', async (t) => {
      const { workspace, runs } = await open(t, adds(lang));
      const add = workspace.code().graph.entities.find((e) => e.kind === 'function' && e.name === 'add')!;
      const hook: Hook = { id: 'h1', fn: add.id };
      let paused: Pause[] = [];
      let live = 0;
      const run = runs.run(await asking(runs, ['endless']), {
        news: (n) => {
          if (n.is === 'pauses') ({ paused } = n.state);
          if (n.is === 'live') live = n.update.calls;
        },
      });
      await until('its calls', () => live > 0);
      await runs.setHooks([hook]);
      const [first] = await until('the hook', () => paused.length > 0 && paused);
      assert.deepEqual([first.why, first.hook, first.fn], ['hook', 'h1', add.id]);
      await runs.step(first.key);
      const [second] = await until('the next call', () => paused.length > 0 && paused[0].key !== first.key && paused);
      assert.equal(second.why, 'step');
      await runs.setHooks([]);
      await runs.resume();
      await until('it to go on', () => !paused.length);
      const until3 = live + 3;
      await until('more calls', () => live > until3);
      await runs.finish();
      assert.equal((await run)!.recorded!.exit.stopped, true);
    });

    it('does not outlive the workspace', async (t) => {
      const { workspace, runs, editor } = await open(t, adds(lang));
      const run = runs.run(await asking(runs, ['endless']));
      await until('the program', () => editor.programs.length);
      await workspace.close();
      assert.ok(!lives(editor.programs[0].pid));
      assert.equal(await run, undefined);
    });
  });

describe('the programs of a workspace on a thread of its own', () => {
  const script = path.join(DIST, 'workspace.js');
  const lang = ALL_LANGS.find((l) => !noToolchain(l))!;

  it('run as they do here; the trace is handed over, as often as it is asked for', { skip: !lang }, async (t) => {
    const disk = adds(lang);
    const remote = new RemoteWorkspace(new Editor(), script, disk.parts, () => undefined);
    t.after(() => remote.close());
    await remote.calls.analyze(disk.reading());
    const { runs } = remote.calls;
    const news: RunNews[] = [];
    const end = await runs.run(await asking(runs), { news: (n) => news.push(n) });
    assert.match(end!.output, /sum 3/);
    assert.ok(news.some((n) => n.is === 'stage' && n.stage === 'run'));
    for (let i = 0; i < 2; i++) assert.deepEqual(additions((await traceOf(runs))!), ['0 + 0 = 0', '0 + 1 = 1', '1 + 2 = 3']);
  });

  for (const how of ['is closed', 'ends by itself'] as const)
    it(`a program that runs when the thread ${how} is ended with it`, { skip: !lang }, async (t) => {
      const disk = adds(lang);
      const pidFile = path.join(disk.folder, 'program.pid');
      const end = path.join(disk.folder, 'end');
      // a thread that says which program it runs, and ends when it is told to
      const ends = path.join(disk.folder, 'ends.cjs');
      fs.writeFileSync(
        ends,
        `const fs = require('node:fs'), { parentPort } = require('node:worker_threads');
         const post = parentPort.postMessage.bind(parentPort);
         parentPort.postMessage = (m, transfer) => (m.name === 'running' && m.ask !== undefined && fs.writeFileSync(${JSON.stringify(pidFile)}, String(m.ask)), post(m, transfer));
         require(${JSON.stringify(script)});
         setInterval(() => fs.existsSync(${JSON.stringify(end)}) && process.exit(1), 5).unref();`,
      );
      const remote = new RemoteWorkspace(new Editor(), ends, disk.parts, () => undefined);
      t.after(() => remote.close());
      await remote.calls.analyze(disk.reading());
      const { runs } = remote.calls;
      const run = runs.run(await asking(runs, ['endless']));
      const pid = Number(await until('the program', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')));
      assert.ok(lives(pid));
      if (how === 'is closed') {
        await remote.close();
        assert.equal(await run, undefined);
      } else {
        fs.writeFileSync(end, '');
        await assert.rejects(run, /ended/);
      }
      await until('its end', () => !lives(pid));
    });
});

describe('traces opened from files', () => {
  const workspaceWith = async (t: TestContext, files: Record<string, string>) => {
    const disk = new Disk({ 'main.py': 'def serve():\n    pass\n', ...files });
    const { runs } = await open(t, disk);
    return { runs, at: (...names: string[]) => names.map((n) => path.join(disk.folder, n)) };
  };

  it('one; several are the processes of one run, each with its part of it', async (t) => {
    const { runs, at } = await workspaceWith(t, { 'a.jsonl': written('serve', 2, 7), 'b.jsonl': written('serve', 5, 8) });
    const one = await runs.open(at('a.jsonl'));
    assert.deepEqual([one.recorded!.calls, one.recorded!.processes], [2, []]);
    const both = await runs.open(at('a.jsonl', 'b.jsonl'));
    assert.deepEqual(both.recorded!.processes.map((p) => [p.name, p.threads, p.calls]), [
      ['a', 1, 2],
      ['b', 1, 5],
    ]);
    assert.equal((await traceOf(runs))!.spans.t.length, 7);
    const part = (await traceOf(runs, 'b'))!;
    assert.deepEqual([part.spans.t.length, part.threads.length], [5, 1]);
    assert.equal(await traceOf(runs, 'c'), undefined);
  });

  it('one that was saved keeps the problems found when it was', async (t) => {
    const { runs, at } = await workspaceWith(t, { 'a.jsonl': written('serve', 2, 7) });
    await runs.open(at('a.jsonl'));
    const trace = (await traceOf(runs))!;
    const problem: Diagnostic = { file: 'main.py', line: 1, col: 1, severity: 'error', source: 'runtime', message: 'as it was' };
    const [file] = at('saved.json');
    fs.writeFileSync(file, JSON.stringify({ ...trace, diagnostics: [problem] }));
    const end = await runs.open([file]);
    assert.deepEqual(end.runtimeDiagnostics, [problem]);
    assert.deepEqual((await traceOf(runs))!.spans, trace.spans);
  });

  it('one that no tracer wrote is refused by its name, and the trace there is stays', async (t) => {
    const { runs, at } = await workspaceWith(t, { 'a.jsonl': written('serve', 2, 7), 'notes.json': '{\n  "a": 1\n}\n', 'half.json': '{"schema":1,"spans"' });
    await runs.open(at('a.jsonl'));
    for (const name of ['notes.json', 'half.json', 'gone.jsonl']) await assert.rejects(runs.open(at('a.jsonl', name)), new RegExp(`^Error: ${name}`), name);
    assert.equal((await traceOf(runs))!.spans.t.length, 2);
  });
});

describe('what a workspace has to run', () => {
  it('C: the programs its makefile makes of one file, and the one that was picked', { skip: noToolchain('c') || (windows && 'no make to be sure of') }, async (t) => {
    const main = '#include <stdio.h>\nint main(void) { printf("this is %s\\n", NAME); return 0; }\n';
    const makefile = ['all: node-a node-b', 'node-a: main.c', "\tcc -DNAME='\"a\"' -o node-a main.c -lm", 'node-b: main.c', "\tcc -DNAME='\"b\"' -o node-b main.c", ''].join('\n');
    const { runs } = await open(t, new Disk({ 'main.c': main, Makefile: makefile }));
    const programs = await runs.programs('main.c');
    assert.deepEqual(
      programs.map((p) => [p.name, p.folder, p.from, p.options]),
      [
        ['node-a', '.', 'make', ['-DNAME="a"', '-lm']],
        ['node-b', '.', 'make', ['-DNAME="b"']],
      ],
    );
    const { output } = (await runs.run(await asking(runs, [], { program: programs[1] })))!;
    assert.match(output, /this is b/);
    assert.deepEqual(await runs.programs('other.c'), []);
  });

  it('Docker Compose: its services with code of the workspace; it asks before it starts those again that run', { skip: windows && 'a shell script stands in for docker' }, async (t) => {
    const disk = new Disk({ 'app/main.py': ADDS.python, 'compose.yaml': 'services: {}\n' });
    const { runs, editor } = await open(t, disk);
    const service = { image: 'python:3', command: ['python', 'main.py'], volumes: [{ type: 'bind', source: path.join(disk.folder, 'app'), target: '/app' }], working_dir: '/app' };
    const docker = path.join(disk.folder, 'docker.sh');
    // `docker` with an engine where this project is up
    fs.writeFileSync(
      docker,
      `#!/bin/sh
case "$*" in
  *" config "*) echo '${JSON.stringify({ name: 'shop', services: { app: service, db: { image: 'postgres' } } })}' ;;
  version*) echo 27.0 ;;
  *"--format {{.Service}}") echo app ;;
  "image inspect"*) echo '[{"Config":{}}]' ;;
esac
`,
      { mode: 0o755 },
    );
    const composeFiles = [path.join(disk.folder, 'compose.yaml')];
    assert.deepEqual(await runs.services({ composeFiles, docker }), ['app']);
    const ask = { composeFiles, docker, profiles: [], services: [], timeoutMs: 60_000, startTimeoutMs: 60_000, maxEvents: 1000, values: true, io: true, hooks: [] };
    const end = await runs.compose(ask);
    assert.deepEqual(editor.asked, [['app']]);
    assert.equal(end!.recorded, undefined);
    assert.match(end!.notes.join(), /the project is running/);
    await assert.rejects(runs.services({ composeFiles, docker: path.join(disk.folder, 'no-docker') }), /not found/);
  });
});
