/**
 * How a wire of the circuit is drawn: one pattern for every wire, whatever the level, the language and the size of the
 * view. ELK places the blocks; no wire is taken from it.
 *
 * A wire leaves its block on the side the signal flows to and comes into the other on the side it flows from (out of
 * the right, into the left; out of the bottom, into the top on a tall screen), and turns next to a block, never
 * somewhere between: the wires of one block share a trunk beside it, and each goes on along the row of the block it
 * calls (`shapes`). When blocks stand in the way: the turn next to the other block, then a row free of blocks past
 * them, then the shortest clear way there is (search.ts). A grid of the blocks answers "which blocks does this segment
 * cross", so a view of thousands of wires is routed in tens of milliseconds.
 */
import type { Box, Pt } from './model';

/** Room kept between a wire and a block it goes around. */
export const GAP = 8;
/** What a turn costs, in length: a wire with fewer turns is easier to follow. */
export const TURN_COST = 60;
/** A wire is in a block when it runs further inside than this: along its edge it is outside. */
const EDGE = 0.5;

/** The blocks a wire may pass into, by their place among the obstacles. */
export type Skip = readonly number[];

/** The blocks wires go around, known by their place in the list given, indexed by a uniform grid. */
export class Obstacles {
  /** The inside of each block (`EDGE` within its sides). */
  private readonly left: Float64Array;
  private readonly right: Float64Array;
  private readonly top: Float64Array;
  private readonly bottom: Float64Array;
  /** The blocks of each cell of the grid: `items` from `first[cell]` to before `first[cell + 1]`. */
  private readonly first: Int32Array;
  private readonly items: Int32Array;
  private readonly x0: number = 0;
  private readonly y0: number = 0;
  private readonly size: number = 1;
  private readonly cols: number = 0;
  private readonly rows: number = 0;
  /** Per block the last question that met it: a block in several cells counts once. */
  private readonly seen: Uint32Array;
  private question = 0;
  /** The blocks the last question met. */
  private readonly met: Int32Array;

