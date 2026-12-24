/**
 * Every wire of a sheet, drawn around the blocks once those stand. There is one pattern for all of them, whatever the
 * level, the language and the size of the view: a wire leaves its block on the side the signal flows to and comes into
 * the other on the side it flows from (out of the right, into the left; out of the bottom, into the top on a tall
 * screen), turns next to a block, and shares a trunk with the others of its block.
 *
 * Wires run along the free lines of the picture (ways.ts), those that share a place in nets (nets.ts), without needless
 * steps (jogs.ts). In the circuit style each is on a track of its own, with room made for it where there is none
 * (tracks.ts); in the network style each is pulled taut and drawn as a curve.
 */
import { cablesOf, type Cables } from './cables';
import { straighten } from './jogs';
import { HEADER_H } from './labels';
import type { Pt } from './model';
import { Nets, type Joined } from './nets';
import { Obstacles, taut } from './obstacles';
import { ASIDE, CONTAINER, INWARD, RUN_ONLY, type Sheet } from './sheet';
import { Stretches } from './stretches';
import { makeRoom, spaceWires, tightOf, type Scene } from './tracks';
import { Ways, type End } from './ways';

/**
 * What wires go around (obstacles.ts): block i as obstacle i, open containers included, and the title bar of container
 * i as obstacle `n` + i. A wire goes into no block but those holding its ends (`holdingEnds`). `late`: with the blocks
 * only a run found.
 */
export function obstaclesOf(s: Sheet, boxes: Float64Array, late = true): Obstacles {
  const n = s.parent.length;
  const all = new Float64Array(8 * n);
  for (let i = 0; i < n; i++) {
    if (s.kind[i] & ASIDE && !late) continue;
    const [x, y, w, h] = boxes.subarray(4 * i, 4 * i + 4);
    all.set([x, y, w, h], 4 * i);
    if (s.kind[i] & CONTAINER) all.set([x, y, w, Math.min(h, HEADER_H)], 4 * (n + i));
  }
  return new Obstacles(all);
}

/**
 * The blocks a wire may pass into, as obstacles: the containers holding its ends, never its two blocks themselves. Where
 * it runs straight `down` their title bars too, which hide it for as long: from one container into the next below it
 * that is the short way. Across a bar it would be gone for most of its length.
 */
export function holdingEnds(s: Sheet, wire: number, down: boolean): number[] {
  const n = s.parent.length;
  const out: number[] = [];
  for (const end of [s.src[wire], s.dst[wire]])
    for (let i = s.parent[end]; i >= 0; i = s.parent[i]) {
      out.push(i);
      if (down) out.push(n + i);
    }
  return out;
}

/** How many times the wires only a run found are laid again where they find too little room: more changes little. */
const AGAIN = 2;

/** The wires of one sheet. The blocks (`boxes`) move apart where the wires need room, and the picture (`size`) grows by it. */
export class Wiring {
  private readonly ends: End[] = [];
  private readonly joined: Joined;

  constructor(
    private readonly s: Sheet,
    private readonly boxes: Float64Array,
    private readonly size: { width: number; height: number },
  ) {
    const m = s.src.length;
    this.joined = { from: new Int32Array(m), to: new Int32Array(m) };
    const known = new Map<string, number>();
    /** `turned`: the end of a wire drawn the other way round, which is not one with those that go the way they are drawn. */
    const endOf = (block: number, out: boolean, pin: number, turned: boolean, late: boolean): number => {
      const key = `${block} ${out} ${pin} ${turned}`;
      const there = known.get(key);
      if (there !== undefined) return there;
      const fixed = !Number.isNaN(pin);
      // a block with pins has them on its left and right whichever way the picture flows
      const flat = s.dir === 'RIGHT' || fixed;
      const way = out ? 1 : -1;
      const end: End = { p: { x: 0, y: 0 }, dx: flat ? way : 0, dy: flat ? 0 : way, block, row: fixed ? pin : boxes[4 * block + (flat ? 3 : 2)] / 2, fixed, late };
      this.place(end);
      known.set(key, this.ends.length);
      return this.ends.push(end) - 1;
    };
    // the ends the code has first: they are the same with a run and without it
    for (const late of [false, true])
      for (let e = 0; e < m; e++) {
        if (Boolean(s.way[e] & RUN_ONLY) !== late) continue;
        const turned = this.turned(e);
        this.joined.from[e] = endOf(turned ? s.dst[e] : s.src[e], true, turned ? NaN : s.row[e], turned, late);
        this.joined.to[e] = endOf(turned ? s.src[e] : s.dst[e], false, turned ? NaN : s.entry[s.dst[e]], turned, late);
      }
  }

