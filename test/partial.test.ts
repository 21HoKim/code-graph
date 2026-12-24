import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph } from '../src/core/analysis/model';
import { addPath, dependenciesOf, isUnder, normalizePath, planPartial } from '../src/core/analysis/partial';
import { ParsePool } from '../src/core/analysis/pool';
import { ALL_KINDS, pickLevel, project } from '../src/webview/projection';
import { buildTree, nodeOfPath, pathOfNode, type ViewKind, type ViewTree } from '../src/webview/tree';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const WORKER = path.join(ROOT, 'dist', 'parseWorker.js');

/** A workspace from `files` (path → lines). */
function workspace(prefix: string, files: Record<string, string[]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), lines.join('\n') + '\n');
  }
  return dir;
}

async function partial(dir: string, paths: string[], limit: number): Promise<CodeGraph> {
  const pool = new ParsePool(WASM, WORKER, 0);
  try {
    // paths only: the files analyzed are stat'ed by the session
    const refs = walk(dir).files.map((f) => ({ abs: f.abs, rel: f.rel }));
    return await new AnalysisSession(dir, pool).analyzePartial(refs, paths, limit);
  } finally {
    pool.dispose();
  }
}

const readingOf = (g: CodeGraph, p: string) => g.files.find((f) => f.path === p)?.partial ?? 'analyzed';
const has = (g: CodeGraph, kind: string, from: string, to: string) => g.relations.some((r) => r.kind === kind && r.from === from && r.to === to);

describe('partial analysis: paths', () => {
  it('normalizes paths and tells what is inside a folder', () => {
    assert.equal(normalizePath('./src/net/'), 'src/net');
    assert.equal(normalizePath('src\\net'), 'src/net');
    assert.equal(normalizePath('.'), '');
    assert.ok(isUnder('src/net/a.c', 'src/net'));
    assert.ok(isUnder('src/net', 'src/net'));
    assert.ok(!isUnder('src/network/a.c', 'src/net'), 'a folder whose name starts the same is another folder');
    assert.ok(isUnder('anything.c', ''));
  });

  it('adds a path as the most recent: the folders it covers go, one covering it moves to the end', () => {
    assert.deepEqual(addPath(['a', 'b/c', 'b/d'], 'b'), ['a', 'b']);
    assert.deepEqual(addPath(['b', 'a'], 'b/c'), ['a', 'b']);
    assert.deepEqual(addPath([], './x/'), ['x']);
  });

  it('keeps the newest paths that fit under the limit together', () => {
    const files = ['a/1.c', 'a/2.c', 'b/1.c', 'c/1.c', 'c/2.c', 'c/3.c', 'big/1.c', 'big/2.c', 'big/3.c', 'big/4.c'].map((rel) => ({ rel }));
    const plan = planPartial(files, ['a', 'b', 'c'], 4);
    assert.deepEqual(plan.paths, ['b', 'c']);
    assert.deepEqual(plan.dropped, ['a'], 'the oldest goes when the newer ones fill the limit');
    assert.deepEqual(plan.files.map((f) => f.rel), ['b/1.c', 'c/1.c', 'c/2.c', 'c/3.c']);
    // a folder bigger than the limit by itself is left out, the others stay
    const big = planPartial(files, ['a', 'big'], 3);
    assert.deepEqual(big.paths, ['a']);
    assert.deepEqual(big.dropped, ['big']);
    // a path with no files any more is forgotten
    assert.deepEqual(planPartial(files, ['gone', 'b'], 4), { files: [{ rel: 'b/1.c' }], paths: ['b'], dropped: [] });
  });

  it('reads the dependencies used most first, up to the limit', () => {
    const deps = new Map([
      ['app/a.c', ['lib/x.h', 'lib/y.h', 'app/b.h']],
      ['app/b.h', ['lib/y.h']],
      ['lib/x.h', ['lib/z.h']],
    ]);
    const analyzed = new Set(['app/a.c', 'app/b.h']);
    assert.deepEqual(dependenciesOf(deps, analyzed, 10), ['lib/y.h', 'lib/x.h'], 'only what analyzed files use, not what their dependencies use');
    assert.deepEqual(dependenciesOf(deps, analyzed, 1), ['lib/y.h']);
  });
});

