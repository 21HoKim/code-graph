/**
 * Projection: view tree (tree.ts) -> visible graph at an abstraction level.
 *
 *   project()    decides which tree nodes are open (containers) or closed (blocks), lifts every relation to the
 *                nearest visible ancestors and aggregates parallel wires
 *   fitted()     the same, with open containers folded until the picture is small enough to draw (VIEW_LIMIT)
 *
 * Which blocks and wires a state shows is worked out by numbers alone (`cutOf`): a picture may be far too large at
 * first, and what it shows is made (`Projection`) only once it is folded.
 *
 * Pure functions, no DOM: unit-tested in Node. All of it runs in slices (shared/slices.ts), as a large graph takes a while.
 */
import type { CodeGraph, Confidence, Relation, RelationKind } from '../core/analysis/model';
import { atOnce, onceFor } from '../shared/slices';
import { RANK, type TNode, type ViewKind, type ViewTree } from './tree';

export const CONF_RANK: Record<Confidence, number> = { exact: 3, likely: 2, guess: 1 };
export const ALL_KINDS: RelationKind[] = ['call', 'spawn', 'instantiate', 'inherit', 'include', 'import', 'net'];

/** Along which of the wires between two blocks a call goes: its own, else one that starts a thread, else one that makes an object, else any. */
const CALLS_FIRST: RelationKind[] = [...new Set<RelationKind>(['call', 'spawn', 'instantiate', ...ALL_KINDS])];

/** How many relations are gone through before giving way: a few tenths of a millisecond of it. */
const STEP = 1000;

export interface ProjectOptions {
  level: ViewKind;
  expand: Set<string>;
  collapse: Set<string>;
  kinds: Set<RelationKind>;
  minConf: Confidence;
  focus?: { id: string; hops: number } | null;
}

export interface PNode {
  id: string;
  t: TNode;
  container: boolean;
  parent: string | null;
  children: readonly string[];
  /** How many containers are around it. */
  depth: number;
  /** relations whose both ends fell inside this block */
  internal: number;
}

export interface PEdge {
  id: string;
  kind: RelationKind;
  src: string;
  dst: string;
  count: number;
  conf: Confidence;
  rels: Relation[];
  /** lowest common visible container, null = root */
  lca: string | null;
  /** callee returns a value: data flows back along the wire */
  returns: boolean;
}

export interface Projection {
  nodes: Map<string, PNode>;
  roots: string[];
  edges: PEdge[];
  leaves: number;
  /** Visible block that stands for an entity id or file id ('f:…'), if any. */
  repOf(id: string): string | undefined;
  /** The same as a number, for `wire`; -1: none does. */
  numberOf(id: string): number;
  /** The wire from one block to another, both by number: of a kind, or else the one a call goes along (`CALLS_FIRST`). */
  wire(from: number, to: number, kind?: RelationKind): PEdge | undefined;
}

// ---------------------------------------------------------------------------
// what is open
// ---------------------------------------------------------------------------

/** Requested level, snapped to the nearest finer level that exists (or the finest one). */
export function effectiveLevel({ levels }: ViewTree, level: ViewKind): ViewKind {
  if (levels.includes(level)) return level;
  return levels.find((l) => RANK[l] >= RANK[level]) ?? levels[levels.length - 1];
}

type Opened = Pick<ProjectOptions, 'level' | 'expand' | 'collapse'>;

/** Whether the node at a place of the tree is open in a state; `level`: the one of the state, as it exists in this tree. */
function isOpen(tree: ViewTree, at: number, { expand, collapse }: Opened, level: ViewKind): boolean {
  const n = tree.walk[at];
  if (!n.children.length || collapse.has(n.id)) return false;
  if (expand.has(n.id)) return true;
  // a workspace analyzed in part: what holds nothing analyzed opens only when asked (it may be most of the tree)
  if (n.partial) return false;
  if (n.kind !== level) return RANK[n.kind] < RANK[level];
  // nested namespaces / classes open up to show the finest unit of that kind; folders do not (that would
  // spill their loose files onto the Folder level), nor do headers (their source is part of the same unit)
  if (n.kind === 'dir' || n.kind === 'file') return false;
  for (let c = at + 1; c < tree.end[at]; c = tree.end[c]) if (tree.walk[c].kind === n.kind) return true;
  return false;
}

