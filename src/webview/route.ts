/**
 * Wires drawn without ELK's routing (the compact wiring of large views, a wire ELK left without a route): orthogonal
 * paths that go around the blocks between their two ends.
 *
 * A wire turns once halfway (`elbow` in layout.ts) when nothing stands in its way. When blocks do, other simple shapes
 * are tried, the cheapest first, and the first that passes no block is taken: the bend moved next to either end, the
 * other orientation, then a detour through the free row (or column) beside the ends. When every shape passes some
 * block, the one passing the fewest is kept. A grid of the blocks answers "which blocks does this segment cross", so a
 * view of thousands of wires is routed in tens of milliseconds.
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

/** Whether the axis-parallel segment p–r passes through the inside of `b` (touching its edges is not). */
function through(p: Pt, r: Pt, b: Box): boolean {
  const e = 0.5;
  const lx = b.x + e;
  const hx = b.x + b.w - e;
  const ly = b.y + e;
  const hy = b.y + b.h - e;
  if (p.y === r.y) return p.y > ly && p.y < hy && Math.max(p.x, r.x) > lx && Math.min(p.x, r.x) < hx;
  if (p.x === r.x) return p.x > lx && p.x < hx && Math.max(p.y, r.y) > ly && Math.min(p.y, r.y) < hy;
  // not axis-parallel (not made here): its bounding box
  return Math.max(p.x, r.x) > lx && Math.min(p.x, r.x) < hx && Math.max(p.y, r.y) > ly && Math.min(p.y, r.y) < hy;
}

/** The coordinates with x and y swapped: one routine routes both orientations. */
const flipBox = (b: Box): Box => ({ x: b.y, y: b.x, w: b.h, h: b.w });
const flipPts = (pts: Pt[]): Pt[] => pts.map((p) => ({ x: p.y, y: p.x }));

/** The blocks a segment passes through, in the coordinates the paths are made in. */
type Hits = (p: Pt, r: Pt) => Box[];

/** How many times a detour moves its row past the blocks in its way before giving up. */
const PUSHES = 6;

/** Where a wire leaves `a` through its left or right side and enters `b` through the side facing it. */
function ends(a: Box, b: Box): { s: Pt; e: Pt; dir: 1 | -1 } {
  const fwd = b.x + b.w / 2 >= a.x + a.w / 2;
  return { s: { x: fwd ? a.x + a.w : a.x, y: a.y + a.h / 2 }, e: { x: fwd ? b.x : b.x + b.w, y: b.y + b.h / 2 }, dir: fwd ? 1 : -1 };
}

/** Simple paths sideways: straight across when the ends are level, one turn halfway, the turn next to either end. */
function simple(a: Box, b: Box): Pt[][] {
  const { s, e, dir } = ends(a, b);
  const out: Pt[][] = [];
  const room = (e.x - s.x) * dir;
  if (Math.abs(s.y - e.y) < 1 && room > 0) out.push([s, { x: e.x, y: s.y }]);
  const z = (mx: number): Pt[] => [s, { x: mx, y: s.y }, { x: mx, y: e.y }, e];
  out.push(z((s.x + e.x) / 2));
  if (room > 4 * GAP) out.push(z(s.x + dir * GAP), z(e.x - dir * GAP));
  return out;
}

/**
 * Detours sideways: out of the side, along a free row below or above both ends, into the other's side; the row moved
 * on past the blocks in its way, a few times at most.
 */
function around(a: Box, b: Box, hits: Hits): Pt[][] {
  const { s, e, dir } = ends(a, b);
  const x1 = s.x + dir * GAP;
  const x2 = e.x - dir * GAP;
  const out: Pt[][] = [];
  for (const down of [true, false]) {
    let ym = down ? Math.max(a.y + a.h, b.y + b.h) + GAP : Math.min(a.y, b.y) - GAP;
    for (let k = 0; k < PUSHES; k++) {
      const hit = hits({ x: x1, y: ym }, { x: x2, y: ym });
      if (!hit.length) {
        out.push([s, { x: x1, y: s.y }, { x: x1, y: ym }, { x: x2, y: ym }, { x: x2, y: e.y }, e]);
        break;
      }
      ym = down ? Math.max(...hit.map((h) => h.y + h.h)) + GAP : Math.min(...hit.map((h) => h.y)) - GAP;
    }
  }
  return out;
}

