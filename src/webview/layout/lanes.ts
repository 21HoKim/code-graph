/**
 * What runs along one direction of the circuit, in order across it: the straight stretches of the wires and the edges
 * of the blocks beside them, and which of them face each other. Neighbours are kept WIRE_GAP apart (separation
 * constraints found by a sweep, as in Dwyer, Marriott and Stuckey, "Fast Node Overlap Removal", 2005): `shortages`
 * finds where those cannot all hold (longest paths through them), `settle` places the stretches with them held, each
 * as near as it can be to where it was (the same paper's `satisfy`).
 *
 * Wires that leave one block together (the same first point) are one cable there, and so are wires that come into one
 * block together (the same last point): such stretches on the same line move as one.
 *
 * A large view has thousands of these, gone over again for each cut, so they are lists of numbers.
 */
import type { Pt } from './model';

/** Room between two wires that run side by side, and between a wire and a block it passes. */
export const WIRE_GAP = 6;
/** Straight stretches shorter than this beside each other are a crossing, not wires running side by side. */
export const SIDE_BY_SIDE = 1;
/** Weight of what does not move (block edges, the ends of a side): ordinary stretches weigh 1. */
const FIXED = 1e6;

/** What the wires run among. */
export interface Scene {
  /** x, y, width and height of every block of the picture, open containers included. `makeRoom` changes those it moves. */
  boxes: Float64Array;
  /** Per block whether it is an open container: a cut across one makes it grow. The others are leaves, which keep their size. */
  container: Uint8Array;
  /** The height of an open container's title bar, kept clear of the wires inside it. */
  title: number;
  /** Per block whether it is left out when choosing where to cut (those laid out apart, see sheet.ts `ASIDE`). */
  apart?: Uint8Array;
}

/** A wire from block `src` to block `dst` (-1: none that is known). */
export interface Wire {
  src: number;
  dst: number;
  /** Whether it places the blocks (`makeRoom` counts only these). */
  placing: boolean;
  /** Its first or last point is fixed where it is on its block (a pin's row). */
  fixedStart?: boolean;
  fixedEnd?: boolean;
}

/** One direction of stretches: horizontal ones lie at a `y` (their `pos`) and run along `x`. */
export interface Dir {
  pos: 'x' | 'y';
  along: 'x' | 'y';
  /** Where a block's place and size across the direction, and along it, are among its four numbers. */
  start: 0 | 1;
  size: 2 | 3;
  alongStart: 0 | 1;
  alongSize: 2 | 3;
  horizontal: boolean;
}
export const H: Dir = { pos: 'y', along: 'x', start: 1, size: 3, alongStart: 0, alongSize: 2, horizontal: true };
export const V: Dir = { pos: 'x', along: 'y', start: 0, size: 2, alongStart: 1, alongSize: 3, horizontal: false };

/** Where a bound comes from: an edge of a box, or the end of the side a wire's end slides along. */
export interface Origin {
  pos: number;
  box: number;
  kind: 'start' | 'end' | 'title' | 'side';
}
const EDGES = ['start', 'end', 'title'] as const;
const START = 0;
const END = 1;
const TITLE = 2;

/**
 * The items of one direction, by their place in the lists: the stretches that move (those of one cable as one item)
 * first, then the edges of the blocks, from `stretches` on.
 */
export interface Lanes {
  count: number;
  stretches: number;
  /** Where each is across the direction, and from where to where it runs along it. */
  pos: Float64Array;
  lo: Float64Array;
  hi: Float64Array;
  /** How far a stretch may move (the side its end slides along), and the block and place that bound comes from. */
  min: Float64Array;
  max: Float64Array;
  minBox: Int32Array;
  maxBox: Int32Array;
  minAt: Float64Array;
  maxAt: Float64Array;
  /** What a stretch item is made of, from `first[i]` to before `first[i + 1]`: the part of `wire` from point `at` to the next. */
  first: Int32Array;
  wire: Int32Array;
  at: Int32Array;
  /** The block of an edge, and which one it is (`EDGES`). */
  box: Int32Array;
  edge: Uint8Array;
  /** The items in order across the direction: what faces another always comes before or after it here. */
  order: Int32Array;
  /** What item `i` keeps WIRE_GAP from, before it: `before` from `facing[i]` to before `facing[i + 1]`. */
  facing: Int32Array;
  before: Int32Array;
}