/** What a level shows with nothing opened or closed by hand: its blocks, and its blocks and open containers. */
function shownAtLevel(tree: ViewTree, level: ViewKind): { leaves: number; all: number } {
  const none = new Set<string>();
  const o = { level, expand: none, collapse: none };
  let leaves = 0;
  let all = 0;
  for (let at = 0; at < tree.walk.length; all++) {
    const open = isOpen(tree, at, o, effectiveLevel(tree, level));
    if (!open) leaves++;
    at = open ? at + 1 : tree.end[at];
  }
  return { leaves, all };
}

/** Count visible blocks at each level (used to pick a readable starting level). */
export function leavesAtLevel(tree: ViewTree, level: ViewKind): number {
  return shownAtLevel(tree, level).leaves;
}

/**
 * The finest level showing at most `maxBlocks` blocks. A level showing the very same picture as a coarser one is not
 * finer (a workspace analyzed in part, before anything is analyzed, shows its folders at every level).
 */
export function pickLevel(tree: ViewTree, maxBlocks = 40): ViewKind {
  let best = tree.levels[0];
  let shown = -1;
  for (const l of tree.levels) {
    const s = shownAtLevel(tree, l);
    if (s.leaves > maxBlocks) break;
    // a finer level opens more, so the same number of nodes is the same picture
    if (s.all !== shown) [best, shown] = [l, s.all];
  }
  return best;
}

// ---------------------------------------------------------------------------
// by numbers
// ---------------------------------------------------------------------------

/** The relations of a graph that have both ends in a tree, as columns. */
interface Ends {
  relations: Relation[];
  /** The places in the tree of the nodes that stand for what they join. */
  from: Int32Array;
  to: Int32Array;
  /** The place of their kind in `CALLS_FIRST`, how sure they are (`CONF_RANK`), how many there are, and whether a call gives something back. */
  kind: Uint8Array;
  sure: Uint8Array;
  count: Uint32Array;
  returns: Uint8Array;
}

function* columns(tree: ViewTree, g: CodeGraph): Generator<void, Ends> {
  const givesBack = new Set<string>();
  let read = 0;
  for (const e of g.entities) {
    if (++read % STEP === 0) yield;
    if (e.returns && !/^(void|None|-> None)$/.test(e.returns.trim())) givesBack.add(e.id);
  }
  const n = g.relations.length;
  const relations: Relation[] = [];
  const ends: Ends = { relations, from: new Int32Array(n), to: new Int32Array(n), kind: new Uint8Array(n), sure: new Uint8Array(n), count: new Uint32Array(n), returns: new Uint8Array(n) };
  for (const r of g.relations) {
    if (++read % STEP === 0) yield;
    const from = tree.placeFor(r.from);
    const to = tree.placeFor(r.to);
    if (from < 0 || to < 0) continue;
    const k = relations.push(r) - 1;
    ends.from[k] = from;
    ends.to[k] = to;
    ends.kind[k] = CALLS_FIRST.indexOf(r.kind);
    ends.sure[k] = CONF_RANK[r.conf];
    ends.count[k] = r.count;
    ends.returns[k] = Number(r.kind === 'call' && givesBack.has(r.to));
  }
  return ends;
}

/** Worked out once for a tree and its graph: every level and every block opened or closed asks for the same. */
const endsIn = onceFor(columns);

/** What a state shows. Blocks (open containers too) and wires are known by their numbers. */
interface Cut {
  /** Per block, in the order of a walk, its place in the tree, the open container around it (-1: none), and whether it is open. */
  at: number[];
  around: number[];
  open: boolean[];
  /** By place in the tree the block that stands for what is there. */
  stands: Int32Array;
  /** Per block whether it is shown: with a focus, what is near that alone. */
  shown: Uint8Array;
  /** Per relation of `Ends` the wire it goes along; -1: it is left out, or inside a block. */
  wireOf: Int32Array;
  /** Per block how many calls and the like go on inside it. */
  internal: Uint32Array;
  /** Per wire, in the order of its first relation, the blocks it joins and its kind. */
  from: number[];
  to: number[];
  kind: number[];
}

