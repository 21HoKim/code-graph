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

  /** The blocks that reach into the rectangle x0..x1 × y0..y1. */
  within(x0: number, y0: number, x1: number, y1: number): Box[] {
    const out: Box[] = [];
    if (!this.boxes.length) return out;
    const q = ++this.query;
    if (q === 0xffffffff) {
      this.seen.fill(0);
      this.query = 1;
    }
    const [c0, c1] = this.span(x0, x1, this.x0, this.cols);
    const [r0, r1] = this.span(y0, y1, this.y0, this.rows);
    for (let row = r0; row <= r1; row++)
      for (let col = c0; col <= c1; col++)
        for (const i of this.cells[row * this.cols + col]) {
          if (this.seen[i] === this.query) continue;
          this.seen[i] = this.query;
          const b = this.boxes[i];
          if (b.x < x1 && b.x + b.w > x0 && b.y < y1 && b.y + b.h > y0) out.push(b);
        }
    return out;
  }

  /** The blocks that reach into the rectangle x0..x1 × y0..y1, apart from those named in `skip`. */
  near(x0: number, y0: number, x1: number, y1: number, skip: ReadonlySet<string>): Box[] {
    const out: Box[] = [];
    if (!this.boxes.length) return out;
    const q = ++this.query;
    if (q === 0xffffffff) {
      this.seen.fill(0);
      this.query = 1;
    }
    const [c0, c1] = this.span(x0, x1, this.x0, this.cols);
    const [r0, r1] = this.span(y0, y1, this.y0, this.rows);
    for (let row = r0; row <= r1; row++)
      for (let col = c0; col <= c1; col++)
        for (const i of this.cells[row * this.cols + col]) {
          if (this.seen[i] === this.query) continue;
          this.seen[i] = this.query;
          const b = this.boxes[i];
          if (b.x < x1 && b.x + b.w > x0 && b.y < y1 && b.y + b.h > y0 && !skip.has(this.ids[i])) out.push(b);
        }
    return out;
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
  const shapes = pick(one.simple()) ?? pick(two.simple());
  if (shapes) return shapes;
  // a detour: the shortest of those passing no block (below or above, either way out), not the first found — the
  // first may go round a whole column of blocks when the way past their other end is short
  let detour: Pt[] | undefined;
  for (const raw of [...one.around(), ...two.around()]) {
    const c = tidy(raw);
    if (detour && cost(c) >= cost(detour)) continue;
    if (obstacles.crossings(c, skip, 0) === 0) detour = c;
    else if (!detour) pick([c]);
  }
  return detour ?? best;
}

/** What a turn costs in a searched path, in length: a wire with fewer turns is easier to follow. */
const TURN_COST = 60;
/** Room around the two ends searched first; the whole picture next. */
const SEARCH_MARGIN = 300;
/** What visiting a grid point costs, counted in points laid out. */
const VISIT_STEPS = 10;
/** Lines of the search grid at most (per axis): past it the search is not tried (a huge picture). */
const SEARCH_LINES = 600;

/** Where a wire meets a block: the point on its side, and which way the side faces (1 right, -1 left). */
export interface WireEnd {
  p: Pt;
  side: 1 | -1;
}

/**
 * What searches cost, as steps: grid points laid out and points visited. The same for the same picture on any
 * machine, so a limit on it (layout.ts `clearWires`) never makes the picture depend on how fast the machine is.
 */
export interface SearchWork {
  steps: number;
}

/**
 * The shortest wire from `a` to `b` with the fewest turns that passes no block, found on a grid of the lines along the
 * blocks' sides (a GAP away from them): out of the side of `a` facing `b`, into the side of `b` facing `a` — or at the
 * given ends (`from`, `to`: the rows of a block with pins). Searched near the two ends first, then over the whole
 * picture; undefined when no such wire exists. Slower than `routeAround` (whose simple shapes come first), so it is
 * kept for the wires those shapes cannot draw without crossing a block. `work` adds up what the searches cost.
 */
