/**
 * Where wires can run: the free lines of a picture, and where these cross. A line runs beside each side of every block,
 * GAP from it, and one more out of every place where a wire leaves a block or comes into one, each as far as nothing is
 * in its way. A line that reaches the border of its container runs on outside it. A wire goes from crossing to crossing
 * along them (nets.ts), so it passes no block, however large the picture is.
 *
 * Worked out one container at a time, from the inside out: a sweep over what a container holds finds how far each line
 * in it reaches, so the lines of a picture take time in step with its blocks.
 */
import { HEADER_H } from './labels';
import type { Pt } from './model';
import { EDGE } from './obstacles';
import { listBy, Ranks, sortBy } from './order';
import { ASIDE, CONTAINER, type Sheet } from './sheet';

/** Directions, as places in pairs: a line across has its place in y and runs along x, a line down the other way round. */
export const ACROSS = 0;
export const DOWN = 1;
export type Axis = typeof ACROSS | typeof DOWN;

/**
 * Room kept between a wire and a block it goes around: half of what is between two blocks placed side by side, so that a
 * wire between them has one line to run on, not one beside each.
 */
export const GAP = 9;
/** Places nearer than this are one: what adding up leaves of rounding. */
const SAME = 0.01;
/** Room around the whole picture for wires to go round it. */
const OUTSIDE = 4 * GAP;

/** Where wires leave a block or come into it: the point on its side, and which way they go from there, one step out of the block. */
export interface End {
  p: Pt;
  dx: -1 | 0 | 1;
  dy: -1 | 0 | 1;
  block: number;
  /** How far along its side it is: given for a pin (`fixed`), any other end may slide along the side. */
  row: number;
  fixed: boolean;
  /** No wire but those only a run found has this end. */
  late: boolean;
}

/** The axis the wires of an end leave it along. */
export const axisOf = (e: End): Axis => (e.dx ? ACROSS : DOWN);

/** The side of a line a block beside it is on: before the line (left of it, or above) or after it. */
export const BEFORE = 0;
export const AFTER = 1;

/** The lines of one direction, in pieces: one per container a line passes. */
interface Pieces {
  /** The container the piece is in (the number of blocks: outside them all). */
  region: number[];
  /** Its place across its direction, and from where to where it runs. */
  at: number[];
  lo: number[];
  hi: number[];
  /** The piece it runs on as past its two ends; -1: it stops there. */
  low: number[];
  high: number[];
  /** How far it runs with what it runs on as inside other containers. */
  from: number[];
  to: number[];
  /** Whether a wire may want to change there from any line it crosses: it begins in this container, beside a block or at the end of a wire, or it comes out of one in it and runs deeper into that than its neighbours (`deepest`). */
  main: boolean[];
  /** The blocks they run beside: on which piece, from where to where along it, and on which side of it. */
  beside: { piece: number[]; lo: number[]; hi: number[]; side: number[] };
}

/** The blocks of a sheet by what holds them, and where they stand. */
interface Room {
  s: Sheet;
  boxes: Float64Array;
  /** The blocks that are there: not those only a run found while the wires of the code are drawn. */
  there: Int32Array;
  /** What each container holds: `held` from `first[i]` to before `first[i + 1]`; the top-level blocks last. */
  first: Int32Array;
  held: Int32Array;
  /** The sides of the picture: left, top, right, bottom. */
  sides: readonly number[];
}

function roomOf(s: Sheet, boxes: Float64Array, late: boolean): Room {
  const n = s.parent.length;
  const there = Int32Array.from(s.kind.keys()).filter((i) => late || !(s.kind[i] & ASIDE));
  const [first, listed] = listBy(
    there.map((i) => (s.parent[i] < 0 ? n : s.parent[i])),
    n + 1,
  );
  const held = listed.map((k) => there[k]);
  const sides = [Infinity, Infinity, -Infinity, -Infinity];
  for (const i of held.subarray(first[n])) {
    sides[0] = Math.min(sides[0], boxes[4 * i] - OUTSIDE);
    sides[1] = Math.min(sides[1], boxes[4 * i + 1] - OUTSIDE);
    sides[2] = Math.max(sides[2], boxes[4 * i] + boxes[4 * i + 2] + OUTSIDE);
    sides[3] = Math.max(sides[3], boxes[4 * i + 1] + boxes[4 * i + 3] + OUTSIDE);
  }
  return { s, boxes, there, first, held, sides };
}

