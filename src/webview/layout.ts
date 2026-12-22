/**
 * ELK layout. Two styles share one renderer:
 *   circuit – layered left→right, orthogonal "PCB trace" wires
 *   network – layered top→down, the same wires pulled taut, bent wide at their corners
 * ELK places the blocks; every wire is drawn here (route.ts), in one pattern whatever the size of the view.
 */
import type { PinGeometry } from './pins';
import { drawWire, Obstacles, searchAround, taut, wireEnds, type SearchWork, type WireEnd } from './route';
import { makeRoom, spaceWires, type Hooks, type Wire } from './tracks';
import type { PEdge, PNode, Projection } from './projection';

export type LayoutStyle = 'circuit' | 'network';
/** Main signal direction. Circuit flows left→right on wide screens, top→down on tall (phone) screens. */
export type FlowDir = 'RIGHT' | 'DOWN';

export interface Pt {
  x: number;
  y: number;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface LayoutResult {
  boxes: Map<string, Box>;
  routes: Map<string, Pt[]>;
  width: number;
  height: number;
  ms: number;
}

/**
 * How ELK places the blocks: `whole` in one go, every wire counted, the best order; `compact` one container at a time,
 * 3-5x denser and much faster. A larger view (`auto`) is compact: in one go it sprawls (blocks cover about 2% of the
 * picture) and takes tens of seconds at a thousand blocks. How the wires are drawn does not depend on it.
 */
export type Placement = 'auto' | 'whole' | 'compact';
const WHOLE_MAX_WIRES = 140;
const WHOLE_MAX_BLOCKS = 160;
const PACK_ABOVE_CHILDREN = 60;
/** Times room is made for the wires (tracks.ts), each after the wires the last one moved were drawn again. */
const ROOM_PASSES = 4;
/** Room between the circuit and the blocks only a run found (runLayout `aside`): ELK's room between components. */
const APART_GAP = 36;

/** Minimal surface of elkjs we use (keeps the bundle typing simple). */
export interface ElkLike {
  layout(graph: ElkNode): Promise<ElkNode>;
}

export interface ElkNode {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  children?: ElkNode[];
  edges?: ElkEdge[];
  ports?: ElkPort[];
  layoutOptions?: Record<string, string>;
}
interface ElkPort {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  layoutOptions?: Record<string, string>;
}
interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
}

export type Measure = (text: string, font: string) => number;

export const FONT_TITLE = '600 12px var(--cc-font)';
/** An endpoint's address or path (style.css `.n.endpoint .t1`). */
const FONT_ADDRESS = '600 12px var(--cc-mono)';
export const FONT_SUB = '10.5px var(--cc-mono)';
export const FONT_HEAD = '600 12px var(--cc-font)';
export const FONT_TAG = '600 9px var(--cc-mono)';
export const HEADER_H = 28;
const PAD = 14;

export interface NodeLabel {
  title: string;
  sub?: string;
}

export function signature(n: PNode): string | undefined {
  const e = n.t.entity;
  if (!e || e.kind !== 'function') return undefined;
  const ps = (e.params ?? []).map((p) => (p.type ? p.type : p.name ?? '?')).join(', ');
  const ret = e.returns ? ` → ${e.returns}` : '';
  return `(${ps})${ret}`;
}

export function labelOf(n: PNode, counts: (n: PNode) => string): NodeLabel {
  const t = n.t;
  if (t.widest) return { title: truncate(t.label, t.widest.length), sub: counts(n) };
  if (n.container) return { title: t.label };
  if (t.kind === 'function' && !t.children.length) return { title: t.label, sub: truncate(signature(n) ?? '', 38) };
  return { title: t.label, sub: counts(n) };
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function overlaps(a: Box, b: Box, pad = 2): boolean {
  return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
}

/**
 * Where a w×h label goes on a wire: centred on it, or just above / below it, along its longest segments
 * first, wherever it covers no block (`obstacles`) and no label placed before (`taken`). Null when the
 * wire is too short for it anywhere — between two blocks standing close together.
 */
export function placeLabel(pts: Pt[], w: number, h: number, obstacles: Box[], taken: Box[]): Box | null {
  const segs: { a: Pt; b: Pt; len: number }[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    segs.push({ a, b, len: Math.hypot(b.x - a.x, b.y - a.y) });
  }
  segs.sort((x, y) => y.len - x.len);
  for (const { a, b, len } of segs) {
    if (len < 8) continue;
    const horizontal = Math.abs(b.y - a.y) <= Math.abs(b.x - a.x);
    for (const u of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      const cx = a.x + (b.x - a.x) * u;
      const cy = a.y + (b.y - a.y) * u;
      const spots = horizontal
        ? [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx - w / 2, y: cy - h - 3 }, { x: cx - w / 2, y: cy + 3 }]
        : [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx + 4, y: cy - h / 2 }, { x: cx - w - 4, y: cy - h / 2 }];
      for (const sp of spots) {
        const r = { x: sp.x, y: sp.y, w, h };
        if (!obstacles.some((o) => overlaps(r, o)) && !taken.some((o) => overlaps(r, o, 1))) return r;
      }
    }
  }
  return null;
}

