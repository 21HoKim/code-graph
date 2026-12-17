/**
 * Wires drawn without ELK's routing (the compact wiring of large views, a wire ELK left without a route): orthogonal
 * paths that go around the blocks between their two ends.
 *
 * A wire turns once halfway (`elbow` in layout.ts) when nothing stands in its way. When blocks do, other simple shapes
 * are tried, the cheapest first, and the first that passes no block is taken: the bend moved next to either end, the
 * other orientation, then a detour through the free row (or column) beside the ends. When every shape passes some
 * block, the one passing the fewest is kept. A grid of the blocks answers "which blocks does this segment cross", so a
 * view of thousands of wires is routed in tens of milliseconds.
 */
import type { Box, Pt } from './layout';

/** Room kept between a wire and a block it goes around. */
const GAP = 8;

/** The blocks wires go around (leaves of the picture), indexed by a uniform grid. */
export class Obstacles {
  private boxes: Box[] = [];
  private ids: string[] = [];
  private cells: number[][] = [];
  private x0 = 0;
  private y0 = 0;
  private size = 1;
  private cols = 0;
  private rows = 0;
  /** per box: the number of the last query that saw it (a box in several cells counts once) */
  private seen: Uint32Array;
  private query = 0;

  constructor(boxes: Iterable<[string, Box]>) {
    for (const [id, b] of boxes) {
      if (!(b.w > 0 && b.h > 0)) continue;
      this.ids.push(id);
      this.boxes.push(b);
    }
    this.seen = new Uint32Array(this.boxes.length);
    if (!this.boxes.length) return;
    let x1 = -Infinity;
    let y1 = -Infinity;
    this.x0 = Infinity;
    this.y0 = Infinity;
    for (const b of this.boxes) {
      this.x0 = Math.min(this.x0, b.x);
      this.y0 = Math.min(this.y0, b.y);
      x1 = Math.max(x1, b.x + b.w);
      y1 = Math.max(y1, b.y + b.h);
    }
    // a few blocks per cell, and never more cells than about four per block
    const area = Math.max(1, (x1 - this.x0) * (y1 - this.y0));
    this.size = Math.max(32, Math.sqrt(area / this.boxes.length));
    this.cols = Math.max(1, Math.ceil((x1 - this.x0) / this.size));
    this.rows = Math.max(1, Math.ceil((y1 - this.y0) / this.size));
    this.cells = Array.from({ length: this.cols * this.rows }, () => []);
    this.boxes.forEach((b, i) => {
      const [c0, c1] = this.span(b.x, b.x + b.w, this.x0, this.cols);
      const [r0, r1] = this.span(b.y, b.y + b.h, this.y0, this.rows);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) this.cells[r * this.cols + c].push(i);
    });
  }

  /** The cells from `a` to `b` along one axis, clamped to the grid. */
  private span(a: number, b: number, origin: number, n: number): [number, number] {
    const lo = Math.floor((Math.min(a, b) - origin) / this.size);
    const hi = Math.floor((Math.max(a, b) - origin) / this.size);
    return [Math.max(0, Math.min(n - 1, lo)), Math.max(0, Math.min(n - 1, hi))];
  }

  /**
   * How many blocks the path passes through (their inside, not along an edge), apart from those named in `skip`;
   * counting stops above `limit`.
   */
  crossings(pts: readonly Pt[], skip: ReadonlySet<string>, limit = Infinity): number {
    if (!this.boxes.length) return 0;
    const q = ++this.query;
    if (q === 0xffffffff) {
      this.seen.fill(0);
      this.query = 1;
    }
    let n = 0;
    for (let k = 1; k < pts.length; k++) {
      const p = pts[k - 1];
      const r = pts[k];
      const [c0, c1] = this.span(p.x, r.x, this.x0, this.cols);
      const [r0, r1] = this.span(p.y, r.y, this.y0, this.rows);
      // outside the grid altogether: nothing there
      if (Math.max(p.x, r.x) < this.x0 || Math.max(p.y, r.y) < this.y0) continue;
      if (Math.min(p.x, r.x) > this.x0 + this.cols * this.size || Math.min(p.y, r.y) > this.y0 + this.rows * this.size) continue;
      for (let row = r0; row <= r1; row++)
        for (let col = c0; col <= c1; col++)
          for (const i of this.cells[row * this.cols + col]) {
            if (this.seen[i] === this.query) continue;
            if (!through(p, r, this.boxes[i])) continue;
            this.seen[i] = this.query;
            if (skip.has(this.ids[i])) continue;
            if (++n > limit) return n;
          }
    }
    return n;
  }

  /** The blocks the segment p–r passes through, apart from those named in `skip`. */
  hits(p: Pt, r: Pt, skip: ReadonlySet<string>): Box[] {
    const out: Box[] = [];
    if (!this.boxes.length) return out;
    const q = ++this.query;
    if (q === 0xffffffff) {
      this.seen.fill(0);
      this.query = 1;
    }
    const [c0, c1] = this.span(p.x, r.x, this.x0, this.cols);
    const [r0, r1] = this.span(p.y, r.y, this.y0, this.rows);
    for (let row = r0; row <= r1; row++)
      for (let col = c0; col <= c1; col++)
        for (const i of this.cells[row * this.cols + col]) {
          if (this.seen[i] === this.query) continue;
          this.seen[i] = this.query;
          if (through(p, r, this.boxes[i]) && !skip.has(this.ids[i])) out.push(this.boxes[i]);
        }
    return out;
  }
}

