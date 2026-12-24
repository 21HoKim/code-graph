/**
 * How wires are drawn (src/webview/layout/wires.ts): in one pattern, through no block, and as directly as the blocks
 * let them, on small pictures made by hand (pictures.ts), on many made up ones, and on the examples of every language.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import type { Measure } from '../src/webview/layout/labels';
import { layOut, runLayout, wire as wireUp } from '../src/webview/layout/layout';
import type { Box, FlowDir, LayoutStyle, Pt } from '../src/webview/layout/model';
import { Obstacles, taut } from '../src/webview/layout/obstacles';
import { resultOf, sheetOf, type Sheet } from '../src/webview/layout/sheet';
import { GAP, NEAR } from '../src/webview/layout/ways';
import { obstaclesOf } from '../src/webview/layout/wires';
import { ALL_KINDS, project, type PEdge, type Projection } from '../src/webview/projection';
import { buildTree } from '../src/webview/tree';
import { atOnce } from '../src/shared/slices';
import { routesOf } from './made-up';
import { around, box, cheapest, costOf, inRows, lengthOf, made, OUT, passes, titleOf, TURN, wire, wired, type Blocks } from './pictures';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const EXAMPLES = ['c/features', 'cpp/features', 'python/features'];
const measure: Measure = (s) => s.length * 6.5;

const none: number[] = [];
/** What stands in the way: these blocks, known by their place in the list. */
const blocks = (...boxes: Box[]) => new Obstacles(boxes.flatMap((b) => [b.x, b.y, b.w, b.h]));
const at = (x: number, y: number): Pt => ({ x, y });
/** Whether every part of a way runs straight across or down. */
const square = (pts: readonly Pt[]) => pts.every((p, k) => !k || Math.abs(p.x - pts[k - 1].x) < 0.01 || Math.abs(p.y - pts[k - 1].y) < 0.01);

describe('what stands in the way of a wire', () => {
  const ob = blocks(box(0, 0), box(100, 0), box(100, 100));

  it('a block it passes the inside of, not one it runs along the edge of; those it may pass left out', () => {
    assert.equal(ob.crossings([at(-10, 10), at(200, 10)], none), 2, 'the first two');
    assert.equal(ob.crossings([at(-10, 0), at(200, 0)], none), 0, 'along their top edge');
    assert.equal(ob.crossings([at(-10, 10), at(200, 10)], [0]), 1, 'the first left out');
    assert.equal(ob.crossings([at(90, 10), at(120, 10), at(120, 15), at(90, 15)], none), 1, 'passed twice, counted once');
    assert.equal(ob.crossings([at(120, -50), at(120, 500)], none), 2, 'down');
    assert.equal(blocks().crossings([at(0, 0), at(10, 0)], none), 0, 'no blocks at all');
  });

  it('a slanted part passes a block only when it goes through it, not when its corners are near', () => {
    const one = blocks(box(60, 0, 40, 40));
    assert.equal(one.crossings([at(0, 0), at(100, 100)], none), 0);
    assert.equal(one.crossings([at(0, 0), at(100, 30)], none), 1);
  });

  it('a straight wire slides aside as far as no side of a block is in between', () => {
    // from x 0 to 200 at y 50, the block at (100, 100) below it and those at y 0 to 20 above
    assert.ok(ob.slides(true, 0, 200, 50, 90, none, 6));
    assert.ok(!ob.slides(true, 0, 200, 50, 110, none, 6), 'into the block');
    assert.ok(!ob.slides(true, 0, 200, 50, 130, none, 6), 'past it');
    assert.ok(ob.slides(true, 0, 90, 50, 130, none, 6), 'beside it');
    assert.ok(!ob.slides(true, 0, 90, 50, 10, none, 6), 'the first block');
    assert.ok(ob.slides(true, 0, 90, 50, 10, [0], 6), 'one that holds the wire is no hindrance');
    assert.ok(!ob.slides(true, 0, 90, 50, 17, [0], 6), 'but no nearer to its side than the room asked for');
    assert.ok(ob.slides(false, 0, 200, 50, 90, none, 6) && !ob.slides(false, 0, 200, 50, 110, none, 6), 'and across');
  });
});