  /** `boxes`: x, y, width and height of each block; one without a size is in no wire's way. */
  constructor(private readonly boxes: ArrayLike<number>) {
    const n = boxes.length / 4;
    this.left = new Float64Array(n);
    this.right = new Float64Array(n);
    this.top = new Float64Array(n);
    this.bottom = new Float64Array(n);
    this.seen = new Uint32Array(n);
    this.met = new Int32Array(n);
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    let count = 0;
    for (let i = 0; i < n; i++) {
      const x = boxes[4 * i];
      const y = boxes[4 * i + 1];
      const w = boxes[4 * i + 2];
      const h = boxes[4 * i + 3];
      if (!(w > 0 && h > 0)) continue;
      count++;
      this.left[i] = x + EDGE;
      this.right[i] = x + w - EDGE;
      this.top[i] = y + EDGE;
      this.bottom[i] = y + h - EDGE;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + w);
      y1 = Math.max(y1, y + h);
    }
    if (count) {
      // a few blocks per cell, and never more cells than about four per block
      this.x0 = x0;
      this.y0 = y0;
      this.size = Math.max(32, Math.sqrt(Math.max(1, (x1 - x0) * (y1 - y0)) / count));
      this.cols = Math.max(1, Math.ceil((x1 - x0) / this.size));
      this.rows = Math.max(1, Math.ceil((y1 - y0) / this.size));
    }
    // counted first, then put in their places
    this.first = new Int32Array(this.cols * this.rows + 1);
    const cells = (i: number, put: (cell: number) => void) => {
      const c0 = this.col(boxes[4 * i]);
      const c1 = this.col(boxes[4 * i] + boxes[4 * i + 2]);
      const r1 = this.rowOf(boxes[4 * i + 1] + boxes[4 * i + 3]);
      for (let r = this.rowOf(boxes[4 * i + 1]); r <= r1; r++) for (let c = c0; c <= c1; c++) put(r * this.cols + c);
    };
    const there = (i: number) => boxes[4 * i + 2] > 0 && boxes[4 * i + 3] > 0;
    for (let i = 0; i < n; i++) if (there(i)) cells(i, (cell) => this.first[cell + 1]++);
    for (let c = 0; c < this.cols * this.rows; c++) this.first[c + 1] += this.first[c];
    this.items = new Int32Array(this.first[this.cols * this.rows]);
    const next = this.first.slice();
    for (let i = 0; i < n; i++) if (there(i)) cells(i, (cell) => (this.items[next[cell]++] = i));
  }

  private col(x: number): number {
    const c = Math.floor((x - this.x0) / this.size);
    return c < 0 ? 0 : c >= this.cols ? this.cols - 1 : c;
  }

  private rowOf(y: number): number {
    const r = Math.floor((y - this.y0) / this.size);
    return r < 0 ? 0 : r >= this.rows ? this.rows - 1 : r;
  }

  /** A new question: the blocks of `skip` count as met already. */
  private ask(skip: Skip): number {
    if (++this.question === 0xffffffff) {
      this.seen.fill(0);
      this.question = 1;
    }
    for (const i of skip) this.seen[i] = this.question;
    return this.question;
  }

  /**
   * Puts the blocks the segment p–r passes through that question `q` has not met yet on the list (`met`), which holds
   * `n`; returns how many it holds then. It stops above `limit`.
   */
  private pass(p: Pt, r: Pt, q: number, n: number, limit: number): number {
    const x0 = Math.min(p.x, r.x);
    const x1 = Math.max(p.x, r.x);
    const y0 = Math.min(p.y, r.y);
    const y1 = Math.max(p.y, r.y);
    // outside the grid altogether: nothing there
    if (!this.cols || x1 < this.x0 || y1 < this.y0 || x0 > this.x0 + this.cols * this.size || y0 > this.y0 + this.rows * this.size) return n;
    const { left, right, top, bottom, seen, met, first, items, cols } = this;
    const slanted = x0 !== x1 && y0 !== y1;
    let c0 = this.col(x0);
    let c1 = this.col(x1);
    const r1 = this.rowOf(y1);
    for (let row = this.rowOf(y0); row <= r1; row++) {
      if (slanted) {
        // only the cells it runs through in this row
        const at = (y: number) => p.x + ((r.x - p.x) * (Math.max(y0, Math.min(y1, y)) - p.y)) / (r.y - p.y);
        const [a, b] = [at(this.y0 + row * this.size), at(this.y0 + (row + 1) * this.size)];
        c0 = this.col(Math.min(a, b));
        c1 = this.col(Math.max(a, b));
      }
      for (let k = first[row * cols + c0]; k < first[row * cols + c1 + 1]; k++) {
        const i = items[k];
        if (seen[i] === q || x1 <= left[i] || x0 >= right[i] || y1 <= top[i] || y0 >= bottom[i]) continue;
        if (slanted && !this.cuts(p, r, i)) continue;
        seen[i] = q;
        met[n++] = i;
        if (n > limit) return n;
      }
    }
    return n;
  }

  /** Whether a slanted segment passes through the inside of a block: a part of it is both between its sides and between its top and bottom. */
  private cuts(p: Pt, r: Pt, i: number): boolean {
    const dx = r.x - p.x;
    const dy = r.y - p.y;
    const a = (this.left[i] - p.x) / dx;
    const b = (this.right[i] - p.x) / dx;
    const c = (this.top[i] - p.y) / dy;
    const d = (this.bottom[i] - p.y) / dy;
    return Math.max(0, Math.min(a, b), Math.min(c, d)) < Math.min(1, Math.max(a, b), Math.max(c, d));
  }

  /** How many blocks the path passes through (their inside, not along an edge), apart from `skip`; counting stops above `limit`. */
  crossings(pts: readonly Pt[], skip: Skip, limit = Infinity): number {
    const q = this.ask(skip);
    let n = 0;
    for (let k = 1; k < pts.length && n <= limit; k++) n = this.pass(pts[k - 1], pts[k], q, n, limit);
    return n;
  }

  /** The blocks the segment p–r passes through, apart from `skip`. */
  hits(p: Pt, r: Pt, skip: Skip): Box[] {
    const n = this.pass(p, r, this.ask(skip), 0, Infinity);
    return Array.from(this.met.subarray(0, n), (i) => this.box(i));
  }

  /** The blocks that reach into the rectangle x0..x1 × y0..y1, apart from `skip`. */
  near(x0: number, y0: number, x1: number, y1: number, skip: Skip): Box[] {
    const out: Box[] = [];
    if (!this.cols) return out;
    const q = this.ask(skip);
    const c0 = this.col(x0);
    const c1 = this.col(x1);
    const r1 = this.rowOf(y1);
    for (let row = this.rowOf(y0); row <= r1; row++)
      for (let k = this.first[row * this.cols + c0]; k < this.first[row * this.cols + c1 + 1]; k++) {
        const i = this.items[k];
        if (this.seen[i] === q) continue;
        this.seen[i] = q;
        const b = this.box(i);
        if (b.x < x1 && b.x + b.w > x0 && b.y < y1 && b.y + b.h > y0) out.push(b);
      }
    return out;
  }

  /**
   * Whether no side of a block reaches into the rectangle, or to within a pixel of it: each block is beside it or all
   * around it, so what moves inside the rectangle passes the same blocks before and after.
   */
  clear(x0: number, y0: number, x1: number, y1: number): boolean {
    if (!this.cols) return true;
    const { left, right, top, bottom, first, items, cols } = this;
    const c0 = this.col(x0 - 1);
    const c1 = this.col(x1 + 1);
    const r1 = this.rowOf(y1 + 1);
    for (let row = this.rowOf(y0 - 1); row <= r1; row++)
      for (let k = first[row * cols + c0]; k < first[row * cols + c1 + 1]; k++) {
        const i = items[k];
        if (x1 < left[i] - 1 || x0 > right[i] + 1 || y1 < top[i] - 1 || y0 > bottom[i] + 1) continue;
        if (x0 > left[i] + 1 && x1 < right[i] - 1 && y0 > top[i] + 1 && y1 < bottom[i] - 1) continue;
        return false;
      }
    return true;
  }

  private box(i: number): Box {
    const b = this.boxes;
    return { x: b[4 * i], y: b[4 * i + 1], w: b[4 * i + 2], h: b[4 * i + 3] };
  }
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

