/**
 * The shortest clear way for a wire: found on a grid of the lines along the blocks' sides, with as few turns as
 * possible. Slower than the shapes of the pattern (route.ts `drawWire`), so it is kept for the wires those cannot draw
 * without crossing a block or going far.
 *
 * It is an A* search. What is still ahead of a point is known well: the distance, and how many turns it takes at least
 * to come into the other block square to its side (`ahead`), so it goes on along the ways that can still be the best
 * instead of flooding the picture.
 */
import type { Box, Pt } from './model';
import { GAP, stepOut, tidy, TURN_COST, type Obstacles, type Skip, type WireEnd } from './route';

/** Room around the two ends searched first; the whole picture next. */
const MARGIN = 300;
/** Lines of the grid at most (per axis): past it the search is not tried (a huge picture). */
const MAX_LINES = 600;
/** What visiting a point costs, counted in points laid out. */
const VISIT_STEPS = 10;
/**
 * Of two ways as short, with as many turns, the one that turns sooner is taken: along the row of the block the wire
 * goes to, as in the pattern. So a length off that row counts this much more.
 */
const OFF_ROW = 1.0001;
/** Of two points as good, the one nearer the end is visited first. */
const NEARER_FIRST = 1.0000001;

/**
 * What searches cost, as steps: grid points laid out and points visited. The same for the same picture on any
 * machine, so a limit on it (wires.ts) never makes the picture depend on how fast the machine is.
 */
export interface SearchWork {
  steps: number;
}

/** Steps from a grid point that pass through a block: across (to the next column), and down (to the next row). */
const ACROSS = 1;
const DOWN = 2;

/**
 * Lists used by every search again, so that a search costs what it looks at. A grid point stands in two of their
 * places, one per way the wire can run through it: 0 across, 1 up or down.
 */
const seen = { shut: new Uint8Array(0), cost: new Float64Array(0), prev: new Int32Array(0), at: new Uint32Array(0), search: 0 };
/** The points to visit next: a binary heap, the lowest `key` first. */
const next = { key: new Float64Array(1024), state: new Int32Array(1024), size: 0 };

/**
 * The shortest wire between two ends with the fewest turns that passes no block but those of `skip`. Searched near the
 * two ends first, then over the whole picture (`extent`); undefined when no such wire exists. `work` adds up what the
 * searches cost.
 */
export function searchAround(from: WireEnd, to: WireEnd, obstacles: Obstacles, skip: Skip, extent: Box, work?: SearchWork): Pt[] | undefined {
  const x0 = Math.min(from.p.x, to.p.x) - MARGIN;
  const y0 = Math.min(from.p.y, to.p.y) - MARGIN;
  const near: Box = { x: x0, y: y0, w: Math.max(from.p.x, to.p.x) + MARGIN - x0, h: Math.max(from.p.y, to.p.y) + MARGIN - y0 };
  const all: Box = { x: extent.x - 4 * GAP, y: extent.y - 4 * GAP, w: extent.w + 8 * GAP, h: extent.h + 8 * GAP };
  for (const area of [near, all]) {
    const path = search(from, to, area, obstacles, skip, work);
    if (path) return tidy([from.p, ...path, to.p]);
  }
  return undefined;
}

/**
 * The blocks not inside another of them: what is inside a block the wire goes around is out of its way already, and
 * would only add lines to the grid (the blocks of a closed-off container, its title bar).
 */
function outermost(blocks: Box[]): Box[] {
  const big = [...blocks].sort((a, b) => b.w * b.h - a.w * a.h);
  const out: Box[] = [];
  for (const b of big) if (!out.some((o) => b.x >= o.x && b.y >= o.y && b.x + b.w <= o.x + o.w && b.y + b.h <= o.y + o.h)) out.push(b);
  return out;
}

/** The lines of the grid along one axis: those of `at` within lo..hi, in order, each once. */
function linesOf(at: readonly number[], lo: number, hi: number): Float64Array {
  const sorted = Float64Array.from(at).sort();
  let n = 0;
  for (const v of sorted) if (v >= lo && v <= hi && (!n || v !== sorted[n - 1])) sorted[n++] = v;
  return sorted.subarray(0, n);
}

