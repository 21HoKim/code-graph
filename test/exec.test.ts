/**
 * How tools are run (src/core/exec.ts). Those that are run many times over are started by shells where this process would
 * copy itself for each (src/core/shells.ts): what comes of a tool has to be the same either way.
 */
import assert from 'node:assert/strict';
import nodeProcesses from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { BEHIND, run, type Ran, type RunOptions } from '../src/core/exec';
import { COPIES_ITSELF, runOften, Shells } from '../src/core/shells';
import { lives, tmp } from './traced';
import { until } from './vscode';

const posix = process.platform !== 'win32';
const node = process.execPath;
/** A tool that is a script for Node. */
const says = (script: string, ...args: string[]): string[] => ['-e', script, '--', ...args];

/** The ways to run a tool: `run`, what `runOften` does here, and the shells, wherever there are any. */
type Way = (cmd: string, args: readonly string[], opts?: Partial<RunOptions>) => Promise<Ran | undefined>;
const ways: Record<string, Way> = {
  'started by this process': (cmd, args, o) => run(cmd, args, { cwd: process.cwd(), timeoutMs: 60_000, ...o }),
  'run often': (cmd, args, o) => runOften(cmd, args, { cwd: process.cwd(), timeoutMs: 60_000, ...o }),
};
if (posix) {
  const shells = new Shells();
  ways['started by a shell'] = (cmd, args, o) => shells.run(cmd, args, { cwd: process.cwd(), timeoutMs: 60_000, ...o });
}

for (const [name, runs] of Object.entries(ways))
  describe(`a tool ${name}`, () => {
    it('says what it has to say, and how it ended', async () => {
      const said = await runs(node, says('process.stdout.write("out"); process.stderr.write("err\\n"); process.exitCode = 3'));
      assert.deepEqual(said, { code: 3, stdout: 'out', stderr: 'err\n', timedOut: false });
      assert.deepEqual(await runs(node, says('')), { code: 0, stdout: '', stderr: '', timedOut: false }, 'nothing of the one before');
    });

    it('is given every word as it is, in its folder, with its environment and nothing to read', async () => {
      const words = ['', ' ', "it's", '"', '\\', '\\n', 'a\nb', '$HOME', '`id`', '$(id)', '*', '~', '-x', '--', '한글 $이름', '!', '#', ';', '&& exit 9', "'\\''"];
      const folder = fs.realpathSync(tmp("exec it's 한글"));
      const env = { ...process.env, SAID: "it's\n$HOME", 'odd()%%': "=it's" };
      const script = 'const { SAID, ["odd()%%"]: odd } = process.env; console.log(JSON.stringify([process.argv.slice(1), process.cwd(), SAID, odd, require("fs").readFileSync(0, "utf8")]))';
      const said = await runs(node, says(script, ...words), { cwd: folder, env });
      assert.deepEqual(JSON.parse(said!.stdout), [words, folder, env.SAID, env['odd()%%'], '']);
    });

    it('may say a lot, in letters that come in parts, to both at once', async () => {
      const script = 'const many = "가나다".repeat(200000); process.stdout.write(many); process.stderr.write(many)';
      const { stdout, stderr } = (await runs(node, says(script)))!;
      const many = '가나다'.repeat(200_000);
      assert.deepEqual([stdout === many, stderr === many], [true, true]);
    });

    it('takes no longer than it may, whatever it has started', async () => {
      const script = 'require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit" }); setInterval(() => {}, 1000)';
      const began = performance.now();
      const said = await runs(node, says(script), { timeoutMs: 700 });
      assert.ok(performance.now() - began < 5000, 'not until all that it has started has ended');
      assert.deepEqual([said?.code, said?.timedOut], [null, true]);
      assert.equal((await runs(node, says('console.log("next")')))?.stdout, 'next\n');
    });

    it('is ended when it is not wanted any more, and not begun when it never was', async () => {
      const stop = new AbortController();
      const under = runs(node, says('console.log("begun"); setInterval(() => {}, 1000)'), { signal: stop.signal });
      setTimeout(() => stop.abort(), 300);
      const said = await under;
      assert.deepEqual([said?.code, said?.timedOut], [null, false]);
    });

    it('ended by a signal has no exit code', { skip: !posix }, async () => {
      assert.equal((await runs(node, says('process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)')))?.code, null);
    });
  });

