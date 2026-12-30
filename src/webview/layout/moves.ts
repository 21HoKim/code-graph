/**
 * Blocks moving on for the wires between them, where the channels are short of room (`hasRoom` of lanes.ts). What
 * keeps what how far away is a list of ties (`Ties`), and nothing goes further than these push it (`push`, longest
 * paths).
 *
 * The blocks of a container that stand in one row move on by as much, and so do those that begin or end in line; what is
 * past a row moves on by at least as much as the row. So rows and columns stay in line, and a container grows only by
 * what it holds needs.
 *
 * Where things hold each other in a circle, as the two ends of a small block and all the wires that leave it do, no room
 * can be made: there the wires share what there is. In a circle through blocks in line they do so only down to WIRE_GAP;
 * where that is not enough, those blocks leave their line.
 */
import type { Cables } from './cables';
import { END, hasRoom, HELD, share, START, WIRE_GAP, type Lanes, type Scene } from './lanes';
import { listBy, sortBy } from './order';
import type { Stretches } from './stretches';
import { ACROSS, type Axis } from './ways';

/** Blocks pushed on keep at least this from the next, or what was between them when that was less. */
const BLOCK_GAP = 18;

/** Places nearer than this are in line. */
const SAME = 0.05;
/** A move no longer than this is none: what rounding the places of the cables leaves to be made up for. */
export const STILL = 0.05;

/**
 * What keeps what in place across a direction: item `v[k]` at least `by[k]` past item `u[k]`. The items are those of
 * the lanes, then the lines the blocks are on, whose place says how far all on them move on.
 */
interface Ties {
  count: number;
  items: number;
  u: Int32Array;
  v: Int32Array;
  by: Float64Array;
  /** Which of the gaps beside a cable each is (its place in `Lanes.gap`), or one of the two below. */
  gap: Int32Array;
}
/** Any other tie: it holds as things stand. */
const HOLDS = -1;
/** It takes a line on with a block, and gives way where the wires need it to. */
const IN_LINE = -2;

/** The lanes of one direction and what they are of. */
interface Side {
  lanes: Lanes;
  scene: Scene;
  st: Stretches;
  /** The items of each block's edges, by which edge it is; -1: there is none. */
  edges: readonly [Int32Array, Int32Array, Int32Array];
  /** The ends of wires on each cable: `on` from `first[k]` to before `first[k + 1]`. */
  first: Int32Array;
  on: Int32Array;
}

function sideOf(lanes: Lanes, scene: Scene, st: Stretches, c: Cables): Side {
  const { count, cables, item, edge } = lanes;
  const none = () => new Int32Array(scene.container.length).fill(-1);
  const edges = [none(), none(), none()] as const;
  for (let i = cables; i < count; i++) edges[edge[i]][item[i]] = i;
  // (cables of the other direction come last)
  const laneOf = new Int32Array(c.count).fill(cables);
  for (let k = 0; k < cables; k++) laneOf[item[k]] = k;
  const [first, listed] = listBy(Int32Array.from(c.ended.cable, (cable) => laneOf[cable]), cables + 1);
  return { lanes, scene, st, edges, first, on: listed.map((q) => c.ended.end[q]) };
}

/** The lines the blocks are on. */
interface Lines {
  /** How many items there are with them. */
  items: number;
  /** The three of each block: its row, what begins where it does, and what ends where it does; -1: nothing else does. */
  of: Int32Array;
  /** What each row, by its item from the first on, does not fall behind: the row before it in its container, the beginning of that, or nothing (-1). */
  after: number[];
}