export function searchAround(
  a: Box,
  b: Box,
  obstacles: Obstacles,
  skip: ReadonlySet<string>,
  extent: Box,
  from?: WireEnd,
  to?: WireEnd,
  work?: SearchWork,
): Pt[] | undefined {
  const { s: s0, e: e0, dir } = ends(a, b);
  const s = from?.p ?? s0;
  const e = to?.p ?? e0;
  const s1 = { x: s.x + (from?.side ?? dir) * GAP, y: s.y };
  const e1 = { x: e.x + (to?.side ?? -dir) * GAP, y: e.y };
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  const near: Box = { x: x0 - SEARCH_MARGIN, y: y0 - SEARCH_MARGIN, w: x1 - x0 + 2 * SEARCH_MARGIN, h: y1 - y0 + 2 * SEARCH_MARGIN };
  const all: Box = { x: extent.x - 4 * GAP, y: extent.y - 4 * GAP, w: extent.w + 8 * GAP, h: extent.h + 8 * GAP };
  for (const area of [near, all]) {
    const path = search(s1, e1, area, obstacles, skip, work);
    if (path) return tidy([s, ...path, e]);
  }
  return undefined;
}

/**
 * The blocks not inside another of them: what is inside a block the wire goes around is out of its way already, and
 * would only add lines to the search grid (the blocks of a closed-off container, its title bar).
 */
function outermost(blocks: Box[]): Box[] {
  const big = [...blocks].sort((a, b) => b.w * b.h - a.w * a.h);
  const out: Box[] = [];
  for (const b of big) if (!out.some((o) => b.x >= o.x && b.y >= o.y && b.x + b.w <= o.x + o.w && b.y + b.h <= o.y + o.h)) out.push(b);
  return out;
}

