/**
 * Where the blocks stand: ELK's layered placement, all of them in one go or one container at a time (model.ts
 * `Placement`). ELK places blocks only; every wire is drawn afterwards (wires.ts), in one pattern whatever the size.
 *
 * One container at a time, from the inside out, each is a graph of its own: what it holds as plain boxes, and the wires
 * between them. What ELK made of a graph is kept, so a change of view asks it only about the containers that changed:
 * opening one block of a large picture is laid out again from that block outwards, not everywhere.
 */
import { HEADER_H } from './labels';
import type { FlowDir, LayoutStyle } from './model';
import { ASIDE, AT_END, CONTAINER, INWARD, RUN_ONLY, type Sheet } from './sheet';

/** The part of ELK's JSON format used here. */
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
  x: number;
  y: number;
  width: number;
  height: number;
  layoutOptions: Record<string, string>;
}
interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
}

/** ELK itself: lays out the graph, in place (elk.ts). */
export type Elk = (graph: ElkNode) => ElkNode;

/** Room around what a container holds, beside and below; above it, under the title bar. */
const PAD = 14;
const PAD_TOP = HEADER_H + 10;
/** With more blocks than this in one container they are packed in rows: layers would make it a long strip. */
const PACK_ABOVE_CHILDREN = 60;
/** Room between the circuit and the blocks only a run found: ELK's room between components. */
const APART_GAP = 36;
/** What is kept of layouts made before, in characters of ELK's input and output: the oldest go first. */
const KEPT_CHARS = 24_000_000;