/** Turns, then length: what a path costs among those passing as many blocks. */
function cost(pts: readonly Pt[]): number {
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return (pts.length - 2) * 60 + len;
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
 * The wire from `a` to `b`: `first` (the plain elbow) when it passes no block, else the first path that passes none
 * (simple shapes of both orientations, the elbow's first, then detours), else the one passing the fewest. `skip`: the
 * blocks the wire ends at.
 */
export function routeAround(a: Box, b: Box, first: Pt[], obstacles: Obstacles, skip: ReadonlySet<string>): Pt[] {
  let fewest = obstacles.crossings(first, skip);
  if (fewest === 0) return first;
  let best = first;
  let bestCost = cost(first);
  /** The first of `paths` passing no block, or undefined (keeping the best so far). */
  const pick = (paths: Pt[][]): Pt[] | undefined => {
    for (const raw of paths) {
      const c = tidy(raw);
      const n = obstacles.crossings(c, skip, fewest);
      if (n === 0) return c;
      if (n > fewest) continue;
      const k = cost(c);
      if (n < fewest || k < bestCost) {
        best = c;
        fewest = n;
        bestCost = k;
      }
    }
    return undefined;
  };
  // the same shapes turned a quarter: wires leaving through the top or bottom
  const fa = flipBox(a);
  const fb = flipBox(b);
  const flippedHits: Hits = (p, r) => obstacles.hits({ x: p.y, y: p.x }, { x: r.y, y: r.x }, skip).map(flipBox);
  const sideFirst = first.length < 2 || first[0].y === first[1].y;
  const across = { simple: () => simple(a, b), around: () => around(a, b, (p, r) => obstacles.hits(p, r, skip)) };
  const upDown = { simple: () => simple(fa, fb).map(flipPts), around: () => around(fa, fb, flippedHits).map(flipPts) };
  const [one, two] = sideFirst ? [across, upDown] : [upDown, across];
  return pick(one.simple()) ?? pick(two.simple()) ?? pick(one.around()) ?? pick(two.around()) ?? best;
}

/** Room between two wires that run side by side (ELK's own `elk.spacing.edgeEdge`, layout.ts). */
export const WIRE_GAP = 6;
/** Lanes a shared stretch is split into at most: more wires than that share them, as a cable (a huge view). */
const MAX_LANES = 8;

/**
 * Wires that share a stretch of the same line are moved apart, WIRE_GAP from each other, so that every wire can be
 * followed on its own. Wires drawn by different routers (ELK's, and those drawn around the blocks afterwards) meet on
 * the same rows; ELK keeps its own apart but not from the others.
 *
 * Only the inner segments of a wire move — never the first or the last, which hold its ends on the blocks — and a
 * segment moved stays orthogonal, since the segments before and after it are perpendicular to it and just grow or
 * shrink. Wires leaving one block side by side (the same first point) are left together: they are one cable there.
 * A wire is not moved where it would then pass through a block (`clear`, when given, says whether it does).
 * Every orientation and language goes through here alike; `routes` is changed in place.
 */
export function separateWires(routes: Map<string, Pt[]>, clear?: (id: string, pts: readonly Pt[]) => boolean): void {
  type Seg = { id: string; k: number; lo: number; hi: number; dest: number };
  const rows = new Map<string, Seg[]>();
  for (const [id, pts] of routes) {
    for (let k = 1; k < pts.length - 2; k++) {
      const p = pts[k];
      const r = pts[k + 1];
      const flat = Math.abs(p.y - r.y) < 0.01;
      const tall = Math.abs(p.x - r.x) < 0.01;
      if (flat === tall) continue; // a point, or not orthogonal (a curve of the network style)
      const at = flat ? p.y : p.x;
      const key = `${flat ? 'h' : 'v'}${Math.round(at)}`;
      const end = pts[pts.length - 1];
      const seg = { id, k, lo: Math.min(flat ? p.x : p.y, flat ? r.x : r.y), hi: Math.max(flat ? p.x : p.y, flat ? r.x : r.y), dest: flat ? end.y : end.x };
      const list = rows.get(key);
      if (list) list.push(seg);
      else rows.set(key, [seg]);
    }
  }
  for (const [key, segs] of rows) {
    if (segs.length < 2) continue;
    segs.sort((a, b) => a.lo - b.lo);
    // groups of segments overlapping one another along the line
    let group: Seg[] = [];
    let reach = -Infinity;
    const flush = () => {
      spread(group, key[0] === 'h');
      group = [];
    };
    for (const s of segs) {
      if (group.length && s.lo >= reach - 1) flush();
      group.push(s);
      reach = group.length === 1 ? s.hi : Math.max(reach, s.hi);
    }
    flush();
  }

  function spread(group: Seg[], flat: boolean): void {
    // one wire per place: a wire passing twice, or several wires of one cable, take one
    const byWire = new Map<string, Seg[]>();
    for (const s of group) {
      const start = routes.get(s.id)![0];
      const cable = `${start.x.toFixed(1)},${start.y.toFixed(1)}`;
      const list = byWire.get(cable);
      if (list) list.push(s);
      else byWire.set(cable, [s]);
    }
    if (byWire.size < 2) return;
    // in the order of where they go next, so that they do not cross each other leaving the shared stretch
    const lanes = [...byWire.values()].sort((a, b) => a[0].dest - b[0].dest || (a[0].id < b[0].id ? -1 : 1));
    const n = Math.min(MAX_LANES, lanes.length);
    lanes.forEach((lane, i) => {
      const off = ((Math.floor((i * n) / lanes.length)) - (n - 1) / 2) * WIRE_GAP;
      if (!off) return;
      for (const s of lane) {
        const pts = routes.get(s.id)!;
        const was = [pts[s.k], pts[s.k + 1]];
        for (const j of [s.k, s.k + 1]) pts[j] = flat ? { x: pts[j].x, y: pts[j].y + off } : { x: pts[j].x + off, y: pts[j].y };
        if (clear && !clear(s.id, pts)) [pts[s.k], pts[s.k + 1]] = was;
      }
    });
  }
}

/** What a turn costs in a searched path, in length: a wire with fewer turns is easier to follow. */
const TURN_COST = 60;
/** Room around the two ends searched first; the whole picture next. */
const SEARCH_MARGIN = 300;
/** Lines of the search grid at most (per axis): past it the search is not tried (a huge picture). */
const SEARCH_LINES = 600;

/** Where a wire meets a block: the point on its side, and which way the side faces (1 right, -1 left). */
export interface WireEnd {
  p: Pt;
  side: 1 | -1;
}

/**
 * The shortest wire from `a` to `b` with the fewest turns that passes no block, found on a grid of the lines along the
 * blocks' sides (a GAP away from them): out of the side of `a` facing `b`, into the side of `b` facing `a` — or at the
 * given ends (`from`, `to`: the rows of a block with pins). Searched near the two ends first, then over the whole
 * picture; undefined when no such wire exists. Slower than `routeAround` (whose simple shapes come first), so it is
 * kept for the wires those shapes cannot draw without crossing a block.
 */
export function searchAround(
  a: Box,
  b: Box,
  obstacles: Obstacles,
  skip: ReadonlySet<string>,
  extent: Box,
  from?: WireEnd,
  to?: WireEnd,
): Pt[] | undefined {
  const { s: s0, e: e0, dir } = ends(a, b);
  const s = from?.p ?? s0;
  const e = to?.p ?? e0;
  const s1 = { x: s.x + (from?.side ?? dir) * GAP, y: s.y };
  const e1 = { x: e.x + (to?.side ?? -dir) * GAP, y: e.y };
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  const near: Box = { x: x0 - SEARCH_MARGIN, y: y0 - SEARCH_MARGIN, w: x1 - x0 + 2 * SEARCH_MARGIN, h: y1 - y0 + 2 * SEARCH_MARGIN };
  const all: Box = { x: extent.x - 4 * GAP, y: extent.y - 4 * GAP, w: extent.w + 8 * GAP, h: extent.h + 8 * GAP };
  for (const area of [near, all]) {
    const path = search(s1, e1, area, obstacles, skip);
    if (path) return tidy([s, ...path, e]);
  }
  return undefined;
}

function search(from: Pt, to: Pt, area: Box, obstacles: Obstacles, skip: ReadonlySet<string>): Pt[] | undefined {
  const blocks = obstacles.within(area.x, area.y, area.x + area.w, area.y + area.h);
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
  const start = Y.indexOf(from.y) * nx + X.indexOf(from.x);
  const goal = Y.indexOf(to.y) * nx + X.indexOf(to.x);
  if (start < 0 || goal < 0) return undefined;
  // a state is a grid point and the way the wire runs through it (0 across, 1 up / down)
  const n = nx * Y.length;
  const cost = new Float64Array(2 * n).fill(Infinity);
  const prev = new Int32Array(2 * n).fill(-1);
  const heap = new Heap();
  const h = (i: number) => Math.abs(X[i % nx] - to.x) + Math.abs(Y[Math.floor(i / nx)] - to.y);
  // the wire leaves its block sideways
  cost[2 * start] = 0;
  heap.push(2 * start, h(start));
  const open = new Map<number, boolean>();
  const free = (i: number, j: number): boolean => {
    const key = i < j ? i * n + j : j * n + i;
    let ok = open.get(key);
    if (ok === undefined) {
      const p = { x: X[i % nx], y: Y[Math.floor(i / nx)] };
      const r = { x: X[j % nx], y: Y[Math.floor(j / nx)] };
      ok = obstacles.crossings([p, r], skip, 0) === 0;
      open.set(key, ok);
    }
    return ok;
  };
  let end = -1;
  while (heap.size) {
    const st = heap.pop();
    const i = st >> 1;
    const way = st & 1;
    if (i === goal && way === 0) {
      end = st;
      break;
    }
    const c = cost[st];
    const ix = i % nx;
    const iy = Math.floor(i / nx);
    const steps: [number, number][] = [];
    if (ix > 0) steps.push([i - 1, 0]);
    if (ix < nx - 1) steps.push([i + 1, 0]);
    if (iy > 0) steps.push([i - nx, 1]);
    if (iy < Y.length - 1) steps.push([i + nx, 1]);
    for (const [j, w] of steps) {
      if (!free(i, j)) continue;
      const len = Math.abs(X[j % nx] - X[ix]) + Math.abs(Y[Math.floor(j / nx)] - Y[iy]);
      const next = 2 * j + w;
      const nc = c + len + (w !== way ? TURN_COST : 0);
      if (nc >= cost[next]) continue;
      cost[next] = nc;
      prev[next] = st;
      heap.push(next, nc + h(j));
    }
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
