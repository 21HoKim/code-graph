/**
 * Which stretches of the wires move as one. The wires that leave a block together are one cable there, and so are
 * those that come into one together: where stretches of theirs lie on one line, and only wires of that one end run where
 * they do, they are drawn as one line and take the room of one. All others get a track of their own (tracks.ts).
 */
import { listBy } from './order';
import type { Stretches } from './stretches';
import { ACROSS, DOWN } from './ways';

/** Stretches shorter than this beside each other are a crossing, not wires running side by side. */
export const SIDE_BY_SIDE = 1;
/** Places nearer than this are on one line. */
const SAME = 0.05;

/** The stretches as they move, those of one cable together. */
export interface Cables {
  count: number;
  /** The way each runs, and its place across that. */
  axis: Uint8Array;
  at: Float64Array;
  /** Its place among those on the same line: which lies first is decided by where they turn off (`untangle`). */
  rank: Int32Array;
  /** Where cables meet: `a` runs across and `b` down. */
  a: Int32Array;
  b: Int32Array;
  /** The ends of wires on them. */
  ended: { cable: Int32Array; end: Int32Array };
  /** The cable of each stretch. */
  of: Int32Array;
}

/**
 * What keeps stretch `part` in its cable: it is over, where stretch `over` leaves it, before other wires come into the
 * cable by stretch `by`. The two are on one line as drawn, so this is a matter of their order there: `way` tells which
 * is to come first (1: `over`, -1: `by`).
 */
interface Turn {
  part: number;
  over: number;
  by: number;
  way: number;
}

/** A stretch as wires of one end take it: from where to where it runs, and between where only they run on it. */
interface Part {
  stretch: number;
  lo: number;
  hi: number;
  own: [number, number];
  /** Which way it leads away from that end, and by what stretches other wires come in where it is not theirs alone any more. */
  way: number;
  joined: number[];
}

/** The stretches in cables, which move on their own from here on (`untangle` put them in order). */
export function cablesOf(st: Stretches): Cables {
  const n = st.count;
  const { axis, at, into, hub, ended } = st;
  const { lo, hi } = st.runs();
  // what comes into each stretch, and the ends on each
  const [kids, kid] = listBy(Int32Array.from(into, (u) => (u < 0 ? n : u)), n + 1);
  const [endsOf, endOn] = listBy(Int32Array.from(ended.stretch), n);

  // the stretches of each end's wires: the whole net that shares the end, and of every other net the way from the end
  // as far as its wire runs alone
  const parts: Part[][] = [];
  const put = (end: number, p: Part) => (parts[end] ??= []).push(p);
  for (let t = 0; t < n; t++) put(hub[t], { stretch: t, lo: lo[t], hi: hi[t], own: [lo[t], hi[t]], way: 0, joined: [] });
  ended.stretch.forEach((begin, k) => {
    const end = ended.end[k];
    if (hub[begin] === end) return;
    let from = st.side(end);
    for (let t = begin, last = -1; t >= 0; last = t, from = at[t], t = into[t]) {
      const to = into[t] < 0 ? st.side(hub[t]) : at[into[t]];
      const way = Math.sign(to - from) || 1;
      // where the first of the other wires come in, and by what: they all go on together from there
      let own = to;
      let joined: number[] = [];
      const join = (v: number, by: number) => {
        const sooner = (own - v) * way;
        if (sooner > SAME) [own, joined] = [v, [by]];
        else if (sooner >= -SAME) joined.push(by);
        // (from the other side to where this one goes over into the next)
        else if (!joined.length) joined.push(into[t]);
      };
      for (let q = kids[t]; q < kids[t + 1]; q++) if (kid[q] !== last) join(at[kid[q]], kid[q]);
      for (let q = endsOf[t]; q < endsOf[t + 1]; q++) if (ended.end[endOn[q]] !== end && ended.end[endOn[q]] !== hub[t]) join(st.side(ended.end[endOn[q]]), -1);
      if ((own - from) * way <= SAME) break;
      put(end, { stretch: t, lo: lo[t], hi: hi[t], own: [Math.min(from, own), Math.max(from, own)], way, joined });
      if (joined.length) break;
    }
  });

  // those on one line that run beside each other, only wires of the end where they do: one cable
  const first = Int32Array.from({ length: n }, (_, t) => t);
  const taken = new Uint8Array(n);
  const turns: Turn[] = [];
  /** The stretches that `t` meets at the place `v` along it. */
  const metAt = (t: number, v: number): number[] => {
    const out = Array.from(kid.subarray(kids[t], kids[t + 1]));
    if (into[t] >= 0) out.push(into[t]);
    return out.filter((q) => Math.abs(at[q] - v) < SAME);
  };
  parts.forEach((list) => {
    if (list.length < 2) return;
    list.sort((p, q) => axis[p.stretch] - axis[q.stretch] || at[p.stretch] - at[q.stretch] || p.lo - q.lo || p.stretch - q.stretch);
    for (let from = 0, to = 1; from < list.length; from = to++) {
      const { stretch } = list[from];
      while (to < list.length && axis[list[to].stretch] === axis[stretch] && at[list[to].stretch] - at[stretch] < SAME) to++;
      if (to - from < 2) continue;
      for (const cable of together(list.slice(from, to), taken)) {
        const lead = Math.min(...cable.map((p) => p.stretch));
        for (const p of cable) {
          first[p.stretch] = lead;
          taken[p.stretch] = 1;
          // others come in where another part of the cable is over: that is to be over first
          for (const by of p.joined)
            for (const q of by < 0 ? [] : cable) {
              const end = p.way > 0 ? q.hi : q.lo;
              if (q === p || Math.abs(end - at[by]) > 2 * SAME) continue;
              for (const over of metAt(q.stretch, end)) if (over !== by) turns.push({ part: q.stretch, over, by, way: p.way });
            }
        }
      }
    }
  });
  return untangle(listed(st, first), st, turns);
}