describe('the way of a wire', () => {
  it('nothing in the way: out of the right side, a turn next to the other block, into the left side', () => {
    const { routes } = wired({ a: box(0, 0), b: box(200, 100), c: box(500, 500) }, [wire('a', 'b')]);
    assert.deepEqual(routes, [[at(40, 10), at(200 - GAP, 10), at(200 - GAP, 110), at(200, 110)]]);
  });

  it('level with the other block: straight; nearly level: straight all the same, its ends moved along the sides', () => {
    assert.deepEqual(wired({ a: box(0, 0), b: box(200, 0) }, [wire('a', 'b')]).routes, [[at(40, 10), at(200, 10)]]);
    const [near] = wired({ a: box(0, 0), b: box(200, 3) }, [wire('a', 'b')]).routes;
    assert.equal(near.length, 2);
    assert.ok(near[0].y === near[1].y && near[0].y >= 9 && near[0].y <= 14, JSON.stringify(near));
  });

  it('to a block behind: still out of the right side and into the left, past neither of the two', () => {
    for (const y of [0, 5, 100]) {
      const { routes, through } = wired({ a: box(300, 0), b: box(0, y) }, [wire('a', 'b')]);
      const [r] = routes;
      assert.deepEqual([r[0], r.at(-1)], [at(340, 10), at(0, y + 10)]);
      assert.ok(r[1].x > 340 && r.at(-2)!.x < 0, JSON.stringify(r));
      assert.deepEqual(through, []);
    }
  });

  it('a picture flowing down: the same ways turned a quarter', () => {
    const turned = (b: Blocks): Blocks => Object.fromEntries(Object.entries(b).map(([name, q]) => [name, box(q.y, q.x, q.h, q.w)]));
    const wall: Blocks = { a: box(0, 100), b: box(400, 160), wall: box(150, 60, 60, 160) };
    for (const picture of [{ a: box(0, 0), b: box(200, 100) }, { a: box(300, 0), b: box(0, 100) }, wall]) {
      const right = wired(picture, [wire('a', 'b')]).routes;
      const down = wired(turned(picture), [wire('a', 'b')], 'circuit', 'DOWN').routes;
      assert.deepEqual(down.map((r) => r.map((p) => at(p.y, p.x))), right);
    }
  });

  it('a wall between the two: round its near end, or through a gap in it', () => {
    for (const up of [true, false]) {
      // its top just above the row of the two, its bottom far below, or the other way round
      const wall = up ? box(180, 60, 40, 900) : box(180, -800, 40, 900);
      const { routes, through } = wired({ a: box(0, 100), b: box(400, 100), wall }, [wire('a', 'b')]);
      assert.deepEqual(through, []);
      const past = Math.max(...routes[0].map((p) => Math.abs(p.y - 110)));
      assert.ok(past < 60, `${up ? 'over' : 'under'} the wall: ${JSON.stringify(routes[0])}`);
    }
    const { routes, through } = wired({ a: box(0, 100), b: box(400, 100), top: box(200, -400, 40, 600), bottom: box(200, 260, 40, 400) }, [wire('a', 'b')]);
    assert.deepEqual(through, []);
    assert.ok(routes[0].some((p) => p.y > 200 && p.y < 260), `through the gap: ${JSON.stringify(routes[0])}`);
  });

  it('a container is gone round, unless it holds one of the two', () => {
    const { routes, through } = wired(
      { a: box(0, 100), other: { ...box(100, 60, 200, 160), holds: { x: box(150, 120) } }, holds: { ...box(400, 60, 300, 200), holds: { b: box(500, 150), c: box(420, 100) } }, d: box(560, 0) },
      [wire('a', 'b'), wire('c', 'd'), wire('d', 'c')],
    );
    assert.deepEqual(through, []);
    for (const r of routes) assert.ok(square(r), JSON.stringify(r));
  });

  it('into the container below: straight down under its title bar, not round its side; and up out of it the same way', () => {
    const blocks: Blocks = {
      upper: { ...box(0, 0, 600, 120), holds: { a: box(20, 60), b: box(400, 60) } },
      lower: { ...box(0, 160, 600, 160), holds: { c: box(20, 220), d: box(400, 220) } },
    };
    for (const dir of ['RIGHT', 'DOWN'] as const) {
      const { routes, boxes, through } = wired(blocks, [wire('b', 'd'), wire('d', 'b')], 'circuit', dir);
      assert.deepEqual(through, []);
      const [upper, lower] = [boxes.get('upper')!, boxes.get('lower')!];
      for (const way of routes)
        assert.ok(way.every((p) => p.x > upper.x && p.x < upper.x + upper.w && p.x > lower.x && p.x < lower.x + lower.w), `${dir}: ${JSON.stringify(way)}`);
    }
  });

  it('a wire that runs across is never in a title bar', () => {
    // right below the title bar, and beside the container a block whose upper side is level with the bar
    const blocks: Blocks = { a: box(0, 0), b: { ...box(100, 100, 200, 120), holds: { c: box(150, 130) } }, d: box(0, 125, 80, 40), e: box(400, 80, 60, 40) };
    for (const dir of ['RIGHT', 'DOWN'] as const)
      for (const [from, to] of [['a', 'c'], ['c', 'a'], ['d', 'c'], ['c', 'd'], ['e', 'c'], ['c', 'e']]) {
        const { routes: [way], boxes, through } = wired(blocks, [wire(from, to)], 'circuit', dir);
        assert.deepEqual(through, [], `${dir}: ${from} > ${to}`);
        const { x, y, w, h } = titleOf(boxes.get('b')!);
        const inBar = (p: Pt, q: Pt) => Math.max(p.x, q.x) > x && Math.min(p.x, q.x) < x + w && Math.max(p.y, q.y) > y && Math.min(p.y, q.y) < y + h;
        assert.ok(!way.slice(1).some((q, k) => q.y === way[k].y && inBar(way[k], q)), `${dir}: ${from} > ${to} is ${JSON.stringify(way)}`);
      }
  });

  it('no way at all: drawn through what is in the way, from the one side to the other', () => {
    // `b` in a ring of blocks that touch each other
    const ring = { north: box(80, 0, 200, 60), west: box(80, 60, 40, 80), east: box(240, 60, 40, 80), south: box(80, 140, 200, 60) };
    const { routes, through } = wired({ a: box(0, 90), b: box(160, 90), ...ring }, [wire('a', 'b')]);
    assert.ok(through.length === 1 && square(routes[0]), JSON.stringify(routes[0]));
    assert.deepEqual([routes[0][0].x, routes[0].at(-1)!.x], [40, 160]);
  });
});

