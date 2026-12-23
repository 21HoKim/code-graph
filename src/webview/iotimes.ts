/**
 * When a run's data went out to the outside and came in, for a replay to show it flowing: the moves of ioMoves
 * (core/runtime/runio.ts) as one list in time order, asked per frame by a binary search.
 *
 * The trace tells when the bytes of a connection were moved. Of files, and of what else it does not tell, it has the
 * first and the last time of each operation and how many there were. In between, they are spread over the calls of the
 * function that did them: one that sends each time it is called sends when it is called.
 */
import type { IoMove } from '../core/runtime/runio';
import type { RunTrace } from '../core/runtime/trace';

/** Times kept for a whole run: more than a replay can show, few enough to build at once. */
const MAX_TIMES = 200_000;

export class IoTimes {
  private readonly t: Float64Array;
  /** which of `moves` each time belongs to */
  private readonly move: Int32Array;

  constructor(
    readonly moves: IoMove[],
    tr: RunTrace,
  ) {
    const each = Math.max(1, Math.floor(MAX_TIMES / Math.max(1, moves.length)));
    const calls = callsOf(moves.filter((m) => !m.at), tr);
    const times: number[] = [];
    const of: number[] = [];
    moves.forEach((m, k) => {
      for (const t of m.at ? thinned(m.at, each) : spread(m, calls.get(key(m.fn, m.th)) ?? [], tr, Math.min(m.n, each))) {
        times.push(t);
        of.push(k);
      }
    });
    const order = Int32Array.from(times, (_, i) => i).sort((a, b) => times[a] - times[b]);
    this.t = Float64Array.from(order, (i) => times[i]);
    this.move = Int32Array.from(order, (i) => of[i]);
  }

  /** The moves (indices into `moves`) made in (a, b], each once, at most `max`. */
  in(a: number, b: number, max: number): Set<number> {
    const out = new Set<number>();
    for (let i = after(this.t, a); i < this.t.length && this.t[i] <= b && out.size < max; i++) out.add(this.move[i]);
    return out;
  }
}

const key = (fn: number, th: number) => fn * 65536 + th;

/** The calls of each function that moved something, per thread, in time order. */
function callsOf(moves: IoMove[], tr: RunTrace): Map<number, number[]> {
  const out = new Map<number, number[]>(moves.map((m) => [key(m.fn, m.th), []]));
  const s = tr.spans;
  if (out.size) for (let i = 0; i < s.t.length; i++) out.get(key(s.fn[i], s.th[i]))?.push(i);
  return out;
}

/** At most `max` of the times, evenly picked. */
function thinned(at: number[], max: number): number[] {
  if (at.length <= max) return at;
  return Array.from({ length: max }, (_, i) => at[Math.floor((i * at.length) / max)]);
}

/** `n` times between the move's first and last: shared among the calls running then, evenly inside each. */
function spread(m: IoMove, calls: number[], tr: RunTrace, n: number): number[] {
  const s = tr.spans;
  const spans = calls.filter((i) => s.t[i] <= m.last && s.end[i] >= m.first).map((i) => [Math.max(s.t[i], m.first), Math.min(s.end[i], m.last)]);
  const out: number[] = [];
  if (spans.length < 2) {
    for (let j = 0; j < n; j++) out.push(n === 1 ? m.first : m.first + ((m.last - m.first) * j) / (n - 1));
    return out;
  }
  for (let j = 0; j < n; j++) {
    const at = (j * spans.length) / n;
    const [from, to] = spans[Math.floor(at)];
    out.push(from + (to - from) * (at - Math.floor(at)));
  }
  return out;
}

/** Index of the first time after `t` in a sorted list. */
function after(list: Float64Array, t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
