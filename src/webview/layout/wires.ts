/**
 * Every wire of a sheet, drawn around the blocks once those stand: in the one pattern (route.ts), the shortest clear way
 * where the pattern crosses a block or goes far round (`clear`), and in the circuit style each on a track of its own,
 * with room made for it where there is none (tracks.ts).
 */
import { HEADER_H } from './labels';
import type { Box, Pt } from './model';
import { drawWire, Obstacles, taut, wireEnds, type WireEnd } from './route';
import { searchAround, type SearchWork } from './search';
import { ASIDE, CONTAINER, INWARD, RUN_ONLY, type Sheet } from './sheet';
import { joinCable, makeRoom, spaceWires, type Hooks, type Routes, type Scene, type Wire } from './tracks';

/** Times room is made for the wires (tracks.ts), each after the wires the last one moved were drawn again. */
const ROOM_PASSES = 4;
/** A wire is a detour when it is this many times longer than a way around the blocks between its ends (plus DETOUR_SLACK). */
export const DETOUR_RATIO = 1.25;
const DETOUR_SLACK = 150;
/**
 * A wire is a detour too when it goes this far past the box its two ends span (`overshoot`), however long it is: the
 * ratio alone lets a wire across the picture go down and back up a column of blocks of any height.
 */
export const OVERSHOOT_MAX = 40;
/** A detour is drawn again when the shortest clear way is shorter by this much: a few pixels are not worth a new shape. */
const DETOUR_GAIN = 40;
/**
 * What drawing wires again may cost in one layout (search.ts `SearchWork`; some 50,000 steps take a millisecond): a huge
 * view keeps the rest as they are. Counted, not timed, so that the same code is the same picture every time.
 */
const REDRAW_LIMIT = 20_000_000;
/** What trying the simple shapes for one wire costs, in the same steps. */
const SHAPES_STEPS = 2000;
/** Wires drawn between two chances to give way. */
const STEP = 200;

/**
 * What wires go around (route.ts): block i as obstacle i, open containers included, and the title bar of container i as
 * obstacle `n` + i. A wire goes into no block but those holding its ends (`holdingEnds`).
 */
export function obstaclesOf(s: Sheet, boxes: Float64Array): Obstacles {
  const n = s.parent.length;
  const all = new Float64Array(8 * n);
  all.set(boxes);
  for (let i = 0; i < n; i++)
    if (s.kind[i] & CONTAINER) all.set([boxes[4 * i], boxes[4 * i + 1], boxes[4 * i + 2], Math.min(boxes[4 * i + 3], HEADER_H)], 4 * (n + i));
  return new Obstacles(all);
}

/**
 * What wire `e` may pass into: every container holding either of its ends. Not the ends themselves: a wire goes from
 * side to side of them, never across them. In a picture flowing down, a wire comes in from above and passes under the
 * title bars of those containers too (they cover it); flowing right, it keeps clear of them.
 */
export function holdingEnds(s: Sheet, e: number): number[] {
  const out: number[] = [];
  for (const end of [s.src[e], s.dst[e]]) for (let i = s.parent[end]; i >= 0 && !out.includes(i); i = s.parent[i]) out.push(i);
  if (s.dir === 'DOWN') out.push(...out.map((i) => s.parent.length + i));
  return out;
}

/** Length of an orthogonal path. */
function pathLength(pts: readonly Pt[]): number {
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return len;
}

/** How far a wire goes past the box its two ends span (0: never). */
export function overshoot(pts: readonly Pt[]): number {
  const a = pts[0];
  const b = pts[pts.length - 1];
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  let out = 0;
  for (const p of pts) out = Math.max(out, x0 - p.x, p.x - x1, y0 - p.y, p.y - y1);
  return out;
}

/** What drawing the wires cost: the same for the same picture on any machine. */
export interface WireWork extends SearchWork {
  /** Wires searched a way for. */
  searches: number;
  /** Stretches and block edges put in order (tracks.ts). */
  ordered: number;
}

/** The two ends of a wire (route.ts); `back`: they are those of the wire the other way round, to be turned. */
interface Ends {
  from: WireEnd;
  to: WireEnd;
  back: boolean;
}

