/**
 * Runtime trace → what the circuit shows: which blocks and wires ran (per thread),
 * what was active at time t, which calls start/end in a time window (replay), and
 * where one object travelled (data tracking).
 */
import { endsReady, entitiesOf, entitiesReady, relationsFrom } from '../core/analysis/lookup';
import type { CodeGraph, Relation } from '../core/analysis/model';
import { buildHeat, type HeatModel } from '../core/runtime/heat';
import { ioMoves, ioWires, overlayIo, type IoWire } from '../core/runtime/runio';
import { langOfThread, outermost, receiverArg, SPANS_STEP, spansByThread, type ArgVal, type Run, type Val } from '../core/runtime/trace';
import { Values, type CallValues, type RunWithValues } from '../core/runtime/values';
import { familyTraits, LANGS, type Lang } from '../shared/langs';
import { atOnce, onceFor } from '../shared/slices';
import { IoTimes } from './iotimes';
import { runOnly } from './layout/sheet';
import { wireBetween, type PEdge, type Projection } from './projection';

/** How many functions, or pairs of them, are gone through before giving way (shared/slices.ts): a few tenths of a millisecond of it. */
const STEP = 500;

export interface Sighting {
  span: number;
  role: 'arg' | 'ret' | 'self';
  /** The parameter it was passed as, or what the language calls the object a method runs on. */
  name?: string;
}

export interface FnStat {
  n: number;
  /** inclusive time, ns (detailed part of the trace) */
  ns: number;
  /** in order */
  threads: number[];
}

/** The calls from one function to another: how many, and the threads that made them, in order. */
interface Calls {
  from: number;
  to: number;
  n: number;
  threads: number[];
}

export class TraceModel {
  /** Spans that are no calls of their process (`Spans.inherited`). */
  private readonly inherited: ReadonlySet<number>;
  private readonly threadLang: (th: number) => Lang | undefined;
  private readonly values: Values;
  /** What is worked out once for the graph shown: what went to the outside, and when. */
  private io?: { graph: CodeGraph; wires?: IoWire[]; times?: IoTimes };
  private hot?: { model: HeatModel | undefined };

  private constructor(
    readonly tr: RunWithValues,
    /** The spans of each thread, in the order they began. */
    readonly byThread: ReadonlyMap<number, readonly number[]>,
    readonly stats: readonly FnStat[],
    /** The calls of each function, in the order they began. */
    private readonly calls: readonly (readonly number[])[],
  ) {
    this.inherited = new Set(tr.spans.inherited);
    this.threadLang = langOfThread(tr);
    this.values = new Values(tr);
  }

  static *of(tr: RunWithValues): Generator<void, TraceModel> {
    const s = tr.spans;
    const byThread = yield* spansByThread(s);
    const inherited = new Set(s.inherited);
    const calls = tr.fns.map((): number[] => []);
    for (let i = 0; i < s.t.length; i++) {
      if (i % SPANS_STEP === 0) yield;
      if (s.fn[i] >= 0 && !inherited.has(i)) calls[s.fn[i]].push(i);
    }
    // inclusive time without double counting recursion
    const outer = yield* outermost(s, byThread);
    const ns = tr.fns.map(() => 0);
    const threads = tr.fns.map((): number[] => []);
    let gone = 0;
    for (const [th, spans] of byThread)
      for (const i of spans) {
        if (++gone % SPANS_STEP === 0) yield;
        const f = s.fn[i];
        if (f < 0 || !outer[i]) continue;
        ns[f] += Math.max(0, s.end[i] - s.t[i]);
        if (threads[f].at(-1) !== th) threads[f].push(th);
      }
    // (counts cover the whole run, past the calls recorded in detail)
    for (const [, f, th] of tr.edges) if (f >= 0 && threads[f].at(-1) !== th) threads[f].push(th);
    const counted = new Map(tr.calls);
    const stats: FnStat[] = [];
    for (let f = 0; f < tr.fns.length; f++) {
      if (f % STEP === 0) yield;
      stats.push({ n: Math.max(calls[f].length, counted.get(f) ?? 0), ns: ns[f], threads: inOrder(threads[f]) });
    }
    return new TraceModel(tr, byThread, stats, calls);
  }

