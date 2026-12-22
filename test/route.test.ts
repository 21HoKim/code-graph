import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import ELK from 'elkjs/lib/elk.bundled.js';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import { holdingEnds, OVERSHOOT_MAX, overshoot, runLayout, wireObstacles, type Box, type Measure, type Pt } from '../src/webview/layout';
import { ALL_KINDS, buildTree, project } from '../src/webview/projection';
import { Obstacles, routeAround, searchAround } from '../src/webview/route';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const measure: Measure = (s) => s.length * 6.5;

const box = (x: number, y: number, w = 40, h = 20): Box => ({ x, y, w, h });
/** The plain elbow (layout.ts `elbow`, flowing right): out of the side, one turn halfway. */
const elbow = (a: Box, b: Box): Pt[] => {
  const s = { x: a.x + a.w, y: a.y + a.h / 2 };
  const e = { x: b.x, y: b.y + b.h / 2 };
  const mx = (s.x + e.x) / 2;
  return s.y === e.y ? [s, e] : [s, { x: mx, y: s.y }, { x: mx, y: e.y }, e];
};
const none = new Set<string>();

describe('wires around blocks: what a segment passes', () => {
  const ob = new Obstacles([
    ['a', box(0, 0)],
    ['b', box(100, 0)],
    ['c', box(100, 100)],
  ]);

  it('the inside of a block, not along its edge; blocks the wire ends at left out', () => {
    assert.equal(ob.crossings([{ x: -10, y: 10 }, { x: 200, y: 10 }], none), 2, 'a and b');
    assert.equal(ob.crossings([{ x: -10, y: 0 }, { x: 200, y: 0 }], none), 0, 'along their top edge');
    assert.equal(ob.crossings([{ x: -10, y: 10 }, { x: 200, y: 10 }], new Set(['a'])), 1);
    // a block passed by two segments of one wire counts once
    assert.equal(ob.crossings([{ x: 90, y: 10 }, { x: 120, y: 10 }, { x: 120, y: 15 }, { x: 90, y: 15 }], none), 1);
    assert.deepEqual(ob.hits({ x: 120, y: -50 }, { x: 120, y: 500 }, none), [box(100, 0), box(100, 100)]);
  });

  it('no blocks at all: nothing in the way', () => {
    assert.equal(new Obstacles([]).crossings([{ x: 0, y: 0 }, { x: 10, y: 0 }], none), 0);
  });
});