function rootOptions(style: LayoutStyle, dir: FlowDir, whole: boolean): Record<string, string> {
  const circuit = style === 'circuit';
  return {
    'elk.algorithm': 'layered',
    'elk.direction': dir,
    'elk.hierarchyHandling': whole ? 'INCLUDE_CHILDREN' : 'SEPARATE_CHILDREN',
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

/** Settings of an open container (its title bar kept free, never narrower than its texts). */
function containerOptions(s: Sheet, i: number): Record<string, string> {
  return {
    'elk.padding': `[top=${PAD_TOP},left=${PAD},bottom=${PAD},right=${PAD}]`,
    'elk.nodeSize.constraints': '[MINIMUM_SIZE]',
    'elk.nodeSize.minimum': `(${s.w[i]}, ${s.h[i]})`,
  };
}

/** One container at a time: crowded ones packed in rows, light layering elsewhere. */
function compactOptions(children: number): Record<string, string> {
  if (children > PACK_ABOVE_CHILDREN) return { 'elk.algorithm': 'rectpacking', 'elk.spacing.nodeNode': '18' };
  return {
    'elk.layered.thoroughness': '2',
    'elk.layered.crossingMinimization.greedySwitch.type': 'OFF',
    'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
  };
}

/** What a sheet holds, container by container. */
interface Tree {
  /** What each container holds, in order. */
  children: Map<number, number[]>;
  /** The top-level blocks of the circuit, and those only a run found. */
  roots: number[];
  aside: number[];
}

function treeOf(s: Sheet): Tree {
  const tree: Tree = { children: new Map(), roots: [], aside: [] };
  for (let i = 0; i < s.parent.length; i++) {
    if (s.kind[i] & CONTAINER) tree.children.set(i, []);
    const up = s.parent[i];
    if (up >= 0) tree.children.get(up)!.push(i);
    else (s.kind[i] & ASIDE ? tree.aside : tree.roots).push(i);
  }
  return tree;
}

/** Ports of a block with pins: where calls come in, where wire `e` leaves. */
const portIn = (block: string) => `${block}i`;
const portOut = (block: string, e: number) => `${block}o${e}`;

/** Lays out the blocks of sheets, and keeps what ELK made of each container. */
export class Placer {
  /** ELK's answers by its input, the newest last: x, y, width and height of the container and of each block in it. */
  private readonly kept = new Map<string, Float64Array>();
  private keptChars = 0;
  /** Graphs given to ELK, and the blocks and wires in them: what a change of view cost. */
  readonly work = { graphs: 0, blocks: 0, wires: 0 };

  constructor(private readonly elk: Elk) {}

  /** The place of every block of `s` into `boxes` (x, y, w, h of block i from 4 * i on); returns the size of the picture. */
  *place(s: Sheet, boxes: Float64Array): Generator<void, { width: number; height: number }> {
    const tree = treeOf(s);
    let { width, height } = (s.compact ? undefined : this.inOneGo(s, tree, boxes)) ?? (yield* this.compact(s, tree, boxes));
    // blocks only a run found stand beside the circuit, at the end the signal flows to, one after the other: the
    // circuit is laid out as without them, the same picture with or without the run
    for (const r of tree.aside) {
      const one = this.whole(s, tree, [r], false, boxes);
      const dx = s.dir === 'RIGHT' ? width + APART_GAP : 0;
      const dy = s.dir === 'RIGHT' ? 0 : height + APART_GAP;
      for (const i of within(tree, r)) {
        boxes[4 * i] += dx;
        boxes[4 * i + 1] += dy;
      }
      width = Math.max(width, dx + one.width);
      height = Math.max(height, dy + one.height);
    }
    return { width, height };
  }

  /** The graph as ELK lays it out: the size of the whole, then every block of it, in the order they are listed. */
  private lay(graph: ElkNode): Float64Array {
    const input = JSON.stringify(graph);
    const known = this.kept.get(input);
    if (known) {
      // the newest again
      this.kept.delete(input);
      this.kept.set(input, known);
      return known;
    }
    this.work.graphs++;
    const out: number[] = [];
    const count = (n: ElkNode) => {
      this.work.wires += n.edges?.length ?? 0;
      for (const c of n.children ?? []) {
        this.work.blocks++;
        count(c);
      }
    };
    count(graph);
    const collect = (n: ElkNode) => {
      out.push(n.x ?? 0, n.y ?? 0, n.width ?? 0, n.height ?? 0);
      for (const c of n.children ?? []) collect(c);
    };
    collect(this.elk(graph));
    const places = Float64Array.from(out);
    this.kept.set(input, places);
    const chars = (text: string, list: Float64Array) => text.length + 8 * list.length;
    this.keptChars += chars(input, places);
    for (const [text, list] of this.kept) {
      if (this.keptChars <= KEPT_CHARS || text === input) break;
      this.kept.delete(text);
      this.keptChars -= chars(text, list);
    }
    return places;
  }

  /** The circuit in one go; undefined when ELK cannot (it fails on some graphs). */
  private inOneGo(s: Sheet, tree: Tree, boxes: Float64Array): { width: number; height: number } | undefined {
    try {
      return this.whole(s, tree, tree.roots, true, boxes);
    } catch (err) {
      console.warn('[CodeGraph] placing the blocks in one go failed, one container at a time instead', err);
      return undefined;
    }
  }

  /** One container at a time, from the inside out. */
  private *compact(s: Sheet, tree: Tree, boxes: Float64Array): Generator<void, { width: number; height: number }> {
    const { parent } = s;
    /** The wires that count inside each container (-1: the top): between the two blocks in it that hold its ends. */
    const inside = new Map<number, number[]>();
    for (let e = 0; e < s.src.length; e++)
      if (!(s.way[e] & RUN_ONLY) && !((s.kind[s.src[e]] | s.kind[s.dst[e]]) & ASIDE)) (inside.get(s.host[e]) ?? inside.set(s.host[e], []).get(s.host[e])!).push(e);
    const lift = (i: number, host: number) => {
      while (parent[i] !== host && parent[i] >= 0) i = parent[i];
      return i;
    };
    /** Lays out what container `c` holds (-1: the top-level blocks); returns the size it takes. */
    const lay = (c: number, held: readonly number[]): { width: number; height: number } => {
      const at = new Map(held.map((i, k) => [i, k]));
      const packed = held.length > PACK_ABOVE_CHILDREN;
      const edges: ElkEdge[] = [];
      const pinned = new Map<number, ElkPort[]>();
      const seen = new Set<number>();
      if (!packed)
        for (const e of inside.get(c) ?? []) {
          const back = (s.way[e] & INWARD) !== 0;
          const [src, dst] = back ? [s.dst[e], s.src[e]] : [s.src[e], s.dst[e]];
          const a = lift(src, c);
          const b = lift(dst, c);
          const pair = at.get(a)! * held.length + at.get(b)!;
          if (a === b || seen.has(pair)) continue;
          seen.add(pair);
          const [from, to] = [String(at.get(a)), String(at.get(b))];
          edges.push({
            id: `e${edges.length}`,
            sources: [!back && a === src ? leaves(s, e, from, pinned) : from],
            targets: [!back && b === dst ? enters(s, b, to) : to],
          });
        }
      const top = c < 0;
      const children = held.map((i, k): ElkNode => {
        const node: ElkNode = { id: String(k), width: boxes[4 * i + 2], height: boxes[4 * i + 3] };
        if (!Number.isNaN(s.entry[i])) addPorts(s, i, node, pinned);
        if (s.kind[i] & AT_END) node.layoutOptions = { ...node.layoutOptions, 'elk.layered.layering.layerConstraint': 'LAST' };
        return node;
      });
      const out = this.lay({ id: 'all', layoutOptions: { ...(top ? rootOptions(s.style, s.dir, false) : containerOptions(s, c)), ...compactOptions(held.length) }, children, edges });
      held.forEach((i, k) => boxes.set(out.subarray(4 * k + 4, 4 * k + 8), 4 * i));
      return { width: out[2], height: out[3] };
    };
    for (let i = 0; i < parent.length; i++) boxes.set([0, 0, s.w[i], s.h[i]], 4 * i);
    // a container comes right before what it holds: from the last to the first, each one's own come before it
    for (let i = parent.length - 1; i >= 0; i--) {
      if (!(s.kind[i] & CONTAINER) || s.kind[i] & ASIDE) continue;
      const size = lay(i, tree.children.get(i)!);
      boxes[4 * i + 2] = size.width;
      boxes[4 * i + 3] = size.height;
      yield;
    }
    const all = lay(-1, tree.roots);
    // from the outside in: what a container holds is where it is, plus where that stands
    for (let i = 0; i < parent.length; i++) {
      if (parent[i] < 0 || s.kind[i] & ASIDE) continue;
      boxes[4 * i] += boxes[4 * parent[i]];
      boxes[4 * i + 1] += boxes[4 * parent[i] + 1];
    }
    return all;
  }

  /** `roots` and all they hold in one go; `wired`: with the wires between them. */
  private whole(s: Sheet, tree: Tree, roots: readonly number[], wired: boolean, boxes: Float64Array): { width: number; height: number } {
    const order: number[] = [];
    const nodes = new Map<number, ElkNode>();
    const pinned = new Map<number, ElkPort[]>();
    const root: ElkNode = { id: 'all', layoutOptions: rootOptions(s.style, s.dir, true), children: [], edges: [] };
    const build = (i: number, into: ElkNode) => {
      const node: ElkNode = { id: String(order.push(i) - 1) };
      const held = tree.children.get(i);
      if (held) {
        node.children = [];
        node.edges = [];
        node.layoutOptions = containerOptions(s, i);
        for (const c of held) build(c, node);
      } else {
        node.width = s.w[i];
        node.height = s.h[i];
      }
      if (s.kind[i] & AT_END) node.layoutOptions = { ...node.layoutOptions, 'elk.layered.layering.layerConstraint': 'LAST' };
      into.children!.push(node);
      nodes.set(i, node);
    };
    for (const r of roots) build(r, root);
    if (wired)
      for (let e = 0; e < s.src.length; e++) {
        const a = nodes.get(s.src[e]);
        const b = nodes.get(s.dst[e]);
        if (!a || !b || s.way[e] & RUN_ONLY) continue;
        const [from, to] = s.way[e] & INWARD ? [b.id, a.id] : [leaves(s, e, a.id, pinned), enters(s, s.dst[e], b.id)];
        (nodes.get(s.host[e]) ?? root).edges!.push({ id: `e${e}`, sources: [from], targets: [to] });
      }
    for (const [i, node] of nodes) if (!Number.isNaN(s.entry[i])) addPorts(s, i, node, pinned);
    const out = this.lay(root);
    order.forEach((i, k) => boxes.set(out.subarray(4 * k + 4, 4 * k + 8), 4 * i));
    return { width: out[2], height: out[3] };
  }
}

/**
 * The end of wire `e` at the block it leaves (`id` in the graph): on a block with pins the row of its call, a port of
 * its own, which goes on the list of the block's (`pinned`).
 */
function leaves(s: Sheet, e: number, id: string, pinned: Map<number, ElkPort[]>): string {
  if (Number.isNaN(s.row[e])) return id;
  const i = s.src[e];
  const port = portOut(id, e);
  (pinned.get(i) ?? pinned.set(i, []).get(i)!).push({ id: port, x: s.w[i], y: s.row[e] - 0.5, width: 1, height: 1, layoutOptions: { 'elk.port.side': 'EAST' } });
  return port;
}

/** The end of a wire at block `i` it comes into: on a block with pins its title. */
const enters = (s: Sheet, i: number, id: string) => (Number.isNaN(s.entry[i]) ? id : portIn(id));

/** The ports of block `i`, which has pins: calls come in at its title, and each wire leaves from the row of its call. */
function addPorts(s: Sheet, i: number, node: ElkNode, pinned: ReadonlyMap<number, ElkPort[]>): void {
  node.layoutOptions = { ...node.layoutOptions, 'elk.portConstraints': 'FIXED_POS' };
  node.ports = [{ id: portIn(node.id), x: -1, y: s.entry[i] - 0.5, width: 1, height: 1, layoutOptions: { 'elk.port.side': 'WEST' } }, ...(pinned.get(i) ?? [])];
}

/** Block `r` and all it holds. */
function within(tree: Tree, r: number): number[] {
  const out = [r];
  for (let k = 0; k < out.length; k++) out.push(...(tree.children.get(out[k]) ?? []));
  return out;
}