/** A point to a tenth of a pixel, as one number (exact for pictures up to a million pixels each way). */
const key = (p: Pt) => Math.round(p.x * 10) * 1e7 + Math.round(p.y * 10);

/**
 * The range a wire's end may slide along the side of its block, when the stretch `d` leaves that side square: the side
 * less WIRE_GAP at each corner (or its middle, on a short side).
 */
export function sideRange(boxes: Float64Array, box: number, p: Pt, d: Dir): [number, number] | undefined {
  if (box < 0) return undefined;
  const start = boxes[4 * box + d.start];
  const size = boxes[4 * box + d.size];
  const side = boxes[4 * box + d.alongStart];
  const onSide = Math.abs(p[d.along] - side) < 0.5 || Math.abs(p[d.along] - (side + boxes[4 * box + d.alongSize])) < 0.5;
  if (!onSide || p[d.pos] < start - 0.5 || p[d.pos] > start + size + 0.5) return undefined;
  const m = Math.min(WIRE_GAP, size / 2);
  return [start + m, start + size - m];
}

/** Puts `order[from..to)` in order of `by`, what is equal staying as it is (a merge sort: no function called per pair). */
function sortBy(order: Int32Array, by: Float64Array, from = 0, to = order.length): void {
  const n = to - from;
  const RUN = 12;
  for (let a = from; a < to; a += RUN)
    for (let i = a + 1; i < Math.min(a + RUN, to); i++) {
      const v = order[i];
      const k = by[v];
      let j = i;
      while (j > a && by[order[j - 1]] > k) {
        order[j] = order[j - 1];
        j--;
      }
      order[j] = v;
    }
  if (n <= RUN) return;
  let src: Int32Array = order.subarray(from, to);
  let dst: Int32Array = new Int32Array(n);
  for (let w = RUN; w < n; w *= 2) {
    for (let a = 0; a < n; a += 2 * w) {
      const mid = Math.min(a + w, n);
      const end = Math.min(a + 2 * w, n);
      // two runs already in order one after the other
      if (mid === end || by[src[mid - 1]] <= by[src[mid]]) {
        dst.set(src.subarray(a, end), a);
        continue;
      }
      let i = a;
      let j = mid;
      for (let k = a; k < end; k++) dst[k] = j >= end || (i < mid && by[src[i]] <= by[src[j]]) ? src[i++] : src[j++];
    }
    [src, dst] = [dst, src];
  }
  if (src.buffer !== order.buffer) order.set(src, from);
}

/** The straight stretches of the wires along one direction, before those that move as one are put together. */
interface Raw {
  n: number;
  wire: Int32Array;
  at: Int32Array;
  pos: Float64Array;
  lo: Float64Array;
  hi: Float64Array;
  min: Float64Array;
  max: Float64Array;
  minBox: Int32Array;
  maxBox: Int32Array;
  /** The first and last point of its wire (`key`). */
  start: Float64Array;
  end: Float64Array;
}

function rawOf(d: Dir, scene: Scene, routes: readonly (Pt[] | undefined)[], wires: readonly Wire[], placingOnly: boolean): Raw {
  let most = 0;
  for (const pts of routes) most += pts?.length ?? 0;
  const ints = () => new Int32Array(most);
  const floats = () => new Float64Array(most);
  const raw: Raw = { n: 0, wire: ints(), at: ints(), pos: floats(), lo: floats(), hi: floats(), min: floats(), max: floats(), minBox: ints(), maxBox: ints(), start: floats(), end: floats() };
  for (let w = 0; w < wires.length; w++) {
    const wire = wires[w];
    const pts = routes[w];
    if (!pts || pts.length < 2 || (placingOnly && !wire.placing)) continue;
    const n = pts.length;
    const start = key(pts[0]);
    const end = key(pts[n - 1]);
    for (let k = 0; k < n - 1; k++) {
      const p = pts[k];
      const r = pts[k + 1];
      if (Math.abs(p[d.pos] - r[d.pos]) >= 0.01 || Math.abs(p[d.along] - r[d.along]) < 0.01) continue;
      const i = raw.n++;
      const pos = p[d.pos];
      raw.wire[i] = w;
      raw.at[i] = k;
      raw.pos[i] = pos;
      raw.lo[i] = Math.min(p[d.along], r[d.along]);
      raw.hi[i] = Math.max(p[d.along], r[d.along]);
      raw.min[i] = -Infinity;
      raw.max[i] = Infinity;
      raw.minBox[i] = -1;
      raw.maxBox[i] = -1;
      raw.start[i] = start;
      raw.end[i] = end;
      // an end of the wire: it slides along its block's side, or stays where it is
      const bound = (box: number, at: Pt, fixed: boolean | undefined) => {
        const [a, b] = (fixed ? undefined : sideRange(scene.boxes, box, at, d)) ?? [pos, pos];
        if (a > raw.min[i]) {
          raw.min[i] = a;
          raw.minBox[i] = box;
        }
        if (b < raw.max[i]) {
          raw.max[i] = b;
          raw.maxBox[i] = box;
        }
      };
      if (k === 0) bound(wire.src, pts[0], wire.fixedStart);
      if (k === n - 2) bound(wire.dst, pts[n - 1], wire.fixedEnd);
      // never further than it is from where it may be
      if (raw.min[i] > pos) raw.min[i] = pos;
      if (raw.max[i] < pos) raw.max[i] = pos;
    }
  }
  return raw;
}