/** Why a line is wanted at a place: beside a block, at an end of wires, or as what another runs on as past its low or high end. */
const BESIDE = 0;
const AT_END = 1;
const PAST_LOW = 2;
const PAST_HIGH = 3;

/** The lines of one direction; `ends` leave their blocks along it or not (undefined: not there), `onLine` gets the piece of those that do. */
function piecesOf(axis: Axis, room: Room, ends: readonly (End | undefined)[], onLine: Int32Array): Pieces {
  const { s, boxes, there, first, held } = room;
  const n = s.parent.length;
  const other = 1 - axis;
  const out: Pieces = { region: [], at: [], lo: [], hi: [], low: [], high: [], from: [], to: [], main: [], beside: { piece: [], lo: [], hi: [], side: [] } };
  // the places lines are wanted at, on a list for each container
  const asked = { at: [] as number[], along: [] as number[], why: [] as number[], who: [] as number[], next: [] as number[] };
  const last = new Int32Array(n + 1).fill(-1);
  const ask = (region: number, at: number, along: number, why: number, who: number) => {
    asked.next.push(last[region]);
    last[region] = asked.at.push(at) - 1;
    asked.along.push(along);
    asked.why.push(why);
    asked.who.push(who);
  };
  const regionOf = (i: number) => (s.parent[i] < 0 ? n : s.parent[i]);
  ends.forEach((e, k) => {
    if (!e || axisOf(e) !== axis) return;
    // just outside the block
    const along = axis ? e.p.y + e.dy * SAME : e.p.x + e.dx * SAME;
    ask(regionOf(e.block), axis ? e.p.x : e.p.y, along, AT_END, k);
  });
  const starts = Float64Array.from({ length: n }, (_, i) => boxes[4 * i + axis]);
  const opens = Float64Array.from({ length: n }, (_, i) => boxes[4 * i + other]);
  const shuts = opens.map((v, i) => v + boxes[4 * i + other + 2]);
  for (const i of there) {
    const middle = starts[i] + boxes[4 * i + axis + 2] / 2;
    ask(regionOf(i), opens[i] - GAP, middle, BESIDE, i);
    ask(regionOf(i), shuts[i] + GAP, middle, BESIDE, i);
  }
  /** The pieces that run on past the borders of their containers, at their low and their high end, and are the ones to take from there (`deepest`). */
  const taken = [new Set<number>(), new Set<number>()] as const;
  /** The blocks the sweep is passing, by their place along the lines. */
  let most = 0;
  for (let i = 0; i <= n; i++) most = Math.max(most, first[i + 1] - first[i]);
  const beside = new Ranks(most);
  const rank = new Int32Array(n);
  // wires that run across stay below the title bars; those that run down pass them where the picture flows down
  const title = axis === DOWN && s.dir === 'DOWN' ? 0 : HEADER_H;

  // a container comes before what it holds: from the last to the first, what comes out of one is known when its own turn comes
  for (let region = n; region >= 0; region--) {
    // (outside them all comes last)
    const c = region - 1;
    const here = c < 0 ? n : c;
    if (last[here] < 0 || (c >= 0 && !(s.kind[c] & CONTAINER))) continue;
    // the room lines have here: a container's own, below its title bar where wires keep clear of it
    const box = c < 0 ? room.sides : [boxes[4 * c], boxes[4 * c + 1] + title, boxes[4 * c] + boxes[4 * c + 2], boxes[4 * c + 1] + boxes[4 * c + 3]];
    const from = box[axis];
    const to = box[axis + 2];
    const least = box[other];
    const mostAt = box[other + 2];

    // (a block without a size is in no line's way)
    const order = held.slice(first[here], first[here + 1]).filter((i) => boxes[4 * i + 2] > 0 && boxes[4 * i + 3] > 0);
    sortBy(order, starts);
    order.forEach((i, r) => (rank[i] = r));
    const opening = order.slice();
    const closing = order.slice();
    sortBy(opening, opens);
    sortBy(closing, shuts);

    const wanted: number[] = [];
    for (let q = last[here]; q >= 0; q = asked.next[q]) wanted.push(q);
    const places = Float64Array.from(wanted, (q) => asked.at[q]);
    const sorted = Int32Array.from(wanted.keys());
    sortBy(sorted, places);

    let o = 0;
    let z = 0;
    const begin = out.at.length;
    /** The first piece of the line at hand. */
    let line = begin;
    let lineAt = -Infinity;
    for (const k of sorted) {
      const q = wanted[k];
      const at = places[k];
      const along = asked.along[q];
      const why = asked.why[q];
      const who = asked.who[q];
      while (o < opening.length && opens[opening[o]] + EDGE < at) beside.add(rank[opening[o++]]);
      while (z < closing.length && shuts[closing[z]] - EDGE <= at) beside.remove(rank[closing[z++]]);
      if (at < least || at > mostAt || along < from - SAME || along > to + SAME) continue;
      // the blocks on either side of the place
      let r = 0;
      for (let hi = order.length; r < hi; ) {
        const mid = (r + hi) >> 1;
        if (starts[order[mid]] <= along) r = mid + 1;
        else hi = mid;
      }
      const before = beside.before(r);
      const after = beside.after(r - 1);
      const lo = before < 0 ? from : starts[order[before]] + boxes[4 * order[before] + axis + 2];
      // in a block
      if (lo > along + SAME) continue;
      const hi = after < 0 ? to : starts[order[after]];
      if (at - lineAt > SAME) {
        line = out.at.length;
        lineAt = at;
      }
      let piece = line;
      while (piece < out.at.length && Math.abs(out.lo[piece] - lo) > SAME) piece++;
      if (piece === out.at.length) {
        out.region.push(here);
        out.at.push(at);
        out.lo.push(lo);
        out.hi.push(hi);
        out.low.push(-1);
        out.high.push(-1);
        out.from.push(lo);
        out.to.push(hi);
        out.main.push(false);
        // on past the border (a wire never goes up through a title bar it is to keep clear of)
        if (c >= 0) {
          if (before < 0 && !(axis === DOWN && title)) ask(regionOf(c), at, from - SAME, PAST_LOW, piece);
          if (after < 0) ask(regionOf(c), at, to + SAME, PAST_HIGH, piece);
        }
      }
      if (why === BESIDE || why === AT_END || taken[why === PAST_LOW ? 0 : 1].has(who)) out.main[piece] = true;
      if (why === BESIDE) {
        out.beside.piece.push(piece);
        out.beside.lo.push(starts[who]);
        out.beside.hi.push(starts[who] + boxes[4 * who + axis + 2]);
        out.beside.side.push(asked.at[q] < opens[who] ? AFTER : BEFORE);
      }
      if (why === AT_END) onLine[who] = piece;
      if (why === PAST_LOW) [out.low[who], out.high[piece], out.to[piece]] = [piece, who, out.to[who]];
      if (why === PAST_HIGH) [out.high[who], out.low[piece], out.from[piece]] = [piece, who, out.from[who]];
    }
    const pieces = Int32Array.from({ length: out.at.length - begin }, (_, k) => begin + k);
    for (const q of deepest(pieces.filter((k) => out.lo[k] <= from + SAME), (k) => out.to[k])) taken[0].add(q);
    for (const q of deepest(pieces.filter((k) => out.hi[k] >= to - SAME), (k) => -out.from[k])) taken[1].add(q);
    for (let r = 0; r < order.length; r++) beside.remove(r);
  }
  return out;
}