/** Longest text drawn on a wire or above a block; the tooltip has the rest. */
export const LABEL_MAX = 32;

/** Addresses, hashes and long numbers: their ends tell them apart, so they lose their middle. */
const LONG_TOKEN = /\b(?:0x[0-9a-f]{10,}|[0-9a-f]{17,}|\d{13,})\b/gi;

/**
 * A label short enough not to cover the circuit: long hex / number tokens are cut in the middle first
 * (`0x7f3a1c2e9b40` → `0x7f3a…9b40`), then the end goes.
 */
export function clipLabel(s: string, max = LABEL_MAX): string {
  if (s.length <= max) return s;
  const mid = s.replace(LONG_TOKEN, (tok) => {
    const head = tok.startsWith('0x') || tok.startsWith('0X') ? 6 : 4;
    return `${tok.slice(0, head)}…${tok.slice(-4)}`;
  });
  return truncate(mid, max);
}

export function tagWidth(tag: string, measure: Measure): number {
  return Math.ceil(measure(tag, FONT_TAG)) + 8;
}

export function leafSize(n: PNode, label: NodeLabel, measure: Measure): { w: number; h: number } {
  const title = truncate(n.t.widest ?? label.title, 34);
  const tw = measure(title, n.t.endpoint ? FONT_ADDRESS : FONT_TITLE);
  const sw = label.sub ? measure(label.sub, FONT_SUB) : 0;
  const w = Math.ceil(Math.max(tw + tagWidth(n.t.tag, measure) + 6, sw) + 26);
  return { w: Math.max(96, Math.min(300, w)), h: label.sub ? 42 : 30 };
}

function rootOptions(style: LayoutStyle, dir: FlowDir, hierarchy: 'INCLUDE_CHILDREN' | 'SEPARATE_CHILDREN'): Record<string, string> {
  const circuit = style === 'circuit';
  return {
    'elk.algorithm': 'layered',
    'elk.direction': dir,
    'elk.hierarchyHandling': hierarchy,
    'elk.edgeRouting': circuit ? 'ORTHOGONAL' : 'POLYLINE',
    'elk.layered.spacing.nodeNodeBetweenLayers': circuit ? '64' : '56',
    'elk.spacing.nodeNode': circuit ? '20' : '28',
    'elk.spacing.edgeNode': '14',
    'elk.spacing.edgeEdge': '6',
    'elk.layered.spacing.edgeNodeBetweenLayers': '14',
    'elk.layered.spacing.edgeEdgeBetweenLayers': '6',
    'elk.spacing.componentComponent': '36',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    'elk.layered.crossingMinimization.forceNodeModelOrder': 'false',
    'elk.layered.mergeEdges': 'false',
    'elk.aspectRatio': dir === 'DOWN' ? '0.7' : '1.6',
    'org.eclipse.elk.json.shapeCoords': 'ROOT',
    'org.eclipse.elk.json.edgeCoords': 'ROOT',
  };
}

