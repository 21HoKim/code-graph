import assert from 'node:assert/strict';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph } from '../src/core/analysis/model';
import { isUnder } from '../src/core/analysis/partial';
import { ParsePool } from '../src/core/analysis/pool';
import { folderGraph, graphFolders } from '../src/webview/folderscope';
import { ALL_KINDS, project } from '../src/webview/projection';
import { buildTree, type GroupMode } from '../src/webview/tree';

const ROOT = path.resolve(__dirname, '..');

async function sample(name: string): Promise<CodeGraph> {
  const pool = new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0);
  const dir = path.join(ROOT, 'examples', name);
  return new AnalysisSession(dir, pool).analyze(walk(dir).files);
}

/** Every file and every symbol of the view lives in `dir`, but for what holds those symbols. */
function onlyFolder(full: CodeGraph, g: CodeGraph, dir: string): void {
  assert.ok(g.files.length > 0);
  for (const f of g.files) assert.ok(isUnder(f.path, dir), f.path);
  const byId = new Map(full.entities.map((e) => [e.id, e]));
  const holders = new Set<string>();
  for (const e of g.entities) {
    const home = e.def ?? e.decl;
    if (home && isUnder(home.file, dir)) for (let p = e.parent; p; p = byId.get(p)?.parent) holders.add(p);
  }
  for (const e of g.entities) {
    const home = e.def ?? e.decl;
    assert.ok((home && isUnder(home.file, dir)) || holders.has(e.id), `${e.qname} is not in ${dir}`);
  }
  const kept = new Set([...g.entities.map((e) => e.id), ...g.files.map((f) => f.id), ...(g.outside ?? []).map((ep) => ep.id)]);
  for (const r of g.relations) assert.ok(kept.has(r.from) && kept.has(r.to), `${r.from} → ${r.to}`);
  // nothing of the folder is lost: every relation between what is kept stays
  const between = full.relations.filter((r) => kept.has(r.from) && kept.has(r.to) && !(r.from.startsWith('net:') && r.to.startsWith('net:')));
  assert.equal(g.relations.length, between.length);
}

/** The picture of the folder draws only blocks of the folder and wires between them, in both groupings. */
function drawsOnlyFolder(g: CodeGraph, dir: string): void {
  for (const mode of ['files', 'symbols'] as GroupMode[]) {
    const tree = buildTree(g, mode);
    const p = project(tree, g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
    for (const n of tree.walk) if (n.file) assert.ok(isUnder(n.file.path, dir), `${mode}: ${n.file.path}`);
    assert.ok(p.nodes.size > 0, mode);
  }
}

let cpp: CodeGraph;
let py: CodeGraph;
let cppFeatures: CodeGraph;
let pyFeatures: CodeGraph;
before(async () => {
  [cpp, py, cppFeatures, pyFeatures] = await Promise.all([sample('cpp/router'), sample('python/pipeline'), sample('cpp/features'), sample('python/features')]);
});

describe('folder view: the graph of one folder', () => {
  it('C++: a source folder keeps its files, the methods defined there and the namespace and classes holding them', () => {
    const g = folderGraph(cpp, 'src/net')!;
    onlyFolder(cpp, g, 'src/net');
    assert.ok(g.entities.some((e) => e.kind === 'namespace' && e.name === 'net'));
    assert.ok(g.relations.some((r) => r.kind === 'call'));
    drawsOnlyFolder(g, 'src/net');
  });

  it('C++: a header folder keeps the declarations living there', () => {
    const g = folderGraph(cpp, 'include')!;
    onlyFolder(cpp, g, 'include');
    assert.ok(g.files.every((f) => f.path.endsWith('.h')));
    drawsOnlyFolder(g, 'include');
  });

  it('C: a folder of C files', () => {
    const g = folderGraph(cpp, 'src/crc')!;
    onlyFolder(cpp, g, 'src/crc');
    assert.deepEqual(g.files.map((f) => f.path).sort(), ['src/crc/crc32.c', 'src/crc/crc32.h']);
    assert.deepEqual(new Set(g.entities.map((e) => e.lang)), new Set(['c']));
    drawsOnlyFolder(g, 'src/crc');
  });

  it('Python: a package keeps its modules and leaves out the script beside it', () => {
    const g = folderGraph(py, 'pipeline')!;
    onlyFolder(py, g, 'pipeline');
    assert.ok(!g.files.some((f) => f.path === 'main.py'));
    assert.ok(g.relations.some((r) => r.kind === 'call'));
    drawsOnlyFolder(g, 'pipeline');
  });

  for (const [lang, full] of [
    ['C++', () => cppFeatures],
    ['Python', () => pyFeatures],
  ] as const) {
    it(`${lang}: the outside endpoints are those the folder's code reaches`, () => {
      const g = folderGraph(full(), 'outside')!;
      onlyFolder(full(), g, 'outside');
      assert.ok(g.outside?.length, 'the folder talks to the outside');
      for (const ep of g.outside!) assert.ok(g.relations.some((r) => r.from === ep.id || r.to === ep.id), ep.label);
      const other = graphFolders(full()).find((f) => !isUnder(f.path, 'outside'))!;
      const og = folderGraph(full(), other.path)!;
      const reached = new Set(og.relations.flatMap((r) => [r.from, r.to]));
      for (const ep of og.outside ?? []) assert.ok(reached.has(ep.id));
    });
  }

  it('a folder with no source file has no graph', () => {
    assert.equal(folderGraph(cpp, 'docs'), undefined);
    assert.equal(folderGraph(cpp, 'src/ne'), undefined, 'a name prefix is not the folder');
  });

  it('lists the folders holding files, with how many each holds', () => {
    const list = graphFolders(cpp);
    const count = new Map(list.map((f) => [f.path, f.files]));
    assert.equal(count.get('src'), cpp.files.filter((f) => f.path.startsWith('src/')).length);
    assert.equal(count.get('src/net'), 5);
    assert.ok(list.findIndex((f) => f.path === 'src') < list.findIndex((f) => f.path === 'src/net'));
  });
});
