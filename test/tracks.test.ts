/**
 * Every wire on a track of its own (src/webview/layout/tracks.ts): WIRE_GAP from the wires beside it and from the blocks
 * it passes, with room made between the blocks where there is none. On small pictures made by hand (pictures.ts), on
 * many made up ones, and on the examples of every language.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import type { Measure } from '../src/webview/layout/labels';
import { hasRoom, narrow, ROOMY_BLOCK, ROOMY_WIRE, settle, START, WIRE_GAP, type Lanes } from '../src/webview/layout/lanes';
import { layOut, wire as wireUp } from '../src/webview/layout/layout';
import type { Box, Pt } from '../src/webview/layout/model';
import { resultOf, sheetOf } from '../src/webview/layout/sheet';
import { ALL_KINDS, project } from '../src/webview/projection';
import { buildTree } from '../src/webview/tree';
import { atOnce } from '../src/shared/slices';
import { routesOf } from './made-up';
import { box, inRows, made, wire, wired, type Blocks, type Wired } from './pictures';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const measure: Measure = (s) => s.length * 6.5;

/**
 * Stretches of two wires that run side by side (more than 12 px of them) nearer than WIRE_GAP, or on one line. Wires
 * leaving one block together (the same first point) or coming into one together (the same last point) are one cable
 * there, as in the view's test (test/ui/view.spec.ts).
 */