/**
 * Of the pieces that reach one border of a container, in order along it, those that run further in than all before them,
 * from the one end of the border or from the other: a wire that comes along the border from there needs none of the rest
 * to go in. `depth`: how far in each runs.
 */
function deepest(pieces: Int32Array, depth: (piece: number) => number): Set<number> {
  const out = new Set<number>();
  for (const order of [pieces, pieces.slice().reverse()]) {
    let most = -Infinity;
    for (const k of order) {
      if (depth(k) <= most + SAME) continue;
      most = depth(k);
      out.add(k);
    }
  }
  return out;
}

/** The crossings of the two directions: where each is, the container it lies in, and the pieces that cross there. */
class Crossings {
  count = 0;
  x = new Float64Array(4096);
  y = new Float64Array(4096);
  region = new Int32Array(4096);
  piece: [Int32Array, Int32Array] = [new Int32Array(4096), new Int32Array(4096)];

  add(x: number, y: number, region: number, across: number, down: number): void {
    if (this.count === this.x.length) {
      const wider = <T extends Int32Array | Float64Array>(list: T, into: T): T => {
        into.set(list);
        return into;
      };
      const n = 2 * this.count;
      this.x = wider(this.x, new Float64Array(n));
      this.y = wider(this.y, new Float64Array(n));
      this.region = wider(this.region, new Int32Array(n));
      this.piece = [wider(this.piece[0], new Int32Array(n)), wider(this.piece[1], new Int32Array(n))];
    }
    const i = this.count++;
    this.x[i] = x;
    this.y[i] = y;
    this.region[i] = region;
    this.piece[ACROSS][i] = across;
    this.piece[DOWN][i] = down;
  }
}

