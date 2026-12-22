/**
 * Wire tracks: every wire of the circuit style can be followed on its own. Wires that run side by side are kept
 * WIRE_GAP apart, and every wire is kept WIRE_GAP from the blocks it passes, at every level, in every language and
 * at every size of the view.
 *
 * Two steps, run on orthogonal routes (wires.ts):
 *
 *   - `makeRoom`: where a channel between blocks holds more wires than fit, the picture is cut across that channel and
 *     the far side moved on (blocks past the cut move, containers across it grow). Wires and blocks keep their order and
 *     the routes stay orthogonal. Only the wires that place the blocks are counted, so the wires only a run found never
 *     move a block: the code alone, a live run and its replay show the circuit in the same place.
 *   - `spaceWires`: each straight stretch of a wire is moved across its own direction to a track: as near as it can stay
 *     to where it was drawn, never nearer than WIRE_GAP to another wire beside it or to a block. A wire's end slides
 *     along the side of its block when that side has room (not a pin, whose row is fixed).
 *
 * Both work one direction at a time (horizontal stretches, then vertical ones): the stretches and the block edges
 * beside them are ordered across that direction, and the neighbours in that order are kept apart (lanes.ts). `makeRoom`
 * finds where that cannot be done (`shortages`); `spaceWires` places the stretches, each as near as it can to where it
 * was (`settle`).
 *
 * The points of a route are its own: they are moved in place.
 */
import { H, lanesOf, settle, shortages, SIDE_BY_SIDE, sideRange, V, WIRE_GAP, type Dir, type Lanes, type Origin, type Scene, type Shortage, type Wire } from './lanes';
import type { Pt } from './model';

export { WIRE_GAP, type Scene, type Wire } from './lanes';

/** Times `makeRoom` looks again for channels short of room, after cutting some: each cut stretches other wires. */
const ROOM_ROUNDS = 4;
/** How far from where it was drawn a wire's track may be for one drawn later to join it: a few wires had to pass between. */
const CABLE_REACH = 6 * WIRE_GAP;

/** What the layout lends the two steps. */
export interface Hooks {
  /** Draws again the wires a cut left broken. */
  redraw: (wires: ReadonlySet<number>) => void;
  /** How many blocks a part of wire `w` passes through, apart from those holding its ends. */
  crossings?: (w: number, pts: readonly Pt[]) => number;
  /** Whether no side of a block is in the rectangle: what moves inside it passes the same blocks as before. */
  clear?: (x0: number, y0: number, x1: number, y1: number) => boolean;
  /** Blocks moved: whatever was worked out from where they stood is to be worked out again. */
  moved?: () => void;
  /** So many stretches and block edges were put in order: what the two steps cost. */
  ordered?: (n: number) => void;
}

/** The route of each wire, by its place in the list of wires; one not drawn yet has none. */
export type Routes = (Pt[] | undefined)[];

/** Points that repeat, or carry on in the same direction, dropped; the same list when there are none. */
function tidy(pts: Pt[]): Pt[] {
  const repeats = (p: Pt, r: Pt) => Math.abs(p.x - r.x) < 0.01 && Math.abs(p.y - r.y) < 0.01;
  const carriesOn = (a: Pt, b: Pt, c: Pt) => (Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - c.x) < 0.01) || (Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - c.y) < 0.01);
  let k = 1;
  while (k < pts.length && !repeats(pts[k - 1], pts[k]) && (k < 2 || !carriesOn(pts[k - 2], pts[k - 1], pts[k]))) k++;
  if (k >= pts.length) return pts;
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out.at(-1);
    if (last && repeats(last, p)) continue;
    const prev = out.at(-2);
    if (prev && last && carriesOn(prev, last, p)) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

function tidyAll(routes: Routes): void {
  routes.forEach((pts, w) => {
    if (pts) routes[w] = tidy(pts);
  });
}

/** Moves the stretches of item `i` to `to` across the direction: their two points, and so their ends along their sides. */
function moveTo(d: Dir, lanes: Lanes, i: number, to: number, routes: Routes): void {
  for (let s = lanes.first[i]; s < lanes.first[i + 1]; s++) {
    const pts = routes[lanes.wire[s]]!;
    const k = lanes.at[s];
    pts[k][d.pos] = to;
    pts[k + 1][d.pos] = to;
  }
}

/**
 * The stretches of one direction to their tracks. A move that would take a wire through more blocks is not made: where
 * there is no room for all (wires only a run found), a wire stays nearer than WIRE_GAP.
 */
