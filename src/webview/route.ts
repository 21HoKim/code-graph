/**
 * How a wire of the circuit is drawn: one pattern for every wire, whatever the level, the language and the size of the
 * view. ELK places the blocks; no wire is taken from it.
 *
 * A wire leaves its block on the side the signal flows to and comes into the other on the side it flows from (out of
 * the right, into the left; out of the bottom, into the top on a tall screen), and turns next to a block, never
 * somewhere between: the wires of one block share a trunk beside it, and each goes on along the row of the block it
 * calls (`shapes`). When blocks stand in the way: the turn next to the other block, then a row free of blocks past
 * them, then the shortest clear way there is (`search`). A grid of the blocks answers "which blocks does this segment
 * cross", so a view of thousands of wires is routed in tens of milliseconds.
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

/** Whether the segment p–r passes through the inside of `b` (touching its edges is not). */
function through(p: Pt, r: Pt, b: Box): boolean {
  const e = 0.5;
  const lx = b.x + e;
  const hx = b.x + b.w - e;
  const ly = b.y + e;
  const hy = b.y + b.h - e;
  if (p.y === r.y) return p.y > ly && p.y < hy && Math.max(p.x, r.x) > lx && Math.min(p.x, r.x) < hx;
  if (p.x === r.x) return p.x > lx && p.x < hx && Math.max(p.y, r.y) > ly && Math.min(p.y, r.y) < hy;
  // slanted (`taut`): the part of it between the block's sides, then between its top and bottom, if any is left
  let t0 = 0;
  let t1 = 1;
  for (const [from, step, lo, hi] of [
    [p.x, r.x - p.x, lx, hx],
    [p.y, r.y - p.y, ly, hy],
  ]) {
    t0 = Math.max(t0, Math.min((lo - from) / step, (hi - from) / step));
    t1 = Math.min(t1, Math.max((lo - from) / step, (hi - from) / step));
  }
  return t0 < t1;
}

/** The coordinates with x and y swapped: one routine draws the shapes of both directions. */
const flip = (p: Pt): Pt => ({ x: p.y, y: p.x });

/** How many times a way round moves its row past the blocks in its way before giving up. */
const PUSHES = 6;

/** Where a wire meets a block: the point on its side, and which way it goes from there, one step out of the block. */
export interface WireEnd {
  p: Pt;
  dx: -1 | 0 | 1;
  dy: -1 | 0 | 1;
}

/**
 * The two ends of the wire from `a` to `b` in a picture flowing `dir`. A block with pins (`out`: the row of its call,
 * `into`: the row of its title, from its top) has them on its left and right whichever way the picture flows.
 */
export function wireEnds(a: Box, b: Box, dir: 'RIGHT' | 'DOWN', out?: number, into?: number): { from: WireEnd; to: WireEnd } {
  const right = dir === 'RIGHT';
  return {
    from:
      right || out !== undefined
        ? { p: { x: a.x + a.w, y: a.y + (out ?? a.h / 2) }, dx: 1, dy: 0 }
        : { p: { x: a.x + a.w / 2, y: a.y + a.h }, dx: 0, dy: 1 },
    to:
      right || into !== undefined
        ? { p: { x: b.x, y: b.y + (into ?? b.h / 2) }, dx: -1, dy: 0 }
        : { p: { x: b.x + b.w / 2, y: b.y }, dx: 0, dy: -1 },
  };
}

const stepOut = (e: WireEnd): Pt => ({ x: e.p.x + e.dx * GAP, y: e.p.y + e.dy * GAP });