export function buildElkGraph(
  p: Projection,
  style: LayoutStyle,
  dir: FlowDir,
  measure: Measure,
  counts: (n: PNode) => string,
  hierarchy: 'INCLUDE_CHILDREN' | 'SEPARATE_CHILDREN' = 'INCLUDE_CHILDREN',
  pins?: ReadonlyMap<string, PinGeometry>,
): ElkNode {
  const root: ElkNode = { id: '__root', layoutOptions: rootOptions(style, dir, hierarchy), children: [], edges: [] };
  const byId = new Map<string, ElkNode>([['__root', root]]);
  const build = (id: string, parent: ElkNode) => {
    const n = p.nodes.get(id)!;
    const e: ElkNode = { id };
    if (n.container) {
      const headW = measure(n.t.label, FONT_HEAD) + tagWidth(n.t.tag, measure) + 56;
      e.children = [];
      e.edges = [];
      e.layoutOptions = {
        'elk.padding': `[top=${HEADER_H + 10},left=${PAD},bottom=${PAD},right=${PAD}]`,
        'elk.nodeSize.constraints': '[MINIMUM_SIZE]',
        'elk.nodeSize.minimum': `(${Math.ceil(headW)}, 64)`,
      };
      for (const c of n.children) build(c, e);
    } else if (pins?.has(id)) {
      // a block with pins: calls come in at its title, and each wire leaves from the row of its call
      const g = pins.get(id)!;
      e.width = g.w;
      e.height = g.h;
      e.layoutOptions = { 'elk.portConstraints': 'FIXED_POS' };
      e.ports = [
        { id: portIn(id), x: -1, y: g.entryY - 0.5, width: 1, height: 1, layoutOptions: { 'elk.port.side': 'WEST' } },
        ...[...g.ports].map(([edge, y]) => ({ id: portOut(id, edge), x: g.w, y: y - 0.5, width: 1, height: 1, layoutOptions: { 'elk.port.side': 'EAST' } })),
      ];
    } else {
      const s = leafSize(n, labelOf(n, counts), measure);
      e.width = s.w;
      e.height = s.h;
    }
    // what the program talks to outside itself stands at the far edge of the circuit
    if (n.t.outside && !n.t.endpoint && parent.id === '__root') e.layoutOptions = { ...e.layoutOptions, 'elk.layered.layering.layerConstraint': 'LAST' };
    parent.children!.push(e);
    byId.set(id, e);
  };
  for (const r of p.roots) build(r, root);
  // a wire to a block left out (see runLayout `aside`) takes no part either
  const placed = (e: PEdge) => byId.has(e.src) && byId.has(e.dst) && !runOnly(e);
  // a block with pins: the wire leaves from its call's row and comes in at the title
  const from = (id: string, e: PEdge) => (pins?.get(id)?.ports.has(e.id) ? portOut(id, e.id) : id);
  const to = (id: string) => (pins?.has(id) ? portIn(id) : id);
  if (hierarchy === 'INCLUDE_CHILDREN') {
    for (const e of p.edges) {
      if (!placed(e)) continue;
      const host = (e.lca && byId.get(e.lca)) || root;
      const [a, b] = fromOutside(p, e) ? [e.dst, e.src] : [from(e.src, e), to(e.dst)];
      host.edges!.push({ id: e.id, sources: [a], targets: [b] });
    }
  } else {
    // one container at a time: a wire counts between the two blocks beside each other that hold its ends
    const parentOf = (id: string) => p.nodes.get(id)?.parent ?? null;
    const lift = (id: string, lca: string | null) => {
      let cur = id;
      while (parentOf(cur) !== lca) cur = parentOf(cur)!;
      return cur;
    };
    const seen = new Set<string>();
    for (const e of p.edges) {
      if (!placed(e)) continue;
      const back = fromOutside(p, e);
      const a = lift(back ? e.dst : e.src, e.lca);
      const b = lift(back ? e.src : e.dst, e.lca);
      if (a === b || seen.has(a + '>' + b)) continue;
      seen.add(a + '>' + b);
      const host = (e.lca && byId.get(e.lca)) || root;
      if (!back && a === e.src && b === e.dst) {
        host.edges!.push({ id: e.id, sources: [from(a, e)], targets: [to(b)] });
        continue;
      }
      host.edges!.push({ id: 'L' + seen.size, sources: [a], targets: [b] });
    }
  }
  return root;
}

/**
 * A wire only a run found (a call the analysis missed, an address the program used): it takes no part in placing the
 * blocks, so a run and its replay show the circuit where the code alone puts it; it is drawn around the blocks once
 * they stand (`runLayout`).
 */
export function runOnly(e: PEdge): boolean {
  return e.rels.length > 0 && e.rels.every((r) => r.via === 'runtime');
}

/** Ports of a block with pins (see pins.ts): where calls come in, where the wire of a call leaves. */
function portIn(id: string): string {
  return `${id}\u0001in`;
}
function portOut(id: string, edge: string): string {
  return `${id}\u0001out\u0001${edge}`;
}

/**
 * A wire coming into the program from what it talks to outside itself. Laid out the other way round, as one going
 * out to it: the Outside stays at the far edge with its wires straight across instead of around the whole circuit;
 * `runLayout` turns the route back so it is drawn, and flows, in its own direction.
 */
