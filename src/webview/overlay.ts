/**
 * Overlays for the current projection.
 *
 *   problems        which visible blocks are broken / affected / unpowered, which containers hold problems,
 *                   which wires are cut or carry no current (`buildOverlay`)
 *   change impact   which blocks changed, which no longer fit (cut), are at risk or may behave differently,
 *                   how many changed blocks each container holds (`buildImpactOverlay`)
 *   heat            how much of a run's time each block, container and wire took (`buildHeatOverlay`)
 */
import { heatLevel, type HeatMetric, type HeatModel } from '../core/runtime/heat';
import type { Health } from '../core/verify/health';
import type { ChangeKind, Impact, ImpactLevel } from '../core/analysis/impact';
import type { CodeGraph, Diagnostic } from '../core/analysis/model';
import type { Projection } from './projection';

/** How many blocks, wires or symbols are gone through before giving way (shared/slices.ts): a few tenths of a millisecond of it. */
const STEP = 1000;

export type BlockState = 'broken' | 'affected' | 'unpowered' | 'changed' | ImpactLevel;

export interface BlockStatus {
  state: BlockState;
  errors: number;
  dist: number;
  diags: Diagnostic[];
  /** changed: what changed (inside a block of several, the change that matters most) */
  change?: ChangeKind;
}

/** self: the container itself is broken (e.g. a file that does not parse) · errors: errors inside it */
export interface ZoneStatus {
  self: boolean;
  errors: number;
  /** change impact: changed blocks inside */
  changed?: number;
}

export interface Overlay {
  blocks: Map<string, BlockStatus>;
  zones: Map<string, ZoneStatus>;
  wires: Map<string, 'cut' | 'dead'>;
  /** change impact: the rest of the circuit fades */
  impact?: boolean;
}

/** What change impact makes of a block, gravest first. */
type ImpactState = 'changed' | ImpactLevel;
const STATE_ORDER: Record<ImpactState, number> = { changed: 0, cut: 1, risk: 2, behavior: 3 };
const CHANGE_ORDER: Record<ChangeKind, number> = { removed: 0, signature: 1, added: 2, body: 3 };

export function* buildImpactOverlay(p: Projection, imp: Impact): Generator<void, Overlay> {
  const blocks = new Map<string, BlockStatus & { state: ImpactState }>();
  const zones = new Map<string, ZoneStatus>();
  // a block holding several: changed before cut before risk before behavior; then the nearest, the gravest change
  const put = (v: string, st: BlockStatus & { state: ImpactState }) => {
    const cur = blocks.get(v);
    const better =
      !cur ||
      STATE_ORDER[st.state] < STATE_ORDER[cur.state] ||
      (st.state === cur.state && (st.state === 'changed' ? CHANGE_ORDER[st.change!] < CHANGE_ORDER[cur.change!] : st.dist < cur.dist));
    if (better) blocks.set(v, st);
  };
  for (const [id, c] of imp.changed) {
    const v = p.repOf(id);
    if (!v) continue;
    for (let z = p.nodes.get(v)?.container ? v : (p.nodes.get(v)?.parent ?? null); z; z = p.nodes.get(z)?.parent ?? null) {
      const zs = zones.get(z) ?? zones.set(z, { self: false, errors: 0, changed: 0 }).get(z)!;
      zs.changed = (zs.changed ?? 0) + 1;
    }
    if (!p.nodes.get(v)?.container) put(v, { state: 'changed', errors: 0, dist: 0, diags: [], change: c.kind });
  }
  let n = 0;
  for (const [id, r] of imp.reached) {
    if (++n % STEP === 0) yield;
    const v = p.repOf(id);
    if (v && !p.nodes.get(v)?.container) put(v, { state: r.level, errors: 0, dist: r.dist, diags: [] });
  }
  const wires = new Map<string, 'cut' | 'dead'>();
  for (const e of p.edges) {
    if (++n % STEP === 0) yield;
    if (e.rels.some((r) => imp.cut.has(r))) wires.set(e.id, 'cut');
  }
  return { blocks, zones, wires, impact: true };
}

