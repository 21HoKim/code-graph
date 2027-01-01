/**
 * What runs along one direction of the circuit, in order across it: the cables of the wires (cables.ts) and the edges of
 * the blocks beside them, and which of them face each other. Neighbours are kept WIRE_GAP apart (separation constraints
 * found by a sweep, as in Dwyer, Marriott and Stuckey, "Fast Node Overlap Removal", 2005): `shortages` finds where those
 * cannot all hold (longest paths through them), `settle` places the cables with them held, each as near as it can be to
 * where it was (the same paper's `satisfy`).
 *
 * A large view has thousands of these, gone over again for each change, so they are lists of numbers.
 */
import { FINE, runsOf, SIDE_BY_SIDE, type Cables } from './cables';
import { EDGE } from './obstacles';
import { listBy, Ranks, sortBy } from './order';
import type { Stretches } from './stretches';
import { ACROSS, type Axis } from './ways';

/** Room between two wires that run side by side, and between a wire and a block it passes. */
export const WIRE_GAP = 6;

/**
 * The same two where room is made between the blocks: a channel then holds one wire more than the code has there, WIRE_GAP
 * apart, for one that only a run finds. Those move no block.
 */
export const ROOMY_WIRE = WIRE_GAP + 1;
export const ROOMY_BLOCK = 1.5 * WIRE_GAP;

/** What the wires run among. */
export interface Scene {
  /** x, y, width and height of every block of the picture, open containers included. `makeRoom` changes those it moves. */
  boxes: Float64Array;
  /** Per block whether it is an open container: it grows where what it holds needs room. The others are leaves, which keep their size. */
  container: Uint8Array;
  /** The container each block is in; -1: none. */
  parent: Int32Array;
  /** The height of an open container's title bar, kept clear of the wires inside it. */
  title: number;
}

/** What an edge is of its block. */
export const START = 0;
export const END = 1;
export const TITLE = 2;

/**
 * The items of one direction, by their place in the lists: the cables first, then the edges of the blocks, from
 * `cables` on.
 */
export interface Lanes {
  count: number;
  cables: number;
  /** Where each is across the direction, and from where to where it runs along it. */
  pos: Float64Array;
  lo: Float64Array;
  hi: Float64Array;
  /** How far a cable may move (the sides its ends slide along). */
  min: Float64Array;
  max: Float64Array;
  /** Which cable an item is; the block of an edge. */
  item: Int32Array;
  /** Which edge it is (START, END, TITLE). */
  edge: Uint8Array;
  /** The items in order across the direction: what faces another always comes before or after it here. */
  order: Int32Array;
  /** What item `i` is kept from, before it, and how far: `before` and `gap` from `facing[i]` to before `facing[i + 1]`. */
  facing: Int32Array;
  before: Int32Array;
  gap: Float64Array;
}

/**
 * The cables along one direction and the block edges beside them, in order, and which of them face each other.
 * `moving`: the blocks may move, so their edges are kept apart too, as far as they are now.
 */
export function lanesOf(axis: Axis, scene: Scene, st: Stretches, c: Cables, moving: boolean): Lanes {
  const { boxes, container } = scene;
  const blocks = container.length;
  // two corners are kept apart as well: what shares a track stays clear of each other then, wherever the corners move
  const runs = runsOf(c, st, WIRE_GAP / 2);
  const which: number[] = [];
  for (let i = 0; i < c.count; i++) if (c.axis[i] === axis) which.push(i);
  const cables = which.length;
  const most = cables + 3 * blocks;
  const pos = new Float64Array(most);
  const lo = new Float64Array(most);
  const hi = new Float64Array(most);
  const item = new Int32Array(most);
  const edge = new Uint8Array(most);
  const min = new Float64Array(cables).fill(-Infinity);
  const max = new Float64Array(cables).fill(Infinity);
  const laneOf = new Int32Array(c.count).fill(-1);
  which.forEach((i, k) => {
    laneOf[i] = k;
    item[k] = i;
    pos[k] = c.at[i];
    lo[k] = runs.lo[i];
    hi[k] = runs.hi[i];
  });
  const { cable, end } = c.ended;
  for (let q = 0; q < cable.length; q++) {
    const k = laneOf[cable[q]];
    if (k < 0) continue;
    const [a, b] = st.reach(end[q]);
    min[k] = Math.max(min[k], a);
    max[k] = Math.min(max[k], b);
  }
  for (let k = 0; k < cables; k++) {
    // never further than it is from where it may be
    if (min[k] > pos[k]) min[k] = pos[k];
    if (max[k] < pos[k]) max[k] = pos[k];
  }

  // the edges of every block across this direction, and the bottom of every open container's title bar
  const across = axis === ACROSS;
  const [start, along] = across ? [1, 0] : [0, 1];
  let count = cables;
  const put = (at: number, b: number, kind: number) => {
    pos[count] = at;
    lo[count] = boxes[4 * b + along];
    hi[count] = boxes[4 * b + along] + boxes[4 * b + along + 2];
    item[count] = b;
    edge[count++] = kind;
  };
  for (let b = 0; b < blocks; b++) {
    const at = boxes[4 * b + start];
    const size = boxes[4 * b + start + 2];
    if (!(size > 0 && boxes[4 * b + along + 2] > 0)) continue;
    put(at, b, START);
    put(at + size, b, END);
    if (across && container[b] && size > scene.title) put(at + scene.title, b, TITLE);
  }

  const lanes: Lanes = { count, cables, pos, lo, hi, min, max, item, edge, order: inOrder(count, cables, pos, edge, which, c.rank), facing: new Int32Array(0), before: new Int32Array(0), gap: new Float64Array(0) };
  face(lanes, scene, moving);
  return lanes;
}