/**
 * The stretches of one line that move as one: `groups[g]` lists them. Those of one cable do, leaving a block together
 * or coming into one together: two groups are joined only when every stretch of one shares an end with every stretch
 * of the other it runs beside.
 */
function cablesOf(raw: Raw, line: Int32Array): number[][] {
  const { lo, hi, start, end } = raw;
  const n = line.length;
  const groups = Array.from(line, (r) => [r]);
  const of = Int32Array.from({ length: n }, (_, i) => i);
  const beside = (x: number, y: number) => Math.min(hi[x], hi[y]) - Math.max(lo[x], lo[y]) > SIDE_BY_SIDE;
  const cable = (x: number, y: number) => start[x] === start[y] || end[x] === end[y];
  /** Whether all of a group leave together, or come in together: then all of two groups that do are one cable. */
  const together = groups.map(() => ({ start: true, end: true }));
  const joins = (a: number, b: number) => {
    const [x, y] = [groups[a][0], groups[b][0]];
    if (together[a].start && together[b].start && start[x] === start[y]) return true;
    if (together[a].end && together[b].end && end[x] === end[y]) return true;
    return groups[a].every((p) => groups[b].every((q) => !beside(p, q) || cable(p, q)));
  };
  /** Where in the line each of a group is. */
  const members = groups.map((_, i) => [i]);
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n && lo[line[j]] < hi[line[i]]; j++) {
      const a = of[i];
      const b = of[j];
      if (a === b || !beside(line[i], line[j]) || !cable(line[i], line[j]) || !joins(a, b)) continue;
      together[a].start &&= together[b].start && start[groups[a][0]] === start[groups[b][0]];
      together[a].end &&= together[b].end && end[groups[a][0]] === end[groups[b][0]];
      for (const k of members[b]) of[k] = a;
      members[a].push(...members[b]);
      groups[a].push(...groups[b]);
      members[b] = [];
      groups[b] = [];
    }
  return groups.filter((g) => g.length);
}

/**
 * The stretches along one direction (`placingOnly`: of the wires that place the blocks) and the block edges beside
 * them, in order, and which of them face each other.
 */
