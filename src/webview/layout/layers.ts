/**
 * Layers: which blocks of a frame come before which. The signal flows from one layer to the next, so most wires should
 * lead on to a later one; the rest, which have to come back round, are as few and stand for as little as can be found.
 *
 * What counts is how much a wire stands for (`Sheet.weight`), not how many wires there are: that is the same whether a
 * block is closed or open, so opening one does not turn the picture around.
 */
import { NONE, type Frame, type Ports } from './frames';
import { listBy } from './order';

/** Times every block goes to where most of its wires are the shortest: those it is wired to move as well. */
const ROUNDS = 6;

export interface Layers {
  /** The layer of each block of the frame; NONE: it is in no net. */
  of: Int32Array;
  count: number;
}

/** What a frame's nets join, wire by wire: a block, one its net goes to, and how much it stands for. */
interface Joins {
  from: Int32Array;
  to: Int32Array;
  weight: Float64Array;
  /** The joins of each block: those that leave it, from `leaving[k]` to before `leaving[k + 1]` in `leavingList`, and those that come to it. */
  leaving: Int32Array;
  leavingList: Int32Array;
  coming: Int32Array;
  comingList: Int32Array;
}

function joinsOf({ held, nets }: Frame): Joins {
  const [from, to, weight]: [number[], number[], number[]] = [[], [], []];
  for (const net of nets)
    for (let i = 0; net.from !== NONE && i < net.to.length; i++) {
      from.push(net.from);
      to.push(net.to[i]);
      weight.push(net.weight[i]);
    }
  const [a, b] = [Int32Array.from(from), Int32Array.from(to)];
  const [leaving, leavingList] = listBy(a, held.length);
  const [coming, comingList] = listBy(b, held.length);
  return { from: a, to: b, weight: Float64Array.from(weight), leaving, leavingList, coming, comingList };
}

/**
 * The blocks in an order in which most of what the wires stand for leads on: what nothing comes to goes first and what
 * nothing leaves goes last, again and again; where all that is left goes round in circles, the block more leaves than
 * comes to is next.
 */
function inOrder(j: Joins, n: number): Int32Array {
  const [out, into] = [new Float64Array(n), new Float64Array(n)];
  for (let q = 0; q < j.from.length; q++) {
    out[j.from[q]] += j.weight[q];
    into[j.to[q]] += j.weight[q];
  }
  /** Blocks nothing comes to any more, and those nothing leaves. */
  const begins: number[] = [];
  const ends: number[] = [];
  for (let k = n - 1; k >= 0; k--) (into[k] <= 0 ? begins : out[k] <= 0 ? ends : []).push(k);
  const taken = new Uint8Array(n);
  /** The block that more leaves than comes to, out of those left. */
  const best = (): number => {
    let most = NONE;
    for (let k = 0; k < n; k++) if (!taken[k] && (most === NONE || out[k] - into[k] > out[most] - into[most])) most = k;
    return most;
  };
  const order = new Int32Array(n);
  for (let [first, last] = [0, n]; first < last; ) {
    const atEnd = !begins.length && ends.length > 0;
    const k = begins.pop() ?? ends.pop() ?? best();
    if (taken[k]) continue;
    taken[k] = 1;
    order[atEnd ? --last : first++] = k;
    for (let q = j.leaving[k]; q < j.leaving[k + 1]; q++) {
      const [b, w] = [j.to[j.leavingList[q]], j.weight[j.leavingList[q]]];
      if ((into[b] -= w) <= 0) begins.push(b);
    }
    for (let q = j.coming[k]; q < j.coming[k + 1]; q++) {
      const [a, w] = [j.from[j.comingList[q]], j.weight[j.comingList[q]]];
      if ((out[a] -= w) <= 0) ends.push(a);
    }
  }
  return order;
}

/**
 * The layers of a frame. `last`: blocks that stand after all the others, whatever they are wired to. Says of every port
 * in the frame whether the rest of its net lies on the side it is on (`Ports.faces`); of the frame's own container that
 * has to be known.
 */
export function layersOf(frame: Frame, ports: Ports, last: (block: number) => boolean): Layers {
  const n = frame.held.length;
  const joins = joinsOf(frame);
  const order = inOrder(joins, n);
  const rank = new Int32Array(n);
  order.forEach((k, r) => (rank[k] = r));

  // every wire leads from the block that comes first in that order: a layer on from there at least
  const of = new Int32Array(n);
  const each = (k: number, before: (q: number, other: number) => void, after: (q: number, other: number) => void) => {
    for (let i = joins.leaving[k]; i < joins.leaving[k + 1]; i++) {
      const q = joins.leavingList[i];
      const b = joins.to[q];
      (rank[b] < rank[k] ? before : after)(q, b);
    }
    for (let i = joins.coming[k]; i < joins.coming[k + 1]; i++) {
      const q = joins.comingList[i];
      const a = joins.from[q];
      (rank[a] < rank[k] ? before : after)(q, a);
    }
  };
  const none = () => {};
  let most = 0;
  for (const k of order) {
    each(k, (_, a) => (of[k] = Math.max(of[k], of[a] + 1)), none);
    most = Math.max(most, of[k]);
  }

  // a block that may stand in several goes to the side more of its wires pull it to
  const pull = new Float64Array(n);
  const wired = new Uint8Array(n);
  for (const { from, to, weight, comesIn, goesOut, outside } of frame.nets) {
    if (from !== NONE) wired[from] = 1;
    for (const k of to) wired[k] = 1;
    if (from !== NONE && goesOut !== NONE && ports.faces[goesOut]) pull[from] += outside;
    if (from === NONE && comesIn !== NONE && ports.faces[comesIn]) to.forEach((k, i) => (pull[k] -= weight[i]));
  }
  for (let round = 0; round < ROUNDS; round++)
    for (let i = 0; i < n; i++) {
      const k = order[round % 2 ? i : n - 1 - i];
      let [least, furthest, force] = [0, most, pull[k]];
      each(
        k,
        (q, a) => {
          least = Math.max(least, of[a] + 1);
          force -= joins.weight[q];
        },
        (q, b) => {
          furthest = Math.min(furthest, of[b] - 1);
          force += joins.weight[q];
        },
      );
      if (force) of[k] = force > 0 ? furthest : least;
    }

  const isLast = frame.held.map((i) => last(i));
  for (let k = 0; k < n; k++) {
    if (isLast[k]) of[k] = most + 1;
    else if (!wired[k]) of[k] = NONE;
  }
  // without the layers nothing is left in
  const used = [...new Set(of)].filter((l) => l !== NONE).sort((a, b) => a - b);
  const now = new Map(used.map((l, i) => [l, i]));
  for (let k = 0; k < n; k++) if (of[k] !== NONE) of[k] = now.get(of[k])!;

  for (const { from, leaves, to, enters, comesIn, goesOut } of frame.nets) {
    if (from !== NONE) ports.faces[leaves] = Number((goesOut !== NONE && ports.faces[goesOut] > 0) || to.some((k) => of[k] > of[from]));
    to.forEach((k, i) => (ports.faces[enters[i]] = from !== NONE ? Number(of[from] < of[k]) : comesIn !== NONE ? ports.faces[comesIn] : 0));
  }
  return { of, count: used.length };
}