/** The first line past `v` (or at it, when `orAt`). */
function firstPast(lines: Float64Array, v: number, orAt = false): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid] > v || (orAt && lines[mid] === v)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * How far each line of one axis is from the end, as part of what is still to come: the distance, and whether the line is
 * past the end (`behind`: on the side of the block, `side` pointing out of it; 0: the wire does not come in along this axis).
 */
function aheadOf(lines: Float64Array, end: number, side: number): { distance: Float64Array; behind: Uint8Array } {
  return { distance: lines.map((v) => Math.abs(v - end) * NEARER_FIRST), behind: Uint8Array.from(lines, (v) => ((v - end) * side < 0 ? 1 : 0)) };
}

/** Turns a wire takes at least to come in at the end, square to its side, from a line it runs along the axis it comes in on. */
const LEVEL_TURNS = [0, 4 * TURN_COST];
const ALONG_TURNS = 2 * TURN_COST;
/** The same from a line it runs along the other axis. */
const CROSS_TURNS = [TURN_COST, 3 * TURN_COST];

function search(fromEnd: WireEnd, toEnd: WireEnd, area: Box, obstacles: Obstacles, skip: Skip, work?: SearchWork): Pt[] | undefined {
  const from = stepOut(fromEnd);
  const to = stepOut(toEnd);
  const blocks = outermost(obstacles.near(area.x, area.y, area.x + area.w, area.y + area.h, skip));
  const xs = [from.x, to.x, area.x, area.x + area.w];
  const ys = [from.y, to.y, area.y, area.y + area.h];
  for (const b of blocks) {
    xs.push(b.x - GAP, b.x + b.w + GAP);
    ys.push(b.y - GAP, b.y + b.h + GAP);
  }
  const X = linesOf(xs, area.x, area.x + area.w);
  const Y = linesOf(ys, area.y, area.y + area.h);
  const nx = X.length;
  const ny = Y.length;
  if (nx > MAX_LINES || ny > MAX_LINES) return undefined;
  const sx = X.indexOf(from.x);
  const sy = Y.indexOf(from.y);
  const gx = X.indexOf(to.x);
  const gy = Y.indexOf(to.y);
  if (sx < 0 || sy < 0 || gx < 0 || gy < 0) return undefined;
  const n = nx * ny;
  if (seen.shut.length < n) {
    seen.shut = new Uint8Array(2 * n);
    seen.cost = new Float64Array(4 * n);
    seen.prev = new Int32Array(4 * n);
    seen.at = new Uint32Array(4 * n);
    seen.search = 0;
  }
  if (++seen.search === 0xffffffff) {
    seen.at.fill(0);
    seen.search = 1;
  }
  const { shut, cost, prev, at, search: now } = seen;
  shutSteps(shut, X, Y, blocks);
  // no step back from where the wire turns to the block it leaves or comes into: it would run along the block's side
  const start = sy * nx + sx;
  const goal = gy * nx + gx;
  for (const [end, i, col, row] of [
    [fromEnd, start, sx, sy],
    [toEnd, goal, gx, gy],
  ] as const) {
    if (end.dx) {
      if (end.dx < 0 || col > 0) shut[end.dx > 0 ? i - 1 : i] |= ACROSS;
    } else if (end.dy < 0 || row > 0) shut[end.dy > 0 ? i - nx : i] |= DOWN;
  }
  if (work) work.steps += n;

  const inAcross = toEnd.dx !== 0;
  const right = aheadOf(X, to.x, toEnd.dx);
  const down = aheadOf(Y, to.y, toEnd.dy);
  /** What is still to come at least, from a point the wire runs across, or up or down. */
  const ahead = (ix: number, iy: number, way: number) => {
    const rest = right.distance[ix] + down.distance[iy];
    if (inAcross) return rest + (way ? CROSS_TURNS[right.behind[ix]] : iy === gy ? LEVEL_TURNS[right.behind[ix]] : ALONG_TURNS);
    return rest + (way ? (ix === gx ? LEVEL_TURNS[down.behind[iy]] : ALONG_TURNS) : CROSS_TURNS[down.behind[iy]]);
  };
  // a step that ends at a point (`i`, on lines ix and iy) the wire runs through `way`, at cost `c`
  const reach = (state: number, c: number, i: number, ix: number, iy: number, way: number) => {
    const to = 2 * i + way;
    if (at[to] === now && c >= cost[to]) return;
    at[to] = now;
    cost[to] = c;
    prev[to] = state;
    push(to, c + ahead(ix, iy, way));
  };
  next.size = 0;
  // the wire leaves its block square to its side
  const first = 2 * start + (fromEnd.dx ? 0 : 1);
  at[first] = now;
  cost[first] = 0;
  prev[first] = -1;
  push(first, ahead(sx, sy, first & 1));
  while (next.size) {
    const key = next.key[0];
    const state = pop();
    const way = state & 1;
    const i = state >> 1;
    if (work) work.steps += VISIT_STEPS;
    if (i === goal) return trace(state, X, Y);
    const c = cost[state];
    const iy = (i / nx) | 0;
    const ix = i - iy * nx;
    // a better way here was found after this one was put on the list, and has been gone on from
    if (key > c + ahead(ix, iy, way)) continue;
    // off the row (or column) of the block it goes to a length counts a little more
    const across = c + (way ? TURN_COST : 0);
    const perX = inAcross && iy !== gy ? OFF_ROW : 1;
    if (ix > 0 && !(shut[i - 1] & ACROSS)) reach(state, across + (X[ix] - X[ix - 1]) * perX, i - 1, ix - 1, iy, 0);
    if (ix < nx - 1 && !(shut[i] & ACROSS)) reach(state, across + (X[ix + 1] - X[ix]) * perX, i + 1, ix + 1, iy, 0);
    const along = c + (way ? 0 : TURN_COST);
    const perY = !inAcross && ix !== gx ? OFF_ROW : 1;
    if (iy > 0 && !(shut[i - nx] & DOWN)) reach(state, along + (Y[iy] - Y[iy - 1]) * perY, i - nx, ix, iy - 1, 1);
    if (iy < ny - 1 && !(shut[i] & DOWN)) reach(state, along + (Y[iy + 1] - Y[iy]) * perY, i + nx, ix, iy + 1, 1);
  }
  return undefined;
}