function spacePass(d: Dir, lanes: Lanes, routes: Routes, hooks?: Hooks): void {
  const places = settle(lanes);
  const { crossings, clear } = hooks ?? {};
  // the blocks passed by the stretches that move and those either side of them (which grow or shrink)
  const passed = (i: number) => {
    let n = 0;
    for (let s = lanes.first[i]; s < lanes.first[i + 1]; s++) {
      const k = lanes.at[s];
      n += crossings!(lanes.wire[s], routes[lanes.wire[s]]!.slice(Math.max(0, k - 1), k + 3));
    }
    return n;
  };
  for (let i = 0; i < lanes.stretches; i++) {
    const was = lanes.pos[i];
    if (Math.abs(places[i] - was) <= 0.01) continue;
    const to = Math.round(places[i] * 10) / 10;
    const lo = Math.min(was, to);
    const hi = Math.max(was, to);
    const free = !crossings || (clear && (d.horizontal ? clear(lanes.lo[i], lo, lanes.hi[i], hi) : clear(lo, lanes.lo[i], hi, lanes.hi[i])));
    const before = free ? 0 : passed(i);
    moveTo(d, lanes, i, to, routes);
    if (!free && passed(i) > before) moveTo(d, lanes, i, was, routes);
  }
}

/**
 * Every stretch of every wire to a track: WIRE_GAP from the wires beside it and from the blocks it passes, as near as
 * it can be to where it was drawn. Horizontal stretches first, then vertical ones, twice: moving one direction
 * lengthens or shortens the other. A chance to give way between them.
 */
export function* spaceWires(scene: Scene, routes: Routes, wires: readonly Wire[], hooks?: Hooks): Generator<void> {
  tidyAll(routes);
  for (const d of [H, V, H, V]) {
    const lanes = lanesOf(d, scene, routes, wires, false);
    hooks?.ordered?.(lanes.count);
    spacePass(d, lanes, routes, hooks);
    yield;
  }
  tidyAll(routes);
}

/** How far the stretches of two routes after their points `k` and `q` run side by side in direction `d` (below 0: they do not). */
function besides(d: Dir, a: readonly Pt[], k: number, b: readonly Pt[], q: number): number {
  if (Math.abs(b[q][d.pos] - b[q + 1][d.pos]) >= 0.01) return -1;
  const [a0, a1, b0, b1] = [a[k][d.along], a[k + 1][d.along], b[q][d.along], b[q + 1][d.along]];
  return Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1));
}

/**
 * Wire `w`, drawn when the others are on their tracks already, onto the tracks of those that leave its block with it or
 * come into the other with it: where it runs beside one of them the two are one cable, which takes the room of one
 * wire. (Drawn together they lie on one line from the start.)
 */
export function joinCable(w: number, routes: Routes, crossings: NonNullable<Hooks['crossings']>): void {
  const pts = routes[w]!;
  const same = (p: Pt, r: Pt) => Math.abs(p.x - r.x) < 0.01 && Math.abs(p.y - r.y) < 0.01;
  const cable = routes.filter((r): r is Pt[] => !!r && r !== pts && (same(r[0], pts[0]) || same(r.at(-1)!, pts.at(-1)!)));
  // (the first and the last stretch lie where the wire leaves and comes in)
  for (let k = 1; k + 2 < pts.length; k++) {
    const d = Math.abs(pts[k].y - pts[k + 1].y) < 0.01 ? H : V;
    const was = pts[k][d.pos];
    let to = was;
    let nearest = CABLE_REACH;
    for (const r of cable)
      for (let q = 1; q + 2 < r.length; q++) {
        const off = Math.abs(r[q][d.pos] - was);
        if (off < nearest && besides(d, pts, k, r, q) > SIDE_BY_SIDE) [to, nearest] = [r[q][d.pos], off];
      }
    if (to === was) continue;
    const before = crossings(w, pts);
    pts[k][d.pos] = pts[k + 1][d.pos] = to;
    if (crossings(w, pts) > before) pts[k][d.pos] = pts[k + 1][d.pos] = was;
  }
}

/**
 * Where a cut at `c` across the direction moves an edge or side bound: a leaf moves whole when its middle is past the
 * cut, a container moves when it starts past the cut and grows when it is across it. True when it moves.
 */
const moves = (o: Origin, c: number, scene: Scene, d: Dir) => movesUntil(o, scene, d) >= c;

/** The last place a cut may go and still move `o` (it moves for every cut at or before this). */
function movesUntil(o: Origin, scene: Scene, d: Dir): number {
  if (o.box < 0) return o.pos;
  const start = scene.boxes[4 * o.box + d.start];
  const size = scene.boxes[4 * o.box + d.size];
  if (!scene.container[o.box]) return start + size / 2;
  return o.kind === 'end' ? start + size : start;
}