describe('the wires of a picture together', () => {
  it('those of one block share its trunk, and those into one block the way into it', () => {
    const many = Object.fromEntries([0, 1, 2, 3].map((k) => [`b${k}`, box(300, 60 * k)]));
    const names = Object.keys(many);
    const out = wired({ a: box(0, 90), ...many }, names.map((b) => wire('a', b))).routes;
    const into = wired({ a: box(600, 90), ...many }, names.map((b) => wire(b, 'a'))).routes;
    for (const routes of [out, into.map((r) => r.slice().reverse())]) {
      assert.equal(new Set(routes.map((r) => JSON.stringify(r[0]))).size, 1, 'one place at the block they share');
      assert.equal(new Set(routes.map((r) => r[1].x)).size, 1, 'one trunk, next to the others');
    }
    assert.equal(drawnLength(out), 260 - GAP + 3 * 60 + 4 * GAP, 'every part of it drawn once');
  });

  it('blocks above each other have one line beside them, next to the widest: their wires turn in one place, not each beside its own', () => {
    // the two in the middle of a column go along with the wires of the first and the last, which run straight
    const turns = (width: number, between: Blocks = {}) => {
      const picture = { first: box(0, 0), narrow: box(0, 100), wide: box(0, 160, width), last: box(0, 300), up: box(500, 0), low: box(500, 300), ...between };
      const { routes, through } = wired(picture, [wire('first', 'up'), wire('narrow', 'up'), wire('wide', 'low'), wire('last', 'low')]);
      assert.deepEqual(through, []);
      return [routes[1][1].x, routes[2][1].x];
    };
    assert.deepEqual(turns(40 + NEAR), [40 + NEAR + GAP, 40 + NEAR + GAP]);
    assert.deepEqual(turns(41 + NEAR), [40 + GAP, 41 + NEAR + GAP], 'too far on');
    assert.deepEqual(turns(90, { post: box(60, 40, 10, 50) }), [40 + GAP, 90 + GAP], 'a block in between');
  });

  it('a wire only a run found goes along with those of the code from its block, or into it', () => {
    const picture = { a: box(0, 90), z: box(600, 90), ...Object.fromEntries([0, 1, 2, 3].map((k) => [`b${k}`, box(300, 60 * k)])) };
    for (const found of [0, 1, 2, 3]) {
      const wires = (run: boolean) => [0, 1, 2, 3].flatMap((k) => [wire('a', `b${k}`, { run: run && k === found }), wire(`b${k}`, 'z', { run: run && k === found })]);
      assert.deepEqual(wired(picture, wires(true)).routes, wired(picture, wires(false)).routes, `b${found}: as if the code had them all`);
    }
  });

  /** Many wires down the picture, side by side: each from a block of the upper row to one of the lower. */
  const columns = Array.from({ length: 40 }, (_, k) => k);
  const curtain = (more: Blocks): Blocks => ({
    ...more,
    ...Object.fromEntries(columns.flatMap((k) => [[`up${k}`, box(100 + 20 * k, 200, 2)], [`low${k}`, box(120 + 20 * k, 400, 2)]])),
  });
  const down = columns.map((k) => wire(`up${k}`, `low${k}`));

  it('of two ways as long as each other, the one that crosses fewer others', () => {
    const { routes, boxes, through } = wired(curtain({ a: box(0, 300), b: box(1000, 100) }), [...down, wire('a', 'b')]);
    assert.deepEqual(through, []);
    const r = routes.at(-1)!;
    assert.ok(r.length === 4 && r[1].x < boxes.get('up0')!.x, `up before it comes to them, not past them all: ${JSON.stringify(r)}`);
  });

  it('a little longer round a bundle of wires rather than across it, but not far round', () => {
    const fromTo = (y: number, wires = down) => {
      const { routes, through } = wired(curtain({ a: box(0, y), b: box(1000, y) }), [...wires, wire('a', 'b')]);
      assert.deepEqual(through, []);
      return routes.at(-1)!;
    };
    const near = fromTo(240);
    assert.ok(Math.min(...near.map((p) => p.y)) < 200, `round them all: ${JSON.stringify(near)}`);
    assert.equal(fromTo(240, []).length, 2, 'without them straight across');
    assert.equal(fromTo(300).length, 2, 'across them where the way round goes far out');
  });

  it('no steps for nothing: past blocks of slightly different heights in one line', () => {
    const row = Object.fromEntries([0, 1, 2, 3, 4].map((k) => [`x${k}`, box(100 + 80 * k, 100 - 2 * (k % 2), 50, 40)]));
    const { routes } = wired({ a: box(0, 110), b: box(600, 110), ...row }, [wire('a', 'b')]);
    assert.equal(routes[0].length, 6, `up, along and down again: ${JSON.stringify(routes[0])}`);
  });
});

