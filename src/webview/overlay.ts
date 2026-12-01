/**
 * Overlays for the current projection.
 *
 *   problems        which visible blocks are broken / affected / unpowered, which containers hold problems,
 *                   which wires are cut or carry no current (`buildOverlay`)
 *   change impact   which blocks changed, which no longer fit (cut), are at risk or may behave differently,
 *                   how many changed blocks each container holds (`buildImpactOverlay`)
 */
import type { Health } from '../core/health';
import type { ChangeKind, Impact, ImpactLevel } from '../core/impact';
import type { CodeGraph, Diagnostic } from '../core/model';
import type { Projection } from './projection';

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

const STATE_ORDER: Record<string, number> = { changed: 0, cut: 1, risk: 2, behavior: 3 };
const CHANGE_ORDER: Record<ChangeKind, number> = { removed: 0, signature: 1, added: 2, body: 3 };

export function buildImpactOverlay(p: Projection, imp: Impact): Overlay {
  const blocks = new Map<string, BlockStatus>();
  const zones = new Map<string, ZoneStatus>();
  // a block holding several: changed before cut before risk before behavior; then the nearest, the gravest change
  const put = (v: string, st: BlockStatus) => {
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
  for (const [id, r] of imp.reached) {
    const v = p.repOf(id);
    if (v && !p.nodes.get(v)?.container) put(v, { state: r.level, errors: 0, dist: r.dist, diags: [] });
  }
  const wires = new Map<string, 'cut' | 'dead'>();
  for (const e of p.edges) if (e.rels.some((r) => imp.cut.has(r.id))) wires.set(e.id, 'cut');
  return { blocks, zones, wires, impact: true };
}

export function buildOverlay(p: Projection, g: CodeGraph, h: Health): Overlay {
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
    // a python module and its file are the same block: count once
    const dup = target.startsWith('py:mod:') && h.broken.get('f:' + target.slice(7)) === diags;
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
  for (const [id, a] of h.affected) {
    const v = p.repOf(id);
    if (!v || p.nodes.get(v)?.container) continue;
    const st = blocks.get(v);
    if (st?.state === 'broken') continue;
    if (!st || st.state !== 'affected' || a.dist < st.dist) blocks.set(v, { state: 'affected', errors: 0, dist: a.dist, diags: [] });
  }
  // a block is unpowered when every function inside it is
  const total = new Map<string, number>();
  const off = new Map<string, number>();
  for (const e of g.entities) {
    if (e.kind !== 'function') continue;
    const v = p.repOf(e.id);
    if (!v || p.nodes.get(v)?.container) continue;
    total.set(v, (total.get(v) ?? 0) + 1);
    if (h.unpowered.has(e.id)) off.set(v, (off.get(v) ?? 0) + 1);
  }
  for (const [v, n] of off) if (n === total.get(v) && !blocks.has(v)) blocks.set(v, { state: 'unpowered', errors: 0, dist: 0, diags: [] });

  const wires = new Map<string, 'cut' | 'dead'>();
  for (const e of p.edges) {
    if (e.rels.some((r) => h.cut.has(r.id))) wires.set(e.id, 'cut');
    else if (e.rels.length && e.rels.every((r) => h.dead.has(r.id))) wires.set(e.id, 'dead');
  }
  return { blocks, zones, wires };
}