export function lanesOf(d: Dir, scene: Scene, routes: readonly (Pt[] | undefined)[], wires: readonly Wire[], placingOnly: boolean): Lanes {
  const raw = rawOf(d, scene, routes, wires, placingOnly);
  const { boxes, container } = scene;
  const blocks = container.length;
  const most = raw.n + 3 * blocks;
  const ints = () => new Int32Array(most);
  const floats = () => new Float64Array(most);
  const lanes: Lanes = {
    count: 0,
    stretches: 0,
    pos: floats(),
    lo: floats(),
    hi: floats(),
    min: floats(),
    max: floats(),
    minBox: ints(),
    maxBox: ints(),
    minAt: floats(),
    maxAt: floats(),
    first: new Int32Array(raw.n + 1),
    wire: new Int32Array(raw.n),
    at: new Int32Array(raw.n),
    box: ints(),
    edge: new Uint8Array(most),
    order: ints(),
    facing: new Int32Array(0),
    before: new Int32Array(0),
  };
  // the stretches, those on one line together (in the order the lines are met), along it
  const lineOf = new Int32Array(raw.n);
  const known = new Map<number, number>();
  for (let r = 0; r < raw.n; r++) {
    const at = Math.round(raw.pos[r] * 10);
    let line = known.get(at);
    if (line === undefined) known.set(at, (line = known.size));
    lineOf[r] = line;
  }
  const [from, listed] = listBy(lineOf, known.size);
  let parts = 0;
  /** The stretches of `group` as one item. */
  const together = (group: ArrayLike<number>) => {
    const i = lanes.count++;
    lanes.first[i] = parts;
    lanes.pos[i] = raw.pos[group[0]];
    let lo = Infinity;
    let hi = -Infinity;
    let min = -Infinity;
    let max = Infinity;
    for (let k = 0; k < group.length; k++) {
      const r = group[k];
      lanes.wire[parts] = raw.wire[r];
      lanes.at[parts++] = raw.at[r];
      lo = Math.min(lo, raw.lo[r]);
      hi = Math.max(hi, raw.hi[r]);
      if (raw.min[r] > min) {
        min = raw.min[r];
        lanes.minBox[i] = raw.minBox[r];
      }
      if (raw.max[r] < max) {
        max = raw.max[r];
        lanes.maxBox[i] = raw.maxBox[r];
      }
    }
    lanes.lo[i] = lo;
    lanes.hi[i] = hi;
    lanes.minAt[i] = min;
    lanes.maxAt[i] = max;
    // ends that cannot all slide the same way stay where they are
    lanes.min[i] = min > max ? lanes.pos[i] : min;
    lanes.max[i] = min > max ? lanes.pos[i] : max;
  };
  for (let line = 0; line < known.size; line++) {
    const on = listed.subarray(from[line], from[line + 1]);
    if (on.length === 1) {
      together(on);
      continue;
    }
    sortBy(listed, raw.lo, from[line], from[line + 1]);
    for (const group of cablesOf(raw, on)) together(group);
  }
  lanes.stretches = lanes.count;
  lanes.first[lanes.stretches] = parts;
  // the edges of every block across this direction, and the bottom of every open container's title bar
  for (let b = 0; b < blocks; b++) {
    const start = boxes[4 * b + d.start];
    const size = boxes[4 * b + d.size];
    const lo = boxes[4 * b + d.alongStart];
    const length = boxes[4 * b + d.alongSize];
    if (!(size > 0 && length > 0)) continue;
    const edge = (pos: number, which: number) => {
      const i = lanes.count++;
      lanes.pos[i] = pos;
      lanes.lo[i] = lo;
      lanes.hi[i] = lo + length;
      lanes.box[i] = b;
      lanes.edge[i] = which;
    };
    edge(start, START);
    edge(start + size, END);
    if (d.horizontal && container[b] && size > scene.title) edge(start + scene.title, TITLE);
  }
  putInOrder(lanes);
  face(lanes);
  return lanes;
}

/** The places in `of` that hold each value 0..n, one value after the other: those of `v` from `from[v]` to before `from[v + 1]`. */
function listBy(of: Int32Array, n: number): [from: Int32Array, listed: Int32Array] {
  const from = new Int32Array(n + 1);
  for (const v of of) from[v + 1]++;
  for (let v = 0; v < n; v++) from[v + 1] += from[v];
  const next = from.slice();
  const listed = new Int32Array(of.length);
  of.forEach((v, i) => (listed[next[v]++] = i));
  return [from, listed];
}

/**
 * The items in order across the direction. A wire is inside a block only when it is more than half a pixel past its
 * edge (as route.ts says), so a block's near edge counts half a pixel further on and its far edge (or the bottom of its
 * title bar) half a pixel sooner: a wire on an edge is outside the block. On the same place, a far edge comes first,
 * then the wires, then a near edge.
 */
function putInOrder(lanes: Lanes): void {
  const { count, stretches, pos, edge } = lanes;
  const at = new Float64Array(count);
  const order = lanes.order.subarray(0, count);
  let k = 0;
  const put = (i: number, place: number) => {
    at[i] = place;
    order[k++] = i;
  };
  for (let i = stretches; i < count; i++) if (edge[i] !== START) put(i, pos[i] - 0.5);
  for (let i = 0; i < stretches; i++) put(i, pos[i]);
  for (let i = stretches; i < count; i++) if (edge[i] === START) put(i, pos[i] + 0.5);
  sortBy(order, at);
  lanes.order = order;
}

/** A set of whole numbers from 0 to before `n`, as bits: the next one before or after a number is found in a few steps. */
class Ranks {
  private readonly bits: Uint32Array;
  /** Which words of `bits` have any. */
  private readonly words: Uint32Array;