/** The first index of the sorted `list` whose value is past `v` (or at it, when `orAt`). */
function firstPast(list: readonly number[], v: number, orAt = false): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] > v || (orAt && list[mid] === v)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function search(from: Pt, to: Pt, area: Box, obstacles: Obstacles, skip: ReadonlySet<string>, work?: SearchWork): Pt[] | undefined {
  const blocks = outermost(obstacles.near(area.x, area.y, area.x + area.w, area.y + area.h, skip));
  const xs = new Set([from.x, to.x, area.x, area.x + area.w]);
  const ys = new Set([from.y, to.y, area.y, area.y + area.h]);
  for (const b of blocks) {
    xs.add(b.x - GAP);
    xs.add(b.x + b.w + GAP);
    ys.add(b.y - GAP);
    ys.add(b.y + b.h + GAP);
  }
  const X = [...xs].filter((x) => x >= area.x && x <= area.x + area.w).sort((p, q) => p - q);
  const Y = [...ys].filter((y) => y >= area.y && y <= area.y + area.h).sort((p, q) => p - q);
  if (X.length > SEARCH_LINES || Y.length > SEARCH_LINES) return undefined;
  const nx = X.length;
  const ny = Y.length;
  const start = Y.indexOf(from.y) * nx + X.indexOf(from.x);
  const goal = Y.indexOf(to.y) * nx + X.indexOf(to.x);
  if (start < 0 || goal < 0) return undefined;
  // the steps that pass through a block (its inside, as `through` says): across, from (i, j) to (i + 1, j); up or
  // down, from (i, j) to (i, j + 1)
  const acrossShut = new Uint8Array(nx * ny);
  const downShut = new Uint8Array(nx * ny);
  const e = 0.5;
  for (const b of blocks) {
    const lx = b.x + e;
    const hx = b.x + b.w - e;
    const ly = b.y + e;
    const hy = b.y + b.h - e;
    // rows strictly inside the block, and the steps across them that reach into it
    const r0 = firstPast(Y, ly);
    const r1 = firstPast(Y, hy, true) - 1;
    const a0 = Math.max(0, firstPast(X, lx) - 1);
    const a1 = Math.min(nx - 2, firstPast(X, hx, true) - 1);
    for (let j = r0; j <= r1; j++) for (let i = a0; i <= a1; i++) acrossShut[j * nx + i] = 1;
    // columns strictly inside it, and the steps up or down them that reach into it
    const c0 = firstPast(X, lx);
    const c1 = firstPast(X, hx, true) - 1;
    const d0 = Math.max(0, firstPast(Y, ly) - 1);
    const d1 = Math.min(ny - 2, firstPast(Y, hy, true) - 1);
    for (let j = d0; j <= d1; j++) for (let i = c0; i <= c1; i++) downShut[j * nx + i] = 1;
  }
  // a state is a grid point and the way the wire runs through it (0 across, 1 up / down)
  const n = nx * ny;
  const cost = new Float64Array(2 * n).fill(Infinity);
  const prev = new Int32Array(2 * n).fill(-1);
  const heap = new Heap();
  const h = (i: number) => Math.abs(X[i % nx] - to.x) + Math.abs(Y[Math.floor(i / nx)] - to.y);
  // the wire leaves its block sideways
  cost[2 * start] = 0;
  heap.push(2 * start, h(start));
  let end = -1;
  const step = (st: number, c: number, way: number, j: number, w: number, len: number) => {
    const next = 2 * j + w;
    const nc = c + len + (w !== way ? TURN_COST : 0);
    if (nc >= cost[next]) return;
    cost[next] = nc;
    prev[next] = st;
    heap.push(next, nc + h(j));
  };
  if (work) work.steps += n;
  while (heap.size) {
    if (work) work.steps += VISIT_STEPS;
    const st = heap.pop();
    const i = st >> 1;
    const way = st & 1;
    if (i === goal && way === 0) {
      end = st;
      break;
    }
    const c = cost[st];
    const ix = i % nx;
    const iy = (i - ix) / nx;
    if (ix > 0 && !acrossShut[i - 1]) step(st, c, way, i - 1, 0, X[ix] - X[ix - 1]);
    if (ix < nx - 1 && !acrossShut[i]) step(st, c, way, i + 1, 0, X[ix + 1] - X[ix]);
    if (iy > 0 && !downShut[i - nx]) step(st, c, way, i - nx, 1, Y[iy] - Y[iy - 1]);
    if (iy < ny - 1 && !downShut[i]) step(st, c, way, i + nx, 1, Y[iy + 1] - Y[iy]);
  }
  if (end < 0) return undefined;
  const out: Pt[] = [];
  for (let st = end; st >= 0; st = prev[st]) {
    const i = st >> 1;
    out.push({ x: X[i % nx], y: Y[Math.floor(i / nx)] });
  }
  return out.reverse();
}

/** A binary heap of numbers by priority, lowest first. */
class Heap {
  private items: number[] = [];
  private prio: number[] = [];
  get size(): number {
    return this.items.length;
  }
  push(item: number, p: number): void {
    const it = this.items;
    const pr = this.prio;
    let k = it.length;
    it.push(item);
    pr.push(p);
    while (k > 0) {
      const up = (k - 1) >> 1;
      if (pr[up] <= p) break;
      it[k] = it[up];
      pr[k] = pr[up];
      k = up;
    }
    it[k] = item;
    pr[k] = p;
  }
  pop(): number {
    const it = this.items;
    const pr = this.prio;
    const top = it[0];
    const lastI = it.pop()!;
    const lastP = pr.pop()!;
    if (it.length) {
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        if (l >= it.length) break;
        const r = l + 1;
        const c = r < it.length && pr[r] < pr[l] ? r : l;
        if (pr[c] >= lastP) break;
        it[k] = it[c];
        pr[k] = pr[c];
        k = c;
      }
      it[k] = lastI;
      pr[k] = lastP;
    }
    return top;
  }
}