/** Where a wire turns next to a block: GAP outside its side. */
export const stepOut = (e: WireEnd): Pt => ({ x: e.p.x + e.dx * GAP, y: e.p.y + e.dy * GAP });

/** Turns, then length: what a path costs among those passing as many blocks. */
function cost(pts: readonly Pt[]): number {
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return (pts.length - 2) * TURN_COST + len;
}

/** Points that repeat, or carry on in the same direction, dropped. */
export function tidy(pts: readonly Pt[]): Pt[] {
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
export function drawWire(from: WireEnd, to: WireEnd, obstacles: Obstacles, skip: Skip): Pt[] {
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
    if (tried(pts) && (!round || cost(pts) < cost(round))) round = pts;
  }
  return round ?? best!;
}

/**
 * A wire pulled taut (the network style, drawn as a curve through its points): the corners it can do without left out,
 * each stretch straight to the farthest corner it reaches without passing a block.
 */
export function taut(pts: readonly Pt[], obstacles: Obstacles, skip: Skip): Pt[] {
  const out = [pts[0]];
  for (let k = 0; k < pts.length - 1; ) {
    let next = pts.length - 1;
    while (next > k + 1 && obstacles.crossings([pts[k], pts[next]], skip, 0) > 0) next--;
    out.push(pts[next]);
    k = next;
  }
  return out;
}