function fromOutside(p: Projection, e: PEdge): boolean {
  return !!p.nodes.get(e.src)?.t.outside && !p.nodes.get(e.dst)?.t.outside;
}

/** Cheap per-container settings for the compact placement: pack crowded containers, light layering elsewhere. */
function tuneCompact(n: ElkNode): void {
  const kids = n.children?.length ?? 0;
  if (kids) {
    n.layoutOptions ??= {};
    if (kids > PACK_ABOVE_CHILDREN) {
      n.layoutOptions['elk.algorithm'] = 'rectpacking';
      n.layoutOptions['elk.spacing.nodeNode'] = '18';
      n.edges = [];
    } else {
      n.layoutOptions['elk.layered.thoroughness'] = '2';
      n.layoutOptions['elk.layered.crossingMinimization.greedySwitch.type'] = 'OFF';
      n.layoutOptions['elk.layered.nodePlacement.strategy'] = 'BRANDES_KOEPF';
    }
  }
  for (const c of n.children ?? []) tuneCompact(c);
}

/** The two ends of a wire (route.ts); `back`: they are those of the wire the other way round, to be turned. */
interface Ends {
  from: WireEnd;
  to: WireEnd;
  back: boolean;
}

/**
 * Where a wire leaves its block and comes into the other. One coming into the program from outside itself is drawn as
 * one going out to it, then turned (`fromOutside`): straight across, not round the circuit.
 */
function endsOf(p: Projection, e: PEdge, boxes: ReadonlyMap<string, Box>, dir: FlowDir, pins?: ReadonlyMap<string, PinGeometry>): Ends {
  const a = boxes.get(e.src)!;
  const b = boxes.get(e.dst)!;
  const into = pins?.get(e.dst)?.entryY;
  if (into === undefined && fromOutside(p, e)) return { ...wireEnds(b, a, dir), back: true };
  return { ...wireEnds(a, b, dir, pins?.get(e.src)?.ports.get(e.id), into), back: false };
}

function collect(n: ElkNode, boxes: Map<string, Box>): void {
  for (const c of n.children ?? []) {
    boxes.set(c.id, { x: c.x ?? 0, y: c.y ?? 0, w: c.width ?? 0, h: c.height ?? 0 });
    collect(c, boxes);
  }
}

/**
 * Layouts each ELK instance made lately, by their input: a picture asked again (a block opened and closed again, a
 * level left and come back to, a file saved without changing what the view shows) is not laid out again. ELK is a
 * function of its input, so the copy is what it would return; kept as text, so that nothing done with one result
 * reaches the next. The oldest go first once they hold more than LAYOUT_CACHE_CHARS characters.
 */
const layoutCache = new WeakMap<ElkLike, Map<string, string>>();
const LAYOUT_CACHE_CHARS = 24_000_000;

async function layoutOnce(elk: ElkLike, g: ElkNode): Promise<ElkNode> {
  const input = JSON.stringify(g);
  let cache = layoutCache.get(elk);
  if (!cache) layoutCache.set(elk, (cache = new Map<string, string>()));
  const hit = cache.get(input);
  if (hit !== undefined) {
    // the newest again
    cache.delete(input);
    cache.set(input, hit);
    return JSON.parse(hit) as ElkNode;
  }
  const out = await elk.layout(g);
  const text = JSON.stringify(out);
  cache.set(input, text);
  let size = 0;
  for (const [k, v] of cache) size += k.length + v.length;
  for (const [k, v] of cache) {
    if (size <= LAYOUT_CACHE_CHARS || k === input) break;
    cache.delete(k);
    size -= k.length + v.length;
  }
  return out;
}

