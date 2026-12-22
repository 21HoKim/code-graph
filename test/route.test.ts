import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import type { Measure } from '../src/webview/layout/labels';
import { layOut, runLayout } from '../src/webview/layout/layout';
import type { Box, FlowDir, LayoutStyle, Placement, Pt } from '../src/webview/layout/model';
import { Placer } from '../src/webview/layout/place';
import { drawWire, Obstacles, taut, wireEnds } from '../src/webview/layout/route';
import { searchAround } from '../src/webview/layout/search';
import { resultOf, sheetOf } from '../src/webview/layout/sheet';
import { holdingEnds, obstaclesOf, OVERSHOOT_MAX, overshoot } from '../src/webview/layout/wires';
import { ALL_KINDS, buildTree, project, type PEdge, type Projection } from '../src/webview/projection';
import { atOnce } from '../src/webview/slices';
import { elk } from './elk';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const measure: Measure = (s) => s.length * 6.5;

const box = (x: number, y: number, w = 40, h = 20): Box => ({ x, y, w, h });
/** The wire from `a` to `b` in a picture flowing right, none of the blocks its own. */
const wire = (a: Box, b: Box, ob: Obstacles): Pt[] => {
  const { from, to } = wireEnds(a, b, 'RIGHT');
  return drawWire(from, to, ob, none);
};
const none: number[] = [];
/** What stands in the way: these blocks, known by their place in the list. */
const blocks = (...boxes: Box[]) => new Obstacles(boxes.flatMap((b) => [b.x, b.y, b.w, b.h]));

/** A projection laid out, what its wires go around, and what each of them may pass into. */
function laidOut(p: Projection, style: LayoutStyle, dir: FlowDir, placement: Placement) {
  const named = sheetOf(p, { style, dir, measure, counts: () => '', placement });
  const laid = atOnce(layOut(named.sheet, new Placer(elk)));
  return { ...resultOf(named, laid), ob: obstaclesOf(named.sheet, laid.boxes), holding: (e: PEdge) => holdingEnds(named.sheet, named.wires.indexOf(e.id)) };
}

describe('wires around blocks: what a segment passes', () => {
  const ob = blocks(box(0, 0), box(100, 0), box(100, 100));

  it('the inside of a block, not along its edge; blocks the wire ends at left out', () => {
    assert.equal(ob.crossings([{ x: -10, y: 10 }, { x: 200, y: 10 }], none), 2, 'a and b');
    assert.equal(ob.crossings([{ x: -10, y: 0 }, { x: 200, y: 0 }], none), 0, 'along their top edge');
    assert.equal(ob.crossings([{ x: -10, y: 10 }, { x: 200, y: 10 }], [0]), 1, 'the first left out');
    // a block passed by two segments of one wire counts once
    assert.equal(ob.crossings([{ x: 90, y: 10 }, { x: 120, y: 10 }, { x: 120, y: 15 }, { x: 90, y: 15 }], none), 1);
    assert.deepEqual(ob.hits({ x: 120, y: -50 }, { x: 120, y: 500 }, none), [box(100, 0), box(100, 100)]);
  });

  it('no blocks at all: nothing in the way', () => {
    assert.equal(blocks().crossings([{ x: 0, y: 0 }, { x: 10, y: 0 }], none), 0);
  });
});