  constructor(n: number) {
    this.bits = new Uint32Array((n >> 5) + 1);
    this.words = new Uint32Array((n >> 10) + 1);
  }

  add(r: number): void {
    this.bits[r >> 5] |= 1 << (r & 31);
    this.words[r >> 10] |= 1 << ((r >> 5) & 31);
  }

  remove(r: number): void {
    this.bits[r >> 5] &= ~(1 << (r & 31));
    if (!this.bits[r >> 5]) this.words[r >> 10] &= ~(1 << ((r >> 5) & 31));
  }

  /** The greatest below `r`; -1: none. */
  before(r: number): number {
    let w = r >> 5;
    let found = this.bits[w] & ((1 << (r & 31)) - 1);
    if (!found) {
      let v = w >> 5;
      let word = this.words[v] & ((1 << (w & 31)) - 1);
      while (!word && v > 0) word = this.words[--v];
      if (!word) return -1;
      w = 32 * v + 31 - Math.clz32(word);
      found = this.bits[w];
    }
    return 32 * w + 31 - Math.clz32(found);
  }

  /** The least above `r`; -1: none. */
  after(r: number): number {
    let w = r >> 5;
    let found = this.bits[w] & ~((2 << (r & 31)) - 1);
    if (!found) {
      let v = w >> 5;
      let word = this.words[v] & ~((2 << (w & 31)) - 1);
      while (!word && v < this.words.length - 1) word = this.words[++v];
      if (!word) return -1;
      w = 32 * v + 31 - Math.clz32(word & -word);
      found = this.bits[w];
    }
    return 32 * w + 31 - Math.clz32(found & -found);
  }
}

/**
 * Which items face each other: a sweep along the direction keeps the items it is passing in order across it; an item
 * put in faces its two neighbours, and an item taken out leaves its two neighbours facing. Any two items side by side
 * are then joined by a chain of such pairs. Two block edges need none (neither moves).
 */
function face(lanes: Lanes): void {
  const { count, stretches, lo, hi, order } = lanes;
  const rank = new Int32Array(count);
  order.forEach((i, r) => (rank[i] = r));
  // where each begins and ends beside the others
  const from = new Float64Array(count);
  const to = new Float64Array(count);
  const long = Int32Array.from({ length: count }, (_, i) => i).filter((i) => hi[i] - lo[i] > 2 * SIDE_BY_SIDE);
  for (const i of long) {
    from[i] = lo[i] + SIDE_BY_SIDE;
    to[i] = hi[i] - SIDE_BY_SIDE;
  }
  const opening = long.slice();
  const closing = long;
  sortBy(opening, from);
  sortBy(closing, to);
  const n = long.length;
  /** Pairs found: `left` comes before `right` in order. */
  const left = new Int32Array(3 * n);
  const right = new Int32Array(3 * n);
  let pairs = 0;
  /** Per item, what it was last found to face before it: most pairs met again are met again at once. */
  const last = new Int32Array(count).fill(-1);
  const pair = (a: number, b: number) => {
    if ((a >= stretches && b >= stretches) || last[b] === a) return;
    last[b] = a;
    left[pairs] = a;
    right[pairs++] = b;
  };
  /** The items beside the sweep, by their rank. */
  const beside = new Ranks(count);
  for (let o = 0, c = 0; c < n; ) {
    // what ends where something else begins does not run beside it
    if (o < n && from[opening[o]] < to[closing[c]]) {
      const i = opening[o++];
      const a = beside.before(rank[i]);
      const b = beside.after(rank[i]);
      beside.add(rank[i]);
      if (a >= 0) pair(order[a], i);
      if (b >= 0) pair(i, order[b]);
    } else {
      const r = rank[closing[c++]];
      beside.remove(r);
      const a = beside.before(r);
      const b = beside.after(r);
      if (a >= 0 && b >= 0) pair(order[a], order[b]);
    }
  }
  const [facing, listed] = listBy(right.subarray(0, pairs), count);
  lanes.facing = facing;
  lanes.before = listed.map((p) => left[p]);
}

/** Where a channel is short of room: `amount` more is needed between `from` and `to`. */
export interface Shortage {
  from: Origin;
  to: Origin;
  amount: number;
}

/**
 * The lowest place every item can take with every gap held, from the lowest across the direction up (longest paths):
 * where that is past an item that cannot move there, the channel between is short of room.
 */