export async function runLayout(
  elk: ElkLike,
  p: Projection,
  style: LayoutStyle,
  dir: FlowDir,
  measure: Measure,
  counts: (n: PNode) => string,
  placement: Placement = 'auto',
  pins?: ReadonlyMap<string, PinGeometry>,
  aside?: ReadonlySet<string>,
): Promise<LayoutResult> {
  const t0 = performance.now();
  // top-level blocks only a run found (what it talked to outside itself): laid out on their own and put at the far
  // edge of the circuit, which is laid out as without them — the same picture with or without the run
  const apart = p.roots.filter((r) => aside?.has(r));
  const circuit = apart.length ? { ...p, roots: p.roots.filter((r) => !aside!.has(r)) } : p;
  // the wires that place the blocks (those only a run found do not, see runOnly)
  let placing = 0;
  for (const e of p.edges) if (!runOnly(e)) placing++;
  const compact = placement === 'compact' || (placement === 'auto' && (placing > WHOLE_MAX_WIRES || p.leaves > WHOLE_MAX_BLOCKS));
  let out: ElkNode;
  const separate = () => {
    const g = buildElkGraph(circuit, style, dir, measure, counts, 'SEPARATE_CHILDREN', pins);
    tuneCompact(g);
    return layoutOnce(elk, g);
  };
  if (compact) out = await separate();
  else {
    try {
      out = await layoutOnce(elk, buildElkGraph(circuit, style, dir, measure, counts, 'INCLUDE_CHILDREN', pins));
    } catch (err) {
      console.warn('[CodeGraph] placing the blocks in one go failed, one container at a time instead', err);
      out = await separate();
    }
  }
  const boxes = new Map<string, Box>();
  const routes = new Map<string, Pt[]>();
  collect(out, boxes);
  let width = out.width ?? 0;
  let height = out.height ?? 0;
  const apartIds = new Set<string>();
  for (const r of apart) {
    const one = await layoutOnce(elk, buildElkGraph({ ...p, roots: [r], edges: [] }, style, dir, measure, counts, 'INCLUDE_CHILDREN', pins));
    const placed = new Map<string, Box>();
    collect(one, placed);
    // beside the circuit, at the end the signal flows to; the next one after it
    const dx = dir === 'RIGHT' ? width + APART_GAP : 0;
    const dy = dir === 'RIGHT' ? 0 : height + APART_GAP;
    for (const [id, b] of placed) {
      boxes.set(id, { x: b.x + dx, y: b.y + dy, w: b.w, h: b.h });
      apartIds.add(id);
    }
    if (dir === 'RIGHT') {
      width = dx + (one.width ?? 0);
      height = Math.max(height, one.height ?? 0);
    } else {
      height = dy + (one.height ?? 0);
      width = Math.max(width, one.width ?? 0);
    }
  }
  let obstacles: Obstacles | undefined;
  const blocking = () => (obstacles ??= wireObstacles(p, boxes));
  const holding = new Map<string, Set<string>>();
  const skipOf = (e: PEdge) => {
    let s = holding.get(e.id);
    if (!s) holding.set(e.id, (s = holdingEnds(p, e, dir)));
    return s;
  };
  const ends = (e: PEdge) => endsOf(p, e, boxes, dir, pins);
  const pattern = (e: PEdge): Pt[] => {
    const { from, to, back } = ends(e);
    const pts = drawWire(from, to, blocking(), skipOf(e));
    return back ? pts.reverse() : pts;
  };
  /** Every wire (of those `only` lets in) without a route yet: in the one pattern (route.ts). */
  const drawMissing = (only: (e: PEdge) => boolean = () => true) => {
    for (const e of p.edges) {
      if (routes.has(e.id) || !only(e) || !boxes.has(e.src) || !boxes.has(e.dst)) continue;
      routes.set(e.id, pattern(e));
    }
  };
  const placingWire = (e: PEdge) => !runOnly(e);
  const redrawn: Redrawn = { shortened: new Set(), work: { steps: 0 } };
  if (style === 'network') {
    drawMissing();
    clearWires(p, boxes, routes, ends, pattern, blocking, skipOf, () => true, redrawn);
    for (const e of p.edges) {
      const pts = routes.get(e.id);
      if (pts) routes.set(e.id, taut(pts, blocking(), skipOf(e)));
    }
  } else {
    // room for every wire, and a track of its own (tracks.ts). The wires that place the blocks come first, on their
    // own: only they make room, so a run moves no block; those only a run found are drawn once the blocks stand.
    drawMissing(placingWire);
    clearWires(p, boxes, routes, ends, pattern, blocking, skipOf, placingWire, redrawn);
    const containers = new Set<string>();
    for (const id of boxes.keys()) if (p.nodes.get(id)?.container) containers.add(id);
    const scene = { boxes, containers, title: HEADER_H, apart: apartIds };
    const wires: Wire[] = [];
    for (const e of p.edges)
      if (boxes.has(e.src) && boxes.has(e.dst))
        wires.push({ id: e.id, src: e.src, dst: e.dst, placing: !runOnly(e), fixedStart: !!pins?.get(e.src)?.ports.has(e.id), fixedEnd: !!pins?.has(e.dst) });
    const byId = new Map(p.edges.map((e) => [e.id, e]));
    const hooks: Hooks = {
      redraw: (ids) => {
        for (const id of ids) routes.delete(id);
        drawMissing(placingWire);
      },
      crossings: (id, pts) => blocking().crossings(pts, skipOf(byId.get(id)!)),
      moved: () => (obstacles = undefined),
    };
    // once blocks moved apart, wires that pass a block or go the long way now are drawn again, and need room too
    for (let round = 0; round < ROOM_PASSES; round++) {
      const grown = makeRoom(scene, routes, wires, hooks);
      if (!grown.w && !grown.h) break;
      width += grown.w;
      height += grown.h;
      obstacles = undefined;
      if (!clearWires(p, boxes, routes, ends, pattern, blocking, skipOf, placingWire, redrawn)) break;
    }
    drawMissing();
    clearWires(p, boxes, routes, ends, pattern, blocking, skipOf, (e) => !placingWire(e), redrawn);
    spaceWires(scene, routes, wires, hooks);
  }
  return { boxes, routes, width, height, ms: performance.now() - t0 };
}