/** How long all the lines of a picture are together, what several wires share counted once. */
function drawnLength(routes: readonly Pt[][]): number {
  const lines = new Map<string, [number, number][]>();
  for (const r of routes)
    for (let k = 1; k < r.length; k++) {
      const [p, q] = [r[k - 1], r[k]];
      const [key, a, b] = p.y === q.y ? [`y${p.y}`, p.x, q.x] : [`x${p.x}`, p.y, q.y];
      lines.set(key, [...(lines.get(key) ?? []), [Math.min(a, b), Math.max(a, b)]]);
    }
  let sum = 0;
  for (const parts of lines.values()) {
    let end = -Infinity;
    for (const [a, b] of parts.sort((x, y) => x[0] - y[0])) {
      sum += Math.max(0, b - Math.max(a, end));
      end = Math.max(end, b);
    }
  }
  return sum;
}

describe('a wire on its own takes the cheapest way there is (made up pictures)', () => {
  /** Blocks here and there, some of them containers with blocks in them, none nearer to another than `ROOM`. */
  const ROOM = 20;
  function madeUp(seed: number, nested: boolean): { picture: Blocks; leaves: Map<string, string | undefined> } {
    const any = made(seed);
    const apart = (b: Box, others: Box[]) => others.every((o) => b.x + b.w + ROOM <= o.x || o.x + o.w + ROOM <= b.x || b.y + b.h + ROOM <= o.y || o.y + o.h + ROOM <= b.y);
    const picture: Blocks = {};
    const leaves = new Map<string, string | undefined>();
    for (let k = 0; k < 60 && Object.keys(picture).length < 10; k++) {
      const large = nested && any(0, 2) === 0;
      const b = large ? box(10 * any(0, 90), 10 * any(0, 60), 10 * any(16, 30), 10 * any(12, 24)) : box(10 * any(0, 100), 10 * any(0, 70), 10 * any(3, 14), 10 * any(2, 10));
      if (!apart(b, Object.values(picture))) continue;
      const holds: Blocks = {};
      for (let q = 0; q < (large ? 12 : 0); q++) {
        const c = box(b.x + 10 * any(2, b.w / 10 - 6), b.y + 50 + 10 * any(0, b.h / 10 - 9), 10 * any(3, 6), 10 * any(2, 3));
        if (c.x + c.w + ROOM <= b.x + b.w && c.y + c.h + ROOM <= b.y + b.h && apart(c, Object.values(holds))) holds[`${k}.${q}`] = c;
      }
      const held = Object.keys(holds);
      picture[k] = held.length ? { ...b, holds } : b;
      if (held.length) for (const name of held) leaves.set(name, String(k));
      else leaves.set(String(k), undefined);
    }
    return { picture, leaves };
  }

  /** How much more than the cheapest way each of some wires of a made up picture costs. */
  function more(seed: number, nested: boolean): { by: number; says: string }[] {
    const { picture, leaves } = madeUp(seed, nested);
    const names = [...leaves.keys()];
    const any = made(seed + 1000);
    const out: { by: number; says: string }[] = [];
    for (let k = 0; k < 6; k++) {
      const [a, b] = [names[any(0, names.length - 1)], names[any(0, names.length - 1)]];
      if (a === b) continue;
      const { routes, boxes, through } = wired(picture, [wire(a, b)]);
      assert.deepEqual(through, [], `picture ${seed}: ${a} > ${b}`);
      // the blocks as they stand now: the wire may have moved some a little
      const holding = new Set([a, b].map((name) => boxes.get(leaves.get(name) ?? '')).filter((q) => q !== undefined));
      const [from, to] = [boxes.get(a)!, boxes.get(b)!];
      const span = around(from, to);
      const best = cheapest(at(from.x + from.w, from.y + from.h / 2), at(to.x, to.y + to.h / 2), span, [...boxes.values()], holding);
      if (best) out.push({ by: costOf(routes[0], span) - costOf(best, span), says: `picture ${seed}: ${a} > ${b} is ${JSON.stringify(routes[0])}, the cheapest ${JSON.stringify(best)}` });
    }
    return out;
  }

  const seeds = Array.from({ length: 60 }, (_, k) => k + 1);
  /** What the few pixels count that it is kept from a block, there and back, and what it does to go on to a line that several blocks share. */
  const FEW = 2 * GAP * (1 + OUT);
  const ON = 2 * NEAR * (1 + OUT);
  /** None costs much more than the cheapest, and most cost no more: all but `some` of them. */
  function near(all: ReturnType<typeof more>, most: number, some: number): void {
    assert.ok(all.length > 200, `${all.length} wires`);
    for (const { by, says } of all) assert.ok(by <= most, `${by} more: ${says}`);
    const far = all.filter(({ by }) => by > FEW);
    assert.ok(far.length <= all.length * some, `${far.length} of ${all.length} cost more:\n${far.map(({ says }) => says).join('\n')}`);
  }

  it('round blocks: the cheapest, but for the few pixels it keeps from them and those it goes on to turn beside several', () => {
    near(seeds.flatMap((seed) => more(seed, false)), FEW + ON, 0.2);
  });

  it('into containers and out of them: two turns more at most', () => {
    near(seeds.flatMap((seed) => more(seed, true)), 2 * TURN + FEW + ON, 0.25);
  });
});

