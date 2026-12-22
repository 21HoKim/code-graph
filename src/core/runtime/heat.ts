/**
 * Heat: where a run's time went, per function, as shares of the run.
 *
 * Read from the runtime's profile (every call timed, what tracing costs taken out — see trace.ts) or, for a trace
 * without one, from the calls recorded in detail (the first ones only, tracing's cost included: `exact` false).
 *
 *   self    time in the function itself, its callees excluded: where the time is spent (the default)
 *   total   time in its outermost calls, callees included: what calling it costs
 *   cpu     CPU time; the rest of its self time it spent waiting (I/O, locks, sleeping, Python's GIL)
 *
 * A share is of the run's length, "busy for 42% of the run" — without the tracer: tracing slows a program down
 * (Python's much more than C's), and every function's time has its cost taken out, so the run's length does too
 * (that of its longest thread, as an estimate when threads wait for each other). Threads run side by side, so
 * shares can add up to more than 100%. Heat levels are fixed shares (HEAT_LEVELS), not relative to the hottest
 * function: the same colour means the same share in every run, and a run with no bottleneck shows no heat.
 */
import type { RunTrace } from './trace';

export type HeatMetric = 'self' | 'total' | 'cpu';

/** Share of the run where each heat level starts; under the first a function is not hot at all. */
export const HEAT_LEVELS = [0.01, 0.03, 0.1, 0.25, 0.5] as const;

export interface FnHeat {
  fn: number;
  calls: number;
  /** ns, callees excluded */
  self: number;
  /** ns, outermost calls (a recursion counts once) */
  total: number;
  /** ns, the longest call */
  max: number;
  /** ns of CPU time within `self`; -1: not measured */
  cpu: number;
  /** ns of `self` and `total` in no call counted here: what `fork`ed processes spent in the calls they were made in */
  inherited?: { self: number; total: number };
}

export interface HeatEdge {
  from: number;
  to: number;
  calls: number;
  /** ns spent in these calls */
  time: number;
}

export interface HeatModel {
  /** What shares are of: the run's length without the tracer (ns). */
  span: number;
  /** The run's length as traced (ns). */
  wall: number;
  /** From the runtime's profile: every call, tracing's cost taken out. */
  exact: boolean;
  /** CPU time was measured (for some functions at least). */
  cpu: boolean;
  /** CPU time sampled every … ns (C/C++); undefined: measured per call (Python) or not at all */
  sampledEvery?: number;
  /** ns per traced call taken out (inside the callee, in all) */
  cal?: [number, number];
  /** How much a busy machine stretched the calls, the tracer's cost with them (1: a machine to itself; see
   *  trace.ts `busyStretch`): the larger, the less exact the shares of short functions called very often. */
  stretch?: number;
  /** Functions that ran, hottest (by self time) first. */
  fns: FnHeat[];
  byFn: Map<number, FnHeat>;
  edges: HeatEdge[];
}

export function buildHeat(tr: RunTrace): HeatModel | undefined {
  const wall = Math.max(1, tr.durationNs);
  const byFn = new Map<number, FnHeat>();
  const row = (fn: number) => byFn.get(fn) ?? byFn.set(fn, { fn, calls: 0, self: 0, total: 0, max: 0, cpu: 0 }).get(fn)!;
  const inherit = (r: FnHeat, self: number, total: number) => {
    r.inherited = { self: (r.inherited?.self ?? 0) + self, total: (r.inherited?.total ?? 0) + total };
  };
  const edges = new Map<string, HeatEdge>();
  const edge = (from: number, to: number) => {
    const k = `${from}|${to}`;
    return edges.get(k) ?? edges.set(k, { from, to, calls: 0, time: 0 }).get(k)!;
  };
  const p = tr.prof;
  if (p?.fns.length) {
    // a function of several processes (a container image run twice) sums up; CPU time unknown in one is unknown
    for (const [fn, calls, self, total, max, cpu] of p.fns) {
      const r = row(fn);
      r.calls += calls;
      r.self += self;
      r.total += total;
      r.max = Math.max(r.max, max);
      r.cpu = r.cpu < 0 || cpu < 0 ? -1 : r.cpu + cpu;
      if (!calls) inherit(r, self, total);
    }
    for (const [from, to, calls, time] of p.edges) {
      const e = edge(from, to);
      e.calls += calls;
      e.time += time;
    }
  } else {
    if (!tr.spans.t.length) return undefined;
    fromSpans(tr, row, edge, inherit);
  }
  const fns = [...byFn.values()].filter((r) => r.calls > 0 || r.self > 0).sort((a, b) => b.self - a.self);
  // the run without the tracer: its longest thread with what tracing cost that thread taken out
  let span = wall;
  if (p?.fns.length && p.threads.length) {
    const cost = new Map(p.threads.map(([th, , c]) => [th, c]));
    let longest = 0;
    for (const th of tr.threads) longest = Math.max(longest, (th.end ?? wall) - th.start - (cost.get(th.id) ?? 0));
    if (longest > 0) span = Math.min(wall, Math.max(longest, wall * 0.05));
  }
  return {
    span,
    wall,
    exact: !!p?.fns.length,
    cpu: fns.some((r) => r.cpu >= 0) && !!p?.fns.length,
    sampledEvery: p?.cpu && p.every ? p.every : undefined,
    cal: p?.cal,
    stretch: p?.stretch,
    fns,
    byFn,
    edges: [...edges.values()].sort((a, b) => b.time - a.time),
  };
}