/** Every crossing of the two directions, container by container, row by row, each row from the left. */
function crossingsOf(across: Pieces, down: Pieces, regions: number): Crossings {
  const out = new Crossings();
  const inOrder = (p: Pieces): [Int32Array, Int32Array] => {
    const [first, listed] = listBy(Int32Array.from(p.region), regions);
    const at = Float64Array.from(p.at);
    for (let r = 0; r < regions; r++) sortBy(listed, at, first[r], first[r + 1]);
    return [first, listed];
  };
  const [rowsOf, rows] = inOrder(across);
  const [colsOf, cols] = inOrder(down);
  const xs = Float64Array.from(cols, (c) => down.at[c]);
  const los = Float64Array.from(cols, (c) => down.lo[c] - SAME);
  const his = Float64Array.from(cols, (c) => down.hi[c] + SAME);
  for (let r = 0; r < regions; r++)
    for (let k = rowsOf[r]; k < rowsOf[r + 1]; k++) {
      const h = rows[k];
      const y = across.at[h];
      let c = colsOf[r];
      for (let hi = colsOf[r + 1]; c < hi; ) {
        const mid = (c + hi) >> 1;
        if (xs[mid] < across.lo[h] - SAME) c = mid + 1;
        else hi = mid;
      }
      for (const end = across.hi[h] + SAME; c < colsOf[r + 1] && xs[c] <= end; c++)
        if (y >= los[c] && y <= his[c] && (across.main[h] || down.main[cols[c]])) out.add(xs[c], y, r, h, cols[c]);
    }
  return out;
}

/**
 * The free lines of a picture and the stops on them, as on a map of trains: a stop is a crossing as one of its two lines
 * passes it, and a wire changes there to the other line. The stops of a line follow each other, in order along it.
 */
