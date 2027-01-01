/**
 * The command line program (src/cli.ts, dist/cli.js) on small workspaces, the same in every language: the compile
 * check, a traced run and change impact, by what they print, write and exit with.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import type { CodeGraph } from '../src/core/analysis/model';
import type { RunTrace } from '../src/core/runtime/trace';
import { detectToolchain } from '../src/core/verify/toolchain';
import { CACHE } from './traced';

const CLI = path.join(path.resolve(__dirname, '..'), 'dist', 'cli.js');
const tc = detectToolchain();
const all = !!(tc.cc && tc.cxx && tc.python);
const make = spawnSync('make', ['--version'], { encoding: 'utf8' }).status === 0;
const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function project(files: Record<string, string[]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-'));
  dirs.push(dir);
  for (const [rel, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), lines.join('\n') + '\n');
  }
  return dir;
}

/** Runs it with `-o`, and with this in its environment: what it says (stderr), what it wrote, its exit code. */
function cli<T>(args: string[], env: NodeJS.ProcessEnv = { CODE_GRAPH_CACHE: CACHE }): { said: string; code: number | null; wrote?: T } {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-out-')), 'out.json');
  dirs.push(path.dirname(out));
  const r = spawnSync(process.execPath, [CLI, ...args, '-o', out], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { said: r.stderr, code: r.status, wrote: fs.existsSync(out) ? (JSON.parse(fs.readFileSync(out, 'utf8')) as T) : undefined };
}

/** The line saying what ran and how it ended: `main.c · main(): exit 0`. */
const ended = (said: string): string | undefined => /^(.*: .*?) · \d+ threads · /m.exec(said)?.[1];

describe('command line: the compile check', { skip: !all && 'needs C and C++ compilers and Python' }, () => {
  const good = {
    'c/a.c': ['#include "a.h"', 'int *cells(void) { return malloc(4); }', 'int class = 1;'],
    'c/a.h': ['#include <stdlib.h>', 'int *cells(void);'],
    'cpp/b.cpp': ['#include "b.hpp"', 'int twice(int n) { return n * 2; }'],
    'cpp/b.hpp': ['int twice(int n);'],
    'py/c.py': ['def f() -> int:', '    return 1'],
    'py/c.pyi': ['def f() -> int: ...'],
  };

  it('each file by the checker of its language: headers with the sources including them, stubs not at all', () => {
    const r = cli<CodeGraph>([project(good), '--verify']);
    assert.match(r.said, /verify: 2 C\/C\+\+ units · 1 Python files · 0 errors · 0 warnings/);
    assert.equal(r.code, 0);
    assert.deepEqual(r.wrote?.compile?.info.checked, { cc: 2, py: 1 });
  });

  it('the next time only what has changed, unless nothing is kept', () => {
    const dir = project(good);
    const checked = (cache = CACHE) => Number(/^verify: .* \((\d+) checked this time\)$/m.exec(cli([dir, '--verify'], { CODE_GRAPH_CACHE: cache }).said)?.[1]);
    assert.deepEqual([checked(), checked()], [3, 0]);
    fs.appendFileSync(path.join(dir, 'c/a.h'), 'int more(void);\n');
    assert.deepEqual([checked(), checked('')], [1, 3]);
  });

  it('an error in any language ends it with code 2', () => {
    for (const [file, line] of [['c/a.c', 'int f(void) { return missing; }'], ['cpp/b.cpp', 'int g() { return missing; }'], ['py/c.py', 'def g(:']] as const) {
      const r = cli<CodeGraph>([project({ ...good, [file]: [...good[file], line] }), '--verify']);
      assert.equal(r.code, 2, file);
      const errors = r.wrote?.compile?.diagnostics.filter((d) => d.severity === 'error') ?? [];
      assert.deepEqual(errors.map((d) => `${d.file}:${d.line}`), [`${file}:${good[file].length + 1}`]);
    }
  });
});

describe('command line: a traced run', { skip: !all && 'needs C and C++ compilers and Python' }, () => {
  const files = {
    'main.c': ['int twice(int n) { return n * 2; }', 'int main(void) { return twice(21) - 42; }'],
    'tool.cpp': ['int half(int n) { return n / 2; }', 'int main() { return half(42); }'],
    'app.py': ['def twice(n):', '    return n * 2', '', 'if __name__ == "__main__":', '    twice(21)'],
  };

  it('of the entry asked for, in each language: its calls, and how it ended', () => {
    const dir = project(files);
    const run = (entry: string, ...more: string[]) => {
      const r = cli<RunTrace>(['trace', dir, '--entry', entry, ...more]);
      const calls = [...new Set(r.wrote?.spans.fn.map((f) => r.wrote!.fns[f].name))];
      return [ended(r.said), calls.map((c) => c.split(/::|\./).pop()), r.code];
    };
    assert.deepEqual(run('main.c'), ['main.c · main(): exit 0', ['main', 'twice'], 0]);
    assert.deepEqual(run('tool.cpp'), ['tool.cpp · main(): exit 21', ['main', 'half'], 0]);
    assert.deepEqual(run('app.py'), ['python app.py: exit 0', ['<module>', 'twice'], 0]);
  });

  it('what it compiles stays in the user’s cache folder, but not with an empty CODE_GRAPH_CACHE', () => {
    const dir = project(files);
    const home = project({});
    // (each system's folder for what programs can make again is under one of these)
    const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'local'), XDG_CACHE_HOME: path.join(home, 'cache') };
    const run = (cache: string | undefined): string[] => {
      assert.equal(cli(['trace', dir, '--entry', 'main.c'], { ...env, CODE_GRAPH_CACHE: cache }).code, 0);
      return fs.readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.o'));
    };
    assert.deepEqual(run(''), []);
    const kept = run(undefined);
    assert.equal(kept.length, 2, `the tracer’s part and the program’s own: ${kept.join(' ')}`);
    assert.deepEqual(run(undefined), kept);
  });

  it('of a program the makefile builds, named with --target, or by the project’s own build command', { skip: (process.platform === 'win32' || !make) && 'needs make' }, () => {
    const dir = project({ ...files, Makefile: ['all: one two', 'one: main.c', '\t$(CC) -o one main.c', 'two: main.c', '\t$(CC) -DTWO -o two main.c'] });
    const target = cli<RunTrace>(['trace', dir, '--entry', 'main.c', '--target', 'two']);
    assert.equal(ended(target.said), 'main.c · main() · two: exit 0');
    const none = cli<RunTrace>(['trace', dir, '--entry', 'main.c', '--target', 'three']);
    assert.match(none.said, /no program "three" is built from main\.c; found: one, two/);
    assert.equal(none.code, 1);
    fs.writeFileSync(path.join(dir, '.codegraph.json'), JSON.stringify({ run: { build: 'make one', program: 'one' } }));
    assert.equal(ended(cli<RunTrace>(['trace', dir, '--entry', 'main.c']).said), 'main.c · main() · one: exit 0');
    // a build command of the C and C++ programs is not Python's
    assert.equal(ended(cli<RunTrace>(['trace', dir, '--entry', 'app.py']).said), 'python app.py: exit 0');
  });
});