/** Without a profile: the calls recorded in detail, timed by their events (tracing's cost included). */
function fromSpans(
  tr: RunTrace,
  row: (fn: number) => FnHeat,
  edge: (from: number, to: number) => HeatEdge,
  inherit: (r: FnHeat, self: number, total: number) => void,
): void {
  const s = tr.spans;
  const inherited = new Set(s.inherited);
  const kids = new Float64Array(s.t.length);
  for (let i = 0; i < s.t.length; i++) {
    const p = s.parent[i];
    if (p >= 0 && s.end[i] >= 0) kids[p] += Math.max(0, s.end[i] - s.t[i]);
  }
  for (let i = 0; i < s.t.length; i++) {
    const f = s.fn[i];
    if (f < 0) continue;
    const end = s.end[i] >= 0 ? s.end[i] : tr.durationNs;
    const d = Math.max(0, end - s.t[i]);
    const r = row(f);
    const self = Math.max(0, d - kids[i]);
    r.self += self;
    r.cpu = -1;
    let outer = true;
    for (let p = s.parent[i]; p >= 0; p = s.parent[p])
      if (s.fn[p] === f) {
        outer = false;
        break;
      }
    if (outer) r.total += d;
    if (inherited.has(i)) {
      inherit(r, self, outer ? d : 0);
      continue;
    }
    r.calls++;
    r.max = Math.max(r.max, d);
    const e = edge(s.parent[i] >= 0 ? s.fn[s.parent[i]] : -1, f);
    e.calls++;
    e.time += d;
  }
  // counts cover the whole run even past the detailed part
  for (const [f, n] of tr.calls) if (f >= 0) row(f).calls = Math.max(row(f).calls, n);
}

/** How long a call of a function took on average (ns), by its own time or by all of it. */
export function averageOf(h: FnHeat, m: HeatMetric): number {
  if (!h.calls) return 0;
  return (m === 'total' ? h.total - (h.inherited?.total ?? 0) : h.self - (h.inherited?.self ?? 0)) / h.calls;
}

/** A function's value for a metric (ns). CPU time not measured counts as none. */
export function heatValue(h: FnHeat, m: HeatMetric): number {
  return m === 'self' ? h.self : m === 'total' ? h.total : Math.max(0, h.cpu);
}

/** 0 (not hot) … 5 for a share of the run. */
export function heatLevel(share: number): number {
  let lv = 0;
  while (lv < HEAT_LEVELS.length && share >= HEAT_LEVELS[lv]) lv++;
  return lv;
}

/** Waiting time within self time (ns); undefined when CPU time was not measured. */
export function waitOf(h: FnHeat): number | undefined {
  return h.cpu < 0 ? undefined : Math.max(0, h.self - h.cpu);
}

export function ranking(model: HeatModel, m: HeatMetric, max = 20): FnHeat[] {
  return [...model.fns]
    .filter((h) => heatValue(h, m) > 0)
    .sort((a, b) => heatValue(b, m) - heatValue(a, m))
    .slice(0, max);
}

/** Who calls a function, most time first. */
export function callersOf(model: HeatModel, fn: number): HeatEdge[] {
  return model.edges.filter((e) => e.to === fn && e.from !== fn);
}

/** What a function calls, most time first. */
export function calleesOf(model: HeatModel, fn: number): HeatEdge[] {
  return model.edges.filter((e) => e.from === fn && e.to !== fn);
}

export interface HotStep {
  fn: number;
  /** ns spent in the calls along the path into this function */
  time: number;
}

/**
 * Where the time of each thread's start goes: from a function a thread started in (or the program's entry), the
 * callee that takes the most time, then its heaviest callee, … until a function's own time outweighs every callee:
 * the last step is where that time is spent. Paths whose start takes under 1% of the run are left out.
 */
export function hotPaths(model: HeatModel, max = 3): HotStep[][] {
  const floor = model.span * HEAT_LEVELS[0];
  const out: HotStep[][] = [];
  const starts = model.edges.filter((e) => e.from < 0 && e.time >= floor);
  for (const s of starts.slice(0, max)) {
    const path: HotStep[] = [{ fn: s.to, time: s.time }];
    const seen = new Set([s.to]);
    for (;;) {
      const at = path[path.length - 1];
      const next = calleesOf(model, at.fn).find((e) => !seen.has(e.to));
      const self = model.byFn.get(at.fn)?.self ?? 0;
      if (!next || next.time < floor || next.time < self) break;
      path.push({ fn: next.to, time: next.time });
      seen.add(next.to);
    }
    out.push(path);
  }
  return out;
}