export class Ways {
  /** Lines across come before lines down: how many of them there are, and how many lines in all. */
  readonly across: number;
  readonly lines: number;
  /** Where each line lies across its direction, and its stops: from `first[l]` to before `first[l + 1]`. */
  readonly at: Float64Array;
  readonly first: Int32Array;
  /** How many stops there are: two for every crossing. */
  readonly count: number;
  /** The line of each stop, and how far along it the stop is. */
  readonly line: Int32Array;
  readonly along: Float64Array;
  /** The stop of the line that crosses there. */
  readonly change: Int32Array;
  /** The container each stop lies in (the number of blocks: outside them all). */
  readonly region: Int32Array;
  /** Per end of wires the first stop out of its block, a step (GAP) from it or further on along the line that leaves it; -1: there is none. */
  readonly out: Int32Array;
  /** Whether a line runs beside a block it is there for between a stop and the next: a bit for one BEFORE it, and one for AFTER. */
  readonly beside: Uint8Array;
  /**
   * Where changing at a stop leads: the container that holds the next block the other line runs beside; -1: none. Four
   * for each stop, from `4 * stop` on: for blocks BEFORE that line, back toward its beginning and on toward its end, then
   * the same for blocks AFTER it.
   */
  readonly leads: Int32Array;
  /** The innermost container the other line runs into from each stop, back and on (two for each, from `2 * stop` on); -1: none. */
  readonly into: Int32Array;
  /** The blocks the lines run beside: those of line `l` from `first[l]` to before `first[l + 1]`, in order along it. */
  private readonly sides: { first: Int32Array; lo: Float64Array; hi: Float64Array; region: Int32Array; side: Uint8Array };

  /** `late`: with the blocks and the ends that only a run found, for the wires only it did; the others know nothing of these. */
  constructor(s: Sheet, boxes: Float64Array, all: readonly End[], late: boolean) {
    const room = roomOf(s, boxes, late);
    const ends = all.map((e) => (late || !e.late ? e : undefined));
    const onLine = new Int32Array(ends.length).fill(-1);
    const pieces = [piecesOf(ACROSS, room, ends, onLine), piecesOf(DOWN, room, ends, onLine)] as const;
    const found = crossingsOf(pieces[ACROSS], pieces[DOWN], s.parent.length + 1);
    const n = (this.count = 2 * found.count);
    this.line = new Int32Array(n);
    this.along = new Float64Array(n);
    this.change = new Int32Array(n);
    this.region = new Int32Array(n);
    this.out = new Int32Array(ends.length).fill(-1);
    this.beside = new Uint8Array(n);
    this.leads = new Int32Array(4 * n);

    // the lines, each from its first piece on, and the stops along them
    const at: number[] = [];
    const first: number[] = [0];
    const sides = { line: [] as number[], lo: [] as number[], hi: [] as number[], region: [] as number[], side: [] as number[] };
    const stops = [new Int32Array(found.count), new Int32Array(found.count)];
    let put = 0;
    let across = 0;
    for (const axis of [ACROSS, DOWN] as const) {
      const p = pieces[axis];
      const [from, listed] = listBy(found.piece[axis].subarray(0, found.count), p.at.length);
      const place = axis ? found.y : found.x;
      const lineOf = new Int32Array(p.at.length);
      for (let i = 0; i < p.at.length; i++) {
        if (p.low[i] >= 0) continue;
        const line = at.push(p.at[i]) - 1;
        for (let j = i; j >= 0; j = p.high[j]) {
          lineOf[j] = line;
          for (let k = from[j]; k < from[j + 1]; k++) {
            const c = listed[k];
            this.line[put] = line;
            this.along[put] = place[c];
            this.region[put] = found.region[c];
            stops[axis][c] = put++;
          }
        }
        first.push(put);
      }
      if (axis === ACROSS) across = at.length;
      p.beside.piece.forEach((q, k) => {
        sides.line.push(lineOf[q]);
        sides.lo.push(p.beside.lo[k]);
        sides.hi.push(p.beside.hi[k]);
        sides.region.push(p.region[q]);
        sides.side.push(p.beside.side[k]);
      });
      ends.forEach((e, k) => {
        if (e && axisOf(e) === axis && onLine[k] >= 0) onLine[k] = lineOf[onLine[k]];
      });
    }
    for (let c = 0; c < found.count; c++) {
      this.change[stops[ACROSS][c]] = stops[DOWN][c];
      this.change[stops[DOWN][c]] = stops[ACROSS][c];
    }
    this.across = across;
    this.lines = at.length;
    this.at = Float64Array.from(at);
    this.first = Int32Array.from(first);
    ends.forEach((e, k) => {
      if (!e || onLine[k] < 0) return;
      const way = e.dx + e.dy;
      const step = (e.dx ? e.p.x : e.p.y) + GAP * way;
      const [begin, end] = [first[onLine[k]], first[onLine[k] + 1]];
      for (let q = way > 0 ? begin : end - 1; q >= begin && q < end && this.out[k] < 0; q += way) if (way * (this.along[q] - step) > -2 * SAME) this.out[k] = q;
    });
    const lo = Float64Array.from(sides.lo);
    const [firstSide, listed] = listBy(Int32Array.from(sides.line), this.lines);
    for (let l = 0; l < this.lines; l++) sortBy(listed, lo, firstSide[l], firstSide[l + 1]);
    this.sides = {
      first: firstSide,
      lo: Float64Array.from(listed, (k) => lo[k]),
      hi: Float64Array.from(listed, (k) => sides.hi[k]),
      region: listed.map((k) => sides.region[k]),
      side: Uint8Array.from(listed, (k) => sides.side[k]),
    };
    this.leads.fill(-1);
    this.into = new Int32Array(2 * n).fill(-1);
    for (let l = 0; l < this.lines; l++) {
      for (const side of [BEFORE, AFTER]) this.lead(l, side);
      this.enter(l, s.parent.length);
    }
  }