/** The parts of one line, all of wires of one end, in cables of two and more. `taken`: whether a stretch is in one at its other end. */
function together(line: readonly Part[], taken: Uint8Array): Part[][] {
  const cables: Part[][] = [];
  for (const p of line) {
    if (taken[p.stretch]) continue;
    const fits = cables.find((cable) => {
      let beside = false;
      for (const q of cable) {
        const from = Math.max(p.lo, q.lo);
        const to = Math.min(p.hi, q.hi);
        if (to - from <= SIDE_BY_SIDE) continue;
        if (from < Math.max(p.own[0], q.own[0]) - SAME || to > Math.min(p.own[1], q.own[1]) + SAME) return false;
        beside = true;
      }
      return beside;
    });
    if (fits) fits.push(p);
    else cables.push([p]);
  }
  return cables.filter((cable) => cable.length > 1);
}

/** The cables as lists; `first`: per stretch the first one of its cable. */
function listed(st: Stretches, first: Int32Array): Cables {
  const lead = Array.from(first.keys()).filter((t) => first[t] === t);
  const count = lead.length;
  const of = new Int32Array(st.count);
  lead.forEach((t, i) => (of[t] = i));
  for (let t = 0; t < st.count; t++) of[t] = of[first[t]];
  const a: number[] = [];
  const b: number[] = [];
  const known = new Set<number>();
  st.into.forEach((u, t) => {
    if (u < 0) return;
    const [x, y] = st.axis[t] === ACROSS ? [of[t], of[u]] : [of[u], of[t]];
    if (known.has(x * count + y)) return;
    known.add(x * count + y);
    a.push(x);
    b.push(y);
  });
  return {
    count,
    axis: Uint8Array.from(lead, (t) => st.axis[t]),
    at: Float64Array.from(lead, (t) => st.at[t]),
    rank: new Int32Array(count),
    a: Int32Array.from(a),
    b: Int32Array.from(b),
    ended: { cable: Int32Array.from(st.ended.stretch, (t) => of[t]), end: Int32Array.from(st.ended.end) },
    of,
  };
}

/** From where to where each cable runs, between what it meets; `beyond`: how much further than its corners it counts to run. */
export function runsOf(c: Cables, st: Stretches, beyond = 0, at: Float64Array = c.at): { lo: Float64Array; hi: Float64Array } {
  const lo = new Float64Array(c.count).fill(Infinity);
  const hi = new Float64Array(c.count).fill(-Infinity);
  const reach = (i: number, v: number, more: number) => {
    if (v - more < lo[i]) lo[i] = v - more;
    if (v + more > hi[i]) hi[i] = v + more;
  };
  for (let k = 0; k < c.a.length; k++) {
    reach(c.a[k], at[c.b[k]], beyond);
    reach(c.b[k], at[c.a[k]], beyond);
  }
  const { cable, end } = c.ended;
  for (let k = 0; k < cable.length; k++) reach(cable[k], st.side(end[k]), 0);
  return { lo, hi };
}

/** What a place in the order on a line is worth in length: enough to tell two apart, too little to reach the next line. */
export const FINE = 1e-4;