  /** The language of the program a call ran in: what its values are shown by. */
  langOf(span: number): Lang | undefined {
    return this.threadLang(this.tr.spans.th[span]);
  }

  /** What the object a call runs on is called there. */
  selfName(span: number): string {
    const lang = this.langOf(span);
    return (lang && LANGS[lang].receiver?.name) ?? 'self';
  }

  get duration(): number {
    return Math.max(1, this.tr.durationNs);
  }

  /** Whether the trace tells where the run's time went (`heat`). */
  get timed(): boolean {
    return !!this.tr.prof?.fns.length || this.tr.spans.t.length > 0;
  }

  /** Where it went: worked out when it is first looked at. */
  get heat(): HeatModel | undefined {
    return (this.hot ??= { model: buildHeat(this.tr) }).model;
  }

  private ioOn(graph: CodeGraph) {
    if (this.io?.graph !== graph) this.io = { graph };
    return this.io;
  }

  /** What went out and came in, on the graph augmentGraph made of this trace; the threads that did it in order. */
  ioWires(graph: CodeGraph): IoWire[] {
    return (this.ioOn(graph).wires ??= ioWires(graph, this.tr).map((w) => ({ ...w, threads: [...w.threads].sort((a, b) => a - b) })));
  }

  /** When it did. */
  ioTimes(graph: CodeGraph): IoTimes {
    return (this.ioOn(graph).times ??= new IoTimes(ioMoves(graph, this.tr), this.tr));
  }

  /** The run on what the view shows of the graph augmentGraph made of it: worked out once for each projection. */
  readonly shownOn = onceFor((proj: Projection, graph: CodeGraph) => RuntimeMap.of(this, proj, graph));

  /** Calls that start in (a, b]. */
  startedIn(a: number, b: number, max = 4000): number[] {
    const t = this.tr.spans.t;
    let i = upper(t.length, (k) => t[k] <= a);
    const out: number[] = [];
    for (; i < t.length && t[i] <= b && out.length < max; i++) if (!this.inherited.has(i)) out.push(i);
    return out;
  }

  /** Calls that end in (a, b], in the order they do. */
  endedIn(a: number, b: number, max = 4000): number[] {
    const { t, end, parent } = this.tr.spans;
    const out: number[] = [];
    // those running at a, and those begun since
    for (const inner of this.activeAt(a).values()) for (let i = inner; i >= 0; i = parent[i]) if (end[i] <= b) out.push(i);
    for (let i = upper(t.length, (k) => t[k] <= a); i < t.length && t[i] <= b; i++) if (end[i] > a && end[i] <= b) out.push(i);
    return out.sort((x, y) => end[x] - end[y] || x - y).slice(0, max);
  }

  /** Innermost running call of every thread at time t. */
  activeAt(t: number): Map<number, number> {
    const s = this.tr.spans;
    const out = new Map<number, number>();
    for (const [th, list] of this.byThread) {
      let k = upper(list.length, (j) => s.t[list[j]] <= t) - 1;
      if (k < 0) continue;
      let i = list[k];
      while (i >= 0 && s.end[i] <= t) i = s.parent[i];
      if (i >= 0) out.set(th, i);
    }
    return out;
  }

  stackOf(span: number): number[] {
    const out: number[] = [];
    for (let i = span; i >= 0; i = this.tr.spans.parent[i]) out.push(i);
    return out.reverse();
  }

  /** What a call was passed, what it gave back and the object it ran on, where that was recorded. */
  valuesOf(span: number): CallValues {
    return this.values.of(span);
  }

  /** Every place an object (identity) appeared, in time order. */
  sightings(id: string): Sighting[] {
    const out: Sighting[] = [];
    const isIt = (kind: string, object?: string | null) => (kind === 'o' || kind === 'c') && object === id;
    for (const span of this.values.naming(id)) {
      const { args = [], ret, self } = this.valuesOf(span);
      const receiver = receiverArg(this.langOf(span));
      for (const [name, kind, , object] of args) if (isIt(kind, object)) out.push({ span, role: name === receiver ? 'self' : 'arg', name });
      if (ret && isIt(ret[0], ret[2])) out.push({ span, role: 'ret' });
      if (self === id && receiver === undefined) out.push({ span, role: 'self', name: this.selfName(span) });
    }
    return out;
  }