describe('wires around blocks: the path taken', () => {
  it('nothing in the way: the plain elbow, unchanged', () => {
    const a = box(0, 0);
    const b = box(200, 100);
    const first = elbow(a, b);
    assert.equal(routeAround(a, b, first, new Obstacles([['a', a], ['b', b], ['far', box(500, 500)]]), new Set(['a', 'b'])), first);
  });

  it('a block where the wire would turn: the turn moved next to an end', () => {
    const a = box(0, 0);
    const b = box(200, 100);
    const mid = box(110, 20, 20, 60); // on the elbow's vertical at x = 120
    const ob = new Obstacles([['a', a], ['b', b], ['m', mid]]);
    const r = routeAround(a, b, elbow(a, b), ob, new Set(['a', 'b']));
    assert.equal(ob.crossings(r, new Set(['a', 'b'])), 0, JSON.stringify(r));
    assert.ok(r.length <= 4, 'still one turn');
  });

  it('a row of blocks between two blocks at the same height: around it, below or above', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    const ob = new Obstacles([['a', a], ['b', b], ...[0, 1, 2, 3].map((i): [string, Box] => [`m${i}`, box(80 + i * 70, 95, 50, 30)])]);
    const r = routeAround(a, b, elbow(a, b), ob, new Set(['a', 'b']));
    assert.equal(ob.crossings(r, new Set(['a', 'b'])), 0, JSON.stringify(r));
    assert.deepEqual(r[0], { x: 40, y: 110 }, 'leaves a where the elbow did');
    assert.deepEqual(r.at(-1), { x: 400, y: 110 }, 'enters b where the elbow did');
    assert.ok(r.every((p, i) => !i || p.x === r[i - 1].x || p.y === r[i - 1].y), 'square turns only');
  });

  it('the free row is past the next blocks too: pushed on until the wire passes', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    // a wall in the way, and below and above it more blocks right where the first detour would run
    const wall = box(150, 60, 60, 100);
    const below = box(120, 160, 140, 40);
    const above = box(120, 20, 140, 40);
    const ob = new Obstacles([['a', a], ['b', b], ['w', wall], ['lo', below], ['hi', above]]);
    const r = routeAround(a, b, elbow(a, b), ob, new Set(['a', 'b']));
    assert.equal(ob.crossings(r, new Set(['a', 'b'])), 0, JSON.stringify(r));
  });

  it('a wall reaching far down and only a little up: round its near end, not its far one', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    for (const up of [true, false]) {
      // its top just above the wires' row, its bottom far below (or the other way round)
      const wall = up ? box(180, 60, 40, 900) : box(180, -800, 40, 900);
      const ob = new Obstacles([['a', a], ['b', b], ['w', wall]]);
      const r = routeAround(a, b, elbow(a, b), ob, new Set(['a', 'b']));
      assert.equal(ob.crossings(r, new Set(['a', 'b'])), 0, JSON.stringify(r));
      assert.ok(overshoot(r) < 60, `${up ? 'over' : 'under'} the wall: ${JSON.stringify(r)}`);
    }
  });

  it('boxed in on every side: the path passing the fewest blocks', () => {
    const a = box(100, 100);
    const b = box(400, 100);
    const ring: [string, Box][] = [];
    for (let i = 0; i < 12; i++) ring.push([`t${i}`, box(i * 50, 0, 50, 60)], [`d${i}`, box(i * 50, 160, 50, 60)]);
    ring.push(['l', box(0, 60, 60, 100)], ['r', box(560, 60, 60, 100)], ['m', box(250, 60, 30, 100)]);
    const ob = new Obstacles([['a', a], ['b', b], ...ring]);
    const first = elbow(a, b);
    const r = routeAround(a, b, first, ob, new Set(['a', 'b']));
    assert.ok(ob.crossings(r, new Set(['a', 'b'])) <= ob.crossings(first, new Set(['a', 'b'])));
  });
});

describe('wires around blocks: a compact layout (every language)', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features']) {
    it(`${example}: wires pass far fewer blocks than plain elbows would`, async () => {
      const dir = path.join(ROOT, 'examples', example);
      const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
      const p = project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
      const l = await runLayout(new ELK(), p, 'circuit', 'RIGHT', measure, () => '', 'fast');
      const ob = new Obstacles([...l.boxes].filter(([id]) => !p.nodes.get(id)?.container));
      let now = 0;
      let plain = 0;
      for (const e of p.edges) {
        const a = l.boxes.get(e.src);
        const b = l.boxes.get(e.dst);
        if (!a || !b) continue;
        const ends = new Set([e.src, e.dst]);
        now += ob.crossings(l.routes.get(e.id)!, ends);
        plain += ob.crossings(elbowOf(a, b), ends);
      }
      assert.ok(p.edges.length > 20, 'a view with wires');
      assert.ok(plain > 0, 'plain elbows would pass blocks');
      assert.ok(now <= plain / 3, `${now} blocks passed, ${plain} with plain elbows`);
    });
  }
});

describe('wires around blocks: no wire goes far round when a shorter clear way exists (every language)', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features']) {
    it(`${example}: class and function levels, the full and the compact wiring`, async () => {
      const dir = path.join(ROOT, 'examples', example);
      const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
      for (const level of ['class', 'function'] as const)
        for (const routing of ['full', 'fast'] as const) {
          const p = project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
          const l = await runLayout(new ELK(), p, 'circuit', 'RIGHT', measure, () => '', routing);
          const ob = wireObstacles(p, l.boxes);
          const extent = { x: -100, y: -100, w: l.width + 200, h: l.height + 200 };
          for (const e of p.edges) {
            const pts = l.routes.get(e.id);
            const a = l.boxes.get(e.src);
            const b = l.boxes.get(e.dst);
            if (!pts || !a || !b || overshoot(pts) <= OVERSHOOT_MAX) continue;
            const best = searchAround(a, b, ob, holdingEnds(p, e), extent);
            // a wire on its own track keeps a few wire gaps from the shortest line (tracks.ts)
            if (best) assert.ok(length(pts) <= length(best) + 80, `${level}, ${routing}: ${e.id} is ${Math.round(length(pts))} long, a clear way ${Math.round(length(best))}`);
          }
        }
    });
  }
});