interface Cut {
  at: number;
  by: number;
}

/**
 * Cuts the picture across the direction at each of `cuts` and moves what is past a cut on by its `by`: blocks and
 * containers as `moves` says, route points past it, and a wire's end with its leaf. Returns the wires whose route no
 * longer holds (a straight wire between a leaf that moved and one that did not): they are drawn again.
 */
function cutAcross(d: Dir, cuts: readonly Cut[], scene: Scene, routes: Routes, wires: readonly Wire[]): Set<number> {
  const sorted = [...cuts].sort((a, b) => a.at - b.at);
  const at = Float64Array.from(sorted, (c) => c.at);
  const sum = new Float64Array(at.length + 1);
  sorted.forEach((c, k) => (sum[k + 1] = sum[k] + c.by));
  /** How far a point at `v` moves: the cuts at or before it. */
  const shift = (v: number) => sum[countBelow(at, v, true)];
  const { boxes, container } = scene;
  /** How far each leaf moved. */
  const leafShift = new Float64Array(container.length);
  for (let i = 0; i < container.length; i++) {
    const start = boxes[4 * i + d.start];
    const size = boxes[4 * i + d.size];
    const by = shift(container[i] ? start : start + size / 2);
    if (container[i]) boxes[4 * i + d.size] = size + shift(start + size) - by;
    else leafShift[i] = by;
    boxes[4 * i + d.start] = start + by;
  }
  const broken = new Set<number>();
  wires.forEach((w, i) => {
    const pts = routes[i];
    if (!pts || pts.length < 2) return;
    const n = pts.length;
    const ends = [pts[0], pts[1], pts[n - 2], pts[n - 1]].map((p) => p[d.pos]);
    for (const p of pts) p[d.pos] += shift(p[d.pos]);
    // a wire's end goes with its leaf, and the stretch leaving it square goes along
    const follow = (end: Pt, wasEnd: number, next: Pt, wasNext: number, box: number) => {
      if (box < 0 || container[box]) return;
      const diff = leafShift[box] - shift(wasEnd);
      if (!diff) return;
      end[d.pos] += diff;
      if (Math.abs(wasEnd - wasNext) > 0.01) return;
      // a straight wire between two blocks: its other end cannot follow
      if (n === 2) broken.add(i);
      else next[d.pos] = end[d.pos];
    };
    follow(pts[0], ends[0], pts[1], ends[1], w.src);
    follow(pts[n - 1], ends[3], pts[n - 2], ends[2], w.dst);
  });
  return broken;
}

