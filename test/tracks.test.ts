import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import type { Measure } from '../src/webview/layout/labels';
import { runLayout } from '../src/webview/layout/layout';
import type { Box, Pt } from '../src/webview/layout/model';
import { makeRoom, spaceWires, WIRE_GAP, type Hooks, type Routes, type Wire } from '../src/webview/layout/tracks';
import { ALL_KINDS, buildTree, project } from '../src/webview/projection';
import { atOnce } from '../src/webview/slices';
import { elk } from './elk';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const measure: Measure = (s) => s.length * 6.5;

const hooks: Hooks = { redraw: () => {} };
const copy = (pts: Pt[]) => pts.map((p) => ({ ...p }));

interface Named {
  /** An end is left out where it does not matter. */
  wires: ({ src?: string; dst?: string } & Partial<Pick<Wire, 'placing' | 'fixedStart'>> & { pts: Pt[] })[];
  boxes?: Record<string, Box>;
  containers?: string[];
}

/** Room made (`room`) and every wire put on its track: what became of the blocks and the wires, by their names. */
function tracked({ wires, boxes = {}, containers = [] }: Named, room = false) {
  const names = Object.keys(boxes);
  const scene = { boxes: Float64Array.from(names.flatMap((id) => [boxes[id].x, boxes[id].y, boxes[id].w, boxes[id].h])), container: Uint8Array.from(names, (id) => Number(containers.includes(id))), title: 28 };
  const routes: Routes = wires.map((w) => copy(w.pts));
  const list = wires.map(({ src = '', dst = '', placing = true, fixedStart }): Wire => ({ src: names.indexOf(src), dst: names.indexOf(dst), placing, fixedStart }));
  const grown = room ? atOnce(makeRoom(scene, routes, list, hooks)) : undefined;
  atOnce(spaceWires(scene, routes, list));
  return {
    grown,
    routes: new Map(routes.map((pts, i) => [String(i), pts!])),
    boxes: new Map(names.map((id, i): [string, Box] => [id, { x: scene.boxes[4 * i], y: scene.boxes[4 * i + 1], w: scene.boxes[4 * i + 2], h: scene.boxes[4 * i + 3] }])),
  };
}

/**
 * Stretches of two wires that run side by side (more than 12 px of them) nearer than WIRE_GAP, or on one line. Wires
 * leaving one block together (the same first point) or coming into one together (the same last point) are one cable
 * there, as in the view's test (test/ui/view.spec.ts).
 */
export function tooClose(routes: ReadonlyMap<string, readonly Pt[]>): string[] {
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

/** Wires passing through a block (its inside, not along an edge) that is not one of `own`'s. */
function through(routes: ReadonlyMap<string, readonly Pt[]>, boxes: ReadonlyMap<string, Box>, own: (id: string) => ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const [id, pts] of routes)
    for (const [b, r] of boxes) {
      if (own(id).has(b)) continue;
      for (let k = 1; k < pts.length; k++) {
        const p = pts[k - 1];
        const q = pts[k];
        if (Math.max(p.x, q.x) > r.x + 1 && Math.min(p.x, q.x) < r.x + r.w - 1 && Math.max(p.y, q.y) > r.y + 1 && Math.min(p.y, q.y) < r.y + r.h - 1) {
          out.push(`${id} through ${b}`);
          break;
        }
      }
    }
  return out;
}

describe('wire tracks: wires side by side', () => {
  it('two wires on one row move WIRE_GAP apart; their ends stay', () => {
    const one = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 50 }, { x: 200, y: 50 }, { x: 200, y: 100 }, { x: 210, y: 100 }];
    const two = [{ x: 0, y: 20 }, { x: 30, y: 20 }, { x: 30, y: 50 }, { x: 180, y: 50 }, { x: 180, y: 0 }, { x: 210, y: 0 }];
    const { routes } = tracked({ wires: [{ pts: one }, { pts: two }] });
    const [r1, r2] = [...routes.values()];
    assert.equal(Math.abs(r1[2].y - r2[2].y), WIRE_GAP, 'the shared row split in two tracks');
    assert.equal(r1[2].y, r1[3].y, 'still a straight stretch');
    assert.deepEqual([r1[0], r1[r1.length - 1], r2[0], r2[r2.length - 1]], [one[0], one[one.length - 1], two[0], two[two.length - 1]], 'their ends where they were');
    assert.deepEqual(tooClose(routes), []);
  });

  it('wires leaving one block together stay one cable', () => {
    const a = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 50 }, { x: 200, y: 50 }, { x: 200, y: 100 }, { x: 210, y: 100 }];
    const b = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 80 }, { x: 160, y: 80 }];
    assert.deepEqual([...tracked({ wires: [{ pts: a }, { pts: b }] }).routes.values()], [a, b]);
  });

  it('a wire keeps WIRE_GAP from a block it passes', () => {
    const k = { x: 100, y: 0, w: 100, h: 40 };
    const pts = [{ x: 0, y: 80 }, { x: 50, y: 80 }, { x: 50, y: 42 }, { x: 250, y: 42 }, { x: 250, y: 80 }, { x: 300, y: 80 }];
    const { routes } = tracked({ boxes: { k }, wires: [{ pts }] });
    assert.equal(routes.get('0')![2].y, k.y + k.h + WIRE_GAP);
  });

  it("a wire's end slides along its block's side to make room; a pin's row stays", () => {
    // `out` leaves a's right side, `into` comes into it at the same height from the right: one line out of the side
    const boxes = { a: { x: 0, y: 0, w: 40, h: 60 }, b: { x: 200, y: 100, w: 40, h: 30 }, c: { x: 200, y: -100, w: 40, h: 30 } };
    const out = [{ x: 40, y: 30 }, { x: 120, y: 30 }, { x: 120, y: 115 }, { x: 200, y: 115 }];
    const into = [{ x: 200, y: -85 }, { x: 100, y: -85 }, { x: 100, y: 30 }, { x: 40, y: 30 }];
    for (const fixedStart of [false, true]) {
      const { routes } = tracked({ boxes, wires: [{ src: 'a', dst: 'b', fixedStart, pts: out }, { src: 'c', dst: 'a', pts: into }] });
      const [o, i] = [...routes.values()];
      assert.equal(Math.abs(o[0].y - i[i.length - 1].y), WIRE_GAP, 'the two ends a track apart');
      for (const p of [o[0], i[i.length - 1]]) assert.ok(p.x === 40 && p.y > 0 && p.y < 60, 'on the side of the block');
      if (fixedStart) assert.equal(o[0].y, 30, 'the pin stays on its row');
    }
  });
});