/** Where the blocks stand when their wires are drawn: as the view places them, and in rows, whatever the wires are. */
const PLACED = {
  'as the view places them': layOut,
  'in rows': (s: Sheet) => wireUp(s, inRows(s)),
};
type Placed = keyof typeof PLACED;
const EVERY = Object.keys(PLACED) as Placed[];

/** A projection laid out, what its wires go around, and what each of them may pass into. */
function laidOut(p: Projection, style: LayoutStyle, dir: FlowDir, placed: Placed) {
  const named = atOnce(sheetOf(p, { style, dir, measure, counts: () => '' }));
  const laid = atOnce(PLACED[placed](named.sheet));
  const ob = obstaclesOf(named.sheet, laid.boxes);
  const l = resultOf(named, laid);
  return { ...l, routes: routesOf(l), passes: (e: PEdge, pts: readonly Pt[]) => passes(named.sheet, ob, named.wires.indexOf(e.id), pts) };
}

/** A level of an example as the view opens it. */
async function levelOf(example: string, level: 'class' | 'function') {
  const dir = path.join(ROOT, 'examples', example);
  const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
  return project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
}

describe('one wire pattern, however the blocks were placed (every language)', () => {
  for (const example of EXAMPLES)
    for (const level of ['class', 'function'] as const)
      it(`${example}, ${level} level: out on the side the signal flows to, in on the other, through no block`, async () => {
        const p = await levelOf(example, level);
        assert.ok(p.edges.length > 5, 'a view with wires');
        for (const placed of EVERY)
          for (const [style, dir] of [['circuit', 'RIGHT'], ['circuit', 'DOWN'], ['network', 'RIGHT'], ['network', 'DOWN']] as const) {
            const l = laidOut(p, style, dir, placed);
            for (const e of p.edges) {
              const says = `blocks ${placed}, ${style} ${dir}: ${e.id}`;
              const pts = l.routes.get(e.id)!;
              // a wire coming in from outside the program is that of one going out, turned
              const back = !!p.nodes.get(e.src)!.t.outside && !p.nodes.get(e.dst)!.t.outside;
              const [first, last] = back ? [pts.at(-1)!, pts[0]] : [pts[0], pts.at(-1)!];
              const a = l.boxes.get(back ? e.dst : e.src)!;
              const b = l.boxes.get(back ? e.src : e.dst)!;
              const [out, into] = dir === 'RIGHT' ? [first.x - (a.x + a.w), last.x - b.x] : [first.y - (a.y + a.h), last.y - b.y];
              assert.ok(Math.abs(out) < 0.5 && Math.abs(into) < 0.5, `${says} leaves or comes in on another side: ${JSON.stringify({ pts, a, b })}`);
              assert.ok(!l.passes(e, pts), `${says} passes a block`);
              if (style === 'circuit') assert.ok(square(pts), `${says}: square turns only`);
            }
          }
      });
});