/** The wires of one sheet. The blocks (`boxes`) move apart where the wires need room, and the picture grows by it. */
export class Wiring {
  readonly routes: Routes;
  private around?: Obstacles;
  private readonly holding: (readonly number[])[] = [];
  private readonly wires: Wire[] = [];
  /** Wires going far round that were drawn the shortest clear way already: once each, as blocks moving apart keep it so. */
  private readonly shortened = new Set<number>();

  constructor(
    private readonly s: Sheet,
    private readonly boxes: Float64Array,
    private readonly size: { width: number; height: number },
    private readonly work: WireWork,
  ) {
    this.routes = Array.from({ length: s.src.length }, () => undefined);
    for (let e = 0; e < s.src.length; e++) {
      this.holding.push(holdingEnds(s, e));
      this.wires.push({ src: s.src[e], dst: s.dst[e], placing: !(s.way[e] & RUN_ONLY), fixedStart: !Number.isNaN(s.row[e]), fixedEnd: !Number.isNaN(s.entry[s.dst[e]]) });
    }
  }

  /** Draws them all; a chance to give way between the steps. */
  *draw(): Generator<void> {
    const { s, routes } = this;
    const placing = (e: number) => this.wires[e].placing;
    if (s.style === 'network') {
      yield* this.drawMissing(() => true);
      yield* this.clear(() => true);
      routes.forEach((pts, e) => (routes[e] = taut(pts!, this.obstacles, this.holding[e])));
      return;
    }
    // room for every wire, and a track of its own (tracks.ts). The wires that place the blocks come first, on their
    // own: only they make room, so a run moves no block; those only a run found are drawn once the blocks stand.
    yield* this.drawMissing(placing);
    yield* this.clear(placing);
    const scene: Scene = { boxes: this.boxes, container: s.kind.map((k) => k & CONTAINER), title: HEADER_H, apart: s.kind.map((k) => k & ASIDE) };
    const crossings = (e: number, pts: readonly Pt[]) => this.obstacles.crossings(pts, this.holding[e]);
    const hooks: Hooks = {
      redraw: (broken) => {
        for (const e of broken) routes[e] = this.pattern(e);
      },
      crossings,
      clear: (x0, y0, x1, y1) => this.obstacles.clear(x0, y0, x1, y1),
      moved: () => (this.around = undefined),
      ordered: (n) => (this.work.ordered += n),
    };
    // once blocks moved apart, wires that pass a block or go the long way now are drawn again, and need room too
    for (let round = 0; round < ROOM_PASSES; round++) {
      const grown = yield* makeRoom(scene, routes, this.wires, hooks);
      if (!grown.w && !grown.h) break;
      this.size.width += grown.w;
      this.size.height += grown.h;
      this.around = undefined;
      if (!(yield* this.clear(placing))) break;
    }
    yield* this.drawMissing(() => true);
    yield* this.clear((e) => !placing(e));
    for (let e = 0; e < routes.length; e++) if (!placing(e)) joinCable(e, routes, crossings);
    yield* spaceWires(scene, routes, this.wires, hooks);
  }

  private get obstacles(): Obstacles {
    return (this.around ??= obstaclesOf(this.s, this.boxes));
  }

  private box(i: number): Box {
    const b = this.boxes;
    return { x: b[4 * i], y: b[4 * i + 1], w: b[4 * i + 2], h: b[4 * i + 3] };
  }

  /**
   * Where wire `e` leaves its block and comes into the other. One coming into the program from outside itself is drawn
   * as one going out to it, then turned (`INWARD`): straight across, not round the circuit.
   */
  private ends(e: number): Ends {
    const { s } = this;
    const a = this.box(s.src[e]);
    const b = this.box(s.dst[e]);
    const row = (v: number) => (Number.isNaN(v) ? undefined : v);
    const into = row(s.entry[s.dst[e]]);
    if (into === undefined && s.way[e] & INWARD) return { ...wireEnds(b, a, s.dir), back: true };
    return { ...wireEnds(a, b, s.dir, row(s.row[e]), into), back: false };
  }

  /** Wire `e` in the one pattern. */
  private pattern(e: number): Pt[] {
    const { from, to, back } = this.ends(e);
    const pts = drawWire(from, to, this.obstacles, this.holding[e]);
    return back ? pts.reverse() : pts;
  }