describe('partial analysis: C, C++ and Python', () => {
  const files = {
    'app/main.c': ['#include "../lib/util.h"', 'int main(void) { return util_add(1, 2); }'],
    'lib/util.h': ['int util_add(int a, int b);'],
    'lib/util.c': ['#include "util.h"', 'int util_add(int a, int b) { return a + b; }'],
    'other/x.c': ['static int unused(void) { return 0; }'],
    'src/app.cpp': ['#include "core/engine.h"', 'int start() { core::Engine e; e.run(); return 0; }'],
    'src/core/engine.h': ['namespace core {', 'class Engine {', ' public:', '  void run();', '};', '}'],
    'src/core/engine.cpp': ['#include "engine.h"', 'namespace core { void Engine::run() {} }'],
    'pkg/__init__.py': [''],
    'pkg/app/__init__.py': [''],
    'pkg/app/main.py': ['from pkg.core.engine import Engine', 'from ..core import util', '', 'def main():', '    Engine().run()', '    util.helper()'],
    'pkg/core/__init__.py': [''],
    'pkg/core/engine.py': ['class Engine:', '    def run(self):', '        pass'],
    'pkg/core/util.py': ['def helper():', '    pass'],
    'pkg/core/unused.py': ['def nothing():', '    pass'],
  };

  it('analyzes the folders picked, parses what they include or import, keeps the rest as paths', async () => {
    const dir = workspace('cg-partial-', files);
    const g = await partial(dir, ['app', 'src/app.cpp', 'pkg/app'], 10);
    assert.deepEqual(g.partial, { total: 14, limit: 10, paths: ['app', 'src/app.cpp', 'pkg/app'], analyzed: 4, dependencies: 4 });
    assert.equal(g.files.length, 14, 'every source file is in the graph');
    for (const p of ['app/main.c', 'src/app.cpp', 'pkg/app/main.py', 'pkg/app/__init__.py']) assert.equal(readingOf(g, p), 'analyzed', p);
    for (const p of ['lib/util.h', 'src/core/engine.h', 'pkg/core/engine.py', 'pkg/core/util.py']) assert.equal(readingOf(g, p), 'dependency', p);
    for (const p of ['lib/util.c', 'other/x.c', 'src/core/engine.cpp', 'pkg/core/unused.py', 'pkg/core/__init__.py', 'pkg/__init__.py']) assert.equal(readingOf(g, p), 'skipped', p);
    // calls into the dependencies resolve, in every language
    assert.ok(has(g, 'call', 'cc:main', 'cc:util_add'), 'C: a function declared in an included header');
    assert.ok(has(g, 'call', 'cc:start', 'cc:core::Engine::run'), 'C++: a method declared in an included header');
    assert.ok(has(g, 'call', 'py:pkg/app/main.py:main', 'py:pkg/core/engine.py:Engine.run'), 'Python: a method of an imported class');
    assert.ok(has(g, 'call', 'py:pkg/app/main.py:main', 'py:pkg/core/util.py:helper'), 'Python: a function of a module imported relatively');
    assert.ok(has(g, 'include', 'f:app/main.c', 'f:lib/util.h'));
    assert.ok(has(g, 'import', 'f:pkg/app/main.py', 'f:pkg/core/engine.py'));
    // nothing of a file outside the part is parsed
    assert.ok(!g.entities.some((e) => (e.def ?? e.decl)?.file === 'other/x.c'));
    // what the whole workspace would have to tell is not reported: util_add is defined in a file not read
    assert.deepEqual(g.diagnostics ?? [], []);
  });

  it('without paths: every file by its path only', async () => {
    const dir = workspace('cg-partial-', files);
    const g = await partial(dir, [], 10);
    assert.equal(g.partial?.analyzed, 0);
    assert.ok(g.files.every((f) => f.partial === 'skipped'));
    assert.ok(!g.entities.some((e) => e.kind === 'function'));
  });

  it('drops the oldest paths to stay under the limit', async () => {
    const dir = workspace('cg-partial-', files);
    const g = await partial(dir, ['src', 'lib', 'pkg/app'], 4);
    assert.deepEqual(g.partial?.paths, ['lib', 'pkg/app']);
    assert.deepEqual(g.partial?.dropped, ['src']);
    assert.equal(readingOf(g, 'src/app.cpp'), 'skipped');
    assert.equal(readingOf(g, 'lib/util.c'), 'analyzed');
  });

  it('re-parses only changed files, and links another version with the same part', async () => {
    const dir = workspace('cg-partial-', files);
    const pool = new ParsePool(WASM, WORKER, 0);
    let parsed = 0;
    const orig = pool.parse.bind(pool);
    pool.parse = async (jobs, p) => {
      parsed += jobs.length;
      return orig(jobs, p);
    };
    const session = new AnalysisSession(dir, pool);
    const refs = () => walk(dir).files.map((f) => ({ abs: f.abs, rel: f.rel }));
    await session.analyzePartial(refs(), ['app'], 10);
    assert.equal(parsed, 2, 'app/main.c and the header it includes');
    fs.writeFileSync(path.join(dir, 'app/main.c'), '#include "../lib/util.h"\nint main(void) { return util_add(1, 2) + util_add(3, 4); }\nint more(void) { return main(); }\n');
    const g = await session.analyzePartial(refs(), ['app'], 10);
    assert.equal(parsed, 3, 'only the changed file again');
    assert.ok(has(g, 'call', 'cc:more', 'cc:main'));
    const before = session.linkWith(new Map());
    assert.deepEqual(before.partial, g.partial);
    assert.equal(before.files.length, g.files.length, 'the files known by their path are in it too');
    pool.dispose();
  });

  it('command line: --only, and a workspace over --max-files gets paths only', () => {
    const dir = workspace('cg-partial-cli-', files);
    const out = path.join(dir, 'graph.json');
    const cli = path.join(ROOT, 'dist', 'cli.js');
    execFileSync(process.execPath, [cli, dir, '--only', 'app', '-o', out, '--quiet']);
    const g = JSON.parse(fs.readFileSync(out, 'utf8')) as CodeGraph;
    assert.deepEqual(g.partial?.paths, ['app']);
    assert.equal(readingOf(g, 'lib/util.h'), 'dependency');
    const hint = spawnSync(process.execPath, [cli, dir, '--max-files', '5', '-o', out], { encoding: 'utf8' });
    assert.equal(hint.status, 0);
    assert.match(hint.stderr, /more than --max-files 5/);
    const skeleton = JSON.parse(fs.readFileSync(out, 'utf8')) as CodeGraph;
    assert.equal(skeleton.partial?.analyzed, 0);
    // under the limit: analyzed in full, as before
    execFileSync(process.execPath, [cli, dir, '-o', out, '--quiet']);
    assert.equal((JSON.parse(fs.readFileSync(out, 'utf8')) as CodeGraph).partial, undefined);
  });
});

