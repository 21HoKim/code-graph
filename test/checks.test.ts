/**
 * scripts/checks.mjs, the checks of a pull request on one's own machine: as many as the workflows have, those a change
 * calls for, one after another with what passed noted, and the hook that stops the push of a commit not checked
 * (.githooks/pre-push), in a repository of its own.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { calledFor, CHECKS, runChecks, type Outcome } from '../scripts/checks.mjs';

const ROOT = path.resolve(__dirname, '..');
const read = (...rel: string[]) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8').replace(/\r\n/g, '\n');

function folder(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg checks-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

describe('the checks before a push', () => {
  it('are those of the workflows, but for the systems this one is not', () => {
    const jobs = ['ci.yml', 'visual.yml', 'perf.yml'].flatMap((f) => {
      const text = read('.github', 'workflows', f);
      return [...text.slice(text.indexOf('\njobs:\n')).matchAll(/^ {4}name: (.+)$/gm)].map((m) => m[1]);
    });
    const pythons = [...read('.github', 'workflows', 'platforms.yml').matchAll(/python: '([\d.]+)'/g)].map((m) => `test (Python ${m[1]})`);
    assert.ok(pythons.length, 'the older Pythons of platforms.yml');
    assert.deepEqual([...new Set(CHECKS.flatMap((c) => c.jobs))].sort(), [...jobs, ...pythons].sort());
  });

  it('are those the change calls for, and every one when it is not known what changed', () => {
    const names = (...files: string[]) => calledFor(files).map((c) => c.name);
    assert.deepEqual(names('README.md', 'docs/GUIDE.md'), ['typecheck', 'lint', 'test']);
    assert.deepEqual(names('README.md', 'src/webview/details.ts'), ['typecheck', 'lint', 'test', 'package', 'ui', 'visual', 'perf of the view']);
    assert.deepEqual(names('runtime/python/cg_tracer.py'), ['typecheck', 'lint', 'test', 'package', 'ui', 'visual', 'python 3.8', 'python 3.11', 'perf']);
    assert.deepEqual(calledFor(undefined), CHECKS);
  });

  it('go on after one fails, and leave out what passed before', async (t) => {
    const logs = folder(t);
    const ran: string[] = [];
    const noted: string[] = [];
    const check = (name: string, outcome: Outcome) => ({ name, run: () => (ran.push(name), outcome) });
    const checks = [check('a', true), check('b', false), check('c', 'no such tool'), check('d', true)];
    const run = (passed: Record<string, string>) => runChecks(checks, {}, { logs, passed, note: (name, outcome) => noted.push(`${name}: ${outcome}`) });
    assert.equal(await run({ a: 'passed' }), false);
    assert.deepEqual(ran, ['b', 'c', 'd']);
    assert.deepEqual(noted, ['c: left to CI: no such tool', 'd: passed']);
    assert.equal(await run({ a: 'passed', b: 'passed' }), true, 'what this machine cannot run is no failure');
  });

  /** A repository with the hook on, its branch `main` pushed. */
  function repository(t: TestContext) {
    const dir = folder(t);
    const work = path.join(dir, 'work');
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: work, encoding: 'utf8' });
      return { ok: r.status === 0, out: r.stdout + r.stderr };
    };
    const commit = (file: string) => {
      fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      fs.writeFileSync(path.join(work, file), file);
      assert.ok(git('add', '-A').ok);
      const r = git('commit', '-m', file);
      assert.ok(r.ok, r.out);
    };
    /** Notes for the last commit what passed, and nothing for any other. */
    const note = (outcomes: Record<string, string>) => {
      const tree = git('rev-parse', 'HEAD^{tree}').out.trim();
      fs.writeFileSync(path.join(work, '.git', 'code-graph-checks.json'), JSON.stringify({ [tree]: outcomes }));
    };
    spawnSync('git', ['init', '-q', '--bare', path.join(dir, 'remote')]);
    spawnSync('git', ['init', '-q', '-b', 'main', work]);
    for (const f of ['package.json', 'scripts/dev.mjs', 'scripts/checks.mjs', 'scripts/lint/text.mjs', '.githooks/pre-push']) {
      fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, f), path.join(work, f));
    }
    git('remote', 'add', 'origin', path.join(dir, 'remote'));
    commit('first.md');
    assert.ok(git('push', 'origin', 'main').ok, 'the hook is not on yet');
    const on = spawnSync(process.execPath, ['scripts/dev.mjs', 'hooks'], { cwd: work, encoding: 'utf8' });
    assert.equal(on.status, 0, on.stderr);
    return { git, commit, note };
  }

  it('are asked for by the hook: a commit goes out once they passed, a branch deleted or known there always', (t) => {
    const { git, commit, note } = repository(t);
    git('switch', '-c', 'fix/one');
    assert.ok(git('push', 'origin', 'fix/one').ok, 'nothing new in it');
    commit('second.md');
    const stopped = git('push', 'origin', 'fix/one');
    assert.ok(!stopped.ok);
    assert.match(stopped.out, /second\.md\n {2}not checked on this machine: typecheck, lint, test\n/);

    note({ typecheck: 'passed', lint: 'passed' });
    assert.match(git('push', 'origin', 'fix/one').out, /not checked on this machine: test\n/);
    note({ typecheck: 'passed', lint: 'left to CI: no such tool', test: 'passed' });
    assert.match(git('push', 'origin', 'fix/one').out, /second\.md\n {2}the area, a colon/, 'the title of the commit');
    assert.ok(git('commit', '--amend', '-m', 'Docs: a second file').ok);
    const out = git('push', 'origin', 'fix/one');
    assert.ok(out.ok, out.out);
    assert.ok(git('push', 'origin', '--delete', 'fix/one').ok);
  });

  it('are done again after a change as far as it calls for them', (t) => {
    const { git, commit, note } = repository(t);
    const left = () => /not checked on this machine: (.+)/.exec(git('push', 'origin', 'HEAD:fix/two').out)?.[1];
    commit('src/webview/one.ts');
    assert.equal(left(), 'typecheck, lint, test, package, ui, visual, perf of the view');
    note(Object.fromEntries(CHECKS.map((c) => [c.name, 'passed'])));
    assert.equal(left(), undefined);
    commit('CHANGELOG.md');
    assert.equal(left(), 'typecheck, lint, test');
    commit('test/one.test.ts');
    assert.equal(left(), 'typecheck, lint, test, package, ui, visual');
    commit('src/webview/two.ts');
    assert.equal(left(), 'typecheck, lint, test, package, ui, visual, perf of the view');
  });
});
