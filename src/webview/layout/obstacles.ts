/**
 * What stands in the way of a wire: which blocks a path passes through, and whether a straight wire can be moved aside.
 * A grid over the picture holds the blocks of each cell, so a question about a wire costs what is near it, however large
 * the picture is.
 */
import type { Pt } from './model';

/** A wire is in a block when it runs further inside than this: along its edge it is outside. */
export const EDGE = 0.25;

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
  constructor(boxes: ArrayLike<number>) {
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

  /**
   * Whether a straight wire (`across`, or down) from `lo` to `hi` can be moved from its place `from` to `to`: no side of
   * a block that runs its way is in between, or within a pixel of that, and of the blocks it may pass into (`skip`) none
   * is nearer to its new place than `room`.
   */
  slides(across: boolean, lo: number, hi: number, from: number, to: number, skip: Skip, room: number): boolean {
    if (!this.cols) return true;
    const { first, items, cols, seen } = this;
    const [low, high] = [Math.min(from, to) - room, Math.max(from, to) + room];
    const [x0, y0, x1, y1] = across ? [lo, low, hi, high] : [low, lo, high, hi];
    const [start, end, near, far] = across ? [this.left, this.right, this.top, this.bottom] : [this.top, this.bottom, this.left, this.right];
    const q = this.ask(skip);
    const c0 = this.col(x0);
    const c1 = this.col(x1);
    const r1 = this.rowOf(y1);
    for (let row = this.rowOf(y0); row <= r1; row++)
      for (let k = first[row * cols + c0]; k < first[row * cols + c1 + 1]; k++) {
        const i = items[k];
        if (hi <= start[i] || lo >= end[i]) continue;
        const [a, b] = seen[i] === q ? [to - room, to + room] : [Math.min(from, to) - 1, Math.max(from, to) + 1];
        if (b >= near[i] && a <= far[i] && (a <= near[i] || b >= far[i])) return false;
      }
    return true;
  }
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