/** Turns, then length: what a path costs among those passing as many blocks. */
function cost(pts: readonly Pt[]): number {
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return (pts.length - 2) * TURN_COST + len;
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
 * The shapes a wire may take, from `s` rightwards to `e`, the first choice first: straight when level; the turn next
 * to the block it leaves (its trunk), then next to the block it comes into. To a block that is not ahead: back along
 * the middle of the room between the two.
 */
function shapes(s: Pt, e: Pt): Pt[][] {
  const s1 = s.x + GAP;
  const e1 = e.x - GAP;
  if (e1 >= s1) {
    if (Math.abs(s.y - e.y) < 0.5) return [[s, { x: e.x, y: s.y }]];
    const turn = (x: number): Pt[] => [s, { x, y: s.y }, { x, y: e.y }, e];
    return [turn(s1), turn(e1)];
  }
  return [along(s, e, (s.y + e.y) / 2)];
}

/** Out of the one, along the row at `y`, into the other. */
function along(s: Pt, e: Pt, y: number): Pt[] {
  return [s, { x: s.x + GAP, y: s.y }, { x: s.x + GAP, y }, { x: e.x - GAP, y }, { x: e.x - GAP, y: e.y }, e];
}

/** Ways round: along a row free of blocks below or above both ends, moved on past the blocks in its way. */
function around(s: Pt, e: Pt, hits: (p: Pt, r: Pt) => Box[]): Pt[][] {
  const out: Pt[][] = [];
  for (const down of [true, false]) {
    let y = down ? Math.max(s.y, e.y) : Math.min(s.y, e.y);
    for (let k = 0; k < PUSHES; k++) {
      const hit = hits({ x: s.x + GAP, y }, { x: e.x - GAP, y });
      if (!hit.length) {
        out.push(along(s, e, y));
        break;
      }
      y = down ? Math.max(...hit.map((h) => h.y + h.h)) + GAP : Math.min(...hit.map((h) => h.y)) - GAP;
    }
  }
  return out;
}

/**
 * The wire between two ends in the one pattern (see the top of this file): the first shape that passes no block, else
 * the shortest way round, else the path passing the fewest blocks. `skip`: the blocks it may pass into.
 */
export function drawWire(from: WireEnd, to: WireEnd, obstacles: Obstacles, skip: ReadonlySet<string>): Pt[] {
  // one end sideways and the other not (a block with pins on a tall screen): one corner, where the two ways meet
  if ((from.dx === 0) !== (to.dx === 0)) {
    const s = stepOut(from);
    const e = stepOut(to);
    return tidy([from.p, s, from.dx ? { x: s.x, y: e.y } : { x: e.x, y: s.y }, e, to.p]);
  }
  const down = from.dx === 0;
  const s = down ? flip(from.p) : from.p;
  const e = down ? flip(to.p) : to.p;
  const real = (pts: Pt[]) => tidy(down ? pts.map(flip) : pts);
  let best: Pt[] | undefined;
  let fewest = Infinity;
  const tried = (pts: Pt[]) => {
    const n = obstacles.crossings(pts, skip, fewest);
    if (n < fewest) [best, fewest] = [pts, n];
    return n === 0;
  };
  for (const shape of shapes(s, e)) {
    const pts = real(shape);
    if (tried(pts)) return pts;
  }
  // the shortest of the ways round, not the first found: that one may go round a whole column of blocks
  let round: Pt[] | undefined;
  const hits = down
    ? (p: Pt, r: Pt) => obstacles.hits(flip(p), flip(r), skip).map((b): Box => ({ x: b.y, y: b.x, w: b.h, h: b.w }))
    : (p: Pt, r: Pt) => obstacles.hits(p, r, skip);
  for (const way of around(s, e, hits)) {
    const pts = real(way);
    if (tried(pts) || obstacles.crossings(pts, skip, 0) === 0) if (!round || cost(pts) < cost(round)) round = pts;
  }
  return round ?? best!;
}

/** What a turn costs in a searched path, in length: a wire with fewer turns is easier to follow. */
const TURN_COST = 60;
/**
 * A wire pulled taut (the network style, drawn as a curve through its points): the corners it can do without left out,
 * each stretch straight to the farthest corner it reaches without passing a block.
 */
export function taut(pts: readonly Pt[], obstacles: Obstacles, skip: ReadonlySet<string>): Pt[] {
  const out = [pts[0]];
  for (let k = 0; k < pts.length - 1; ) {
    let next = pts.length - 1;
    while (next > k + 1 && obstacles.crossings([pts[k], pts[next]], skip, 0) > 0) next--;
    out.push(pts[next]);
    k = next;
  }
  return out;
}

/** Room around the two ends searched first; the whole picture next. */
const SEARCH_MARGIN = 300;
/** What visiting a grid point costs, counted in points laid out. */
const VISIT_STEPS = 10;
/** Lines of the search grid at most (per axis): past it the search is not tried (a huge picture). */
const SEARCH_LINES = 600;

/**
 * What searches cost, as steps: grid points laid out and points visited. The same for the same picture on any
 * machine, so a limit on it (layout.ts `clearWires`) never makes the picture depend on how fast the machine is.
 */
export interface SearchWork {
  steps: number;
}

/**
 * The shortest wire between two ends with the fewest turns that passes no block, found on a grid of the lines along
 * the blocks' sides (a GAP away from them). Searched near the two ends first, then over the whole picture (`extent`);
 * undefined when no such wire exists. Slower than `drawWire`, whose shapes come first, so it is kept for the wires
 * those cannot draw without crossing a block or going far. `work` adds up what the searches cost.
 */
export function searchAround(from: WireEnd, to: WireEnd, obstacles: Obstacles, skip: ReadonlySet<string>, extent: Box, work?: SearchWork): Pt[] | undefined {
  const x0 = Math.min(from.p.x, to.p.x) - SEARCH_MARGIN;
  const y0 = Math.min(from.p.y, to.p.y) - SEARCH_MARGIN;
  const near: Box = { x: x0, y: y0, w: Math.max(from.p.x, to.p.x) + SEARCH_MARGIN - x0, h: Math.max(from.p.y, to.p.y) + SEARCH_MARGIN - y0 };
  const all: Box = { x: extent.x - 4 * GAP, y: extent.y - 4 * GAP, w: extent.w + 8 * GAP, h: extent.h + 8 * GAP };
  for (const area of [near, all]) {
    const path = search(from, to, area, obstacles, skip, work);
    if (path) return tidy([from.p, ...path, to.p]);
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

function search(fromEnd: WireEnd, toEnd: WireEnd, area: Box, obstacles: Obstacles, skip: ReadonlySet<string>, work?: SearchWork): Pt[] | undefined {
  const from = stepOut(fromEnd);
  const to = stepOut(toEnd);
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
  // no step back from where the wire turns to the block it leaves or comes into: it would run along the block's side
  for (const [end, at] of [
    [fromEnd, start],
    [toEnd, goal],
  ] as const) {
    if (end.dx) acrossShut[end.dx > 0 ? Math.max(0, at - 1) : at] = 1;
    else downShut[end.dy > 0 ? Math.max(0, at - nx) : at] = 1;
  }
  // a state is a grid point and the way the wire runs through it (0 across, 1 up / down)
  const n = nx * ny;
  const cost = new Float64Array(2 * n).fill(Infinity);
  const prev = new Int32Array(2 * n).fill(-1);
  const heap = new Heap();
  const h = (i: number) => Math.abs(X[i % nx] - to.x) + Math.abs(Y[Math.floor(i / nx)] - to.y);
  // the wire leaves its block, and comes into the other, square to the side
  const first = 2 * start + (fromEnd.dx ? 0 : 1);
  const lastWay = toEnd.dx ? 0 : 1;
  cost[first] = 0;
  heap.push(first, h(start));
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
    if (i === goal && way === lastWay) {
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