function linesOf({ lanes, scene: { container, parent }, edges: [starts, ends] }: Side): Lines {
  const { count, cables, pos, item, edge, order } = lanes;
  const outside = container.length;
  const of = new Int32Array(3 * outside).fill(-1);
  const regionOf = (b: number) => (parent[b] < 0 ? outside : parent[b]);
  /** The last block met in each container. */
  const last = new Int32Array(outside + 1).fill(-1);
  // a leaf stands in its row by its middle, so a wire that runs straight from one to the next stays straight
  const row = Float64Array.from(container, (open, b) => (open || starts[b] < 0 ? pos[starts[b]] : (pos[starts[b]] + pos[ends[b]]) / 2));
  const blocks = item.slice(cables, count).filter((_, k) => edge[cables + k] === START);
  sortBy(blocks, row);
  const after: number[] = [];
  for (const b of blocks) {
    const c = regionOf(b);
    const a = last[c];
    last[c] = b;
    if (a >= 0 && row[b] - row[a] <= SAME) of[3 * b] = of[3 * a];
    else of[3 * b] = count + after.push(a >= 0 ? of[3 * a] : c < outside ? starts[c] : -1) - 1;
  }
  let items = count + after.length;
  for (const [k, kind, itemOf] of [[1, START, starts], [2, END, ends]] as const) {
    last.fill(-1);
    for (const i of order) {
      const b = item[i];
      // (the end of a container moves as what it holds needs)
      if (i < cables || edge[i] !== kind || (kind === END && container[b])) continue;
      const c = regionOf(b);
      const a = last[c];
      last[c] = b;
      if (a < 0 || pos[i] - pos[itemOf[a]] > SAME) continue;
      if (of[3 * a + k] < 0) of[3 * a + k] = items++;
      of[3 * b + k] = of[3 * a + k];
    }
  }
  return { items, of, after };
}

/** Every tie, in the order of the items across the direction: most pushes are done in one go over them. */
function tiesOf(side: Side): Ties {
  const { lanes, scene: { container }, st, edges: [starts, ends], first, on } = side;
  const { count, cables, pos, item, edge, order, facing, before, gap } = lanes;
  const { items, of, after } = linesOf(side);
  const most = before.length + 10 * container.length + 2 * on.length;
  const ties: Ties = { count: 0, items, u: new Int32Array(most), v: new Int32Array(most), by: new Float64Array(most), gap: new Int32Array(most) };
  const add = (u: number, v: number, by: number, which: number) => {
    const k = ties.count++;
    ties.u[k] = u;
    ties.v[k] = v;
    ties.by[k] = by;
    ties.gap[k] = which;
  };
  const known = new Uint8Array(after.length);
  for (const i of order) {
    const b = item[i];
    const begins = i >= cables && edge[i] === START;
    if (begins) {
      const row = of[3 * b] - count;
      if (!known[row] && after[row] >= 0) add(after[row], count + row, after[row] < count ? -pos[after[row]] : 0, HOLDS);
      known[row] = 1;
      for (let k = 3 * b; k < 3 * b + 3; k++) if (of[k] >= 0) add(of[k], i, pos[i], HOLDS);
    } else if (i >= cables) add(starts[b], i, pos[i] - pos[starts[b]], HOLDS);

    for (let k = facing[i]; k < facing[i + 1]; k++)
      if (i >= cables && before[k] >= cables) add(before[k], i, Math.min(gap[k], BLOCK_GAP), HOLDS);
      else add(before[k], i, gap[k], k);

    if (begins) for (let k = 3 * b; k < 3 * b + 3; k++) if (of[k] >= 0) add(i, of[k], -pos[i], IN_LINE);
    // a leaf keeps its size, a container only grows
    if (i >= cables && edge[i] === END && !container[b]) add(i, starts[b], pos[starts[b]] - pos[i], HOLDS);
    if (i >= cables) continue;
    // the end of a wire stays on the side it is on, no nearer to a corner than it is: a leaf goes along with it, a
    // container grows
    for (let q = first[i]; q < first[i + 1]; q++) {
      const box = st.ends[on[q]].block;
      if (starts[box] < 0) continue;
      const [least, most] = st.reach(on[q]);
      add(starts[box], i, Math.min(least, pos[i]) - pos[starts[box]], HOLDS);
      const pulled = container[box] ? ends[box] : starts[box];
      add(i, pulled, pos[pulled] - Math.max(most, pos[i]), HOLDS);
    }
  }
  return ties;
}

/** The circles things push each other in, if any: `last` is the tie each item was last pushed by (-1: none). Each as its ties. */
function circlesOf({ u }: Ties, last: Int32Array): number[][] {
  const circles: number[][] = [];
  /** Which walk back came by each item. */
  const walked = new Int32Array(last.length);
  for (let v = 0; v < last.length; v++) {
    let i = v;
    for (; last[i] >= 0 && !walked[i]; i = u[last[i]]) walked[i] = v + 1;
    if (last[i] < 0 || walked[i] !== v + 1) continue;
    const circle: number[] = [];
    let j = i;
    do {
      circle.push(last[j]);
      j = u[last[j]];
    } while (j !== i);
    circles.push(circle);
  }
  return circles;
}

