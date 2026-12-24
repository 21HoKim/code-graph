/**
 * A sheet: what is to be laid out, and where everything on it came to stand, as plain lists of numbers. Blocks and
 * wires are known by their place in the lists, and that is all the layout needs (no graph, no texts): a sheet goes to
 * the layout worker as it is, and two of them can be told apart, so that the same one is never laid out twice.
 */
import type { PEdge, PNode, Projection } from '../projection';
import type { PinGeometry } from '../pins';
import { FONT_HEAD, labelOf, leafSize, tagWidth, type Measure } from './labels';
import type { Box, FlowDir, LayoutResult, LayoutStyle } from './model';

/** What a block is (`Sheet.kind`), as bits. */
export const CONTAINER = 1;
/** What the program talks to outside itself: it stands at the far edge of the circuit. */
export const AT_END = 2;
/** A top-level block only a run found, and what it holds: laid out on its own, beside the circuit. */
export const ASIDE = 4;

/** What a wire is (`Sheet.way`), as bits. */
export const RUN_ONLY = 1;
export const INWARD = 2;

export interface Sheet {
  style: LayoutStyle;
  dir: FlowDir;
  /** Per block, a container right before what it holds: the container around it (-1: none). */
  parent: Int32Array;
  kind: Uint8Array;
  /** Per block its size; for an open container the least it may have. */
  w: Float64Array;
  h: Float64Array;
  /** Per block with pins the row calls come in at, from its top; NaN for every other. */
  entry: Float64Array;
  /** Per wire the blocks it joins, and the container that holds both (-1: none does). */
  src: Int32Array;
  dst: Int32Array;
  host: Int32Array;
  /** Per wire how many calls, accesses and the like in the code it stands for. */
  weight: Uint32Array;
  /** Per wire that leaves a block with pins the row it leaves from, from the top of the block; NaN for every other. */
  row: Float64Array;
  way: Uint8Array;
}

/** Where everything on a sheet stands. */
export interface Laid {
  /** x, y, width and height of block i, from 4 * i on. */
  boxes: Float64Array;
  /** The column of its container each block stands in; -1: in none. */
  column: Int32Array;
  /** Wire i goes through the points from `first[i]` to before `first[i + 1]`; the x and y of point k are at 2 * k. */
  first: Uint32Array;
  points: Float64Array;
  width: number;
  height: number;
}

/** How the blocks of a sheet stand already, in the picture it follows: they keep their order (place.ts). */
export interface Standing {
  /** The column of its container each block stands in; -1: in none, or it is not there yet. */
  column: Int32Array;
  /** How far across the flow it is; NaN for one that stands in no column. */
  across: Float64Array;
}

/** A sheet, and the ids its blocks and wires have in the projection. */
export interface NamedSheet {
  sheet: Sheet;
  blocks: string[];
  wires: string[];
  standing?: Standing;
}

/** Room in an open container's title bar beside its texts, and the least height of one. */
const HEAD_ROOM = 56;
const CONTAINER_MIN_H = 64;

/**
 * A wire only a run found (a call the analysis missed, an address the program used): it takes no part in placing the
 * blocks, so a run and its replay show the circuit where the code alone puts it; it is drawn around the blocks once
 * they stand.
 */
export function runOnly(e: PEdge): boolean {
  return e.rels.length > 0 && e.rels.every((r) => r.via === 'runtime');
}

/**
 * A wire coming into the program from what it talks to outside itself. Laid out the other way round, as one going
 * out to it: the Outside stays at the far edge with its wires straight across instead of around the whole circuit.
 * The route is turned back, so it is drawn, and flows, in its own direction.
 */
function inward(p: Projection, e: PEdge): boolean {
  return !!p.nodes.get(e.src)?.t.outside && !p.nodes.get(e.dst)?.t.outside;
}

export interface SheetOptions {
  style: LayoutStyle;
  dir: FlowDir;
  /** how wide a text is */
  measure: Measure;
  /** what stands under a block's title */
  counts: (n: PNode) => string;
  /** blocks opened with their pins (pins.ts) */
  pins?: ReadonlyMap<string, PinGeometry>;
  /** top-level blocks only a run found (`ASIDE`) */
  aside?: ReadonlySet<string>;
  /** the picture this one follows, whose order it is to keep: a block opened or closed in it, the code changed a little */
  after?: { proj: Projection; layout: LayoutResult };
}

/** How many blocks (their texts are measured) and wires are gone through before giving way: a few tenths of a millisecond of it. */
const [BLOCKS, WIRES] = [50, 500];