/** Marks the steps of the grid that pass through a block (its inside, as route.ts `Obstacles` says). */
function shutSteps(shut: Uint8Array, X: Float64Array, Y: Float64Array, blocks: readonly Box[]): void {
  const nx = X.length;
  const ny = Y.length;
  shut.fill(0, 0, nx * ny);
  const e = 0.5;
  for (const b of blocks) {
    // columns and rows strictly inside the block, and the steps between them that reach into it
    const c0 = firstPast(X, b.x + e);
    const c1 = firstPast(X, b.x + b.w - e, true) - 1;
    const r0 = firstPast(Y, b.y + e);
    const r1 = firstPast(Y, b.y + b.h - e, true) - 1;
    for (let j = r0; j <= r1; j++) for (let i = Math.max(0, c0 - 1); i <= Math.min(nx - 2, c1); i++) shut[j * nx + i] |= ACROSS;
    for (let j = Math.max(0, r0 - 1); j <= Math.min(ny - 2, r1); j++) for (let i = c0; i <= c1; i++) shut[j * nx + i] |= DOWN;
  }
}

/** The points of the way that ends in `state`, from its start. */
function trace(state: number, X: Float64Array, Y: Float64Array): Pt[] {
  const out: Pt[] = [];
  for (let s = state; s >= 0; s = seen.prev[s]) {
    const i = s >> 1;
    out.push({ x: X[i % X.length], y: Y[Math.floor(i / X.length)] });
  }
  return out.reverse();
}

function push(state: number, key: number): void {
  if (next.size === next.key.length) {
    const more = { key: new Float64Array(2 * next.size), state: new Int32Array(2 * next.size) };
    more.key.set(next.key);
    more.state.set(next.state);
    Object.assign(next, more);
  }
  const { key: keys, state: states } = next;
  let k = next.size++;
  while (k > 0) {
    const up = (k - 1) >> 1;
    if (keys[up] <= key) break;
    keys[k] = keys[up];
    states[k] = states[up];
    k = up;
  }
  keys[k] = key;
  states[k] = state;
}

function pop(): number {
  const { key: keys, state: states } = next;
  const top = states[0];
  const n = --next.size;
  const key = keys[n];
  const state = states[n];
  let k = 0;
  for (;;) {
    let c = 2 * k + 1;
    if (c >= n) break;
    if (c + 1 < n && keys[c + 1] < keys[c]) c++;
    if (keys[c] >= key) break;
    keys[k] = keys[c];
    states[k] = states[c];
    k = c;
  }
  keys[k] = key;
  states[k] = state;
  return top;
}
