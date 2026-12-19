/**
 * The container cards of a replay (see procbar.ts), at the playhead: what each container had done by then — its calls
 * so far, the threads alive, its calls per second around that moment, running or how it ended — with a marker on its
 * activity line. Before the replay starts (time 0, not playing) the cards show the whole run.
 */
import { endingOf } from '../core/runtime/ending';
import type { RunTrace } from '../core/runtime/trace';
import type { ProcCard } from './procbar';
import type { TraceModel } from './traceview';
import { threadColor } from './traceview';

/** Points of each card's activity line. */
const BUCKETS = 40;

interface ProcIndex {
  /** Start times of its recorded calls, in order. */
  starts: number[];
  /** Its threads: first and last moment seen. */
  threads: { id: number; from: number; to: number }[];
  /** Its last recorded moment: running until then. */
  end: number;
  spark: number[];
}

export class ReplayCards {
  private procs: ProcIndex[];

  constructor(
    private tr: RunTrace,
    private m: TraceModel,
    private t: (key: string, vars?: Record<string, string | number>) => string,
  ) {
    const list = tr.procs ?? [];
    const procOf = new Map<number, number>();
    list.forEach((p, i) => p.threads.forEach((th) => procOf.set(th, i)));
    const dur = Math.max(1, m.duration);
    this.procs = list.map((p) => ({ starts: [], threads: p.threads.map((id) => ({ id, from: Infinity, to: -Infinity })), end: 0, spark: new Array<number>(BUCKETS).fill(0) }));
    const thIndex = new Map<number, { from: number; to: number }>();
    this.procs.forEach((p) => p.threads.forEach((x) => thIndex.set(x.id, x)));
    const s = tr.spans;
    // spans are in start order, so each process's starts are too
    for (let i = 0; i < s.t.length; i++) {
      const pi = procOf.get(s.th[i]);
      if (pi === undefined) continue;
      const p = this.procs[pi];
      p.starts.push(s.t[i]);
      p.end = Math.max(p.end, s.end[i]);
      p.spark[Math.min(BUCKETS - 1, Math.floor((s.t[i] / dur) * BUCKETS))]++;
      const th = thIndex.get(s.th[i])!;
      th.from = Math.min(th.from, s.t[i]);
      th.to = Math.max(th.to, s.end[i]);
    }
  }

  /** The cards at program time `t`; `whole`: the whole run (before the replay starts). */
  at(t: number, whole: boolean): ProcCard[] {
    const dur = Math.max(1, this.m.duration);
    // calls per second over the last moment: a second, or a twentieth of a shorter run
    const win = Math.min(1e9, dur / 20);
    return (this.tr.procs ?? []).map((p, i) => {
      const ix = this.procs[i];
      const done = whole || t >= ix.end;
      const [state, status] = done ? this.ending(p.exit) : (['run', this.t('procRunning')] as [ProcCard['state'], string]);
      const calls = whole ? ix.starts.length : countUpTo(ix.starts, t);
      const alive = whole ? ix.threads : ix.threads.filter((x) => x.from <= t && t <= x.to);
      return {
        name: p.name,
        state,
        status,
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

  private ending(e: NonNullable<RunTrace['procs']>[number]['exit']): [ProcCard['state'], string] {
    const t = this.t;
    const end = endingOf(e);
    if (end.kind === 'crash') return ['bad', `✕ ${end.detail}`];
    if (end.kind === 'failed') return ['bad', t('exitCode', { n: end.detail ?? '' })];
    if (end.kind === 'stopped' && end.byYou) return ['stop', t('stoppedByYou')];
    if (end.kind === 'stopped' || end.kind === 'timedOut' || e.signal) return ['stop', t('stopped')];
    return ['ok', t('exitOk')];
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
