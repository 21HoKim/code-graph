/**
 * The wires as the straight stretches they are made of. Those of a net (nets.ts) hang together as a tree: each goes
 * over into the next on the way to the place its wires share, so what several of them share is there once. The corners
 * of a wire are where its stretches meet: a stretch that moves takes them along, and every turn stays square.
 */
import type { Cables } from './cables';
import type { Pt } from './model';
import { ACROSS, type Axis, type End } from './ways';

/** Wires' ends are kept this far from the corners of their block. */
export const CORNER = 6;

/** The points of a path without those that repeat, or lie on a straight part of it. */
function tidy(pts: readonly Pt[]): Pt[] {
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

export class Stretches {
  /** The way each runs, and its place across that. */
  readonly axis: Axis[] = [];
  readonly at: number[] = [];
  /** The one each goes over into; -1: it ends where the wires of its net all do. */
  readonly into: number[] = [];
  /** The end (by its place in `ends`) the wires of its net share. */
  readonly hub: number[] = [];
  /** The ends of wires on them: which one is on which stretch. */
  readonly ended = { stretch: [] as number[], end: [] as number[] };
  /** Per wire the stretch it begins with, seen from the end it does not share with its net, and that end; -1: not drawn yet. */
  readonly first: Int32Array;
  readonly far: Int32Array;

  constructor(
    readonly ends: readonly End[],
    readonly boxes: Float64Array,
    wires: number,
  ) {
    this.first = new Int32Array(wires).fill(-1);
    this.far = new Int32Array(wires).fill(-1);
  }

  get count(): number {
    return this.at.length;
  }

  add(axis: Axis, at: number, into: number, hub: number): number {
    this.axis.push(axis);
    this.into.push(into);
    this.hub.push(hub);
    return this.at.push(at) - 1;
  }

  /** Puts an end of wires on a stretch. */
  end(stretch: number, end: number): void {
    this.ended.stretch.push(stretch);
    this.ended.end.push(end);
  }

  /** All of them once more: what changes in the one is not in the other. */
  copy(): Stretches {
    const { axis, at, into, hub, ended, first, far } = this;
    const lists = { axis: axis.slice(), at: at.slice(), into: into.slice(), hub: hub.slice(), ended: { stretch: ended.stretch.slice(), end: ended.end.slice() }, first: first.slice(), far: far.slice() };
    return Object.assign(new Stretches(this.ends, this.boxes, 0), lists);
  }

  /** Makes stretches part of others: `one[t]` is the one `t` is part of from now on, itself when it stays. */
  join(one: Int32Array): void {
    const { axis, at, into, hub, ended, first } = this;
    // those that stay are numbered anew, in the order they have
    const now = new Int32Array(one.length);
    let n = 0;
    for (let t = 0; t < one.length; t++) if (one[t] === t) now[t] = n++;
    const nowOf = (t: number) => (t < 0 ? t : now[one[t]]);
    for (let t = 0; t < one.length; t++) {
      if (one[t] !== t) continue;
      const k = now[t];
      [axis[k], at[k], into[k], hub[k]] = [axis[t], at[t], nowOf(into[t]), hub[t]];
    }
    for (const list of [axis, at, into, hub]) list.length = n;
    ended.stretch.forEach((t, k) => (ended.stretch[k] = nowOf(t)));
    first.forEach((t, e) => (first[e] = nowOf(t)));
  }

  /** From where to where each runs, between what it meets. */
  runs(): { lo: Float64Array; hi: Float64Array } {
    const { at, into, ended } = this;
    const lo = new Float64Array(this.count).fill(Infinity);
    const hi = new Float64Array(this.count).fill(-Infinity);
    const reach = (t: number, v: number) => {
      if (v < lo[t]) lo[t] = v;
      if (v > hi[t]) hi[t] = v;
    };
    into.forEach((u, t) => {
      if (u < 0) return;
      reach(t, at[u]);
      reach(u, at[t]);
    });
    ended.stretch.forEach((t, k) => reach(t, this.side(ended.end[k])));
    return { lo, hi };
  }

  /** Where an end of wires is along the stretch that leaves it: the side of its block. */
  side(end: number): number {
    const e = this.ends[end];
    const b = this.boxes;
    const i = 4 * e.block;
    return e.dx ? b[i] + (e.dx > 0 ? b[i + 2] : 0) : b[i + 1] + (e.dy > 0 ? b[i + 3] : 0);
  }

  /** From where to where across its direction the stretch that leaves an end may be: a pin's row, or anywhere along the side. */
  reach(end: number): [number, number] {
    const e = this.ends[end];
    const b = this.boxes;
    const q = 4 * e.block + (e.dx ? 1 : 0);
    if (e.fixed) return [b[q] + e.row, b[q] + e.row];
    const room = Math.min(CORNER, b[q + 2] / 2);
    return [b[q] + room, b[q] + b[q + 2] - room];
  }

  /** The places the cables came to, for the stretches they are made of. */
  take({ of, at }: Cables): void {
    for (let t = 0; t < this.count; t++) this.at[t] = at[of[t]];
  }

  /** The points of wire `e`, from the end it does not share with its net. */
  points(e: number): Pt[] {
    const { axis, at, into } = this;
    const point = (t: number, along: number): Pt => (axis[t] === ACROSS ? { x: along, y: at[t] } : { x: at[t], y: along });
    let t = this.first[e];
    const pts = [point(t, this.side(this.far[e]))];
    for (let u = into[t]; u >= 0; u = into[t]) {
      pts.push(point(t, at[u]));
      t = u;
    }
    pts.push(point(t, this.side(this.hub[t])));
    return tidy(pts);
  }
}