/**
 * Numbers for the pairs (`a[i]`, `b[i]`), all below `as` and `bs`: the same for alike ones, given in the order they come
 * first; -1 where `a[i]` is negative. (Pairs are put side by side by `a`: no table of all that may be, nothing hashed.)
 */
function* numbered(a: ArrayLike<number>, b: ArrayLike<number>, as: number, bs: number): Generator<void, { of: Int32Array; count: number }> {
  const start = new Int32Array(as + 1);
  for (let i = 0; i < a.length; i++) if (a[i] >= 0) start[a[i] + 1]++;
  for (let x = 0; x < as; x++) start[x + 1] += start[x];
  yield;
  const order = new Int32Array(start[as]);
  for (let i = 0; i < a.length; i++) if (a[i] >= 0) order[start[a[i]]++] = i;
  yield;
  // first the place of the first one alike: `last` knows by `b` the first with the `a` it was asked about last
  const of = new Int32Array(a.length).fill(-1);
  const last = new Int32Array(bs).fill(-1);
  for (const i of order) {
    const first = last[b[i]];
    of[i] = first >= 0 && a[first] === a[i] ? first : (last[b[i]] = i);
  }
  yield;
  // that one comes earlier, and has its number by then
  let count = 0;
  for (let i = 0; i < of.length; i++) if (of[i] >= 0) of[i] = of[i] === i ? count++ : of[of[i]];
  return { of, count };
}

function* cutOf(tree: ViewTree, ends: Ends, o: ProjectOptions): Generator<void, Cut> {
  const level = effectiveLevel(tree, o.level);
  const at: number[] = [];
  const around: number[] = [];
  const open: boolean[] = [];
  const stands = new Int32Array(tree.walk.length);
  for (let i = 0, outer = -1; i < tree.walk.length; ) {
    if (at.length % STEP === 0) yield;
    while (outer >= 0 && tree.end[at[outer]] <= i) outer = around[outer];
    const v = at.push(i) - 1;
    around.push(outer);
    open.push(isOpen(tree, i, o, level));
    const next = open[v] ? i + 1 : tree.end[i];
    stands.fill(v, i, next);
    if (open[v]) outer = v;
    i = next;
  }
  /** Whether block `a` is `b`, or holds it. */
  const holds = (a: number, b: number) => at[a] <= at[b] && at[b] < tree.end[at[a]];

  const kinds = CALLS_FIRST.length;
  const wanted = CALLS_FIRST.map((kind) => o.kinds.has(kind));
  const written = CALLS_FIRST.map((kind) => kind === 'include' || kind === 'import');
  const least = CONF_RANK[o.minConf];
  const n = ends.relations.length;
  const internal = new Uint32Array(at.length);
  const starts = new Int32Array(n).fill(-1);
  const leads = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    if (k % STEP === 0) yield;
    const kind = ends.kind[k];
    if (!wanted[kind] || ends.sure[k] < least) continue;
    const a = stands[ends.from[k]];
    const b = stands[ends.to[k]];
    if (holds(a, b) || holds(b, a)) internal[holds(a, b) ? a : b] += ends.count[k];
    else if (!written[kind] || !(open[a] || open[b])) {
      starts[k] = a;
      leads[k] = b * kinds + kind;
    }
  }
  yield;
  const { of: wireOf, count } = yield* numbered(starts, leads, at.length, at.length * kinds);
  const [from, to, kind]: number[][] = [[], [], []];
  for (let k = 0; from.length < count; k++) {
    if (k % STEP === 0) yield;
    if (wireOf[k] !== from.length) continue;
    from.push(starts[k]);
    to.push(Math.floor(leads[k] / kinds));
    kind.push(leads[k] % kinds);
  }
  const cut: Cut = { at, around, open, stands, shown: new Uint8Array(at.length).fill(1), wireOf, internal, from, to, kind };
  const focus = o.focus ? tree.placeOf(o.focus.id) : -1;
  if (o.focus && focus >= 0) cut.shown = yield* near(cut, stands[focus], o.focus.hops);
  return cut;
}