describe('no wire goes far round when a shorter clear way exists (every language)', () => {
  for (const example of EXAMPLES)
    it(`${example}: class and function levels, however the blocks were placed`, async () => {
      for (const level of ['class', 'function'] as const) {
        const p = await levelOf(example, level);
        for (const placed of EVERY) {
          const l = laidOut(p, 'circuit', 'RIGHT', placed);
          for (const e of p.edges) {
            if (p.nodes.get(e.src)!.t.outside) continue;
            const holding = new Set<Box>();
            for (const end of [e.src, e.dst]) for (let c = p.nodes.get(end)!.parent; c !== null; c = p.nodes.get(c)!.parent) holding.add(l.boxes.get(c)!);
            const [a, b] = [l.boxes.get(e.src)!, l.boxes.get(e.dst)!];
            const best = cheapest(at(a.x + a.w, a.y + a.h / 2), at(b.x, b.y + b.h / 2), around(a, b), [...l.boxes.values()], holding);
            const pts = l.routes.get(e.id)!;
            // it goes some way with the others of its block, and round others rather than across them
            if (best) assert.ok(lengthOf(pts) <= 1.25 * lengthOf(best) + 200, `${level}, blocks ${placed}: ${e.id} is ${Math.round(lengthOf(pts))} long, the cheapest way ${Math.round(lengthOf(best))}`);
          }
        }
      }
    });
});