  /** The stop of line `l` where it crosses line `m`; -1: it does not. */
  crossing(l: number, m: number): number {
    const { at, first, line, along, change } = this;
    let k = first[l];
    for (let hi = first[l + 1]; k < hi; ) {
      const mid = (k + hi) >> 1;
      if (along[mid] < at[m] - SAME) k = mid + 1;
      else hi = mid;
    }
    for (; k < first[l + 1] && along[k] <= at[m] + SAME; k++) if (line[change[k]] === m) return k;
    return -1;
  }

  /** Works out `into` for line `l`; `outside`: the number that stands for no container. */
  private enter(l: number, outside: number): void {
    const { region, change, into, first } = this;
    for (const way of [-1, 1]) {
      let inner = -1;
      for (let k = way > 0 ? first[l + 1] - 2 : first[l] + 1; k >= first[l] && k < first[l + 1]; k -= way) {
        const here = region[k];
        const next = region[k + way];
        // (what holds a container comes before it)
        if (next !== here) inner = next !== outside && (here === outside || next > here) ? Math.max(inner, next) : -1;
        into[2 * change[k] + (way > 0 ? 1 : 0)] = inner;
      }
    }
  }

  /** Works out `beside` and `leads` for the blocks on one side of line `l`. */
  private lead(l: number, side: number): void {
    const { along, change, beside, leads, sides } = this;
    const [begin, end] = [this.first[l], this.first[l + 1]];
    const back = 2 * side;
    const on = back + 1;
    // the stops up to a block lead on to it, unless another comes first
    let from = begin;
    for (let q = sides.first[l]; q < sides.first[l + 1]; q++) {
      if (sides.side[q] !== side) continue;
      const [lo, hi] = [sides.lo[q] + SAME, sides.hi[q] - SAME];
      for (let k = from; k < end && along[k] < hi; k++) {
        if (leads[4 * change[k] + on] < 0) leads[4 * change[k] + on] = sides.region[q];
        if (along[k] <= lo) from = k;
        if (k + 1 < end && along[k + 1] > lo) beside[k] |= 1 << side;
      }
    }
    // and those after it lead back to it
    let last = -1;
    let q = sides.first[l];
    for (let k = begin; k < end; k++) {
      for (; q < sides.first[l + 1] && sides.lo[q] + SAME < along[k]; q++) if (sides.side[q] === side) last = sides.region[q];
      leads[4 * change[k] + back] = last;
    }
  }
}