export function shortages(lanes: Lanes): Shortage[] {
  const { count, stretches, pos, min, max, order, facing, before } = lanes;
  const low = new Float64Array(count);
  /** What holds an item where it is: an edge (its item), the low end (`count` + its item) of a stretch's side, or nothing (-1). */
  const by = new Int32Array(count);
  const originOf = (o: number): Origin =>
    o >= count ? { pos: lanes.minAt[o - count], box: lanes.minBox[o - count], kind: 'side' } : { pos: pos[o], box: lanes.box[o], kind: EDGES[lanes.edge[o]] };
  const out: Shortage[] = [];
  for (const i of order) {
    let need = -Infinity;
    let from = -1;
    for (let k = facing[i]; k < facing[i + 1]; k++) {
      const v = low[before[k]] + WIRE_GAP;
      if (v > need) {
        need = v;
        from = by[before[k]];
      }
    }
    if (i >= stretches) {
      if (from >= 0 && need > pos[i] + 0.5) out.push({ from: originOf(from), to: originOf(i), amount: need - pos[i] });
      low[i] = pos[i];
      by[i] = i;
      continue;
    }
    if (min[i] > need) {
      need = min[i];
      from = count + i;
    }
    if (from >= 0 && max[i] < Infinity && need > max[i] + 0.5) {
      out.push({ from: originOf(from), to: { pos: lanes.maxAt[i], box: lanes.maxBox[i], kind: 'side' }, amount: need - max[i] });
      need = max[i];
    }
    low[i] = need;
    by[i] = from;
  }
  return out;
}

/**
 * Places the items with every gap held, each as near as it can be to where it is (weighted least squares; the fixed
 * ones barely move): items pushed together form clusters that move as one, at the weighted mean of where their members
 * would be. Dwyer, Marriott and Stuckey's `satisfy`. Returns the place of every item.
 */
export function settle(lanes: Lanes): Float64Array {
  const { count, stretches, pos, min, max, order, facing, before } = lanes;
  // the bounds of a stretch are items of their own that do not move, right before (`count` + i) and after (2 * `count` + i) it
  const n = 3 * count;
  const want = new Float64Array(n);
  const weight = new Float64Array(n).fill(FIXED);
  for (let i = 0; i < count; i++) {
    want[i] = pos[i];
    want[count + i] = min[i];
    want[2 * count + i] = max[i];
    if (i < stretches && min[i] !== max[i]) weight[i] = 1;
  }
  const free = (i: number) => i < stretches && min[i] < max[i];
  /** The cluster each is in, and where in it; a cluster is known by its first member, the others follow (`next`). */
  const cluster = Int32Array.from({ length: n }, (_, i) => i);
  const off = new Float64Array(n);
  const next = new Int32Array(n).fill(-1);
  const last = cluster.slice();
  const weights = weight.slice();
  const wants = want.map((v, i) => v * weight[i]);
  const place = want.slice();
  const at = (i: number) => place[cluster[i]] + off[i];
  const settleOne = (v: number) => {
    let c = cluster[v];
    for (;;) {
      // the gap missed by the most, of those between this cluster and what comes before it
      let most = 1e-6;
      let left = -1;
      let right = -1;
      let gap = 0;
      const look = (a: number, b: number, g: number, there: number) => {
        if (cluster[a] === c) return;
        const over = at(a) + g - there;
        if (over > most) {
          most = over;
          left = a;
          right = b;
          gap = g;
        }
      };
      for (let m = c; m >= 0; m = next[m]) {
        const there = place[c] + off[m];
        if (m >= 2 * count) look(m - 2 * count, m, 0, there);
        else if (m < count) {
          for (let k = facing[m]; k < facing[m + 1]; k++) look(before[k], m, WIRE_GAP, there);
          if (free(m) && min[m] > -Infinity) look(count + m, m, 0, there);
        }
      }
      if (left < 0) return;
      // this cluster joins the one on the left of that gap, the gap just held
      const into = cluster[left];
      const shift = off[left] + gap - off[right];
      for (let m = c; m >= 0; m = next[m]) {
        off[m] += shift;
        cluster[m] = into;
        weights[into] += weight[m];
        wants[into] += weight[m] * (want[m] - off[m]);
      }
      next[last[into]] = c;
      last[into] = last[c];
      place[into] = wants[into] / weights[into];
      c = into;
    }
  };
  for (const i of order) {
    settleOne(i);
    if (free(i) && max[i] < Infinity) settleOne(2 * count + i);
  }
  return Float64Array.from({ length: count }, (_, i) => at(i));
}