describe('wire tracks: room made where a channel is short of it', () => {
  // four wires through the 20 px between `top` and `bottom` (room for two), all in one container
  const boxes = {
    box: { x: -200, y: -150, w: 600, h: 400 },
    top: { x: 0, y: 0, w: 200, h: 40 },
    bottom: { x: 0, y: 60, w: 200, h: 40 },
    far: { x: 0, y: 150, w: 200, h: 30 },
  };
  const wires = (n: number, placing = n) =>
    Array.from({ length: n }, (_, i) => ({
      placing: i < placing,
      pts: [{ x: -150, y: -90 + i * 10 }, { x: -100, y: -90 + i * 10 }, { x: -100, y: 50 }, { x: 300, y: 50 }, { x: 300, y: 160 + i * 10 }, { x: 350, y: 160 + i * 10 }],
    }));

  it('the blocks past the channel move on, the container across it grows, and every wire gets a track', () => {
    const now = tracked({ boxes, containers: ['box'], wires: wires(4) }, true);
    assert.deepEqual(now.boxes.get('top'), boxes.top, 'the blocks before the channel stay');
    const moved = now.boxes.get('bottom')!.y - boxes.bottom.y;
    assert.ok(moved > 0, 'the blocks past it move on');
    assert.equal(now.boxes.get('far')!.y - boxes.far.y, moved, 'all of them, by as much');
    assert.equal(now.boxes.get('box')!.h - boxes.box.h, moved, 'the container across the cut grows by as much');
    assert.equal(now.grown!.h, moved);
    assert.deepEqual(tooClose(now.routes), []);
    assert.deepEqual(through(now.routes, now.boxes, () => new Set(['box'])), []);
  });

  it('a channel that holds its wires is left as it is', () => {
    const now = tracked({ boxes, containers: ['box'], wires: wires(2) }, true);
    assert.deepEqual(now.grown, { w: 0, h: 0 });
    assert.deepEqual([...now.boxes], Object.entries(boxes));
  });

  it('wires only a run found move no block', () => {
    const now = tracked({ boxes, containers: ['box'], wires: wires(4, 2) }, true);
    assert.deepEqual(now.grown, { w: 0, h: 0 });
    assert.deepEqual([...now.boxes], Object.entries(boxes));
  });

  it('more ends than a side of a block has room for: joined into one cable each way', () => {
    // eight wires from eight blocks into the left side of a block 30 px tall, each at a height of its own
    const from = Array.from({ length: 8 }, (_, i) => ({ x: 0, y: -200 + i * 60, w: 80, h: 30 }));
    const { routes } = tracked(
      {
        boxes: { t: { x: 400, y: 0, w: 80, h: 30 }, ...Object.fromEntries(from.map((b, i) => [`s${i}`, b])) },
        wires: from.map((b, i) => ({ src: `s${i}`, dst: 't', pts: [{ x: 80, y: b.y + 15 }, { x: 200 + i * 10, y: b.y + 15 }, { x: 200 + i * 10, y: 3 + i * 3 }, { x: 400, y: 3 + i * 3 }] })),
      },
      true,
    );
    assert.deepEqual(tooClose(routes), []);
    for (const pts of routes.values()) assert.deepEqual(pts[pts.length - 1], { x: 400, y: 15 }, 'in at the middle of the side');
  });
});

describe('wire tracks: every language, both placements', () => {
  for (const example of ['c/features', 'cpp/features', 'python/features'])
    for (const level of ['class', 'function'] as const)
      it(`${example}, ${level} level: no two wires side by side nearer than WIRE_GAP, none through a block`, async () => {
        const dir = path.join(ROOT, 'examples', example);
        const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
        const p = project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
        const own = (id: string) => {
          const e = p.edges.find((x) => x.id === id)!;
          const out = new Set<string>();
          for (const end of [e.src, e.dst]) for (let n: string | null = end; n; n = p.nodes.get(n)?.parent ?? null) out.add(n);
          return out;
        };
        for (const placement of ['whole', 'compact'] as const) {
          const l = runLayout(elk, p, { style: 'circuit', dir: 'RIGHT', measure, counts: () => '', placement });
          assert.deepEqual(tooClose(l.routes), [], `${placement} placement: wires too close`);
          assert.deepEqual(through(l.routes, l.boxes, own), [], `${placement} placement: wires through blocks`);
        }
      });
});