describe('partial analysis: the view', () => {
  const files = {
    'app/main.c': ['#include "../lib/util.h"', 'int main(void) { return util_add(1, 2); }'],
    'lib/util.h': ['int util_add(int a, int b);'],
    'lib/util.c': ['#include "util.h"', 'int util_add(int a, int b) { return a + b; }'],
    'other/x.c': ['static int unused(void) { return 0; }'],
    'pkg/__init__.py': [''],
    'pkg/app/__init__.py': [''],
    'pkg/app/main.py': ['from pkg.core.engine import Engine', '', 'def main():', '    Engine().run()'],
    'pkg/core/__init__.py': [''],
    'pkg/core/engine.py': ['class Engine:', '    def run(self):', '        pass'],
    'pkg/core/unused.py': ['def nothing():', '    pass'],
    'pkg/core/more.py': ['def more():', '    pass'],
  };
  const at = (t: ViewTree, g: CodeGraph, level: ViewKind, expand: string[] = []) =>
    project(t, g, { level, expand: new Set(expand), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
  const node = (t: ViewTree, p: string) => {
    const id = nodeOfPath(t, p);
    assert.ok(id, p);
    return t.get(id)!;
  };

  it('marks what holds nothing analyzed, and gathers in one block what a folder holds with nothing read', async () => {
    const g = await partial(workspace('cg-partial-view-', files), ['app', 'pkg/app'], 20);
    const t = buildTree(g, 'files');
    assert.equal(node(t, 'app').partial, undefined, 'analyzed');
    assert.equal(node(t, 'pkg').partial, undefined, 'holds something analyzed');
    assert.equal(node(t, 'lib').partial, 'dependency', 'a header read for what it declares, its source not read');
    assert.equal(node(t, 'lib/util.h').partial, 'dependency');
    assert.equal(node(t, 'lib/util.c').partial, 'skipped');
    assert.equal(node(t, 'lib/util.c').parent, nodeOfPath(t, 'lib'), 'a source not read is not put inside its header');
    assert.equal(node(t, 'other').partial, 'skipped');
    const rest = t.get('rest:pkg/core');
    assert.ok(rest?.rest && rest.partial === 'skipped');
    assert.deepEqual(rest.children.map((id) => pathOfNode(t.get(id)!) ?? '').sort(), ['pkg/core/__init__.py', 'pkg/core/more.py', 'pkg/core/unused.py']);
    assert.equal(node(t, 'pkg/core/engine.py').parent, nodeOfPath(t, 'pkg/core'), 'what was read stays in its folder');
    assert.ok(!t.get('rest:'), 'one folder with nothing read is not gathered');
  });

  it('what holds nothing analyzed stays closed at every level until opened; calls reach the blocks read', async () => {
    const g = await partial(workspace('cg-partial-view-', files), ['app', 'pkg/app'], 20);
    const t = buildTree(g, 'files');
    const lib = nodeOfPath(t, 'lib')!;
    const p = at(t, g, 'function');
    assert.equal(p.nodes.get(nodeOfPath(t, 'app')!)?.container, true);
    assert.equal(p.nodes.get(lib)?.container, false);
    assert.equal(p.nodes.get(nodeOfPath(t, 'other')!)?.container, false);
    assert.ok(p.edges.some((e) => e.kind === 'call' && e.dst === lib), 'main() calls util_add, declared in lib');
    const opened = at(t, g, 'function', [lib]);
    assert.equal(opened.nodes.get(lib)?.container, true);
  });

  it('a workspace with nothing analyzed yet shows its folders, at every level', async () => {
    const g = await partial(workspace('cg-partial-view-', files), [], 20);
    const t = buildTree(g, 'files');
    const folders = [...at(t, g, 'dir').nodes.keys()].sort();
    assert.deepEqual(folders, ['d:app', 'd:lib', 'd:other', 'd:pkg'], 'every folder with nothing read: each its own block, not one');
    for (const level of ['file', 'function'] as const) assert.deepEqual([...at(t, g, level).nodes.keys()].sort(), folders, level);
    assert.equal(pickLevel(t, 40), 'dir', 'the same picture at every level: the first level, not the finest');
  });

  it('finds the block of a workspace path, a folder merged with its only subfolder too', async () => {
    const dir = workspace('cg-partial-view-', { 'deep/a/b/x.c': ['int x(void) { return 0; }'], 'deep/a/b/y.c': ['int y(void) { return 0; }'], 'top.c': ['int top(void) { return 0; }'] });
    const pool = new ParsePool(WASM, WORKER, 0);
    const g = await new AnalysisSession(dir, pool).analyze(walk(dir).files);
    pool.dispose();
    const t = buildTree(g, 'files');
    assert.equal(nodeOfPath(t, 'deep'), 'd:deep/a/b');
    assert.equal(nodeOfPath(t, 'deep/a'), 'd:deep/a/b');
    assert.equal(pathOfNode(t.get('d:deep/a/b')!), 'deep/a/b');
    assert.equal(pathOfNode(t.get(nodeOfPath(t, 'top.c')!)!), 'top.c');
    assert.equal(nodeOfPath(t, 'nowhere'), undefined);
  });
});