  /** Every wire (of those `only` lets in) without a route yet: in the one pattern. */
  private *drawMissing(only: (e: number) => boolean): Generator<void> {
    let drawn = 0;
    for (let e = 0; e < this.routes.length; e++) {
      if (this.routes[e] || !only(e)) continue;
      this.routes[e] = this.pattern(e);
      if (++drawn % STEP === 0) yield;
    }
  }

  /** The room all blocks take. */
  private extent(): Box {
    const b = this.boxes;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < b.length; i += 4) {
      x0 = Math.min(x0, b[i]);
      y0 = Math.min(y0, b[i + 1]);
      x1 = Math.max(x1, b[i] + b[i + 2]);
      y1 = Math.max(y1, b[i + 1] + b[i + 3]);
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** A wire longer than any way between its blocks needs to be, or going far past its ends: drawn again if it can be shorter. */
  private isDetour(e: number, pts: readonly Pt[]): boolean {
    const { boxes: b, s } = this;
    const [i, j] = [4 * s.src[e], 4 * s.dst[e]];
    return overshoot(pts) > OVERSHOOT_MAX || pathLength(pts) > DETOUR_RATIO * (Math.abs(b[i] - b[j]) + Math.abs(b[i + 1] - b[j + 1])) + DETOUR_SLACK;
  }

  /**
   * Wires drawn again, the shortest way between their two blocks that passes no block (search.ts):
   *
   *   - a wire through a block other than those holding its ends (`holdingEnds`): the shapes of the pattern (route.ts
   *     `drawWire`) keep the one passing the fewest blocks when every shape passes some, and a block that moved to make
   *     room may stand in the way of a wire drawn before;
   *   - a detour (`isDetour`): a wire sent around the whole picture (a layered layout puts callers before callees; a
   *     call the other way, a class calling a helper in a folder placed before it, a callback, leaves its block on the
   *     far side and comes round every container in between), or one going far past its two ends, down a column of
   *     blocks and back up when the way past their other end is short. Drawn again when the shortest clear way is
   *     shorter by DETOUR_GAIN, the farthest round first.
   *
   * Wires through blocks come first, up to REDRAW_LIMIT; only the wires `only` lets in. A wire of a block with pins
   * keeps its rows (out at its call's row, in at the title). Every level and language alike. Returns how many were
   * drawn again.
   */
  private *clear(only: (e: number) => boolean): Generator<void, number> {
    const { routes, work } = this;
    const through: number[] = [];
    const long: { e: number; past: number }[] = [];
    routes.forEach((pts, e) => {
      if (!pts || pts.length < 2 || !only(e)) return;
      if (this.obstacles.crossings(pts, this.holding[e], 0) > 0) through.push(e);
      else if (!this.shortened.has(e) && this.isDetour(e, pts)) long.push({ e, past: overshoot(pts) });
    });
    if (!through.length && !long.length) return 0;
    long.sort((a, b) => b.past - a.past);
    const extent = this.extent();
    let changed = 0;
    let drawn = 0;
    for (const [list, crossing] of [
      [through, true],
      [long.map((x) => x.e), false],
    ] as const)
      for (const e of list) {
        if (work.steps > REDRAW_LIMIT) return changed;
        if (++drawn % STEP === 0) yield;
        work.steps += SHAPES_STEPS;
        const pts = this.shortest(e, extent);
        if (!crossing) this.shortened.add(e);
        if (!crossing && pathLength(routes[e]!) <= pathLength(pts) + DETOUR_GAIN) continue;
        routes[e] = pts;
        changed++;
      }
    return changed;
  }

  /** Wire `e` in the pattern, or, when that passes a block or goes far round, the shortest clear way if there is a shorter one. */
  private shortest(e: number, extent: Box): Pt[] {
    const pts = this.pattern(e);
    const blocked = this.obstacles.crossings(pts, this.holding[e], 0) > 0;
    if (!blocked && !this.isDetour(e, pts)) return pts;
    const { from, to, back } = this.ends(e);
    this.work.searches++;
    const found = searchAround(from, to, this.obstacles, this.holding[e], extent, this.work);
    if (!found || (!blocked && pathLength(found) >= pathLength(pts))) return pts;
    return back ? found.reverse() : found;
  }
}