/** How many values of the sorted `list` are below `v`, or at it when `orAt`. */
function countBelow(list: Float64Array, v: number, orAt = false): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (orAt ? list[mid] <= v : list[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Where leaves start and end across the direction, each in order. */
interface Straddle {
  starts: Float64Array;
  ends: Float64Array;
}

/** How many leaves straddle `c` (start before it, end after it). */
const straddling = (s: Straddle, c: number) => countBelow(s.starts, c) - countBelow(s.ends, c, true);

/** The place in (lo, hi] that the fewest leaves straddle (their wires' ends need care there), nearest the middle. */
function quietest(lo: number, hi: number, s: Straddle): number {
  const marks = [hi];
  for (const list of [s.starts, s.ends]) marks.push(...list.subarray(countBelow(list, lo, true), countBelow(list, hi, true)));
  marks.sort((a, b) => a - b);
  const middle = (lo + hi) / 2;
  let best = hi;
  let fewest = straddling(s, hi);
  let prev = lo;
  for (const m of marks) {
    // just at a mark, or halfway to the mark before
    for (const c of [m, (prev + m) / 2]) {
      const n = straddling(s, c);
      if (n < fewest || (n === fewest && Math.abs(c - middle) < Math.abs(best - middle))) [best, fewest] = [c, n];
    }
    prev = m;
  }
  return best;
}

/**
 * Wires' ends that cannot all have a place of their own on a side of a leaf (more of them than the side has room for
 * at WIRE_GAP) are joined there: those leaving it become one cable, and those coming into it another, beside it.
 * `joined`: the leaves that need it.
 */
function joinEnds(d: Dir, joined: ReadonlySet<number>, scene: Scene, routes: Routes, wires: readonly Wire[]): void {
  type End = { box: number; pts: Pt[]; end: number; next: number; out: boolean };
  /** The ends on each side of each leaf. */
  const sides = new Map<string, End[]>();
  wires.forEach((w, i) => {
    const pts = routes[i];
    if (!pts || pts.length < 2 || w.src === w.dst) return;
    const n = pts.length;
    for (const e of [
      { box: w.src, end: 0, next: 1, out: true, fixed: w.fixedStart },
      { box: w.dst, end: n - 1, next: n - 2, out: false, fixed: w.fixedEnd },
    ]) {
      // an end that leaves its side square, and may move along it
      if (!joined.has(e.box) || e.fixed || !sideRange(scene.boxes, e.box, pts[e.end], d) || Math.abs(pts[e.end][d.pos] - pts[e.next][d.pos]) > 0.01) continue;
      const side = `${e.box} ${Math.round(pts[e.end][d.along])}`;
      (sides.get(side) ?? sides.set(side, []).get(side)!).push({ box: e.box, pts, end: e.end, next: e.next, out: e.out });
    }
  });
  for (const ends of sides.values()) {
    const { box } = ends[0];
    const mid = scene.boxes[4 * box + d.start] + scene.boxes[4 * box + d.size] / 2;
    const both = ends.some((e) => e.out) && ends.some((e) => !e.out);
    for (const e of ends) {
      const to = mid + (both ? (e.out ? -WIRE_GAP / 2 : WIRE_GAP / 2) : 0);
      for (const j of [e.end, e.next]) e.pts[j][d.pos] = to;
    }
  }
}

/**
 * Room where `short` says it lacks, across direction `d`: cuts widening the channels (see `cutAcross`), and the ends
 * on a side of a leaf short of room joined (see `joinEnds`). Adds what the picture grew by to `grown`; true when
 * anything changed.
 */
function widen(d: Dir, short: Shortage[], scene: Scene, routes: Routes, wires: readonly Wire[], hooks: Hooks, grown: { w: number; h: number }): boolean {
  const starts: number[] = [];
  const ends: number[] = [];
  scene.container.forEach((container, i) => {
    if (container || scene.apart?.[i]) return;
    starts.push(scene.boxes[4 * i + d.start]);
    ends.push(scene.boxes[4 * i + d.start] + scene.boxes[4 * i + d.size]);
  });
  const leaves: Straddle = { starts: Float64Array.from(starts).sort(), ends: Float64Array.from(ends).sort() };
  const cuts: Cut[] = [];
  const joined = new Set<number>();
  for (const s of [...short].sort((a, b) => b.amount - a.amount)) {
    // a cut between the two that keeps `from` where it is and moves `to` on
    const lo = Math.max(s.from.pos, movesUntil(s.from, scene, d));
    const hi = Math.min(s.to.pos, movesUntil(s.to, scene, d));
    const by = Math.ceil(s.amount);
    const fits = (c: number) => c > lo && c <= hi && !moves(s.from, c, scene, d) && moves(s.to, c, scene, d);
    const shared = cuts.find((x) => fits(x.at));
    if (shared) shared.by = Math.max(shared.by, by);
    else if (hi > lo) {
      const at = quietest(lo, hi, leaves);
      if (fits(at)) cuts.push({ at, by });
    } else if (s.from.box === s.to.box && s.from.kind === 'side' && s.to.kind === 'side') joined.add(s.from.box);
  }
  if (joined.size) joinEnds(d, joined, scene, routes, wires);
  if (cuts.length) {
    const broken = cutAcross(d, cuts, scene, routes, wires);
    for (const c of cuts) grown[d.horizontal ? 'h' : 'w'] += c.by;
    hooks.moved?.();
    if (broken.size) hooks.redraw(broken);
    tidyAll(routes);
  }
  return cuts.length > 0 || joined.size > 0;
}

/**
 * Room for every wire that places the blocks: where a channel or the side of a leaf is short of room, it is widened
 * (see `widen`). The wires that place the blocks are put on their tracks as it goes (`spacePass`), since moving the
 * stretches of one direction lengthens those of the other; a few rounds, until every channel has room, with a chance
 * to give way between the steps. Returns how much wider and taller the picture got.
 */
export function* makeRoom(scene: Scene, routes: Routes, wires: readonly Wire[], hooks: Hooks): Generator<void, { w: number; h: number }> {
  const grown = { w: 0, h: 0 };
  const lanesNow = (d: Dir) => {
    const lanes = lanesOf(d, scene, routes, wires, true);
    hooks.ordered?.(lanes.count);
    return lanes;
  };
  tidyAll(routes);
  for (let round = 0; round < ROOM_ROUNDS; round++) {
    let changed = false;
    for (const d of [H, V]) {
      let lanes = lanesNow(d);
      const short = shortages(lanes);
      if (short.length && widen(d, short, scene, routes, wires, hooks, grown)) {
        changed = true;
        lanes = lanesNow(d);
      }
      spacePass(d, lanes, routes, hooks);
      yield;
    }
    if (!changed) break;
  }
  return grown;
}