/** A cable is inside a block when it is further past its edge than this: more than a wire on the edge is, whatever its place in the order on its line. */
const INSIDE = 2 * EDGE;

/**
 * The items in order across the direction. A block's near edge counts as much further on as a wire on it may be
 * (`INSIDE`), and its far edge, or the bottom of its title bar, as much sooner. On the same place, a far edge comes
 * first, then the wires, then a near edge.
 */
function inOrder(count: number, cables: number, pos: Float64Array, edge: Uint8Array, which: readonly number[], rank: Int32Array): Int32Array {
  const at = new Float64Array(count);
  const order = new Int32Array(count);
  let k = 0;
  const put = (i: number, place: number) => {
    at[i] = place;
    order[k++] = i;
  };
  for (let i = cables; i < count; i++) if (edge[i] !== START) put(i, pos[i] - INSIDE);
  for (let i = 0; i < cables; i++) put(i, pos[i] + FINE * rank[which[i]]);
  for (let i = cables; i < count; i++) if (edge[i] === START) put(i, pos[i] + INSIDE);
  sortBy(order, at);
  return order;
}

/**
 * Which items face each other: a sweep along the direction keeps the items it is passing in order across it; an item
 * put in faces its two neighbours, and an item taken out leaves its two neighbours facing. Any two items side by side
 * are then joined by a chain of such pairs. Two block edges need none while the blocks stand still.
 */
function face(lanes: Lanes, scene: Scene, moving: boolean): void {
  const { count, cables, lo, hi, order, pos, item } = lanes;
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
    if (last[b] === a) return;
    // two edges: of blocks that stand still, or of one leaf
    if (a >= cables && b >= cables && (!moving || (item[a] === item[b] && !scene.container[item[a]]))) return;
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
  lanes.gap = new Float64Array(pairs);
  for (let i = 0; i < count; i++)
    for (let k = facing[i]; k < facing[i + 1]; k++) {
      const b = lanes.before[k];
      lanes.gap[k] = i >= cables && b >= cables ? pos[i] - pos[b] : !moving ? WIRE_GAP : i >= cables || b >= cables ? ROOMY_BLOCK : ROOMY_WIRE;
    }
}

/** Where a channel is short of room: `amount` more is needed between `from` and `to`. */
export interface Shortage {
  from: number;
  to: number;
  amount: number;
  /** The gaps held in it, by their places in `Lanes.before`, and the cables they are beside. */
  held: number[];
  cables: number[];
}

/** A gap missed by less than this is held: what adding up leaves of rounding. */
export const HELD = 1e-6;

/**
 * Where there is not enough room for the cables, with every gap held: the lowest place each can take, from the lowest
 * across the direction up (longest paths), is past an item that cannot move there. Found one by one, so that who only
 * asks whether there is one stops at the first.
 */