  /** Recent calls of a function with their arguments / return values (newest last). */
  recentCalls(f: number, max = 8): readonly number[] {
    return this.calls[f].slice(-max);
  }

  /** The last call of function `f` begun at or before `t` that `ok` accepts (a thread shown), -1 if none. */
  lastCallOf(f: number, t: number, ok: (span: number) => boolean = () => true): number {
    const list = this.calls[f];
    const began = this.tr.spans.t;
    for (let k = upper(list.length, (j) => began[list[j]] <= t) - 1; k >= 0; k--) if (ok(list[k])) return list[k];
    return -1;
  }
}

/** A run as the view looks at it: worked out once for each. */
export const modelOf = onceFor((tr: RunWithValues) => TraceModel.of(tr));

/** The calls of a run by the functions they went between, all threads together: worked out once. */
const callsOf = onceFor(function* (tr: Run): Generator<void, readonly Calls[]> {
  const byEnds = new Map<number, Calls>();
  let read = 0;
  for (const [from, to, th, n] of tr.edges) {
    if (++read % STEP === 0) yield;
    if (from < 0 || to < 0) continue;
    const key = from * tr.fns.length + to;
    let c = byEnds.get(key);
    if (!c) byEnds.set(key, (c = { from, to, n: 0, threads: [] }));
    c.n += n;
    c.threads.push(th);
  }
  const all = [...byEnds.values()];
  for (const c of all) c.threads = inOrder(c.threads);
  return all;
});

/** The numbers sorted, each once. */
function inOrder(numbers: number[]): number[] {
  if (numbers.length < 2) return numbers;
  return numbers.sort((a, b) => a - b).filter((x, i, all) => x !== all[i - 1]);
}