/** The sheet of a projection: every text measured, every block and wire by its place. */
export function* sheetOf(p: Projection, o: SheetOptions): Generator<void, NamedSheet> {
  const { measure, counts, pins, aside } = o;
  const blocks: string[] = [];
  const at = new Map<string, number>();
  const nodes: PNode[] = [];
  const parents: number[] = [];
  const add = (id: string, parent: number) => {
    const n = p.nodes.get(id)!;
    const i = blocks.push(id) - 1;
    at.set(id, i);
    nodes.push(n);
    parents.push(parent);
    if (n.container) for (const c of n.children) add(c, i);
  };
  for (const apart of [false, true]) for (const r of p.roots) if (!!aside?.has(r) === apart) add(r, -1);

  const n = blocks.length;
  const parent = Int32Array.from(parents);
  const kind = new Uint8Array(n);
  const w = new Float64Array(n);
  const h = new Float64Array(n);
  const entry = new Float64Array(n).fill(NaN);
  for (const [i, node] of nodes.entries()) {
    if (i % BLOCKS === 0) yield;
    const { t } = node;
    if (parent[i] < 0) {
      if (t.outside && !t.endpoint) kind[i] |= AT_END;
      if (aside?.has(blocks[i])) kind[i] |= ASIDE;
    } else kind[i] |= kind[parent[i]] & ASIDE;
    const pinned = pins?.get(blocks[i]);
    if (node.container) {
      kind[i] |= CONTAINER;
      w[i] = Math.ceil(measure(t.label, FONT_HEAD) + tagWidth(t.tag, measure) + HEAD_ROOM);
      h[i] = CONTAINER_MIN_H;
    } else if (pinned) {
      w[i] = pinned.w;
      h[i] = pinned.h;
      entry[i] = pinned.entryY;
    } else {
      const s = leafSize(node, labelOf(node, counts), measure);
      w[i] = s.w;
      h[i] = s.h;
    }
  }

  const edges = p.edges.filter((e) => at.has(e.src) && at.has(e.dst));
  const m = edges.length;
  const src = new Int32Array(m);
  const dst = new Int32Array(m);
  const host = new Int32Array(m);
  const weight = new Uint32Array(m);
  const row = new Float64Array(m).fill(NaN);
  const way = new Uint8Array(m);
  for (const [i, e] of edges.entries()) {
    if (i % WIRES === 0) yield;
    src[i] = at.get(e.src)!;
    dst[i] = at.get(e.dst)!;
    host[i] = e.lca === null ? -1 : (at.get(e.lca) ?? -1);
    // (what a run found besides does not count: the blocks stand in the same places with it and without)
    weight[i] = Math.max(1, e.rels.filter((r) => r.via !== 'runtime').length);
    row[i] = pins?.get(e.src)?.ports.get(e.id) ?? NaN;
    if (runOnly(e)) way[i] |= RUN_ONLY;
    if (inward(p, e)) way[i] |= INWARD;
  }
  const sheet: Sheet = { style: o.style, dir: o.dir, parent, kind, w, h, entry, src, dst, host, weight, row, way };
  return { sheet, blocks, wires: edges.map((e) => e.id), ...(o.after ? { standing: standingIn(o.after, nodes, o.dir) } : {}) };
}

/** How blocks stand in a picture: those that are in it, in the same container. */
function standingIn({ proj, layout }: { proj: Projection; layout: LayoutResult }, nodes: readonly PNode[], dir: FlowDir): Standing {
  const column = new Int32Array(nodes.length).fill(-1);
  const across = new Float64Array(nodes.length).fill(NaN);
  nodes.forEach(({ id, parent }, i) => {
    const [b, c] = [layout.boxes.get(id), layout.columns.get(id)];
    if (!b || c === undefined || proj.nodes.get(id)?.parent !== parent) return;
    column[i] = c;
    across[i] = dir === 'RIGHT' ? b.y : b.x;
  });
  return { column, across };
}

/** The places of a sheet's blocks and wires, by the ids they have in the projection; `ms`: how long they were waited for. */
export function resultOf({ blocks, wires }: NamedSheet, laid: Laid, ms = 0): LayoutResult {
  const { boxes: b, first, points, width, height } = laid;
  const boxes = new Map<string, Box>();
  const columns = new Map<string, number>();
  blocks.forEach((id, i) => {
    boxes.set(id, { x: b[4 * i], y: b[4 * i + 1], w: b[4 * i + 2], h: b[4 * i + 3] });
    if (laid.column[i] >= 0) columns.set(id, laid.column[i]);
  });
  return { boxes, columns, lines: { ids: wires, first, points }, width, height, ms };
}