/** The title bar of an open container, among the obstacles. */
const titleOf = (id: string) => `${id}\u0001title`;

/**
 * What wires go around (route.ts): every block of the picture, open containers included, and the title bar of every
 * open container. A wire goes into no block but those holding its ends (`holdingEnds`).
 */
export function wireObstacles(p: Projection, boxes: ReadonlyMap<string, Box>): Obstacles {
  const out: [string, Box][] = [];
  for (const [id, b] of boxes) {
    const n = p.nodes.get(id);
    if (!n) continue;
    out.push([id, b]);
    if (n.container) out.push([titleOf(id), { x: b.x, y: b.y, w: b.w, h: Math.min(b.h, HEADER_H) }]);
  }
  return new Obstacles(out);
}

/**
 * The blocks a wire may pass into: every container holding either of its ends. Not the ends themselves: a wire goes
 * from side to side of them, never across them. In a picture flowing down, a wire comes in from above and passes
 * under the title bars of those containers too (they cover it); flowing right, it keeps clear of them.
 */
export function holdingEnds(p: Projection, e: PEdge, dir: FlowDir): Set<string> {
  const out = new Set<string>();
  for (const end of [e.src, e.dst])
    for (let id = p.nodes.get(end)?.parent ?? null; id && !out.has(id); id = p.nodes.get(id)?.parent ?? null) {
      out.add(id);
      if (dir === 'DOWN') out.add(titleOf(id));
    }
  return out;
}

/** Length of an orthogonal path. */
function pathLength(pts: readonly Pt[]): number {
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
  return len;
}

/** A wire is a detour when it is this many times longer than a way around the blocks between its ends (plus DETOUR_SLACK). */
export const DETOUR_RATIO = 1.25;
const DETOUR_SLACK = 150;
/**
 * A wire is a detour too when it goes this far past the box its two ends span (`overshoot`), however long it is: the
 * ratio alone lets a wire across the picture go down and back up a column of blocks of any height.
 */
export const OVERSHOOT_MAX = 40;
/** A detour is drawn again when the shortest clear way is shorter by this much: a few pixels are not worth a new shape. */
const DETOUR_GAIN = 40;

/** What `clearWires` did so far in one layout: the detours already drawn the shortest clear way, and the work spent. */
interface Redrawn {
  shortened: Set<string>;
  work: SearchWork;
}

/** How far a wire goes past the box its two ends span (0: never). */
export function overshoot(pts: readonly Pt[]): number {
  const a = pts[0];
  const b = pts[pts.length - 1];
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  let out = 0;
  for (const p of pts) out = Math.max(out, x0 - p.x, p.x - x1, y0 - p.y, p.y - y1);
  return out;
}

/** A wire longer than any way between its blocks needs to be, or going far past its ends: drawn again if it can be shorter. */
function isDetour(pts: readonly Pt[], a: Box, b: Box): boolean {
  return overshoot(pts) > OVERSHOOT_MAX || pathLength(pts) > DETOUR_RATIO * (Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) + DETOUR_SLACK;
}

/**
 * What drawing wires again may cost in one layout (route.ts `SearchWork`; about 25,000 steps a millisecond on a laptop):
 * a huge view keeps the rest as they are. Counted, not timed, so that the same code is the same picture every time.
 */
const REDRAW_LIMIT = 20_000_000;
/** What trying the simple shapes for one wire costs, in the same steps. */
const SHAPES_STEPS = 2000;