describe('tools that are run often', () => {
  const often: Way = (cmd, args, o) => runOften(cmd, args, { cwd: process.cwd(), timeoutMs: 60_000, ...o });

  it('one that cannot be started: why, in the same words as from this process', async () => {
    const no = tmp('exec-none');
    fs.writeFileSync(path.join(no, 'text'), 'no program\n');
    const cases: [string, Partial<RunOptions>][] = [
      ['no-such-tool', {}],
      [path.join(no, 'none'), {}],
      ['./none', { cwd: no }],
      [path.join(no, 'text'), {}],
      [node, { cwd: path.join(no, 'none') }],
      [node, { cwd: path.join(no, 'text') }],
      ['-no-such-tool', {}],
      ['no\0tool', {}],
    ];
    for (const [cmd, o] of cases) {
      const said = await often(cmd, [], o);
      assert.ok(said?.error, cmd);
      assert.deepEqual(said, await run(cmd, [], { cwd: process.cwd(), timeoutMs: 60_000, ...o }));
    }
  });

  it('one that ends with a code that shells use for tools that they cannot start', { skip: !posix }, async () => {
    for (const code of [126, 127, 128]) assert.deepEqual(await often(node, says(`process.exitCode = ${code}`)), { code, stdout: '', stderr: '', timedOut: false });
  });

  it('leave the processors to the editor, whichever way a system shares them out', async () => {
    const priority = says('console.log(require("os").getPriority())');
    assert.equal(Number((await run(node, priority, { cwd: process.cwd(), timeoutMs: 60_000 })).stdout), os.getPriority(), 'as this process: what somebody waits for');
    assert.ok(Number((await often(node, priority))?.stdout) >= BEHIND);
    const session = '/proc/self/autogroup';
    if (!COPIES_ITSELF || !fs.existsSync(session)) return;
    // (the system may not take the first word)
    const behind = async () => (await often('/bin/cat', [session]))?.stdout.endsWith(` nice ${BEHIND}\n`);
    for (const end = Date.now() + 30_000; !(await behind()); ) assert.ok(Date.now() < end, 'their sessions have the same share as that of the editor');
  });

  it('asked for by a signal that has come already', async () => {
    assert.deepEqual(await often(node, says('console.log("begun")'), { signal: AbortSignal.abort() }), { code: null, stdout: '', stderr: '', timedOut: false });
  });

  it('this process starts no more than are under way at a time, however many there are', { skip: !COPIES_ITSELF }, async (t) => {
    const starts = t.mock.method(nodeProcesses, 'spawn');
    const env = { ...process.env, KIND: 'counted' };
    let left = 60;
    const some = async () => {
      while (left-- > 0) assert.equal((await often('/bin/echo', ['a'], { env }))?.stdout, 'a\n');
    };
    await Promise.all([some(), some(), some()]);
    assert.equal(starts.mock.callCount(), 3);
  });

  describe('the shells that start them', { skip: !COPIES_ITSELF }, () => {
    /** Which shell starts a tool now. */
    const starter = async (runs: Way) => Number((await runs('/bin/sh', ['-c', 'echo $PPID']))?.stdout);

    it('keep nobody waiting, and end when nothing has been run for a while, all but one', async () => {
      const shells = new Shells(300);
      const runs: Way = (cmd, args, o) => shells.run(cmd, args, { cwd: process.cwd(), timeoutMs: 60_000, ...o });
      // what this process goes on for
      const held = () => process.getActiveResourcesInfo().filter((name) => /^(Process|Pipe)/.test(name)).length;
      const before = held();
      const all = await Promise.all([starter(runs), starter(runs), starter(runs)]);
      assert.deepEqual([new Set(all).size, all.filter(lives).length, held()], [3, 3, before]);
      await until('all but one to end', () => all.filter(lives).length < 3);
      assert.deepEqual(all.filter(lives), [await starter(runs)]);
    });

    it('may be ended by somebody else, also while a tool runs: it is run all the same', async () => {
      process.kill(await starter(often), 'SIGKILL');
      assert.equal((await often('/bin/echo', ['a']))?.stdout, 'a\n');
      const mark = path.join(tmp('exec-twice'), 'begun');
      const script = `const fs = require("fs"); if (fs.existsSync(process.argv[1])) console.log("again"); else { fs.writeFileSync(process.argv[1], ""); process.kill(process.ppid, "SIGKILL"); setInterval(() => {}, 1000) }`;
      assert.equal((await often(node, says(script, mark)))?.stdout, 'again\n');
    });
  });
});