describe('wires around blocks: the path taken', () => {
  it('nothing in the way: out of the right side, the turn next to the block, along the row of the other', () => {
    const a = box(0, 0);
    const b = box(200, 100);
    assert.deepEqual(wire(a, b, blocks(a, b, box(500, 500))), [{ x: 40, y: 10 }, { x: 48, y: 10 }, { x: 48, y: 110 }, { x: 200, y: 110 }]);
  });

  it('level with the other block: straight', () => {
    const a = box(0, 0);
    const b = box(200, 0);
    assert.deepEqual(wire(a, b, blocks(a, b)), [{ x: 40, y: 10 }, { x: 200, y: 10 }]);
  });

  it('to a block behind: still out of the right side and into the left, past neither of the two', () => {
    for (const y of [0, 5, 100]) {
      const a = box(300, 0);
      const b = box(0, y);
      const ob = blocks(a, b);
      const r = wire(a, b, ob);
      assert.deepEqual([r[0], r.at(-1)], [{ x: 340, y: 10 }, { x: 0, y: y + 10 }]);
      assert.ok(r[1].x > 340 && r.at(-2)!.x < 0, JSON.stringify(r));
      assert.equal(ob.crossings(r, none), 0, JSON.stringify(r));
    }
  });

  it('a picture flowing down: the same shapes turned a quarter', () => {
    const turned = (q: Box): Box => ({ x: q.y, y: q.x, w: q.h, h: q.w });
    for (const [a, b] of [[box(0, 0), box(200, 100)], [box(300, 0), box(0, 100)]]) {
      const { from, to } = wireEnds(turned(a), turned(b), 'DOWN');
      const down = drawWire(from, to, blocks(turned(a), turned(b)), none);
      assert.deepEqual(down.map((q) => ({ x: q.y, y: q.x })), wire(a, b, blocks(a, b)));
    }
  });

  it('a block where the wire would turn: the turn moved next to an end', () => {
    const a = box(0, 0);
    const b = box(200, 100);
    const mid = box(44, 40, 20, 40); // beside a, where the wire would turn
    const ob = blocks(a, b, mid);
    const r = wire(a, b, ob);
    assert.equal(ob.crossings(r, none), 0, JSON.stringify(r));
    assert.ok(r.length <= 4, 'still one turn');
  });

  it('a row of blocks between two blocks at the same height: around it, below or above', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    const ob = blocks(a, b, ...[0, 1, 2, 3].map((i) => box(80 + i * 70, 95, 50, 30)));
    const r = wire(a, b, ob);
    assert.equal(ob.crossings(r, none), 0, JSON.stringify(r));
    assert.deepEqual(r[0], { x: 40, y: 110 }, 'out of the right side of a');
    assert.deepEqual(r.at(-1), { x: 400, y: 110 }, 'into the left side of b');
    assert.ok(r.every((p, i) => !i || p.x === r[i - 1].x || p.y === r[i - 1].y), 'square turns only');
  });

  it('the free row is past the next blocks too: pushed on until the wire passes', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    // a wall in the way, and below and above it more blocks right where the first detour would run
    const wall = box(150, 60, 60, 100);
    const below = box(120, 160, 140, 40);
    const above = box(120, 20, 140, 40);
    const ob = blocks(a, b, wall, below, above);
    const r = wire(a, b, ob);
    assert.equal(ob.crossings(r, none), 0, JSON.stringify(r));
  });

  it('a wall reaching far down and only a little up: round its near end, not its far one', () => {
    const a = box(0, 100);
    const b = box(400, 100);
    for (const up of [true, false]) {
      // its top just above the wires' row, its bottom far below (or the other way round)
      const wall = up ? box(180, 60, 40, 900) : box(180, -800, 40, 900);
      const ob = blocks(a, b, wall);
      const r = wire(a, b, ob);
      assert.equal(ob.crossings(r, none), 0, JSON.stringify(r));
      assert.ok(overshoot(r) < 60, `${up ? 'over' : 'under'} the wall: ${JSON.stringify(r)}`);
    }
  });

  it('boxed in on every side: the path passing the fewest blocks', () => {
    const a = box(100, 100);
    const b = box(400, 100);
    const ring: Box[] = [];
    for (let i = 0; i < 12; i++) ring.push(box(i * 50, 0, 50, 60), box(i * 50, 160, 50, 60));
    ring.push(box(0, 60, 60, 100), box(560, 60, 60, 100), box(250, 60, 30, 100));
    const ob = blocks(a, b, ...ring);
    const r = wire(a, b, ob);
    const straight = [r[0], r.at(-1)!];
    assert.ok(ob.crossings(r, none) <= ob.crossings(straight, none));
  });
});

/** The function level of an example, or another one, as the view opens it. */
async function levelOf(example: string, level: 'class' | 'function') {
  const dir = path.join(ROOT, 'examples', example);
  const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
  return project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
}

describe('one wire pattern, however the blocks were placed (every language)', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features'])
    for (const level of ['class', 'function'] as const)
      it(`${example}, ${level} level: out on the side the signal flows to, in on the other, through no block`, async () => {
        const p = await levelOf(example, level);
        assert.ok(p.edges.length > 5, 'a view with wires');
        for (const placement of ['whole', 'compact'] as const)
          for (const [style, dir] of [['circuit', 'RIGHT'], ['circuit', 'DOWN'], ['network', 'DOWN']] as const) {
            const { ob, holding, ...l } = laidOut(p, style, dir, placement);
            for (const e of p.edges) {
              const says = `${placement}, ${style} ${dir}: ${e.id}`;
              const pts = l.routes.get(e.id)!;
              // a wire coming in from outside the program is that of one going out, turned
              const back = !!p.nodes.get(e.src)!.t.outside && !p.nodes.get(e.dst)!.t.outside;
              const [first, last] = back ? [pts.at(-1)!, pts[0]] : [pts[0], pts.at(-1)!];
              const a = l.boxes.get(back ? e.dst : e.src)!;
              const b = l.boxes.get(back ? e.src : e.dst)!;
              const [out, into] = dir === 'RIGHT' ? [first.x - (a.x + a.w), last.x - b.x] : [first.y - (a.y + a.h), last.y - b.y];
              assert.ok(Math.abs(out) < 0.5 && Math.abs(into) < 0.5, `${says} leaves or comes in on another side: ${JSON.stringify({ pts, a, b })}`);
              assert.equal(ob.crossings(pts, holding(e)), 0, `${says} passes a block`);
              if (style === 'circuit') for (let k = 1; k < pts.length; k++) assert.ok(Math.abs(pts[k].x - pts[k - 1].x) < 0.01 || Math.abs(pts[k].y - pts[k - 1].y) < 0.01, `${says}: square turns only`);
            }
          }
      });
});