/**
 * Wires drawn again, the shortest way between their two blocks that passes no block (route.ts `searchAround`):
 *
 *   - a wire through a block other than those holding its ends (`holdingEnds`): the shapes of
 *     the pattern (route.ts `drawWire`) keep the one passing the fewest blocks when every shape passes some, and a
 *     block that moved to make room may stand in the way of a wire drawn before;
 *   - a detour (`isDetour`): a wire sent around the whole picture (a layered layout puts callers before callees; a
 *     call the other way, a class calling a helper in a folder placed before it, a callback, leaves its block on the
 *     far side and comes round every container in between), or one going far past its two ends, down a column of
 *     blocks and back up when the way past their other end is short. Drawn again when the shortest clear way is
 *     shorter by DETOUR_GAIN, the farthest round first; once each (`Redrawn`), as blocks moving apart keep it so.
 *
 * Wires through blocks come first, up to REDRAW_LIMIT; only the wires `only` lets in. A wire of a block with pins keeps
 * its rows (out at its call's row, in at the title). Every level and language alike. Returns how many were drawn again.
 */
function clearWires(
  p: Projection,
  boxes: ReadonlyMap<string, Box>,
  routes: Map<string, Pt[]>,
  ends: (e: PEdge) => Ends,
  pattern: (e: PEdge) => Pt[],
  blocking: () => Obstacles,
  skipOf: (e: PEdge) => ReadonlySet<string>,
  only: (e: PEdge) => boolean,
  done: Redrawn,
): number {
  let all: Box | undefined;
  const extent = (): Box => {
    if (all) return all;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const b of boxes.values()) {
      x0 = Math.min(x0, b.x);
      y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w);
      y1 = Math.max(y1, b.y + b.h);
    }
    return (all = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  };
  const through: PEdge[] = [];
  const long: PEdge[] = [];
  for (const e of p.edges) {
    const pts = routes.get(e.id);
    const a = boxes.get(e.src);
    const b = boxes.get(e.dst);
    if (!pts || pts.length < 2 || !a || !b || !only(e)) continue;
    if (blocking().crossings(pts, skipOf(e), 0) > 0) through.push(e);
    else if (!done.shortened.has(e.id) && isDetour(pts, a, b)) long.push(e);
  }
  // the farthest round first, up to the limit
  const past = new Map(long.map((e) => [e.id, overshoot(routes.get(e.id)!)]));
  long.sort((x, y) => past.get(y.id)! - past.get(x.id)!);
  const redraw = (e: PEdge, crossing: boolean) => {
    done.work.steps += SHAPES_STEPS;
    const a = boxes.get(e.src)!;
    const b = boxes.get(e.dst)!;
    const skip = skipOf(e);
    let alt = pattern(e);
    // the shapes pass a block or go far round: the shortest clear way, if shorter
    const blocked = blocking().crossings(alt, skip, 0) > 0;
    if (blocked || isDetour(alt, a, b)) {
      const { from, to, back } = ends(e);
      const found = searchAround(from, to, blocking(), skip, extent(), done.work);
      if (found && (blocked || pathLength(found) < pathLength(alt))) alt = back ? found.reverse() : found;
    }
    if (crossing || pathLength(routes.get(e.id)!) > pathLength(alt) + DETOUR_GAIN) routes.set(e.id, alt);
  };
  let changed = 0;
  for (const [list, crossing] of [
    [through, true],
    [long, false],
  ] as const)
    for (const e of list) {
      if (done.work.steps > REDRAW_LIMIT) return changed;
      const was = routes.get(e.id);
      redraw(e, crossing);
      if (!crossing) done.shortened.add(e.id);
      if (routes.get(e.id) !== was) changed++;
    }
  return changed;
}

// ---------------------------------------------------------------------------
// Path geometry shared by SVG wires and flow particles
// ---------------------------------------------------------------------------

/** The bend at corner `i` of a path, `r` wide where its two stretches leave room: where it starts, the corner, its end. */
function bend(pts: readonly Pt[], i: number, r: number): [Pt, Pt, Pt] {
  const corner = pts[i];
  const [before, after] = [pts[i - 1], pts[i + 1]];
  const l1 = Math.hypot(corner.x - before.x, corner.y - before.y);
  const l2 = Math.hypot(after.x - corner.x, after.y - corner.y);
  const rr = Math.min(r, l1 / 2, l2 / 2);
  if (rr < 0.5) return [corner, corner, corner];
  const towards = (p: Pt, length: number): Pt => ({ x: corner.x + ((p.x - corner.x) / length) * rr, y: corner.y + ((p.y - corner.y) / length) * rr });
  return [towards(before, l1), corner, towards(after, l2)];
}