  /** Draws them all: the points of each, from the block it leaves to the one it comes into. A chance to give way between the steps. */
  *draw(): Generator<void, Pt[][]> {
    const { s, boxes } = this;
    const all = Array.from(s.src.keys());
    const late = all.filter((e) => s.way[e] & RUN_ONLY);
    const scene: Scene = { boxes, container: s.kind.map((k) => k & CONTAINER), parent: s.parent, title: HEADER_H };
    // the wires that place the blocks come first, on their own: a run changes nothing about where the blocks stand
    let stretches = yield* this.lay(all.filter((e) => !(s.way[e] & RUN_ONLY)));
    if (s.style === 'circuit') {
      const c = cablesOf(stretches);
      const grown = yield* makeRoom(scene, stretches, c);
      this.size.width += grown.w;
      this.size.height += grown.h;
      stretches.take(c);
    }
    if (late.length) {
      // those only a run found go between them, where the blocks stand by now
      const { ended, at } = stretches;
      ended.end.forEach((k, q) => (this.ends[k].row = at[ended.stretch[q]] - boxes[4 * this.ends[k].block + (this.ends[k].dx ? 1 : 0)]));
      for (const e of this.ends) this.place(e);
      stretches = yield* this.layLate(late, stretches, scene);
    }
    const routes = all.map((e) => this.route(stretches, e));
    if (s.style !== 'network') return routes;
    const obstacles = obstaclesOf(s, boxes);
    return routes.map((pts, e) => taut(pts, obstacles, holdingEnds(s, e, false)));
  }

  /** Lays the wires of the code along the free lines of the picture, in which the blocks only a run found are not there yet. */
  private *lay(wires: readonly number[]): Generator<void, Stretches> {
    const { s, boxes } = this;
    const nets = new Nets(new Ways(s, boxes, this.ends, false), s.parent);
    yield;
    const stretches = new Stretches(this.ends, boxes, s.src.length);
    yield* nets.draw(wires, this.joined, stretches);
    straighten(stretches, obstaclesOf(s, boxes, false), s.parent);
    yield;
    return stretches;
  }

  /**
   * Lays the wires only a run found among those of the code (`there`), which stay as they were drawn, and so do the
   * blocks. Where they find too little room, going there costs more and they are laid again: the ones that have another
   * way to go take it.
   */
  private *layLate(wires: readonly number[], there: Stretches, scene: Scene): Generator<void, Stretches> {
    const { s, boxes } = this;
    const obstacles = obstaclesOf(s, boxes);
    const nets = new Nets(new Ways(s, boxes, this.ends, true), s.parent);
    yield;
    nets.adopt(there, obstacles);
    let least = Infinity;
    let [best, cables]: [Stretches, Cables | undefined] = [there, undefined];
    for (let again = 0; least && again <= AGAIN; again++) {
      const stretches = there.copy();
      yield* nets.draw(wires, this.joined, stretches);
      straighten(stretches, obstacles, s.parent, there.count);
      yield;
      if (s.style === 'network') return stretches;
      const c = cablesOf(stretches);
      const loose = new Uint8Array(c.count).fill(1);
      for (let t = 0; t < there.count; t++) loose[c.of[t]] = 0;
      const { missing, places } = tightOf(scene, stretches, c, loose);
      if (missing < least) [least, best, cables] = [missing, stretches, c];
      nets.avoid(places);
      yield;
    }
    if (cables) {
      yield* spaceWires(scene, best, cables);
      best.take(cables);
    }
    return best;
  }

  /**
   * Whether wire `e` is drawn the other way round and its points turned: one coming into the program from outside
   * itself, as one going out to it, so it runs straight across and not round the circuit (`INWARD`).
   */
  private turned(e: number): boolean {
    const { way, entry, dst } = this.s;
    return (way[e] & INWARD) !== 0 && Number.isNaN(entry[dst[e]]);
  }

  /** Puts an end on the side of its block, `row` along it. */
  private place(e: End): void {
    const [x, y, w, h] = this.boxes.subarray(4 * e.block, 4 * e.block + 4);
    e.p = e.dx ? { x: e.dx > 0 ? x + w : x, y: y + e.row } : { x: x + e.row, y: e.dy > 0 ? y + h : y };
  }

  /** The points of wire `e`, the way it goes. */
  private route(stretches: Stretches, e: number): Pt[] {
    const pts = stretches.points(e);
    return (stretches.far[e] === this.joined.from[e]) !== this.turned(e) ? pts : pts.reverse();
  }
}