/** Whether the axis-parallel segment p–r passes through the inside of `b` (touching its edges is not). */
function through(p: Pt, r: Pt, b: Box): boolean {
  const e = 0.5;
  const lx = b.x + e;
  const hx = b.x + b.w - e;
  const ly = b.y + e;
  const hy = b.y + b.h - e;
  if (p.y === r.y) return p.y > ly && p.y < hy && Math.max(p.x, r.x) > lx && Math.min(p.x, r.x) < hx;
  if (p.x === r.x) return p.x > lx && p.x < hx && Math.max(p.y, r.y) > ly && Math.min(p.y, r.y) < hy;
  // not axis-parallel (not made here): its bounding box
  return Math.max(p.x, r.x) > lx && Math.min(p.x, r.x) < hx && Math.max(p.y, r.y) > ly && Math.min(p.y, r.y) < hy;
}

/** The coordinates with x and y swapped: one routine routes both orientations. */
const flipBox = (b: Box): Box => ({ x: b.y, y: b.x, w: b.h, h: b.w });
const flipPts = (pts: Pt[]): Pt[] => pts.map((p) => ({ x: p.y, y: p.x }));

/** The blocks a segment passes through, in the coordinates the paths are made in. */
type Hits = (p: Pt, r: Pt) => Box[];

/** How many times a detour moves its row past the blocks in its way before giving up. */
const PUSHES = 6;

/** Where a wire leaves `a` through its left or right side and enters `b` through the side facing it. */
function ends(a: Box, b: Box): { s: Pt; e: Pt; dir: 1 | -1 } {
  const fwd = b.x + b.w / 2 >= a.x + a.w / 2;
  return { s: { x: fwd ? a.x + a.w : a.x, y: a.y + a.h / 2 }, e: { x: fwd ? b.x : b.x + b.w, y: b.y + b.h / 2 }, dir: fwd ? 1 : -1 };
}

/** Simple paths sideways: straight across when the ends are level, one turn halfway, the turn next to either end. */
function simple(a: Box, b: Box): Pt[][] {
  const { s, e, dir } = ends(a, b);
  const out: Pt[][] = [];
  const room = (e.x - s.x) * dir;
  if (Math.abs(s.y - e.y) < 1 && room > 0) out.push([s, { x: e.x, y: s.y }]);
  const z = (mx: number): Pt[] => [s, { x: mx, y: s.y }, { x: mx, y: e.y }, e];
  out.push(z((s.x + e.x) / 2));
  if (room > 4 * GAP) out.push(z(s.x + dir * GAP), z(e.x - dir * GAP));
  return out;
}

/**
 * Detours sideways: out of the side, along a free row below or above both ends, into the other's side; the row moved
 * on past the blocks in its way, a few times at most.
 */
function around(a: Box, b: Box, hits: Hits): Pt[][] {
  const { s, e, dir } = ends(a, b);
  const x1 = s.x + dir * GAP;
  const x2 = e.x - dir * GAP;
  const out: Pt[][] = [];
  for (const down of [true, false]) {
    let ym = down ? Math.max(a.y + a.h, b.y + b.h) + GAP : Math.min(a.y, b.y) - GAP;
    for (let k = 0; k < PUSHES; k++) {
      const hit = hits({ x: x1, y: ym }, { x: x2, y: ym });
      if (!hit.length) {
        out.push([s, { x: x1, y: s.y }, { x: x1, y: ym }, { x: x2, y: ym }, { x: x2, y: e.y }, e]);
        break;
      }
      ym = down ? Math.max(...hit.map((h) => h.y + h.h)) + GAP : Math.min(...hit.map((h) => h.y)) - GAP;
    }
  }
  return out;
}

/** Turns, then length: what a path costs among those passing as many blocks. */
function cost(pts: readonly Pt[]): number {
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return (pts.length - 2) * 60 + len;
}

/** Points that repeat, or carry on in the same direction, dropped. */
function tidy(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    const prev = out[out.length - 2];
    if (prev && last && ((prev.x === last.x && last.x === p.x) || (prev.y === last.y && last.y === p.y))) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

/**
 * The wire from `a` to `b`: `first` (the plain elbow) when it passes no block, else the first path that passes none
 * (simple shapes of both orientations, the elbow's first, then detours), else the one passing the fewest. `skip`: the
 * blocks the wire ends at.
 */
export function routeAround(a: Box, b: Box, first: Pt[], obstacles: Obstacles, skip: ReadonlySet<string>): Pt[] {
  let fewest = obstacles.crossings(first, skip);
  if (fewest === 0) return first;
  let best = first;
  let bestCost = cost(first);
  /** The first of `paths` passing no block, or undefined (keeping the best so far). */
  const pick = (paths: Pt[][]): Pt[] | undefined => {
    for (const raw of paths) {
      const c = tidy(raw);
      const n = obstacles.crossings(c, skip, fewest);
      if (n === 0) return c;
      if (n > fewest) continue;
      const k = cost(c);
      if (n < fewest || k < bestCost) {
        best = c;
        fewest = n;
        bestCost = k;
      }
    }
    return undefined;
  };
  // the same shapes turned a quarter: wires leaving through the top or bottom
  const fa = flipBox(a);
  const fb = flipBox(b);
  const flippedHits: Hits = (p, r) => obstacles.hits({ x: p.y, y: p.x }, { x: r.y, y: r.x }, skip).map(flipBox);
  const sideFirst = first.length < 2 || first[0].y === first[1].y;
  const across = { simple: () => simple(a, b), around: () => around(a, b, (p, r) => obstacles.hits(p, r, skip)) };
  const upDown = { simple: () => simple(fa, fb).map(flipPts), around: () => around(fa, fb, flippedHits).map(flipPts) };
  const [one, two] = sideFirst ? [across, upDown] : [upDown, across];
  return pick(one.simple()) ?? pick(two.simple()) ?? pick(one.around()) ?? pick(two.around()) ?? best;
}