/** Ends a circle: what holds as things stand takes less room than there is, so there are gaps beside cables in it to narrow, or lines to leave. */
function end(circle: readonly number[], { by, gap }: Ties, lanes: Lanes): void {
  const gaps = circle.filter((k) => gap[k] >= 0);
  const lines = circle.filter((k) => gap[k] === IN_LINE);
  let room = 0;
  for (const k of circle) if (gap[k] < 0) room -= by[k];
  let needed = 0;
  for (const k of gaps) needed += Math.min(by[k], WIRE_GAP);
  if (lines.length && needed > room + HELD) {
    for (const k of lines) by[k] = -Infinity;
    return;
  }
  share(lanes.gap, gaps.map((k) => gap[k]), room);
  for (const k of gaps) by[k] = lanes.gap[gap[k]];
}

/**
 * Where every item gets to when what is too near something is pushed on by it: the edges from where they are, the cables
 * from as far back as they can be, so that no block moves for one that could give way. What cables in a circle share is
 * less of their gaps, in `lanes` too.
 */
function push(ties: Ties, lanes: Lanes): Float64Array {
  const { u, v, by } = ties;
  const from = new Float64Array(ties.items);
  from.set(lanes.pos.subarray(0, lanes.count));
  from.fill(-Infinity, 0, lanes.cables);
  const at = from.slice();
  const last = new Int32Array(ties.items).fill(-1);
  for (let moved = true; moved; ) {
    moved = false;
    for (let k = 0; k < ties.count; k++) {
      const to = at[u[k]] + by[k];
      if (to <= at[v[k]] + HELD) continue;
      at[v[k]] = to;
      last[v[k]] = k;
      moved = true;
    }
    const circles = moved ? circlesOf(ties, last) : [];
    if (!circles.length) continue;
    for (const circle of circles) end(circle, ties, lanes);
    at.set(from);
    last.fill(-1);
  }
  return at;
}

/**
 * Moves the blocks on where the channels between them are short of room, and the cables with them. Returns whether any
 * had to by more than `STILL`: the lanes are where everything is now, with room for every cable to be settled in this
 * direction.
 */
export function moveOn(axis: Axis, lanes: Lanes, scene: Scene, st: Stretches, c: Cables): boolean {
  if (hasRoom(lanes)) return false;
  const { count, cables, pos, min, max, order, facing, before } = lanes;
  const { boxes, container } = scene;
  const side = sideOf(lanes, scene, st, c);
  const at = push(tiesOf(side), lanes);

  const start = axis === ACROSS ? 1 : 0;
  /** How far each item moved. */
  const by = new Float64Array(count);
  let furthest = 0;
  for (let i = cables; i < count; i++) {
    by[i] = at[i] - pos[i];
    furthest = Math.max(furthest, by[i]);
    pos[i] = at[i];
  }
  // where no room can be made the cables share it, and nothing moves
  if (furthest <= HELD) return false;
  const [starts, ends] = side.edges;
  for (let b = 0; b < container.length; b++) {
    if (starts[b] < 0) continue;
    boxes[4 * b + start] = at[starts[b]];
    if (container[b]) boxes[4 * b + start + 2] = at[ends[b]] - at[starts[b]];
  }
  for (const k of order) {
    if (k >= cables) continue;
    // a cable goes with its leaf, any other with what is before it, and where it was pushed to is within its bounds
    let [far, withLeaf] = [0, false];
    [min[k], max[k]] = [-Infinity, Infinity];
    for (let q = side.first[k]; q < side.first[k + 1]; q++) {
      const box = st.ends[side.on[q]].block;
      const [least, most] = st.reach(side.on[q]);
      min[k] = Math.max(min[k], Math.min(least, at[k]));
      max[k] = Math.min(max[k], Math.max(most, at[k]));
      if (container[box] || starts[box] < 0) continue;
      far = withLeaf ? Math.max(far, by[starts[box]]) : by[starts[box]];
      withLeaf = true;
    }
    if (!withLeaf) for (let q = facing[k]; q < facing[k + 1]; q++) far = Math.max(far, by[before[q]]);
    by[k] = far;
    pos[k] += far;
  }
  return furthest > STILL;
}