export function* shortages(lanes: Lanes): Generator<Shortage> {
  const { count, cables, pos, min, max, order, facing, before, gap } = lanes;
  const low = new Float64Array(count);
  /** Where that counts from: an edge, the low end of the side a cable's end slides along, or nothing (-Infinity). */
  const start = new Float64Array(count);
  /** The gap that keeps a cable where it is at least; -1: none. */
  const over = new Int32Array(count).fill(-1);
  const shortAt = (i: number, from: number, to: number, amount: number, last: number): Shortage => {
    const found: Shortage = { from, to, amount, held: [], cables: i < cables ? [i] : [] };
    for (let k = last; k >= 0; k = before[k] < cables ? over[before[k]] : -1) {
      found.held.push(k);
      if (before[k] < cables) found.cables.push(before[k]);
    }
    return found;
  };
  for (const i of order) {
    let need = -Infinity;
    let from = -Infinity;
    let held = -1;
    for (let k = facing[i]; k < facing[i + 1]; k++) {
      const b = before[k];
      // (edges are where they are)
      if (i >= cables && b >= cables) continue;
      const v = low[b] + gap[k];
      if (v > need) [need, from, held] = [v, start[b], k];
    }
    if (i >= cables) {
      if (need > pos[i] + HELD) yield shortAt(i, from, pos[i], need - pos[i], held);
      low[i] = start[i] = pos[i];
      continue;
    }
    if (min[i] > need) [need, from, held] = [min[i], min[i], -1];
    if (need > max[i] + HELD) {
      yield shortAt(i, from, max[i], need - max[i], held);
      need = max[i];
    }
    low[i] = need;
    start[i] = from;
    over[i] = held;
  }
}

/** Whether every gap holds as it is. */
export const hasRoom = (lanes: Lanes): boolean => !!shortages(lanes).next().done;

/** Narrows gaps, given by their places in `gap`, until they take no more than `room` together: the widest first, all to the same. */
export function share(gap: Float64Array, held: number[], room: number): void {
  held.sort((a, b) => gap[a] - gap[b]);
  let left = room;
  held.forEach((k, i) => {
    gap[k] = Math.min(gap[k], left / (held.length - i));
    left -= gap[k];
  });
}

/** Narrows the gaps where there is no room for them: what runs through such a channel shares what there is, and no wire is pushed into a block. */
export function narrow(lanes: Lanes): void {
  // (narrower ones may still be too much elsewhere)
  for (let short = true; short; ) {
    short = false;
    for (const { from, to, held } of shortages(lanes)) {
      share(lanes.gap, held, to - from);
      short = true;
    }
  }
}

/**
 * What holds each cluster of `settle` back from the left: gaps to items before it, the one missed by the most first. A
 * skew heap per cluster, so that two clusters that join join their heaps too, in a few steps however large they are.
 * A gap is known by its place in the lists: `of` its item, kept `gap` from item `from`.
 */
class Holds {
  private readonly left: Int32Array;
  private readonly right: Int32Array;
  /** Where the item would stand with the gap held, less its place in its cluster: the greater, the more it is missed by. */
  private readonly key: Float64Array;
  /** What is still to be added to the keys below. */
  private readonly add: Float64Array;
  /** The way down of a `meld`, to be linked back up. */
  private readonly path: Int32Array;

  constructor(
    readonly from: Int32Array,
    readonly of: Int32Array,
    readonly gap: Float64Array,
  ) {
    const n = from.length;
    this.left = new Int32Array(n).fill(-1);
    this.right = new Int32Array(n).fill(-1);
    this.key = new Float64Array(n);
    this.add = new Float64Array(n);
    this.path = new Int32Array(n + 1);
  }

  /** Gap `g` alone, with its key. */
  one(g: number, key: number): number {
    this.left[g] = this.right[g] = -1;
    this.key[g] = key;
    this.add[g] = 0;
    return g;
  }

  keyOf(g: number): number {
    return this.key[g];
  }

  /** Adds `by` to every key of the heap `g`. */
  shift(g: number, by: number): void {
    if (g < 0) return;
    this.key[g] += by;
    this.add[g] += by;
  }

  /** Two heaps as one; returns its top. */
  meld(a: number, b: number): number {
    const { left, right, key, path } = this;
    let n = 0;
    while (a >= 0 && b >= 0) {
      if (key[a] < key[b]) [a, b] = [b, a];
      this.settleAdd(a);
      path[n++] = a;
      a = right[a];
    }
    let top = a >= 0 ? a : b;
    while (n) {
      const up = path[--n];
      right[up] = left[up];
      left[up] = top;
      top = up;
    }
    return top;
  }

  /** The heap without its top. */
  pop(g: number): number {
    this.settleAdd(g);
    return this.meld(this.left[g], this.right[g]);
  }

  private settleAdd(g: number): void {
    const by = this.add[g];
    if (!by) return;
    this.shift(this.left[g], by);
    this.shift(this.right[g], by);
    this.add[g] = 0;
  }
}

