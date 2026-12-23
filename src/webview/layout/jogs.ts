/**
 * Steps taken out of the wires: where one steps aside and goes on, and nothing keeps the part before the step from
 * running on the line of the part after it (or the other way round), the two are one stretch. The free lines (ways.ts)
 * lie beside blocks, so a wire along two blocks of slightly different sizes, or from one container into another, would
 * step from line to line otherwise.
 */
import { listBy } from './order';
import type { Obstacles } from './obstacles';
import type { Stretches } from './stretches';
import { WIRE_GAP } from './lanes';
import { ACROSS } from './ways';

/** Times the wires are gone over: a step taken out can make room for the next to be. */
const ROUNDS = 2;

/**
 * Takes the steps out of the wires, those of the stretches from `since` on: what comes before stays where it is.
 * `parent`: the container that holds each block, -1 for none (a container comes before what it holds).
 */
export function straighten(st: Stretches, obstacles: Obstacles, parent: Int32Array, since = 0): void {
  for (let round = 0; round < ROUNDS; round++) {
    const one = stepsOf(st, obstacles, parent, since);
    if (!one) return;
    st.join(one);
  }
}

/** Goes over every step once. Returns per stretch the one it is part of now; undefined: there was none to take out. */
function stepsOf(st: Stretches, obstacles: Obstacles, parent: Int32Array, since: number): Int32Array | undefined {
  const n = st.count;
  const { axis, at, into, ended } = st;
  const [kids, kid] = listBy(Int32Array.from(into, (u) => (u < 0 ? n : u)), n + 1);
  const [endsOf, endOn] = listBy(Int32Array.from(ended.stretch), n);
  /** How many stretches leave each end of wires. */
  const leaving = new Int32Array(st.ends.length);
  for (const end of ended.end) leaving[end]++;
  const { lo, hi } = st.runs();
  const holding = holdingAll(st, parent);
  /** The containers every wire on a stretch may pass: those around the end they share, and those around all the others. */
  const within = (t: number): number[] => {
    const out: number[] = [];
    for (let c = parent[st.ends[st.hub[t]].block]; c >= 0; c = parent[c]) out.push(c);
    for (let c = holding[t]; c >= 0; c = parent[c]) out.push(c);
    return out;
  };
  /** Whether stretch `t` can go over to the line at `to`: no block is in the way, and its ends can go along. */
  const slides = (t: number, to: number): boolean => {
    if (t < since) return false;
    for (let q = endsOf[t]; q < endsOf[t + 1]; q++) {
      const end = ended.end[endOn[q]];
      const [least, most] = st.reach(end);
      if (leaving[end] > 1 || to < least || to > most) return false;
    }
    return obstacles.slides(axis[t] === ACROSS, lo[t], hi[t], at[t], to, within(t), WIRE_GAP);
  };
  const one = Int32Array.from({ length: n }, (_, t) => t);
  /** The stretches that do not run from `lo` to `hi` any more. */
  const changed = new Uint8Array(n);
  let found = false;
  for (let before = since; before < n; before++) {
    const step = into[before];
    if (step < 0 || into[step] < 0) continue;
    const after = into[step];
    if (changed[before] || changed[step] || changed[after]) continue;
    /** Whether nothing else is on the step: it goes with them then. */
    const alone = kids[step + 1] - kids[step] === 1 && endsOf[step + 1] === endsOf[step];
    if (!slides(before, at[after])) {
      if (!alone || !slides(after, at[before])) continue;
      at[after] = at[before];
      if (into[after] >= 0) changed[into[after]] = 1;
      for (let q = kids[after]; q < kids[after + 1]; q++) changed[kid[q]] = 1;
    }
    for (let q = kids[before]; q < kids[before + 1]; q++) changed[kid[q]] = 1;
    changed[before] = changed[step] = changed[after] = 1;
    one[before] = after;
    if (alone) one[step] = after;
    found = true;
  }
  return found ? one : undefined;
}

/** Per stretch the innermost container that holds the far ends of all wires on it; -1: none does. */
function holdingAll(st: Stretches, parent: Int32Array): Int32Array {
  const { into, ended, hub } = st;
  const NONE = -2;
  const out = new Int32Array(st.count).fill(NONE);
  const both = (a: number, b: number): number => {
    if (a === NONE) return b;
    // (what holds a container comes before it)
    while (a !== b) {
      if (a > b) a = parent[a];
      else b = parent[b];
    }
    return a;
  };
  ended.stretch.forEach((begin, k) => {
    if (ended.end[k] === hub[begin]) return;
    let c = parent[st.ends[ended.end[k]].block];
    for (let t = begin; t >= 0; t = into[t]) {
      const now = both(out[t], c);
      if (now === out[t]) break;
      out[t] = c = now;
    }
  });
  return out;
}
