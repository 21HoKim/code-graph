/**
 * Columns: how the layers of a frame (layers.ts) are set side by side. One column for each would do, but a layer with
 * many blocks makes the picture a tall strip and many small ones make it a long one. So a layer that is too tall is
 * split into columns next to each other, and layers next to each other that are small share one. How tall a column may
 * get is tried out: the picture is to fit its place, with few wires that have to come back round.
 */
import { NONE, type Frame } from './frames';
import type { Layers } from './layers';
import { listBy, sortBy } from './order';

/** Room kept between the blocks, along the flow and across it. */
export interface Spacing {
  /** Between two columns. */
  columns: number;
  /** Between two blocks of a column. */
  blocks: number;
  /** Between a block and a row kept free for a wire beside it, and between two such rows. */
  beside: number;
  rows: number;
}

/** What a frame is to fit into. */
export interface Place {
  /** How much longer than tall it is, along the flow and across it. */
  shape: number;
  /** How tall a frame may be, and how long for that, whatever its own shape is: it fits anywhere. */
  room: number;
}

export interface Columns {
  /** The column of each block of the frame; NONE: it is in no net and stands in none. */
  of: Int32Array;
  count: number;
}

/** How much taller each height tried is than the one before. */
const STEP = 1.12;
/** How much worse a frame is all of whose wires have to come back round, as many times its size; and one with as many ways past a column as it has wires. */
const LOOPS = 4;
const PASSES = 0.25;
/** How much the size of a frame counts beside the side that fits its place worst. */
const SIZE = 0.1;
/** How much worse than the best the columns that the blocks stand in already may be, and are kept; those of a frame no larger than `SMALL` always are. */
const KEPT = 1.5;
const SMALL = 1200;

/** The layers as they are set in columns: the blocks of each, in the order they are given to its columns. */
interface Laid {
  blocks: Int32Array;
  first: Int32Array;
  /** How tall each layer is in one column, with room below the last block. */
  tall: Float64Array;
}

/** What wires join: the blocks of each net, the one it leaves first (NONE: it comes from outside), from `first[i]` to before `first[i + 1]`. */
interface Ends {
  first: Int32Array;
  block: Int32Array;
  goesOut: Uint8Array;
  /** How many ends of wires those are. */
  wires: number;
}

/** What the columns are chosen by. */
export interface Fit {
  /** The size of each block of the sheet, along the flow and across it. */
  along: Float64Array;
  across: Float64Array;
  spacing: Spacing;
  place: Place;
  /** Whether a block stands after all the others, in a column of its own. */
  last: (block: number) => boolean;
}

/** The columns of a frame. `now`: those its blocks stand in already, which are kept unless there are much better ones. */
export function columnsOf(frame: Frame, layers: Layers, fit: Fit, now?: Columns): Columns {
  const { across, spacing, last } = fit;
  const n = frame.held.length;
  if (!layers.count) return { of: layers.of, count: 0 };
  const laid = inColumns(frame, layers, across, spacing);
  const ends = endsOf(frame);
  let tallest = 1;
  for (const k of laid.blocks) tallest = Math.max(tallest, across[frame.held[k]]);

  let best: Columns = { of: layers.of, count: layers.count };
  let least = Infinity;
  for (const shared of [false, true]) {
    // taller than this nothing changes any more
    const most = shared ? laid.tall.reduce((a, b) => a + b, 0) : laid.tall.reduce((a, b) => Math.max(a, b), 0);
    for (let limit = tallest; ; limit *= STEP) {
      const columns = split(n, laid, limit, shared, (l) => last(frame.held[laid.blocks[laid.first[l]]]), (k) => across[frame.held[k]] + spacing.blocks, spacing.blocks);
      const cost = costOf(columns, frame, ends, fit);
      if (cost < least) [least, best] = [cost, columns];
      if (limit >= most) break;
    }
  }
  return now && costOf(now, frame, ends, fit) <= Math.max(KEPT * least, SMALL) ? now : best;
}

/**
 * The columns the blocks of a frame stand in already, by the `column` each block of the sheet had. One that has none yet
 * goes between those its wires come from and those they lead to, into a column of its own where these are next to each
 * other. Undefined: that is so for most of them.
 */
export function columnsNow({ held, nets }: Frame, { of, count }: Layers, column: Int32Array, last: (block: number) => boolean): Columns | undefined {
  const now = Float64Array.from(held, (i, k) => (of[k] === NONE || column[i] === NONE ? NaN : column[i]));
  const wired = held.reduce((sum, _, k) => sum + Number(of[k] !== NONE), 0);
  let left = wired - now.reduce((sum, c) => sum + Number(!Number.isNaN(c)), 0);
  if (!count || 2 * left >= wired) return undefined;
  /** By block: the last column one before it stands in, and the first one after it does. */
  const [before, after] = [new Float64Array(held.length), new Float64Array(held.length)];
  while (left) {
    before.fill(-Infinity);
    after.fill(Infinity);
    for (const { from, to } of nets)
      for (const k of to) {
        if (from === NONE) continue;
        const [a, b] = of[from] < of[k] ? [from, k] : [k, from];
        if (!Number.isNaN(now[a])) before[b] = Math.max(before[b], now[a]);
        if (!Number.isNaN(now[b])) after[a] = Math.min(after[a], now[b]);
      }
    const found = left;
    for (let k = 0; k < held.length; k++) {
      if (of[k] === NONE || !Number.isNaN(now[k]) || (before[k] === -Infinity && after[k] === Infinity)) continue;
      now[k] = before[k] === -Infinity ? after[k] - 1 : after[k] > before[k] && after[k] <= before[k] + 1 ? (before[k] + after[k]) / 2 : before[k] + 1;
      left--;
    }
    // (wired to none of them: to what is outside alone)
    if (left === found) for (let k = 0; k < held.length; k++) if (of[k] !== NONE && Number.isNaN(now[k])) [now[k], left] = [0, left - 1];
  }
  held.forEach((i, k) => {
    if (of[k] !== NONE && last(i)) now[k] = Infinity;
  });
  const used = [...new Set(now)].filter((c) => !Number.isNaN(c)).sort((a, b) => a - b);
  const place = new Map(used.map((c, q) => [c, q]));
  return { of: Int32Array.from(now, (c) => place.get(c) ?? NONE), count: used.length };
}