/** The lowest and the highest place of every item with every gap held and every edge where it is (longest paths from both sides). */
function limits(lanes: Lanes): { low: Float64Array; high: Float64Array } {
  const { count, cables, pos, min, max, order, facing, before, gap } = lanes;
  const low = pos.slice(0, count);
  const high = pos.slice(0, count);
  low.set(min);
  high.set(max);
  for (const i of order) if (i < cables) for (let k = facing[i]; k < facing[i + 1]; k++) low[i] = Math.max(low[i], low[before[k]] + gap[k]);
  for (let r = count - 1; r >= 0; r--)
    for (let i = order[r], k = facing[i]; k < facing[i + 1]; k++) if (before[k] < cables) high[before[k]] = Math.min(high[before[k]], high[i] - gap[k]);
  return { low, high };
}

/**
 * Places the cables with every gap held, each as near as it can be to where it is (least squares), and the edges where
 * they are: cables pushed together form clusters that move as one, at the mean of where their members would be, as far
 * as the edges on both sides let them. Dwyer, Marriott and Stuckey's `satisfy`: the cables go in from the left, and
 * while one misses a gap, the one missed by the most joins its cluster to the one before it. Returns the place of every
 * item.
 */
export function settle(lanes: Lanes): Float64Array {
  const { count, cables, pos, order, facing, before, gap } = lanes;
  const { low, high } = limits(lanes);
  const of = new Int32Array(before.length);
  for (let i = 0; i < count; i++) of.fill(i, facing[i], facing[i + 1]);
  const holds = new Holds(before, of, gap);
  /** The cluster each is in, and where in it; a cluster is known by its first member, the others follow (`next`). */
  const cluster = Int32Array.from({ length: cables }, (_, i) => i);
  const off = new Float64Array(cables);
  const next = new Int32Array(cables).fill(-1);
  const last = cluster.slice();
  const size = new Int32Array(cables).fill(1);
  /** What the members would be at, added up, and how far the cluster can go. */
  const wants = pos.slice(0, cables);
  const least = low.slice(0, cables);
  const most = high.slice(0, cables);
  const place = wants.map((v, i) => Math.max(least[i], Math.min(most[i], v)));
  /** The gaps before each cluster (`Holds`), -1: none. */
  const held = new Int32Array(cables).fill(-1);
  /** Where the first item of a cluster would stand with gap `g`, one of its own, held. */
  const keyOf = (g: number) => place[cluster[before[g]]] + off[before[g]] + gap[g] - off[of[g]];
  const hold = (c: number, g: number) => (held[c] = holds.meld(held[c], holds.one(g, keyOf(g))));
  /** Cluster `c` after the one before it as one, gap `g` between them just held; returns which it is now. */
  const join = (c: number, g: number): number => {
    const into = cluster[before[g]];
    const shift = off[before[g]] + gap[g] - off[of[g]];
    // the smaller goes by the places of the larger
    const [to, one, by] = size[c] <= size[into] ? [into, c, shift] : [c, into, -shift];
    for (let m = one; m >= 0; m = next[m]) {
      off[m] += by;
      cluster[m] = to;
    }
    holds.shift(held[one], -by);
    held[to] = holds.meld(held[to], held[one]);
    next[last[to]] = one;
    last[to] = last[one];
    wants[to] += wants[one] - size[one] * by;
    size[to] += size[one];
    least[to] = Math.max(least[to], least[one] - by);
    most[to] = Math.min(most[to], most[one] - by);
    place[to] = Math.max(least[to], Math.min(most[to], wants[to] / size[to]));
    return to;
  };
  /** Cable `v`, whose gaps are `held`, put in: joined to what comes before it while a gap is missed. */
  const put = (v: number) => {
    let c = v;
    while (held[c] >= 0) {
      const g = held[c];
      const inside = cluster[before[g]] === c;
      const key = inside ? 0 : keyOf(g);
      if (inside || key < holds.keyOf(g) - HELD) {
        // held within the cluster by now, or what comes before has moved away since: looked at again in its turn
        held[c] = holds.pop(g);
        if (!inside) hold(c, g);
      } else if (key - place[c] <= HELD) return;
      else c = join(c, g);
    }
  };
  for (const i of order) {
    if (i >= cables) continue;
    for (let g = facing[i]; g < facing[i + 1]; g++) if (before[g] < cables) hold(i, g);
    put(i);
  }
  // a cluster can be held from both sides by members that do not hold each other: each of them goes only as far as it
  // has to
  const at = pos.slice(0, count);
  for (const i of order) {
    if (i >= cables) continue;
    let v = low[i];
    for (let k = facing[i]; k < facing[i + 1]; k++) v = Math.max(v, at[before[k]] + gap[k]);
    at[i] = Math.max(v, Math.min(high[i], place[cluster[i]] + off[i]));
  }
  return at;
}