describe('a wire pulled taut (the network style)', () => {
  it('straight when nothing is in the way, else by the corners it needs', () => {
    const pts = [at(0, 0), at(0, 10), at(100, 10), at(100, 100)];
    assert.deepEqual(taut(pts, blocks(), none), [pts[0], pts[3]]);
    const ob = blocks(box(10, 20, 80, 70));
    const r = taut(pts, ob, none);
    assert.deepEqual(r, [pts[0], pts[2], pts[3]]);
    assert.equal(ob.crossings(r, none), 0);
  });
});

describe('a run does not move the circuit', () => {
  it('wires and blocks only a run found: every block in the same place, and none of those wires through one', () => {
    for (let seed = 1; seed <= 12; seed++) {
      // columns of blocks, wires from each to the next, some of them found by a run alone
      const any = made(seed);
      const name = (c: number, r: number) => `${c}.${r}`;
      const picture: Blocks = {};
      for (let c = 0; c < 4; c++) for (let r = 0; r < 6; r++) picture[name(c, r)] = box(110 * c, 45 * r + 5 * any(0, 2), 60 + 5 * any(0, 4), 24);
      const wires = Array.from({ length: 40 }, (_, k) => {
        const c = any(0, 2);
        return wire(name(c, any(0, 5)), name(c + 1, any(0, 5)), { run: k % 3 === 0 });
      });
      const aside: Blocks = { ...picture, found: { ...box(500, 60, 60, 24), aside: true } };
      const code = wired(picture, wires.filter((w) => !w.run));
      const run = wired(aside, [...wires, wire(name(3, 2), 'found', { run: true })]);
      for (const [id, b] of code.boxes) assert.deepEqual(run.boxes.get(id), b, `picture ${seed}: ${id}`);
      assert.deepEqual(run.grown, code.grown);
      const drawn = run.routes.filter((_, k) => !wires[k]?.run && k < wires.length);
      drawn.forEach((r, k) => assert.equal(r.length, code.routes[k].length, `picture ${seed}: the turns of the code's wire ${k}`));
      assert.deepEqual([...code.through, ...run.through], [], `picture ${seed}`);
    }
  });

  for (const example of EXAMPLES)
    it(`${example}: a call only a run found takes no part in placing the blocks`, async () => {
      const p = await levelOf(example, 'function');
      // a call between two functions no wire joins yet, as a run would add it
      const fns = [...p.nodes.values()].filter((n) => !n.container).map((n) => n.id);
      const joined = new Set(p.edges.flatMap((e) => [e.src + '>' + e.dst, e.dst + '>' + e.src]));
      const [src, dst] = fns.flatMap((x) => fns.map((y) => [x, y])).find(([x, y]) => x !== y && !joined.has(x + '>' + y))!;
      const ran = { ...p, edges: [...p.edges, { id: 'rt', kind: 'call' as const, src, dst, count: 9, conf: 'exact' as const, rels: [{ id: 'rt:0', kind: 'call' as const, from: src, to: dst, conf: 'exact' as const, count: 9, via: 'runtime' }], lca: null, returns: false }] };
      for (const dir of ['RIGHT', 'DOWN'] as const) {
        const o = { style: 'circuit', dir, measure, counts: () => '' } as const;
        const code = runLayout(p, o);
        const run = runLayout(ran, o);
        assert.deepEqual([...run.boxes], [...code.boxes], `${dir}: every block in the same place`);
        assert.ok((routesOf(run).get('rt')?.length ?? 0) >= 2, `${dir}: the run's wire drawn`);
      }
    });
});