function tooClose(routes: ReadonlyMap<string, readonly Pt[]>): string[] {
  type S = { id: string; start: string; end: string; pos: number; lo: number; hi: number };
  const out: string[] = [];
  for (const flat of [true, false]) {
    const segs: S[] = [];
    for (const [id, pts] of routes) {
      const start = `${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
      const end = `${pts[pts.length - 1].x.toFixed(1)},${pts[pts.length - 1].y.toFixed(1)}`;
      for (let k = 1; k < pts.length; k++) {
        const p = pts[k - 1];
        const r = pts[k];
        if (flat ? Math.abs(p.y - r.y) >= 0.01 || p.x === r.x : Math.abs(p.x - r.x) >= 0.01 || p.y === r.y) continue;
        const pos = flat ? p.y : p.x;
        segs.push({ id, start, end, pos, lo: Math.min(flat ? p.x : p.y, flat ? r.x : r.y), hi: Math.max(flat ? p.x : p.y, flat ? r.x : r.y) });
      }
    }
    segs.sort((a, b) => a.pos - b.pos);
    for (let i = 0; i < segs.length; i++)
      for (let j = i + 1; j < segs.length && segs[j].pos - segs[i].pos < WIRE_GAP - 0.5; j++) {
        const x = segs[i];
        const y = segs[j];
        if (x.id === y.id || x.start === y.start || x.end === y.end) continue;
        if (Math.min(x.hi, y.hi) - Math.max(x.lo, y.lo) > 12) out.push(`${flat ? 'y' : 'x'}=${x.pos.toFixed(1)}/${y.pos.toFixed(1)}: ${x.id} and ${y.id}`);
      }
  }
  return out;
}

/** Wires that run nearer than WIRE_GAP along a side of a block, or through one, that is not one of `own`'s. */
function nearBlocks(routes: ReadonlyMap<string, readonly Pt[]>, boxes: ReadonlyMap<string, Box>, own: (id: string) => ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const [id, pts] of routes)
    for (const [b, r] of boxes) {
      if (own(id).has(b)) continue;
      const near = pts.some((q, k) => {
        if (!k) return false;
        const p = pts[k - 1];
        // beside its corners a wire may come nearer: it only passes there
        const [dx, dy] = p.y === q.y ? [-1, WIRE_GAP - 0.5] : [WIRE_GAP - 0.5, -1];
        return Math.max(p.x, q.x) > r.x - dx && Math.min(p.x, q.x) < r.x + r.w + dx && Math.max(p.y, q.y) > r.y - dy && Math.min(p.y, q.y) < r.y + r.h + dy;
      });
      if (near) out.push(`${id} beside or through ${b}`);
    }
  return out;
}

/** The wires of a small picture by their number, for the two checks above. */
const numbered = ({ routes }: Wired) => new Map(routes.map((pts, k) => [String(k), pts]));

describe('wires side by side', () => {
  it('two wires on one line move apart, and keep clear of the blocks', () => {
    // both turn next to the block they come into, on the same column
    const { routes, boxes } = wired({ a: box(0, 0), b: box(0, 100), c: box(300, 0), d: box(300, 100) }, [wire('a', 'd'), wire('b', 'c')]);
    const [one, two] = routes.map((r) => r[1].x);
    assert.equal(Math.abs(one - two), ROOMY_WIRE);
    assert.ok(Math.max(one, two) <= 300 - ROOMY_BLOCK, `${one}, ${two}`);
    assert.equal(boxes.get('c')!.x, 300, 'there was room');
  });

  it('wires leaving one block together stay one cable, and so do those that come into one', () => {
    const blocks = { a: box(0, 0), b: box(0, 100), c: box(300, 0), d: box(300, 100), e: box(300, 200) };
    const out = wired(blocks, ['c', 'd', 'e'].map((to) => wire('a', to))).routes;
    assert.equal(new Set(out.filter((r) => r.length > 2).map((r) => r[1].x)).size, 1, 'one trunk');
    const into = wired(blocks, ['a', 'b'].map((from) => wire(from, 'e'))).routes;
    assert.deepEqual(into[0].slice(-2), into[1].slice(-2), 'one way in');
  });

  it("a wire's end slides along the side of its block to make room; a pin's row stays", () => {
    // the free end would lie on the row of the pin
    const { routes } = wired({ a: box(0, 0, 40, 60), b: box(300, 100), c: box(300, 200) }, [wire('a', 'b', { row: 30 }), wire('a', 'c')]);
    const [pin, free] = routes.map((r) => r[0]);
    assert.deepEqual(pin, { x: 40, y: 30 });
    assert.equal(free.x, 40);
    assert.equal(Math.abs(free.y - 30), ROOMY_WIRE);
  });

  it('pins nearer to each other than two tracks are: straight out of them, no block pushed for what cannot be', () => {
    const rows = [4, 7, 10, 13, 16];
    const blocks: Blocks = { a: box(0, 100), ...Object.fromEntries(rows.map((_, k) => [`to${k}`, box(300, 60 * k)])) };
    const { routes, grown, through } = wired(blocks, rows.map((row, k) => wire('a', `to${k}`, { row })));
    assert.deepEqual(routes.map((r) => r[0].y - 100), rows);
    assert.deepEqual(grown, { w: 0, h: 0 });
    assert.deepEqual(through, []);
  });
});

describe('room made where a channel is short of it', () => {
  /** Two columns of blocks, `gap` between them, and a block further on, all in one container. */
  const columns = (gap: number, rows = 4): Blocks => ({
    all: {
      ...box(-14, -42, 308 + gap, 60 * rows),
      holds: Object.fromEntries([
        ...Array.from({ length: rows }, (_, k) => k).flatMap((k): [string, Box][] => [
          [`l${k}`, box(0, 60 * k, 80)],
          [`r${k}`, box(80 + gap, 60 * k, 80)],
        ]),
        ['far', box(200 + gap, 60, 80)],
      ]),
    },
  });
  /** A wire from each block on the left to the one across on the right; from the one after `code` on only a run found them. */
  const across = (code = 4) => [0, 1, 2, 3].map((k) => wire(`l${k}`, `r${3 - k}`, { run: k >= code }));
  /** What is made for `n` wires. */
  const roomFor = (n: number) => 2 * ROOMY_BLOCK + (n - 1) * ROOMY_WIRE;

  it('the blocks past the channel move on, the container across it grows, and every wire gets a track', () => {
    const now = wired(columns(20), across());
    const by = roomFor(4) - 20;
    const names = ['l0', 'l1', 'l2', 'l3', 'r0', 'r1', 'r2', 'r3', 'far'];
    assert.deepEqual(names.map((name) => now.boxes.get(name)!.x), [0, 0, 0, 0, 100 + by, 100 + by, 100 + by, 100 + by, 220 + by]);
    assert.equal(now.boxes.get('all')!.w, 328 + by);
    assert.deepEqual(now.grown, { w: by, h: 0 });
    assert.deepEqual(tooClose(numbered(now)), []);
    assert.deepEqual(nearBlocks(numbered(now), now.boxes, (id) => new Set(['all', `l${id}`, `r${3 - Number(id)}`])), []);
  });

  it('a channel that holds its wires is left as it is', () => {
    const now = wired(columns(roomFor(4)), across());
    assert.deepEqual(now.grown, { w: 0, h: 0 });
    assert.equal(now.boxes.get('r0')!.x, 80 + roomFor(4));
    assert.deepEqual(tooClose(numbered(now)), []);
  });

  it('one more wire, found by a run, has its track in the room made for the others', () => {
    // each to the second row below its own, those of the last two rows to the first two
    const now = wired(columns(20, 5), [0, 1, 2, 3, 4].map((k) => wire(`l${k}`, `r${(k + 2) % 5}`, { run: k === 4 })));
    assert.equal(now.boxes.get('r0')!.x, 80 + roomFor(4));
    assert.equal(new Set(now.routes.map((r) => r[1].x)).size, 5);
    assert.deepEqual(tooClose(numbered(now)), []);
  });

  it('more of them move no block either: all in the channel share what there is', () => {
    const now = wired(columns(roomFor(2)), across(2));
    assert.deepEqual(now.grown, { w: 0, h: 0 });
    assert.equal(now.boxes.get('r0')!.x, 80 + roomFor(2));
    assert.deepEqual(now.through, []);
    const tracks = now.routes.map((r) => r[1].x).sort((a, b) => a - b);
    assert.deepEqual(tracks, [1, 2, 3, 4].map((k) => 80 + (k * roomFor(2)) / 5));
  });

  it('some of them go another way where there is one near by', () => {
    // between the two blocks in the middle there is room for the wire of the code and one more; over them it is a little further
    const blocks: Blocks = {
      ...Object.fromEntries([0, 1, 2].flatMap((k) => [[`l${k}`, box(0, 30 * k)], [`r${k}`, box(500, 30 * k)]])),
      over: box(200, -20, 100, 50),
      under: box(200, 30 + roomFor(1), 100, 100),
    };
    const code = [wire('l1', 'r1')];
    const now = wired(blocks, [...code, wire('l0', 'r0', { run: true }), wire('l2', 'r2', { run: true })]);
    assert.deepEqual([...now.boxes], [...wired(blocks, code).boxes], 'no block moved');
    assert.deepEqual(now.through, []);
    assert.deepEqual(tooClose(numbered(now)), []);
  });

  it('rows and columns stay in line, every wire on its track, and no block passed (made up pictures)', () => {
    let moved = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const any = made(seed);
      const name = (c: number, r: number) => `${c}.${r}`;
      const picture: Blocks = {};
      for (let c = 0; c < 5; c++) for (let r = 0; r < 7; r++) picture[name(c, r)] = box(100 * c, 40 * r, 60 + 5 * any(0, 4), 24);
      const wires = Array.from({ length: 50 }, () => {
        const c = any(0, 3);
        return wire(name(c, any(0, 6)), name(Math.min(4, c + any(1, 2)), any(0, 6)));
      });
      const now = wired(picture, wires);
      if (now.grown.w || now.grown.h) moved++;
      for (let c = 0; c < 5; c++) assert.equal(new Set(Array.from({ length: 7 }, (_, r) => now.boxes.get(name(c, r))!.x)).size, 1, `picture ${seed}: column ${c}`);
      for (let r = 0; r < 7; r++) assert.equal(new Set(Array.from({ length: 5 }, (_, c) => now.boxes.get(name(c, r))!.y)).size, 1, `picture ${seed}: row ${r}`);
      assert.deepEqual(tooClose(numbered(now)), [], `picture ${seed}`);
      assert.deepEqual(nearBlocks(numbered(now), now.boxes, (id) => new Set([wires[Number(id)].from, wires[Number(id)].to])), [], `picture ${seed}`);
    }
    assert.ok(moved > 15, `room was made in ${moved} of 30`);
  });
});

describe('what lies side by side, put in its place (made up)', () => {
  /** Some cables among the edges of a few blocks: any two that run beside each other are to be WIRE_GAP apart, in the order they are in. */
  function madeUp(seed: number): Lanes {
    const any = made(seed);
    const cables = any(1, 12);
    const count = cables + any(0, 4);
    const pos = Float64Array.from({ length: count }, () => any(0, 100));
    const lo = Float64Array.from({ length: count }, () => any(0, 80));
    const hi = lo.map((v) => v + any(10, 60));
    const order = Int32Array.from(pos.keys()).sort((a, b) => pos[a] - pos[b] || a - b);
    const facing = new Int32Array(count + 1);
    const pairs = Array.from({ length: count }, (): number[] => []);
    order.forEach((i, r) => {
      for (const b of order.subarray(0, r)) if ((i < cables || b < cables) && Math.min(hi[i], hi[b]) > Math.max(lo[i], lo[b])) pairs[i].push(b);
    });
    pairs.forEach((list, i) => (facing[i + 1] = facing[i] + list.length));
    const slack = () => (any(0, 3) ? Infinity : any(0, 30));
    return {
      count,
      cables,
      pos,
      lo,
      hi,
      min: pos.slice(0, cables).map((v) => v - slack()),
      max: pos.slice(0, cables).map((v) => v + slack()),
      item: Int32Array.from(pos.keys()),
      edge: new Uint8Array(count).fill(START),
      order,
      facing,
      before: Int32Array.from(pairs.flat()),
      gap: new Float64Array(pairs.flat().length).fill(WIRE_GAP),
    };
  }

  /** Every gap and every bound that does not hold. */
  function broken(lanes: Lanes, at: Float64Array): string[] {
    const { count, cables, pos, min, max, facing, before, gap } = lanes;
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      if (i >= cables ? at[i] !== pos[i] : at[i] < min[i] - 1e-6 || at[i] > max[i] + 1e-6) out.push(`${i} at ${at[i]}`);
      for (let k = facing[i]; k < facing[i + 1]; k++) if (at[i] - at[before[k]] < gap[k] - 1e-6) out.push(`${before[k]} and ${i}: ${at[i] - at[before[k]]}`);
    }
    return out;
  }

  /** The nearest there is to where the cables were, by going from gap to gap until all hold (Hildreth's method). */
  function nearest(lanes: Lanes): Float64Array {
    const { count, cables, pos, min, max, facing, before, gap } = lanes;
    const at = pos.slice();
    // each gap and bound as: a cable or edge `v` at least `by` past `u` (-1: past zero)
    const ties: { u: number; v: number; by: number; pull: number }[] = [];
    for (let i = 0; i < count; i++) {
      for (let k = facing[i]; k < facing[i + 1]; k++) ties.push({ u: before[k], v: i, by: gap[k], pull: 0 });
      if (i < cables && min[i] > -Infinity) ties.push({ u: -1, v: i, by: min[i], pull: 0 });
      if (i < cables && max[i] < Infinity) ties.push({ u: i, v: -1, by: -max[i], pull: 0 });
    }
    for (let round = 0; round < 3000; round++)
      for (const t of ties) {
        const moves = [t.u, t.v].filter((i) => i >= 0 && i < cables);
        const by = t.by - ((t.v < 0 ? 0 : at[t.v]) - (t.u < 0 ? 0 : at[t.u]));
        const pull = Math.max(-t.pull, by / moves.length);
        t.pull += pull;
        for (const i of moves) at[i] += i === t.v ? pull : -pull;
      }
    return at;
  }

  const seeds = Array.from({ length: 400 }, (_, k) => k + 1);

  it('every gap held, no edge moved, and about as near to where they were as can be', () => {
    let [much, least, tight] = [0, 0, 0];
    for (const seed of seeds) {
      const lanes = madeUp(seed);
      if (!hasRoom(lanes)) {
        tight++;
        continue;
      }
      const at = settle(lanes);
      assert.deepEqual(broken(lanes, at), [], `lanes ${seed}`);
      const moved = (to: Float64Array) => to.reduce((sum, v, i) => sum + (v - lanes.pos[i]) ** 2, 0);
      much += moved(at);
      least += moved(nearest(lanes));
    }
    assert.ok(tight > 40 && tight < 200, `${tight} without enough room`);
    assert.ok(much < 1.2 * least, `moved by ${much.toFixed(0)}, at least ${least.toFixed(0)}`);
  });

  it('too little room: the gaps there made narrower, the widest first, until all hold', () => {
    for (const seed of seeds) {
      const lanes = madeUp(seed);
      const short = !hasRoom(lanes);
      const wide = lanes.gap.slice();
      narrow(lanes);
      assert.deepEqual(broken(lanes, settle(lanes)), [], `lanes ${seed}`);
      assert.ok(lanes.gap.every((g, k) => g <= wide[k] && g >= -1e-6), `lanes ${seed}: ${lanes.gap.join(' ')}`);
      assert.equal(lanes.gap.some((g, k) => g < wide[k]), short, `lanes ${seed}: as they were where there is room`);
    }
  });
});

describe('wire tracks: every language, however the blocks were placed', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features'])
    for (const level of ['class', 'function'] as const)
      it(`${example}, ${level} level: no two wires side by side nearer than WIRE_GAP, none that near to a block it passes`, async () => {
        const dir = path.join(ROOT, 'examples', example);
        const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
        const p = project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
        const own = (id: string) => {
          const e = p.edges.find((x) => x.id === id)!;
          const out = new Set<string>();
          for (const end of [e.src, e.dst]) for (let n: string | null = end; n; n = p.nodes.get(n)?.parent ?? null) out.add(n);
          return out;
        };
        for (const dir of ['RIGHT', 'DOWN'] as const) {
          const named = atOnce(sheetOf(p, { style: 'circuit', dir, measure, counts: () => '' }));
          const placed = { 'as the view places them': layOut(named.sheet), 'in rows': wireUp(named.sheet, inRows(named.sheet)) };
          for (const [how, laying] of Object.entries(placed)) {
            const l = resultOf(named, atOnce(laying));
            const routes = routesOf(l);
            assert.deepEqual(tooClose(routes), [], `blocks ${how}, ${dir}: wires too close`);
            assert.deepEqual(nearBlocks(routes, l.boxes, own), [], `blocks ${how}, ${dir}: wires too close to blocks`);
          }
        }
      });
});