/** Index of the first k in [0, n) for which pred(k) is false (pred must be monotone true→false). */
function upper(n: number, pred: (k: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Calls the program made that the static analysis did not see (virtual dispatch, callbacks,
 * function pointers, dynamic Python), and threads it started that way: added as relations so they get wires of
 * their own. What it talked to outside itself goes on the Outside block (core/runtime/runio.ts overlayIo). Kept for a
 * graph with the run last laid over it.
 */
export const graphWithRun = onceFor(function* (g: CodeGraph, tr: Run): Generator<void, CodeGraph> {
  yield* entitiesReady(g);
  yield* endsReady(g, 'from');
  const entities = entitiesOf(g);
  const outOf = relationsFrom(g);
  const kindOf = (id: string) => entities.get(id)?.kind;
  const known = (from: string, to: string) => outOf(from).some((r) => r.to === to && (r.kind === 'call' || r.kind === 'spawn' || r.kind === 'instantiate'));
  const extra = new Map<string, Relation>();
  let read = 0;
  for (const { from: a, to: b, n } of yield* callsOf(tr)) {
    if (++read % STEP === 0) yield;
    const from = tr.fns[a]?.id;
    const to = tr.fns[b]?.id;
    if (!from || !to || from === to) continue;
    if (kindOf(to) !== 'function' || (kindOf(from) !== 'function' && kindOf(from) !== 'namespace') || known(from, to)) continue;
    const key = from + '\u0001' + to;
    const r = extra.get(key);
    if (r) r.count += n;
    else extra.set(key, { kind: 'call', from, to, conf: 'exact', count: n, via: 'runtime' });
  }
  // a thread the tracer saw being started: from the function that started it to the one it runs
  for (const th of tr.threads) {
    if (th.by === undefined || th.entry === undefined) continue;
    const from = tr.fns[th.by]?.id;
    const to = tr.fns[th.entry]?.id;
    if (!from || !to || from === to || kindOf(to) !== 'function' || known(from, to)) continue;
    const k = `s${from}\u0001${to}`;
    const r = extra.get(k);
    if (r) r.count++;
    else extra.set(k, { kind: 'spawn', from, to, conf: 'exact', count: 1, via: 'runtime' });
  }
  yield;
  return overlayIo(extra.size ? { ...g, relations: [...g.relations, ...extra.values()] } : g, tr);
});

/** The same at once. */
export const augmentGraph = (g: CodeGraph, tr: Run): CodeGraph => atOnce(graphWithRun(g, tr));

export interface RuntimeOverlay {
  /** `bytes`: an endpoint's, what went through it */
  blocks: Map<string, Did>;
  /** `bytes`: a wire to or from the outside, what went that way; `observed`: only the run found it */
  wires: Map<string, Did & { observed: boolean }>;
}

/** What a run did: calls (operations, on the outside), the threads that did it, in order, and the bytes that moved. */
interface Did {
  n: number;
  threads: readonly number[];
  bytes?: number;
}

/** Runtime facts lifted onto a projection. */
export class RuntimeMap {
  /** Per function of the trace the block that shows it, and that block's number in the projection (-1: none). */
  readonly fnNode: readonly (string | undefined)[];
  private readonly at: Int32Array;
  private did: RuntimeOverlay = { blocks: new Map(), wires: new Map() };

  private constructor(
    readonly model: TraceModel,
    readonly proj: Projection,
    private readonly graph: CodeGraph,
  ) {
    const { fns } = model.tr;
    this.fnNode = fns.map((f) => (f.id ? proj.repOf(f.id) : undefined));
    this.at = Int32Array.from(fns, (f) => (f.id ? proj.numberOf(f.id) : -1));
  }

  /** `graph`: the one augmentGraph made of the trace, for the endpoints and wires to the outside it marked */
  static *of(model: TraceModel, proj: Projection, graph: CodeGraph): Generator<void, RuntimeMap> {
    const map = new RuntimeMap(model, proj, graph);
    yield* map.lift();
    return map;
  }

  get overlay(): RuntimeOverlay {
    return this.did;
  }

  private *lift(): Generator<void> {
    const { model, proj, graph } = this;
    const { tr } = model;
    let read = 0;
    const blocks = new Ran<string>();
    for (const [f, st] of model.stats.entries()) {
      if (++read % STEP === 0) yield;
      const node = this.fnNode[f];
      if (node && st.n) blocks.add(node, st);
    }
    const wires = new Ran<PEdge>();
    for (const c of yield* callsOf(tr)) {
      if (++read % STEP === 0) yield;
      const e = this.wireOf(c.from, c.to);
      if (e) wires.add(e, c);
    }
    // thread starts travel on spawn wires
    for (const th of tr.threads) {
      if (th.parent === undefined || th.entry === undefined) continue;
      const e = (th.by !== undefined ? this.wireOf(th.by, th.entry) : undefined) ?? this.spawnWire(th.parent, th.entry, th.start);
      if (e) wires.add(e, { n: 1, threads: [th.id] });
    }
    // the outside: endpoints the run used, and the bytes on the wires to them (and between processes)
    if (tr.io) {
      for (const ep of graph.outside ?? []) {
        const node = ep.run ? proj.repOf(ep.id) : undefined;
        if (node && ep.run) blocks.add(node, { n: ep.run.calls, threads: [], bytes: ep.run.bytesOut + ep.run.bytesIn });
      }
      for (const w of model.ioWires(graph)) {
        for (const id of [w.from, w.to]) {
          const node = id.startsWith('net:') ? proj.repOf(id) : undefined;
          if (node && blocks.sums.has(node)) blocks.add(node, { n: 0, threads: w.threads });
        }
        const e = wireBetween(proj, w.from, w.to, 'net');
        if (e) wires.add(e, w);
      }
    }
    this.did = {
      blocks: blocks.sums,
      wires: new Map([...wires.sums].map(([e, ran]) => [e.id, { ...ran, observed: runOnly(e) }])),
    };
  }

  private wireOf(a: number, b: number): PEdge | undefined {
    if (a < 0 || b < 0) return undefined;
    const from = this.at[a];
    const to = this.at[b];
    return from < 0 || to < 0 || from === to ? undefined : this.proj.wire(from, to);
  }

  /** Projected wire carrying a call from fn a to fn b (undefined when both sit in the same block). */
  edgeOf(a: number, b: number): string | undefined {
    return this.wireOf(a, b)?.id;
  }

  /** What went out and came in during (a, b]: the wires it took, with the thread that moved it and the endpoint's block. */
  ioIn(a: number, b: number, max: number): { edge: string; th: number; endpoint?: string }[] {
    if (!this.model.tr.io) return [];
    const times = this.model.ioTimes(this.graph);
    const out: { edge: string; th: number; endpoint?: string }[] = [];
    for (const k of times.in(a, b, max)) {
      const m = times.moves[k];
      const e = wireBetween(this.proj, m.from, m.to, 'net');
      if (e) out.push({ edge: e.id, th: m.th, endpoint: m.to.startsWith('net:') ? e.dst : m.from.startsWith('net:') ? e.src : undefined });
    }
    return out;
  }

  /** Wire from whatever the parent thread was running when the child started to the child's entry. */
  spawnEdge(parentTh: number, entryFn: number, t: number): string | undefined {
    return this.spawnWire(parentTh, entryFn, t)?.id;
  }

  private spawnWire(parentTh: number, entryFn: number, t: number): PEdge | undefined {
    const act = this.model.activeAt(t).get(parentTh);
    for (let i = act ?? -1; i >= 0; i = this.model.tr.spans.parent[i]) {
      const e = this.wireOf(this.model.tr.spans.fn[i], entryFn);
      if (e) return e;
    }
    return undefined;
  }
}

/** What a run did on each block, or along each wire, summed over all that it stands for. */
class Ran<K> {
  readonly sums = new Map<K, Did>();

  add(key: K, { n, threads, bytes = 0 }: Did): void {
    const sum = this.sums.get(key);
    if (!sum) this.sums.set(key, { n, threads, ...(bytes ? { bytes } : {}) });
    else {
      sum.n += n;
      sum.threads = merged(sum.threads, threads);
      if (bytes) sum.bytes = (sum.bytes ?? 0) + bytes;
    }
  }
}

/** Two lists in order as one, each number once. */
function merged(a: readonly number[], b: readonly number[]): readonly number[] {
  // (most of a run's functions run on the same threads)
  if (a.length === b.length && a.every((x, i) => x === b[i])) return a;
  const out: number[] = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    const next = j >= b.length || a[i] <= b[j] ? a[i] : b[j];
    out.push(next);
    if (a[i] === next) i++;
    if (b[j] === next) j++;
  }
  return out;
}

/** A call's arguments without the object it runs on, in a language that passes it as one. */
export function argsBesideSelf(args: readonly ArgVal[] | undefined, lang: Lang | undefined): readonly ArgVal[] {
  const self = receiverArg(lang);
  return self === undefined ? (args ?? []) : (args ?? []).filter((a) => a[0] !== self);
}

/** "name=value" list for a call, compact. */
export function argsText(args: readonly ArgVal[] | undefined, lang: Lang | undefined, max = 2): string {
  const list = argsBesideSelf(args, lang);
  const shown = list.slice(0, max).map((a) => `${a[0]}=${valText(a[1], a[2], lang)}`);
  return shown.join(', ') + (list.length > shown.length ? ', …' : '');
}

/** A value as the language it comes from writes it, compact. */
export function valText(kind: string, repr: string, lang: Lang | undefined, max = 24): string {
  let s = kind === 's' && lang && familyTraits(lang).text === 'bare' ? `"${repr}"` : repr;
  if (kind === 'o' && s.startsWith('0x')) s = '@' + s.slice(-6);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function retText(v: Val | undefined, lang: Lang | undefined): string {
  return v && v[0] !== 'n' ? valText(v[0], v[1], lang) : '';
}

export function fmtNs(ns: number): string {
  if (ns < 999.5) return `${Math.round(ns)} ns`;
  if (ns < 999.5e3) return `${(ns / 1e3).toFixed(ns < 9.995e3 ? 1 : 0)} µs`;
  if (ns < 999.95e6) return `${(ns / 1e6).toFixed(ns < 9.995e6 ? 2 : 1)} ms`;
  return `${(ns / 1e9).toFixed(2)} s`;
}