/** A path through the points with rounded corners. */
export function roundedPath(pts: Pt[], r = 7): string {
  if (pts.length < 2) return '';
  let d = `M${f(pts[0].x)},${f(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [a, corner, b] = bend(pts, i, r);
    d += a === corner ? `L${f(corner.x)},${f(corner.y)}` : `L${f(a.x)},${f(a.y)}Q${f(corner.x)},${f(corner.y)} ${f(b.x)},${f(b.y)}`;
  }
  const last = pts[pts.length - 1];
  return d + `L${f(last.x)},${f(last.y)}`;
}

/** How wide a wire of the network style bends at its corners. */
const BEND = 32;

/**
 * A wire of the network style: straight from corner to corner of its route, in a wide bend at each. It stays inside
 * its corners: it never swings out over the picture.
 */
export function smoothPath(pts: Pt[]): string {
  return roundedPath(pts, BEND);
}

/** A part of a path this long is drawn on its own, a shorter one with its neighbours (see `splitPath`). */
const PART_LENGTH = 200;

/**
 * A path of `roundedPath` or `smoothPath` in parts that draw the same line: each long straight stretch on its own,
 * the short stretches and corners between them together. `at`: how far along the path the part starts, so that its
 * dashes go on where the part before left off (`stroke-dashoffset`).
 */
export function splitPath(d: string): { d: string; at: number }[] {
  const out: { d: string; at: number }[] = [];
  let from: Pt = { x: 0, y: 0 };
  let at = 0;
  let part = '';
  let partAt = 0;
  let partLength = 0;
  const flush = () => {
    if (part) out.push({ d: part, at: partAt });
    part = '';
    partLength = 0;
  };
  for (const [, op, args] of d.matchAll(/([MLQ])([^MLQ]*)/g)) {
    const n = args.split(/[ ,]/).map(Number);
    const points: Pt[] = [];
    for (let i = 0; i + 1 < n.length; i += 2) points.push({ x: n[i], y: n[i + 1] });
    const to = points[points.length - 1];
    if (op !== 'M') {
      const length = stepLength(from, points);
      if (partLength + length > PART_LENGTH) flush();
      if (!part) {
        part = `M${f(from.x)},${f(from.y)}`;
        partAt = at;
      }
      part += op + args;
      partLength += length;
      at += length;
    }
    from = to;
  }
  flush();
  return out;
}

/** Length of a line or curve from `from` through its control points: between its chord and its control polygon. */
function stepLength(from: Pt, points: Pt[]): number {
  let polygon = 0;
  let prev = from;
  for (const p of points) {
    polygon += Math.hypot(p.x - prev.x, p.y - prev.y);
    prev = p;
  }
  const chord = Math.hypot(prev.x - from.x, prev.y - from.y);
  const degree = points.length;
  return (2 * chord + (degree - 1) * polygon) / (degree + 1);
}

/** The arrowhead at the end of a wire: slim, or the wide hollow one of an inheritance. */
export function arrowPath(pts: Pt[], wide: boolean): string {
  const tip = pts[pts.length - 1];
  let k = pts.length - 2;
  while (k > 0 && pts[k].x === tip.x && pts[k].y === tip.y) k--;
  const length = Math.hypot(tip.x - pts[k].x, tip.y - pts[k].y) || 1;
  const ux = (tip.x - pts[k].x) / length;
  const uy = (tip.y - pts[k].y) / length;
  const { back, half } = wide ? { back: 9.2, half: 4.6 } : { back: 5.5, half: 2.5 };
  const bx = tip.x - ux * back;
  const by = tip.y - uy * back;
  return `M${f(bx - uy * half)},${f(by + ux * half)}L${f(tip.x)},${f(tip.y)}L${f(bx + uy * half)},${f(by - ux * half)}Z`;
}

/** Points along the drawn wire, for particles (`smooth`: its bends too, wide enough in the network style to be seen). */
export function samplePath(pts: Pt[], smooth: boolean): Pt[] {
  if (!smooth || pts.length < 3) return pts;
  const out: Pt[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [a, corner, b] = bend(pts, i, BEND);
    for (let s = 0; s <= 6; s++) {
      const t = s / 6;
      const u = 1 - t;
      out.push({ x: u * u * a.x + 2 * u * t * corner.x + t * t * b.x, y: u * u * a.y + 2 * u * t * corner.y + t * t * b.y });
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function f(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}