/** The blocks by layer, in each those first that more wires come to from before than leave for what is after it: split, that is the way they lead on. */
function inColumns(frame: Frame, { of, count }: Layers, across: Float64Array, spacing: Spacing): Laid {
  const lean = new Float64Array(of.length);
  for (const { from, to, goesOut } of frame.nets) {
    for (const k of to) {
      if (from !== NONE && of[k] <= of[from]) continue;
      lean[k]--;
      if (from !== NONE) lean[from]++;
    }
    if (goesOut !== NONE) lean[from]++;
  }
  // (those in no layer come last, and are left out)
  const [first, blocks] = listBy(of.map((l) => (l === NONE ? count : l)), count + 1);
  const tall = new Float64Array(count);
  for (let l = 0; l < count; l++) {
    sortBy(blocks, lean, first[l], first[l + 1]);
    for (let q = first[l]; q < first[l + 1]; q++) tall[l] += across[frame.held[blocks[q]]] + spacing.blocks;
  }
  return { blocks: blocks.subarray(0, first[count]), first, tall };
}

function endsOf({ nets }: Frame): Ends {
  const first = new Int32Array(nets.length + 1);
  nets.forEach(({ to }, i) => (first[i + 1] = first[i] + 1 + to.length));
  const block = new Int32Array(first[nets.length]);
  const goesOut = new Uint8Array(nets.length);
  let wires = 0;
  nets.forEach((net, i) => {
    block[first[i]] = net.from;
    block.set(net.to, first[i] + 1);
    goesOut[i] = Number(net.goesOut !== NONE);
    wires += net.to.length + goesOut[i];
  });
  return { first, block, goesOut, wires };
}

/**
 * The columns that none is taller than `limit` in, unless it holds a single block. `shared`: with layers that fit into
 * the column before them put there, but for those that stand `alone`. `tall`: how tall a block is, with room below it.
 */
function split(n: number, { blocks, first, tall }: Laid, limit: number, shared: boolean, alone: (layer: number) => boolean, tallOf: (k: number) => number, room: number): Columns {
  const of = new Int32Array(n).fill(NONE);
  let c = NONE;
  /** How tall the column in hand is so far. */
  let filled = 0;
  for (let l = 0; l < tall.length; l++) {
    const joins = shared && c >= 0 && filled + tall[l] - room <= limit && !alone(l);
    // equal parts, each with the blocks that come next
    const parts = joins ? 1 : Math.max(1, Math.ceil((tall[l] - room) / limit));
    if (!joins) [c, filled] = [c + 1, 0];
    let [part, done] = [1, 0];
    for (let q = first[l]; q < first[l + 1]; q++) {
      const t = tallOf(blocks[q]);
      if (part < parts && filled && done + t / 2 > (tall[l] / parts) * part) [c, filled, part] = [c + 1, 0, part + 1];
      of[blocks[q]] = c;
      filled += t;
      done += t;
    }
  }
  return { of, count: c + 1 };
}

/** How badly a frame set in these columns fits its place: the larger of how long and how tall it gets, more for every wire that comes back round and every net that has a column to pass. */
function costOf({ of, count }: Columns, { held }: Frame, ends: Ends, { along, across, spacing, place: { shape, room } }: Fit): number {
  const long = new Float64Array(count);
  const tall = new Float64Array(count).fill(-spacing.blocks);
  of.forEach((c, k) => {
    if (c === NONE) return;
    long[c] = Math.max(long[c], along[held[k]]);
    tall[c] += across[held[k]] + spacing.blocks;
  });
  /** How many more nets pass each column than the one before it. */
  const passing = new Int32Array(count + 1);
  const pass = (from: number, to: number) => {
    if (from >= to) return;
    passing[from]++;
    passing[to]--;
  };
  let loops = 0;
  for (let i = 0; i < ends.goesOut.length; i++) {
    const from = ends.block[ends.first[i]];
    const at = from === NONE ? NONE : of[from];
    let [furthest, back] = [NONE, count];
    for (let q = ends.first[i] + 1; q < ends.first[i + 1]; q++) {
      const c = of[ends.block[q]];
      furthest = Math.max(furthest, c);
      if (from === NONE || c > at) continue;
      back = Math.min(back, c);
      loops++;
    }
    pass(at + 1, ends.goesOut[i] ? count : furthest);
    if (from !== NONE) pass(back, at + 1);
  }
  let [length, height, nets, passes] = [-spacing.columns, 0, 0, 0];
  for (let c = 0; c < count; c++) {
    nets += passing[c];
    passes += nets;
    length += long[c] + spacing.columns;
    height = Math.max(height, tall[c] + nets * spacing.rows);
  }
  return Math.max(length / shape, height, room) * (1 + (LOOPS * loops + PASSES * passes) / (ends.wires + 1)) + SIZE * Math.sqrt(length * height);
}