describe('a wire pulled taut (the network style)', () => {
  it('straight when nothing is in the way, else by the corners it needs', () => {
    const pts = [{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 100, y: 10 }, { x: 100, y: 100 }];
    assert.deepEqual(taut(pts, blocks(), none), [pts[0], pts[3]]);
    const ob = blocks(box(10, 20, 80, 70));
    const r = taut(pts, ob, none);
    assert.deepEqual(r, [pts[0], pts[2], pts[3]]);
    assert.equal(ob.crossings(r, none), 0);
  });

  it('a slanted stretch passes a block only when it goes through it, not when its corners are near', () => {
    const ob = blocks(box(60, 0, 40, 40));
    assert.equal(ob.crossings([{ x: 0, y: 0 }, { x: 100, y: 100 }], none), 0);
    assert.equal(ob.crossings([{ x: 0, y: 0 }, { x: 100, y: 30 }], none), 1);
  });
});

describe('wires around blocks: no wire goes far round when a shorter clear way exists (every language)', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features']) {
    it(`${example}: class and function levels, both placements`, async () => {
      const dir = path.join(ROOT, 'examples', example);
      const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
      for (const level of ['class', 'function'] as const)
        for (const placement of ['whole', 'compact'] as const) {
          const p = project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
          const { ob, holding, ...l } = laidOut(p, 'circuit', 'RIGHT', placement);
          const extent = { x: -100, y: -100, w: l.width + 200, h: l.height + 200 };
          for (const e of p.edges) {
            const pts = l.routes.get(e.id);
            const a = l.boxes.get(e.src);
            const b = l.boxes.get(e.dst);
            if (!pts || !a || !b || overshoot(pts) <= OVERSHOOT_MAX) continue;
            const { from, to } = wireEnds(a, b, 'RIGHT');
            const best = searchAround(from, to, ob, holding(e), extent);
            // a wire on its own track keeps a few wire gaps from the shortest line (tracks.ts)
            if (best) assert.ok(length(pts) <= length(best) + 80, `${level}, ${placement}: ${e.id} is ${Math.round(length(pts))} long, a clear way ${Math.round(length(best))}`);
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
    const ob = blocks(a, b, box(200, -400, 40, 600), box(200, 260, 40, 400));
    const { from, to } = wireEnds(a, b, 'RIGHT');
    const extent = { x: -50, y: -450, w: 550, h: 1150 };
    const path = searchAround(from, to, ob, none, extent)!;
    assert.ok(path, 'a way found');
    assert.equal(ob.crossings(path, none), 0, 'it passes no block');
    assert.deepEqual(path[0], { x: 40, y: 110 }, 'out of the right side of a');
    assert.deepEqual(path[path.length - 1], { x: 400, y: 110 }, 'into the left side of b');
    assert.ok(path.some((p) => p.y > 200 && p.y < 260), 'through the gap');
    for (let k = 1; k < path.length; k++) assert.ok(path[k].x === path[k - 1].x || path[k].y === path[k - 1].y, 'orthogonal');
  });

  it('comes in square to the side, never along it', () => {
    // a block between, so that a line of the search grid runs along the top of the block it comes into
    const a = box(0, 200);
    const b = box(300, 0);
    const ob = blocks(a, b, box(150, 8, 40, 300));
    const { from, to } = wireEnds(a, b, 'DOWN');
    const path = searchAround(from, to, ob, none, { x: -100, y: -100, w: 700, h: 600 })!;
    const [turn, end] = path.slice(-2);
    assert.deepEqual(end, { x: 320, y: 0 });
    assert.ok(turn.x === end.x && turn.y < end.y, JSON.stringify(path));
    assert.ok(path[1].x === path[0].x && path[1].y > path[0].y, JSON.stringify(path));
  });

  it('undefined when the blocks leave no way at all', () => {
    const a = box(0, 0);
    const b = box(400, 0);
    const ob = blocks(a, b, box(200, -1000, 40, 2000));
    const { from, to } = wireEnds(a, b, 'RIGHT');
    assert.equal(searchAround(from, to, ob, none, { x: -10, y: -100, w: 500, h: 200 }), undefined);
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
      for (const placement of ['whole', 'compact'] as const) {
        const o = { style: 'circuit', dir: 'RIGHT', measure, counts: () => '', placement } as const;
        const code = runLayout(elk, p, o);
        const run = runLayout(elk, ran, o);
        assert.deepEqual([...run.boxes], [...code.boxes], `${placement}: every block in the same place`);
        assert.ok((run.routes.get('rt')?.length ?? 0) >= 2, `${placement}: the run's wire drawn`);
      }
    });
  }
});