/** The blocks at most so many wires away from one (from any inside it, if it is open), with the containers around them. */
function* near({ around, from, to }: Cut, block: number, hops: number): Generator<void, Uint8Array> {
  const nextTo: number[][] = around.map(() => []);
  for (const [w, a] of from.entries()) {
    if (w % STEP === 0) yield;
    nextTo[a].push(to[w]);
    nextTo[to[w]].push(a);
  }
  const shown = new Uint8Array(around.length);
  // what is in an open container comes after it, each right behind what it is in
  shown[block] = 1;
  for (let v = block + 1; v < around.length && shown[around[v]]; v++) shown[v] = 1;
  let last = [...shown.keys()].filter((v) => shown[v]);
  for (let hop = 0; hop < hops; hop++) {
    yield;
    const next: number[] = [];
    for (const v of last)
      for (const w of nextTo[v]) {
        if (shown[w]) continue;
        shown[w] = 1;
        next.push(w);
      }
    last = next;
  }
  for (let v = around.length - 1; v >= 0; v--) if (shown[v] && around[v] >= 0) shown[around[v]] = 1;
  return shown;
}

/** What goes on inside a node (`PNode.internal`): the relations a state counts, the largest of them (`most`) first, and how many there are. */
export function relationsInside(tree: ViewTree, g: CodeGraph, id: string, { kinds, minConf }: Pick<ProjectOptions, 'kinds' | 'minConf'>, most: number): { largest: Relation[]; count: number } {
  const { relations, from, to, kind, sure } = atOnce(endsIn(tree, g));
  const at = tree.placeOf(id);
  const end = at < 0 ? at : tree.end[at];
  const inside = (place: number) => at <= place && place < end;
  const wanted = CALLS_FIRST.map((k) => kinds.has(k));
  const largest: Relation[] = [];
  let count = 0;
  for (const [k, r] of relations.entries()) {
    if (!inside(from[k]) || !inside(to[k]) || !wanted[kind[k]] || sure[k] < CONF_RANK[minConf]) continue;
    count += r.count;
    // behind those as large
    let i = largest.length;
    while (i > 0 && largest[i - 1].count < r.count) i--;
    if (i === most) continue;
    largest.splice(i, 0, r);
    if (largest.length > most) largest.pop();
  }
  return { largest, count };
}

// ---------------------------------------------------------------------------
// the picture
// ---------------------------------------------------------------------------

/** What is right in a block that is closed, or holds nothing. */
const NONE: readonly string[] = [];