/** Length of an orthogonal path. */
function length(pts: readonly Pt[]): number {
  let n = 0;
  for (let k = 1; k < pts.length; k++) n += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return n;
}

describe('wires around blocks: the shortest way when no simple shape passes', () => {
  it('goes through the gap in a wall of blocks, out of and into the facing sides', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    // a wall between them, with a gap far below their row
    const ob = new Obstacles([
      ['a', a],
      ['b', b],
      ['w1', box(200, -400, 40, 600)],
      ['w2', box(200, 260, 40, 400)],
    ]);
    const ends = new Set(['a', 'b']);
    const extent = { x: -50, y: -450, w: 550, h: 1150 };
    const path = searchAround(a, b, ob, ends, extent)!;
    assert.ok(path, 'a way found');
    assert.equal(ob.crossings(path, ends), 0, 'it passes no block');
    assert.deepEqual(path[0], { x: 40, y: 110 }, 'out of the right side of a');
    assert.deepEqual(path[path.length - 1], { x: 400, y: 110 }, 'into the left side of b');
    assert.ok(path.some((p) => p.y > 200 && p.y < 260), 'through the gap');
    for (let k = 1; k < path.length; k++) assert.ok(path[k].x === path[k - 1].x || path[k].y === path[k - 1].y, 'orthogonal');
  });

  it('undefined when the blocks leave no way at all', () => {
    const a = box(0, 0);
    const b = box(400, 0);
    const ob = new Obstacles([
      ['a', a],
      ['b', b],
      ['w', box(200, -1000, 40, 2000)],
    ]);
    assert.equal(searchAround(a, b, ob, new Set(['a', 'b']), { x: -10, y: -100, w: 500, h: 200 }), undefined);
  });
});

describe('a run does not move the circuit (every language)', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features']) {
    it(`${example}: a call only a run found takes no part in placing the blocks`, async () => {
      const dir = path.join(ROOT, 'examples', example);
      const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
      const opts = { level: 'function' as const, expand: new Set<string>(), collapse: new Set<string>(), kinds: new Set(ALL_KINDS), minConf: 'guess' as const };
      const p = project(buildTree(g, 'files'), g, opts);
      // a call between two functions no wire joins yet, as a run would add it
      const fns = [...p.nodes.values()].filter((n) => !n.container).map((n) => n.id);
      const joined = new Set(p.edges.flatMap((e) => [e.src + '>' + e.dst, e.dst + '>' + e.src]));
      const [src, dst] = fns.flatMap((x) => fns.map((y) => [x, y])).find(([x, y]) => x !== y && !joined.has(x + '>' + y))!;
      const ran = { ...p, edges: [...p.edges, { id: 'rt', kind: 'call' as const, src, dst, count: 9, conf: 'exact' as const, rels: [{ id: 'rt:0', kind: 'call' as const, from: src, to: dst, conf: 'exact' as const, count: 9, via: 'runtime' }], lca: null, returns: false }] };
      for (const routing of ['full', 'fast'] as const) {
        const code = await runLayout(new ELK(), p, 'circuit', 'RIGHT', measure, () => '', routing);
        const run = await runLayout(new ELK(), ran, 'circuit', 'RIGHT', measure, () => '', routing);
        assert.deepEqual([...run.boxes], [...code.boxes], `${routing}: every block in the same place`);
        assert.ok((run.routes.get('rt')?.length ?? 0) >= 2, `${routing}: the run's wire drawn`);
      }
    });
  }
});

/** layout.ts `elbow` for a picture flowing right: the orientation by where the other block stands. */
function elbowOf(a: Box, b: Box): Pt[] {
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  if (Math.abs(cb.x - ca.x) >= Math.abs(cb.y - ca.y) * 0.6) {
    const s = { x: cb.x >= ca.x ? a.x + a.w : a.x, y: ca.y };
    const e = { x: cb.x >= ca.x ? b.x : b.x + b.w, y: cb.y };
    const mx = (s.x + e.x) / 2;
    return [s, { x: mx, y: s.y }, { x: mx, y: e.y }, e];
  }
  const s = { x: ca.x, y: cb.y >= ca.y ? a.y + a.h : a.y };
  const e = { x: cb.x, y: cb.y >= ca.y ? b.y : b.y + b.h };
  const my = (s.y + e.y) / 2;
  return [s, { x: s.x, y: my }, { x: e.x, y: my }, e];
}