export function* buildOverlay(p: Projection, g: CodeGraph, h: Health): Generator<void, Overlay> {
  const blocks = new Map<string, BlockStatus>();
  const zones = new Map<string, ZoneStatus>();
  /** Only the broken thing itself turns red; enclosing containers just count the errors inside them. */
  const mark = (vis: string, errors: number, self: boolean) => {
    for (let c: string | null = p.nodes.get(vis)?.container ? vis : p.nodes.get(vis)?.parent ?? null; c; c = p.nodes.get(c)?.parent ?? null) {
      const z = zones.get(c) ?? zones.set(c, { self: false, errors: 0 }).get(c)!;
      if (self && c === vis) z.self = true;
      z.errors += errors;
    }
  };
  for (const [target, diags] of h.broken) {
    const v = p.repOf(target);
    if (!v) continue;
    // a module and its file are the same block: count once
    const dup = h.sameAsFile.has(target);
    if (p.nodes.get(v)?.container) {
      if (!dup) mark(v, diags.length, true);
      continue;
    }
    const st = blocks.get(v);
    if (st?.state === 'broken') {
      if (!dup) {
        st.errors += diags.length;
        st.diags.push(...diags);
      }
    } else blocks.set(v, { state: 'broken', errors: diags.length, dist: 0, diags: [...diags] });
    if (!dup) mark(v, diags.length, false);
  }
  let n = 0;
  for (const [id, a] of h.affected) {
    if (++n % STEP === 0) yield;
    const v = p.repOf(id);
    if (!v || p.nodes.get(v)?.container) continue;
    const st = blocks.get(v);
    if (st?.state === 'broken') continue;
    if (!st || st.state !== 'affected' || a.dist < st.dist) blocks.set(v, { state: 'affected', errors: 0, dist: a.dist, diags: [] });
  }
  // a block is unpowered when every function inside it is
  const total = new Map<string, number>();
  const off = new Map<string, number>();
  for (const e of h.unpowered.size ? g.entities : []) {
    if (++n % STEP === 0) yield;
    if (e.kind !== 'function') continue;
    const v = p.repOf(e.id);
    if (!v || p.nodes.get(v)?.container) continue;
    total.set(v, (total.get(v) ?? 0) + 1);
    if (h.unpowered.has(e.id)) off.set(v, (off.get(v) ?? 0) + 1);
  }
  for (const [v, many] of off) if (many === total.get(v) && !blocks.has(v)) blocks.set(v, { state: 'unpowered', errors: 0, dist: 0, diags: [] });

  const wires = new Map<string, 'cut' | 'dead'>();
  for (const e of p.edges) {
    if (++n % STEP === 0) yield;
    if (e.rels.some((r) => h.cut.has(r))) wires.set(e.id, 'cut');
    else if (e.rels.length && e.rels.every((r) => h.dead.has(r))) wires.set(e.id, 'dead');
  }
  return { blocks, zones, wires };
}

export interface HeatMark {
  /** ns of the chosen metric */
  value: number;
  /** of the run's wall-clock time */
  share: number;
  /** 0 (not hot) … 5 */
  level: number;
  /** ns of self time and the CPU time within it (undefined: not measured for every function inside) */
  self: number;
  cpu?: number;
  /** self time, most of it spent waiting (I/O, locks, sleeping): drawn cool, not hot */
  waiting?: boolean;
}

export interface HeatOverlay {
  metric: HeatMetric;
  blocks: Map<string, HeatMark>;
  zones: Map<string, HeatMark>;
  wires: Map<string, HeatMark>;
}

/**
 * A run's time on the visible circuit. A block or container gets its functions' self or CPU time, or — the total
 * metric — the time of the calls coming into it from outside (calls between its own functions would count twice);
 * then a wire gets the time of the calls it carries, so the circuit shows where time flows. Self time spent mostly
 * waiting is marked: a thread blocked in a queue is not burning the CPU.
 */
export function buildHeatOverlay(p: Projection, model: HeatModel, metric: HeatMetric, fnNode: readonly (string | undefined)[], edgeOf: (a: number, b: number) => string | undefined): HeatOverlay {
  const up = (v: string) => {
    const out: string[] = [];
    for (let z: string | null = p.nodes.get(v)?.container ? v : (p.nodes.get(v)?.parent ?? null); z; z = p.nodes.get(z)?.parent ?? null) out.push(z);
    return out;
  };
  const acc = new Map<string, { value: number; self: number; cpu: number; known: boolean }>();
  const add = (id: string, value: number, self: number, cpu: number) => {
    const a = acc.get(id) ?? acc.set(id, { value: 0, self: 0, cpu: 0, known: true }).get(id)!;
    a.value += value;
    a.self += self;
    if (cpu < 0) a.known = false;
    else a.cpu += cpu;
  };
  for (const h of model.fns) {
    const v = fnNode[h.fn];
    if (!v) continue;
    const value = metric === 'cpu' ? Math.max(0, h.cpu) : metric === 'self' ? h.self : 0;
    for (const id of [v, ...up(v)]) add(id, value, h.self, h.cpu);
  }
  if (metric === 'total') {
    // a call into a block from outside it (or a thread's first call) counts for the block and for every container
    // it enters
    for (const e of model.edges) {
      const to = fnNode[e.to];
      if (!to) continue;
      const from = e.from >= 0 ? fnNode[e.from] : undefined;
      const outside = new Set(from ? [from, ...up(from)] : []);
      for (const id of [to, ...up(to)]) if (!outside.has(id)) add(id, e.time, 0, 0);
    }
  }
  const mark = (a: { value: number; self: number; cpu: number; known: boolean }): HeatMark => {
    const share = a.value / model.span;
    const cpu = a.known && model.cpu ? a.cpu : undefined;
    return { value: a.value, share, level: heatLevel(share), self: a.self, cpu, waiting: metric === 'self' && cpu !== undefined && cpu < a.self / 2 };
  };
  const blocks = new Map<string, HeatMark>();
  const zones = new Map<string, HeatMark>();
  for (const [id, a] of acc) (p.nodes.get(id)?.container ? zones : blocks).set(id, mark(a));
  const wires = new Map<string, HeatMark>();
  if (metric === 'total') {
    for (const e of model.edges) {
      const id = edgeOf(e.from, e.to);
      if (!id) continue;
      const value = (wires.get(id)?.value ?? 0) + e.time;
      wires.set(id, { value, share: value / model.span, level: heatLevel(value / model.span), self: 0 });
    }
  }
  return { metric, blocks, zones, wires };
}