/** The picture of what a state shows. */
function* pictured(tree: ViewTree, ends: Ends, cut: Cut): Generator<void, Projection> {
  const { at, around, open, stands, shown, wireOf, internal, from, to } = cut;
  const nodes = new Map<string, PNode>();
  /** By block. */
  const ids: string[] = [];
  let leaves = 0;
  for (const [v, place] of at.entries()) {
    if (v % STEP === 0) yield;
    const t = tree.walk[place];
    ids.push(t.id);
    if (!shown[v]) continue;
    if (!open[v]) leaves++;
    nodes.set(t.id, { id: t.id, t, container: open[v], parent: t.parent, children: open[v] ? t.children : NONE, depth: tree.depth[place], internal: internal[v] });
  }
  const all = nodes.size === at.length;
  if (!all) for (const n of nodes.values()) n.children = n.children.filter((c) => nodes.has(c));

  const edges: PEdge[] = [];
  for (const [w, a] of from.entries()) {
    if (w % STEP === 0) yield;
    const b = to[w];
    // the innermost container around both ends
    let c = around[a];
    while (c >= 0 && at[b] >= tree.end[at[c]]) c = around[c];
    // (containers around `a` start before it: `b` before all of them is in none)
    while (c >= 0 && at[b] < at[c]) c = around[c];
    edges.push({ id: 'e' + w, kind: CALLS_FIRST[cut.kind[w]], src: ids[a], dst: ids[b], count: 0, conf: 'guess', rels: [], lca: c < 0 ? null : ids[c], returns: false });
  }
  for (let k = 0; k < wireOf.length; k++) {
    if (k % STEP === 0) yield;
    if (wireOf[k] < 0) continue;
    const e = edges[wireOf[k]];
    const r = ends.relations[k];
    e.count += ends.count[k];
    e.rels.push(r);
    if (CONF_RANK[r.conf] > CONF_RANK[e.conf]) e.conf = r.conf;
    if (ends.returns[k]) e.returns = true;
  }

  const numberOf = (id: string): number => {
    const place = tree.placeFor(id);
    // (what is out of focus has none)
    return place >= 0 && shown[stands[place]] ? stands[place] : -1;
  };
  const repOf = (id: string): string | undefined => ids[numberOf(id)];
  /** The wires by their ends and kind, and per pair of blocks the first of its wires in `CALLS_FIRST`: made when a run asks for them. */
  let known: { of: Map<number, PEdge>; first: Map<number, PEdge> } | undefined;
  const wire = (a: number, b: number, kind?: RelationKind): PEdge | undefined => {
    if (!known) {
      known = { of: new Map(), first: new Map() };
      for (const [w, e] of edges.entries()) {
        const pair = from[w] * at.length + to[w];
        known.of.set(pair * CALLS_FIRST.length + cut.kind[w], e);
        const other = known.first.get(pair);
        if (!other || cut.kind[w] < CALLS_FIRST.indexOf(other.kind)) known.first.set(pair, e);
      }
    }
    const pair = a * at.length + b;
    return kind ? known.of.get(pair * CALLS_FIRST.length + CALLS_FIRST.indexOf(kind)) : known.first.get(pair);
  };
  return {
    nodes,
    roots: all ? [...tree.roots] : tree.roots.filter((r) => nodes.has(r)),
    edges: all ? edges : edges.filter((_, w) => shown[from[w]] && shown[to[w]]),
    leaves,
    repOf,
    numberOf,
    wire,
  };
}

/** What a state shows, however large that is, worked out at once. */
export function project(tree: ViewTree, g: CodeGraph, o: ProjectOptions): Projection {
  const ends = atOnce(endsIn(tree, g));
  return atOnce(pictured(tree, ends, atOnce(cutOf(tree, ends, o))));
}

/** The wire along which something goes from one entity to another (`Projection.wire`); none inside a block. */
export function wireBetween(p: Projection, from: string, to: string, kind?: RelationKind): PEdge | undefined {
  const a = p.numberOf(from);
  const b = p.numberOf(to);
  return a < 0 || b < 0 || a === b ? undefined : p.wire(a, b, kind);
}

/**
 * What one picture can hold before drawing it stalls the view. Measured on large open-source C and Python trees: a
 * File level of 2,300 blocks and 8,600 wires drew in about a second and panned smoothly, while 3,000 blocks with
 * 16,000 wires, or 1,900 with 24,000, froze the view for several seconds. Blocks count containers too.
 */
export const VIEW_LIMIT = { blocks: 3000, wires: 10000 };

export function overLimit(p: Projection, limit = VIEW_LIMIT): boolean {
  return p.nodes.size > limit.blocks || p.edges.length > limit.wires;
}

type Limit = typeof VIEW_LIMIT;

/**
 * Projects a state with open containers folded until the picture fits under `limit`, from the inside out so that the
 * outline stays (a big folder shows its subfolders, folded, rather than one block): each round folds open containers
 * holding no open container, those whose folding takes away the most first, as many as should bring the picture under
 * the limit. First those apart from `keep` (what was just opened), then those inside it; never `keep` nor what contains
 * it. Folding adds to `o.collapse` and takes out of `o.expand`; returns what it folded, in order.
 */
