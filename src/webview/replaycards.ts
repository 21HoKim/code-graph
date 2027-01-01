/**
 * The container cards of a replay (see procbar.ts), at the playhead: what each container had done by then — its calls
 * so far, the threads alive, its calls per second around that moment, running or how it ended — with a marker on its
 * activity line. Before the replay starts (time 0, not playing) the cards show the whole run.
 */
import { endingOf, type EndingKind } from '../core/runtime/ending';
import { SPANS_STEP } from '../core/runtime/trace';
import { atOnce, onceFor } from '../shared/slices';
import { endingText } from './endflag';
import type { ProcCard } from './procbar';
import { threadColor } from './scene/color';
import type { TraceModel } from './traceview';

/** Points of each card's activity line. */
const BUCKETS = 40;

/** How a card shows that its process has ended. */
const STATES: Record<EndingKind, ProcCard['state']> = { crash: 'bad', failed: 'bad', stopped: 'stop', timedOut: 'stop', ok: 'ok', unknown: 'ok' };

interface ProcIndex {
  /** Start times of its recorded calls, in order. */
  starts: number[];
  /** Its threads: first and last moment seen. */
  threads: { id: number; from: number; to: number }[];
  /** Its last recorded moment: running until then. */
  end: number;
  spark: number[];
}

/** Of each process of a run, in their order. */
export const processesOf = onceFor(function* (m: TraceModel): Generator<void, readonly ProcIndex[]> {
  const { procs = [], spans: s } = m.tr;
  const threads = new Map<number, ProcIndex['threads'][number] & { of: ProcIndex }>();
  const out = procs.map((p): ProcIndex => {
    const process: ProcIndex = { starts: [], threads: [], end: 0, spark: new Array<number>(BUCKETS).fill(0) };
    for (const id of p.threads) {
      const thread = { id, from: Infinity, to: -Infinity, of: process };
      threads.set(id, thread);
      process.threads.push(thread);
    }
    return process;
  });
  const inherited = new Set(s.inherited);
  // spans are in start order, so each process's starts are too
  for (let i = 0; i < s.t.length && out.length; i++) {
    if (i % SPANS_STEP === 0) yield;
    const thread = threads.get(s.th[i]);
    if (!thread) continue;
    const process = thread.of;
    process.end = Math.max(process.end, s.end[i]);
    if (!inherited.has(i)) {
      process.starts.push(s.t[i]);
      process.spark[Math.min(BUCKETS - 1, Math.floor((s.t[i] / m.duration) * BUCKETS))]++;
    }
    thread.from = Math.min(thread.from, s.t[i]);
    thread.to = Math.max(thread.to, s.end[i]);
  }
  return out;
});

export class ReplayCards {
  private readonly procs: readonly ProcIndex[];

  constructor(
    private readonly m: TraceModel,
    private readonly t: (key: string, vars?: Record<string, string | number>) => string,
  ) {
    this.procs = atOnce(processesOf(m));
  }

  /** The cards at program time `t`; `whole`: the whole run (before the replay starts). */
  at(t: number, whole: boolean): ProcCard[] {
    const dur = this.m.duration;
    // calls per second over the last moment: a second, or a twentieth of a shorter run
    const win = Math.min(1e9, dur / 20);
    return (this.m.tr.procs ?? []).map((p, i) => {
      const ix = this.procs[i];
      const done = whole || t >= ix.end;
      const ending = endingOf(p.exit);
      const calls = whole ? ix.starts.length : countUpTo(ix.starts, t);
      const alive = whole ? ix.threads : ix.threads.filter((x) => x.from <= t && t <= x.to);
      return {
        name: p.name,
        state: done ? STATES[ending.kind] : 'run',
        status: done ? endingText(ending, this.t) : this.t('procRunning'),
        pid: p.pid,
        threads: alive.length,
        calls,
        rate: done ? undefined : ((calls - countUpTo(ix.starts, t - win)) * 1e9) / win,
        spark: ix.spark,
        at: whole ? undefined : Math.max(0, Math.min(1, t / dur)),
        colors: alive.map((x) => threadColor(x.id)),
      };
    });
  }
}

/** How many of the sorted `xs` are ≤ `t`. */
export function countUpTo(xs: readonly number[], t: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