/** What wires on one line that share no end count for, in crossings. */
const OVERLAP = 1000;

/**
 * Puts cables that lie on one line in the order that makes the fewest crossings when they are spread over tracks: one
 * that turns off to the low side lies on that side of those that go on. The lines down are gone over after those across:
 * what turns off at the same place goes by the order there. Where the order cannot keep a cable one (`turns`), the part
 * that other wires would run on gets a cable of its own, beside it. Returns the cables as they are then.
 */
function untangle(c: Cables, st: Stretches, turns: readonly Turn[]): Cables {
  const { a, b, at, rank, of } = c;
  const fine = at.slice();
  /** Which cables have to come before which others, and those that are among them. */
  const sooner = new Set<number>();
  const bound = new Uint8Array(c.count);
  for (const { over, by, way } of turns) {
    const [p, q] = way > 0 ? [of[over], of[by]] : [of[by], of[over]];
    if (p === q) continue;
    sooner.add(p * c.count + q);
    bound[p] = bound[q] = 1;
  }
  const order = Array.from(at.keys());
  order.sort((p, q) => c.axis[p] - c.axis[q] || at[p] - at[q] || p - q);
  for (const axis of [ACROSS, DOWN] as const) {
    const { lo, hi } = runsOf(c, st, 0, fine);
    // the cables of the other direction that each meets
    const [met, places] = listBy(axis ? b : a, c.count);
    const others = axis ? a : b;
    /** Where a cable turns off to one side of its line, or to the other. */
    const offs = (i: number, side: -1 | 1): number[] => {
      const out: number[] = [];
      for (let k = met[i]; k < met[i + 1]; k++) {
        const o = others[places[k]];
        if (side < 0 ? lo[o] < at[i] - 0.5 : hi[o] > at[i] + 0.5) out.push(fine[o]);
      }
      return out;
    };
    for (let from = 0, to = 1; from < order.length; from = to++) {
      while (to < order.length && c.axis[order[to]] === c.axis[order[from]] && at[order[to]] - at[order[from]] < SAME) to++;
      if (to - from < 2 || c.axis[order[from]] !== axis) continue;
      const line = order.slice(from, to);
      const low = line.map((i) => offs(i, -1));
      const high = line.map((i) => offs(i, 1));
      const crossed = (list: readonly number[], i: number) => {
        let k = 0;
        for (const v of list) if (v > lo[i] && v < hi[i]) k++;
        return k;
      };
      /** What `p` before `q` costs: the crossings where `p` turns off to the high side across `q`, and `q` to the low side across `p`. */
      const cost = (p: number, q: number) => crossed(high[p], line[q]) + crossed(low[q], line[p]) + (sooner.has(line[q] * c.count + line[p]) ? OVERLAP : 0);
      const placed: number[] = [];
      for (let g = 0; g < line.length; g++) {
        // the best place among those there, the last of those as good
        let here = 0;
        let best = 0;
        let place = placed.length;
        for (let k = placed.length - 1; k >= 0; k--) {
          const o = placed[k];
          if ((hi[line[o]] <= lo[line[g]] || lo[line[o]] >= hi[line[g]]) && !(bound[line[o]] && bound[line[g]])) continue;
          here += cost(g, o) - cost(o, g);
          if (here < best) [best, place] = [here, k];
        }
        placed.splice(place, 0, g);
      }
      placed.forEach((g, r) => {
        rank[line[g]] = r;
        fine[line[g]] = at[line[g]] + r * FINE;
      });
    }
  }
  const missed = turns.filter(({ over, by, way }) => (fine[of[by]] - fine[of[over]]) * way < 0);
  return missed.length ? split(c, st, missed) : c;
}

/** The cables without the parts that could not stay in theirs (`missed`): those of each are a cable of their own, on the side of it they leave it to. */
function split(c: Cables, st: Stretches, missed: readonly Turn[]): Cables {
  const { lo } = st.runs();
  /** Per stretch that goes the side it goes to; 0: it stays. */
  const side = new Int8Array(st.count);
  for (const { part, over } of missed) side[part] = lo[over] < st.at[part] - 0.5 ? -1 : 1;
  const lead = new Map<number, number>();
  const first = c.of.map((i, t) => {
    const group = 2 * i + (side[t] ? 1 : 0);
    if (!lead.has(group)) lead.set(group, t);
    return lead.get(group)!;
  });
  const out = listed(st, first);
  first.forEach((l, t) => l === t && (out.rank[out.of[t]] = 2 * c.rank[c.of[t]] + side[t]));
  return out;
}