export function* fitted(tree: ViewTree, g: CodeGraph, o: ProjectOptions, keep?: string, limit: Limit = VIEW_LIMIT): Generator<void, { proj: Projection; folded: string[] }> {
  const ends = yield* endsIn(tree, g);
  const folded: string[] = [];
  const kept = keep === undefined ? -1 : tree.placeOf(keep);
  let cut = yield* cutOf(tree, ends, o);
  for (let round = 0; round < 32; round++) {
    const pick = yield* toFold(tree, cut, kept, limit);
    if (!pick.length) break;
    for (const v of pick) {
      const { id } = tree.walk[cut.at[v]];
      o.expand.delete(id);
      o.collapse.add(id);
      folded.push(id);
    }
    cut = yield* cutOf(tree, ends, o);
  }
  return { proj: yield* pictured(tree, ends, cut), folded };
}

/** The same at once (tests, tools). */
export const foldToFit = (tree: ViewTree, g: CodeGraph, o: ProjectOptions, keep?: string, limit?: Limit): { proj: Projection; folded: string[] } => atOnce(fitted(tree, g, o, keep, limit));

/** The containers one round folds, in order; none when the picture fits, or nothing is left to fold. `kept`: the place of what is to stay open. */
function* toFold(tree: ViewTree, { at, around, open, shown, from, to, kind }: Cut, kept: number, limit: Limit): Generator<void, number[]> {
  yield;
  const seen = from.map((a, w) => shown[a] === 1 && shown[to[w]] === 1);
  const over = { blocks: shown.reduce((n, s) => n + s, 0) - limit.blocks, wires: seen.reduce((n, s) => n + Number(s), 0) - limit.wires };
  if (over.blocks <= 0 && over.wires <= 0) return [];
  yield;
  /** Per block how many are right inside it, and whether one of those is open. */
  const inside = new Uint32Array(at.length);
  const outer = new Uint8Array(at.length);
  at.forEach((_, v) => {
    if (!shown[v] || around[v] < 0) return;
    inside[around[v]]++;
    if (open[v]) outer[around[v]] = 1;
  });
  /** Whether the node at a place is `kept` or around it (never folded), and whether it is inside. */
  const holdsKept = (place: number) => kept >= 0 && place <= kept && kept < tree.end[place];
  const inKept = (place: number) => kept >= 0 && kept < place && place < tree.end[kept];
  const innermost = [...at.keys()].filter((v) => shown[v] && open[v] && !outer[v] && !holdsKept(at[v]));
  const apart = innermost.filter((v) => !inKept(at[v]));
  const pick = apart.length ? apart : innermost;
  yield;

  // what folding each of them would take away: the blocks inside it, and the wires inside it or merging into one with
  // another of the same kind and far end (at least that many: folding several of them at once merges more)
  const folds = new Uint8Array(at.length);
  for (const v of pick) folds[v] = 1;
  const wires = new Uint32Array(at.length);
  const holder = (v: number) => (around[v] >= 0 && folds[around[v]] ? around[v] : -1);
  for (const [near, far] of [[from, to], [to, from]]) {
    const within = near.map((v, w) => {
      const c = seen[w] ? holder(v) : -1;
      if (c < 0 || c !== holder(far[w])) return c;
      // (inside it: counted once, from the side it starts on)
      if (near === from) wires[c]++;
      return -1;
    });
    yield;
    const { of } = yield* numbered(within, far.map((v, w) => v * CALLS_FIRST.length + kind[w]), at.length, at.length * CALLS_FIRST.length);
    // every one but the first of those that merge
    let next = 0;
    of.forEach((number, w) => {
      if (number === next) next++;
      else if (number >= 0) wires[within[w]]++;
    });
  }
  yield;
  // what counts is what is over the limit, blocks and wires each against its own limit
  const score = (v: number) => (over.blocks > 0 ? inside[v] / limit.blocks : 0) + (over.wires > 0 ? wires[v] / limit.wires : 0);
  const idOf = (v: number) => tree.walk[at[v]].id;
  pick.sort((a, b) => score(b) - score(a) || (idOf(a) < idOf(b) ? -1 : 1));
  let [blocks, merged] = [0, 0];
  const enough = pick.findIndex((v) => {
    if (blocks >= over.blocks && merged >= over.wires) return true;
    blocks += inside[v];
    merged += wires[v];
    return false;
  });
  return enough < 0 ? pick : pick.slice(0, enough);
}
