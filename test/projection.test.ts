import assert from 'node:assert/strict';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph, RelationKind } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { ALL_KINDS, foldToFit, leavesAtLevel, overLimit, pickLevel, project, type ProjectOptions } from '../src/webview/projection';
import { buildTree, type ViewKind } from '../src/webview/tree';

const ROOT = path.resolve(__dirname, '..');

async function sample(name: string): Promise<CodeGraph> {
  const pool = new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0);
  const dir = path.join(ROOT, 'examples', name);
  return new AnalysisSession(dir, pool).analyze(walk(dir).files);
}

let g: CodeGraph;
let py: CodeGraph;
let c: CodeGraph;
before(async () => {
  [g, py, c] = await Promise.all([sample('cpp/router'), sample('python/pipeline'), sample('c/ringbuf')]);
});

const opts = (level: ViewKind, extra: Partial<ProjectOptions> = {}): ProjectOptions => ({
  level,
  expand: new Set(),
  collapse: new Set(),
  kinds: new Set<RelationKind>(ALL_KINDS),
  minConf: 'guess',
  ...extra,
});

describe('projection', () => {
  it('lifts calls to file level and aggregates parallel wires', () => {
    const t = buildTree(g, 'files', { pairSources: false });
    const p = project(t, g, opts('file'));
    const e = p.edges.find((x) => x.kind === 'call' && x.src === 'f:src/net/router.cpp' && x.dst === 'f:src/net/queue.cpp');
    assert.ok(e, 'router.cpp -> queue.cpp');
    assert.ok(e.rels.length >= 3, 'push, pop and close are merged into one wire');
    assert.ok(p.nodes.get('f:src/net/router.cpp')!.internal > 0, 'calls inside router.cpp become internal');
    assert.ok(!p.edges.some((x) => x.src === x.dst));
  });

  it('calls into a paired source arrive at its header', () => {
    const t = buildTree(g, 'files');
    const p = project(t, g, opts('file'));
    assert.ok(p.edges.some((e) => e.kind === 'call' && e.dst === 'f:include/net/queue.h'), 'router → queue.h');
    assert.ok(!p.edges.some((e) => e.kind === 'include' && e.src === 'f:include/net/router.h' && e.dst === 'f:include/net/router.h'));
  });

  it('shows thread spawns at function level', () => {
    const t = buildTree(g, 'files');
    const p = project(t, g, opts('function'));
    const start = t.nodeFor('cc:net::Router::start')!.id;
    const rx = t.nodeFor('cc:net::Router::rxLoop')!.id;
    assert.ok(p.edges.some((e) => e.kind === 'spawn' && e.src === start && e.dst === rx));
  });

  it('collapsing a container re-routes its wires to the block', () => {
    const t = buildTree(g, 'files', { pairSources: false });
    const p = project(t, g, opts('function', { collapse: new Set(['f:src/net/router.cpp']) }));
    const n = p.nodes.get('f:src/net/router.cpp')!;
    assert.equal(n.container, false);
    assert.ok(p.edges.some((e) => e.src === 'f:src/net/router.cpp' && e.kind === 'call'));
  });

  it('focus keeps only the neighbourhood', () => {
    const t = buildTree(g, 'files', { pairSources: false });
    const full = project(t, g, opts('file'));
    const p = project(t, g, opts('file', { focus: { id: 'f:src/net/queue.cpp', hops: 1 } }));
    assert.ok(p.leaves < full.leaves);
    assert.ok(p.nodes.has('f:src/net/router.cpp'));
    assert.ok(!p.nodes.has('f:src/crc/crc32.c'));
  });

  it('hides guessed links on request', () => {
    const t = buildTree(g, 'files');
    const all = project(t, g, opts('function'));
    const sure = project(t, g, opts('function', { minConf: 'likely' }));
    assert.ok(sure.edges.length < all.edges.length);
    assert.ok(sure.edges.every((e) => e.conf !== 'guess'));
  });

  it('picks a readable starting level', () => {
    const lvl = pickLevel(buildTree(g, 'files'));
    assert.ok(['namespace', 'class', 'function', 'file'].includes(lvl));
  });

  it('a finer level with as many blocks still shows more: it is picked', async () => {
    // classes of one method each: as many blocks at Function level as at Class level, the classes opened around them
    const broken = await sample('python/features/problems');
    const t = buildTree(broken, 'files');
    assert.equal(leavesAtLevel(t, 'class'), leavesAtLevel(t, 'function'));
    assert.equal(pickLevel(t, 40), 'function');
  });
});

describe('view limit', () => {
  it('counts wires as well as blocks', () => {
    const p = project(buildTree(g, 'files'), g, opts('function'));
    assert.ok(!overLimit(p, { blocks: p.nodes.size, wires: p.edges.length }));
    assert.ok(overLimit(p, { blocks: p.nodes.size - 1, wires: 1e6 }));
    assert.ok(overLimit(p, { blocks: 1e6, wires: p.edges.length - 1 }));
  });

  it('folds from the inside out until the picture fits: the outline stays', () => {
    const t = buildTree(g, 'files');
    const o = opts('function');
    const before = project(t, g, o).nodes.size;
    const limit = { blocks: Math.round(before / 2), wires: 1e6 };
    const { proj, folded } = foldToFit(t, g, o, undefined, limit);
    assert.ok(folded.length > 0);
    assert.ok(!overLimit(proj, limit));
    for (const id of folded) assert.ok(o.collapse.has(id) && !o.expand.has(id), id);
    // the top folders are still open: what got folded is inside them
    for (const r of proj.roots) if (t.get(r)!.kind === 'dir') assert.equal(proj.nodes.get(r)?.container, true, r);
  });

  it('keeps what was just opened, and folds the rest before what is inside it', () => {
    const t = buildTree(g, 'files');
    const keep = 'd:src';
    const o = opts('function', { expand: new Set([keep]) });
    const { proj, folded } = foldToFit(t, g, o, keep, { blocks: 12, wires: 1e6 });
    assert.ok(!folded.includes(keep));
    assert.equal(proj.nodes.get(keep)?.container, true);
    const inside = (id: string) => t.around(id).includes(keep);
    const first = folded.findIndex(inside);
    assert.ok(first > 0, 'something apart from it was folded first');
    assert.ok(folded.slice(first).every(inside), 'once inside it, only inside it: nothing apart was left open');
  });

  it('a picture still too big once all else is folded stays over the limit (the view keeps the one on screen)', () => {
    const t = buildTree(g, 'files');
    const keep = 'd:src';
    const { proj, folded } = foldToFit(t, g, opts('function', { expand: new Set([keep]) }), keep, { blocks: 2, wires: 1e6 });
    assert.ok(overLimit(proj, { blocks: 2, wires: 1e6 }));
    assert.ok(folded.length > 0 && !folded.includes(keep));
  });

  it('a picture under the limit is left as it is', () => {
    const t = buildTree(g, 'files');
    const o = opts('function');
    const { folded } = foldToFit(t, g, o);
    assert.deepEqual(folded, []);
    assert.equal(o.collapse.size, 0);
  });

  it('wires over the limit fold the blocks they come from, in every language', () => {
    for (const graph of [g, py, c]) {
      const t = buildTree(graph, 'files');
      const o = opts('function');
      const all = project(t, graph, o).edges.length;
      const limit = { blocks: 1e6, wires: Math.max(1, Math.floor(all / 2)) };
      const { proj, folded } = foldToFit(t, graph, o, undefined, limit);
      assert.ok(folded.length > 0);
      assert.ok(proj.edges.length <= limit.wires, `${proj.edges.length} wires of ${all}`);
    }
  });
});
