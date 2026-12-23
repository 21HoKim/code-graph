/**
 * Projection: CodeGraph -> view tree -> visible graph at an abstraction level.
 *
 *   buildTree()  places entities in a containment tree
 *                  files mode:   dir / file / namespace / class / function
 *                                (a C/C++ source sits inside the header it implements: header → source)
 *                  symbols mode: namespace / class / function (merged across files)
 *   project()    decides which tree nodes are expanded (containers) or collapsed
 *                (blocks), lifts every relation to the nearest visible ancestors and
 *                aggregates parallel wires.
 *   foldToFit()  folds open containers until the picture is small enough to draw (VIEW_LIMIT).
 *
 * A workspace analyzed in part (CodeGraph.partial): every node knows whether it holds anything analyzed
 * (`TNode.partial`); those that do not open only when asked, and in each folder the folders and files with nothing
 * read are gathered in one block (`TNode.rest`).
 *
 * Pure functions, no DOM: unit-tested in Node.
 */
import { familyOf, fileKind, LANGS, roleOf, type Lang } from '../shared/langs';
import type { CodeGraph, Confidence, Endpoint, Entity, FileInfo, FileReading, Loc, Relation, RelationKind } from '../core/analysis/model';

export type ViewKind = 'dir' | 'file' | 'namespace' | 'class' | 'function';
export type GroupMode = 'files' | 'symbols';
export const LEVELS: ViewKind[] = ['dir', 'file', 'namespace', 'class', 'function'];
export const RANK: Record<ViewKind, number> = { dir: 0, file: 1, namespace: 2, class: 3, function: 4 };
export const CONF_RANK: Record<Confidence, number> = { exact: 3, likely: 2, guess: 1 };
export const ALL_KINDS: RelationKind[] = ['call', 'spawn', 'instantiate', 'inherit', 'include', 'import', 'net'];
/** The container of what the program talks to outside itself (see `addOutside`). */
export const OUTSIDE = 'net:outside';

export interface TNode {
  id: string;
  kind: ViewKind;
  label: string;
  /** Short badge text: cpp, h, c, py, ns, pkg, mod, class, struct, fn, ... */
  tag: string;
  parent: string | null;
  children: string[];
  entity?: Entity;
  file?: FileInfo;
  loc?: Loc;
  /** Class implementation fragment living in another file than the class itself. */
  fragment?: boolean;
  /** Outside: the container (`OUTSIDE`) or one of its endpoints. */
  outside?: boolean;
  endpoint?: Endpoint;
  /** What the block is wide enough for, when its label may change without the picture moving (see `addOutside`). */
  widest?: string;
  /** A workspace analyzed in part: nothing in this node was analyzed — files read for what they declare, or not read. */
  partial?: FileReading;
  /** The block gathering a folder's folders and files with nothing read (`partial` is 'skipped'). */
  rest?: boolean;
  /** Number of function nodes in this subtree (self included). */
  fnCount: number;
  depth: number;
  /** Its place in `ViewTree.walk`, and the place after the last node inside it. */
  place: number;
  end: number;
}

export interface ViewTree {
  mode: GroupMode;
  nodes: Map<string, TNode>;
  roots: string[];
  /** entity id -> tree node that represents it */
  entityNode: Map<string, string>;
  /** file id ('f:path') -> tree node */
  fileNode: Map<string, string>;
  /** The nodes in the order of a walk through the tree: what a node holds comes right after it. */
  walk: TNode[];
}

const fileTag = (path: string): string => fileKind(path)?.tag ?? '';

function entityTag(e: Entity): string {
  if (e.kind === 'namespace') return e.sub === 'package' ? 'pkg' : e.sub === 'module' ? 'mod' : 'ns';
  if (e.kind === 'class') return e.sub === 'struct' ? 'struct' : e.sub === 'union' ? 'union' : 'class';
  if (e.sub === 'ctor') return 'new';
  if (e.sub === 'dtor') return 'del';
  return e.sub === 'method' ? 'm' : 'fn';
}

/** A node before the tree is whole: what `finalize` works out is not there yet. */
type NewNode = Omit<TNode, 'fnCount' | 'depth' | 'place' | 'end'>;
const UNPLACED = { fnCount: 0, depth: 0, place: 0, end: 0 };

function newTree(mode: GroupMode): ViewTree {
  return { mode, nodes: new Map(), roots: [], entityNode: new Map(), fileNode: new Map(), walk: [] };
}

function addNode(t: ViewTree, made: NewNode): TNode {
  const n: TNode = { ...made, ...UNPLACED };
  t.nodes.set(n.id, n);
  if (n.parent) t.nodes.get(n.parent)!.children.push(n.id);
  else t.roots.push(n.id);
  return n;
}

function entityViewNode(id: string, e: Entity, parent: string | null): NewNode {
  return {
    id,
    kind: e.kind === 'namespace' ? 'namespace' : e.kind,
    label: e.name,
    tag: entityTag(e),
    parent,
    children: [],
    entity: e,
    loc: e.def ?? e.decl,
  };
}

export interface TreeOptions {
  /** Files mode: a C/C++ source file goes inside the header it implements (default true). */
  pairSources?: boolean;
}

export function buildTree(g: CodeGraph, mode: GroupMode, opts: TreeOptions = {}): ViewTree {
  const t = mode === 'files' ? buildFilesTree(g, opts.pairSources ?? true) : buildSymbolsTree(g);
  if (g.partial) {
    markPartial(t, g);
    if (mode === 'files') gatherRest(t);
  }
  addOutside(t, g);
  compact(t, 'dir');
  compact(t, 'namespace');
  finalize(t);
  rememberLevels(t, g);
  return t;
}

/** Room for the address a run finds where the code tells none: the block keeps its size, and the others their place. */
const WIDEST_ADDRESS = '255.255.255.255:65535';

/**
 * What the program talks to outside itself: one container at the top, as a file is (a block next to the files at
 * the File level, open below it), and a block per endpoint inside it (a server, a client, a file). The `net` wires
 * reach them like any other.
 */
function addOutside(t: ViewTree, g: CodeGraph): void {
  if (!g.outside?.length) return;
  addNode(t, { id: OUTSIDE, kind: 'file', label: 'Outside', tag: 'net', parent: null, children: [], outside: true });
  for (const ep of g.outside) {
    addNode(t, { id: ep.id, kind: 'namespace', label: ep.run?.label ?? ep.label, ...(ep.label.includes('?') && ep.label.length < WIDEST_ADDRESS.length ? { widest: WIDEST_ADDRESS } : {}), tag: ep.role === 'file' ? 'file' : (ep.proto ?? 'net'), parent: OUTSIDE, children: [], outside: true, endpoint: ep });
    t.entityNode.set(ep.id, ep.id);
  }
}

/** What each node holds of a workspace analyzed in part: something analyzed (no mark), or only files read for what
 *  they declare ('dependency'), or nothing read ('skipped'). */
function markPartial(t: ViewTree, g: CodeGraph): void {
  const readOf = new Map(g.files.map((f) => [f.path, f.partial]));
  const RANK = { skipped: 0, dependency: 1, analyzed: 2 } as const;
  const own = (n: TNode): keyof typeof RANK | undefined => {
    const r = n.file ? n.file.partial : n.loc ? readOf.get(n.loc.file) : null;
    return r === null ? undefined : (r ?? 'analyzed');
  };
  const visit = (id: string): number => {
    const n = t.nodes.get(id)!;
    const o = own(n);
    let best = o ? RANK[o] : -1;
    for (const c of n.children) best = Math.max(best, visit(c));
    if (best === RANK.skipped) n.partial = 'skipped';
    else if (best === RANK.dependency) n.partial = 'dependency';
    return best < 0 ? RANK.analyzed : best;
  };
  for (const r of t.roots) visit(r);
}

/**
 * In each folder that holds something read, its folders and files with nothing read go into one block (opened
 * on request, as any of them): the picture shows the part analyzed and what it uses, not every folder of the tree.
 */
function gatherRest(t: ViewTree): void {
  const gather = (parent: TNode | null, list: string[]): string[] => {
    const rest = new Set(list.filter((id) => t.nodes.get(id)!.partial === 'skipped'));
    if (rest.size < 2 || rest.size === list.length) return list;
    const id = 'rest:' + (parent ? parent.id.slice(2) : '');
    t.nodes.set(id, { id, kind: 'dir', label: '', tag: 'dir', parent: parent?.id ?? null, children: [...rest], partial: 'skipped', rest: true, ...UNPLACED });
    for (const c of rest) t.nodes.get(c)!.parent = id;
    return [...list.filter((c) => !rest.has(c)), id];
  };
  // the `rest` folders gather() adds while this runs are visited too, and left alone (`n.rest`)
  for (const n of t.nodes.values()) if (n.kind === 'dir' && !n.rest && n.partial !== 'skipped') n.children = gather(n, n.children);
  t.roots = gather(null, t.roots);
}

function isFileLevelNamespace(e: Entity): boolean {
  return e.kind === 'namespace' && (e.sub === 'module' || e.sub === 'package');
}

function stem(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
}

function dirOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

/**
 * Source → the header it implements, in languages that have headers (C, C++): the one declaring most of what the
 * source defines, else a header of the same name that the source includes or that sits next to it.
 * Callers see the header; the source is how it works inside.
 */
export function pairSources(g: CodeGraph): Map<string, string> {
  // candidates by name and by what the source defines, scored in the order of the files (ties: the first one);
  // in a workspace analyzed in part, among the files analyzed (the others stay where they are)
  const order = new Map<string, number>();
  const byName = new Map<string, string[]>();
  const nameOf = (f: FileInfo) => `${familyOf(f.lang)}:${stem(f.path)}`;
  g.files.forEach((f, i) => {
    if (roleOf(f.path) !== 'header' || f.partial) return;
    order.set(f.path, i);
    const list = byName.get(nameOf(f));
    if (list) list.push(f.path);
    else byName.set(nameOf(f), [f.path]);
  });
  const links = new Map<string, Map<string, number>>(); // source -> header -> definitions declared there
  for (const e of g.entities) {
    if (!e.decl || !e.def || e.decl.file === e.def.file) continue;
    if (!order.has(e.decl.file) || roleOf(e.def.file) !== 'source') continue;
    const m = links.get(e.def.file) ?? new Map<string, number>();
    m.set(e.decl.file, (m.get(e.decl.file) ?? 0) + 1);
    links.set(e.def.file, m);
  }
  const includes = new Map<string, Set<string>>();
  for (const r of g.relations) {
    if (r.kind !== 'include') continue;
    const s = includes.get(r.from.slice(2)) ?? new Set<string>();
    s.add(r.to.slice(2));
    includes.set(r.from.slice(2), s);
  }
  const out = new Map<string, string>();
  for (const f of g.files) {
    if (roleOf(f.path) !== 'source' || f.partial) continue;
    const defs = links.get(f.path);
    const cands = new Set([...(byName.get(nameOf(f)) ?? []), ...(defs?.keys() ?? [])]);
    let best: string | undefined;
    let score = 0;
    for (const h of [...cands].sort((a, b) => order.get(a)! - order.get(b)!)) {
      const sameStem = stem(h) === stem(f.path);
      const n = defs?.get(h) ?? 0;
      const near = dirOf(h) === dirOf(f.path) || includes.get(f.path)?.has(h);
      if (!n && !(sameStem && near)) continue;
      const sc = n * 10 + (sameStem ? 5 : 0) + (near ? 1 : 0);
      if (sc > score) [best, score] = [h, sc];
    }
    if (best) out.set(f.path, best);
  }
  return out;
}

function buildFilesTree(g: CodeGraph, pair: boolean): ViewTree {
  const t = newTree('files');
  const pairs = pair ? pairSources(g) : new Map<string, string>();
  // headers first: a paired source is added inside its header
  const files = [...g.files].sort((a, b) => Number(pairs.has(a.path)) - Number(pairs.has(b.path)));
  for (const f of files) {
    const parts = f.path.split('/');
    let parent: string | null = null;
    const header = pairs.get(f.path);
    if (header && t.nodes.has('f:' + header)) {
      const id = 'f:' + f.path;
      const elsewhere = dirOf(header) !== dirOf(f.path);
      addNode(t, {
        id,
        kind: 'file',
        // from another folder (include/ vs src/): say where it lives
        label: elsewhere ? f.path : parts[parts.length - 1],
        tag: fileTag(f.path),
        parent: 'f:' + header,
        children: [],
        file: f,
        loc: { file: f.path, line: 1, endLine: f.lines },
      });
      t.fileNode.set(f.id, id);
      continue;
    }
    for (let i = 0; i < parts.length - 1; i++) {
      const id = 'd:' + parts.slice(0, i + 1).join('/');
      if (!t.nodes.has(id)) {
        addNode(t, { id, kind: 'dir', label: parts[i], tag: 'dir', parent, children: [] });
      }
      parent = id;
    }
    const id = 'f:' + f.path;
    addNode(t, {
      id,
      kind: 'file',
      label: parts[parts.length - 1],
      tag: fileTag(f.path),
      parent,
      children: [],
      file: f,
      loc: { file: f.path, line: 1, endLine: f.lines },
    });
    t.fileNode.set(f.id, id);
  }
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  const order = (e: Entity) => (e.kind === 'class' ? 0 : 1);
  const placed = g.entities
    .filter((e) => e.kind !== 'namespace' && (e.def ?? e.decl))
    .sort((a, b) => order(a) - order(b) || (a.def ?? a.decl)!.line - (b.def ?? b.decl)!.line);
  for (const e of placed) {
    // declared in the header its source implements: it is part of what the header offers, so it goes there
    const loc = e.decl && e.def && pairs.get(e.def.file) === e.decl.file ? e.decl : (e.def ?? e.decl)!;
    const fid = 'f:' + loc.file;
    if (!t.nodes.has(fid)) continue;
    const chain: Entity[] = [];
    for (let p = e.parent ? ents.get(e.parent) : undefined; p; p = p.parent ? ents.get(p.parent) : undefined) {
      if (!isFileLevelNamespace(p)) chain.unshift(p);
    }
    let parent = fid;
    for (const a of chain) {
      const id = fid + '|' + a.id;
      if (!t.nodes.has(id)) {
        const n = addNode(t, entityViewNode(id, a, parent));
        const home = a.def ?? a.decl;
        if (a.kind === 'class' && home && home.file !== loc.file) n.fragment = true;
      }
      parent = id;
    }
    const id = fid + '|' + e.id;
    if (!t.nodes.has(id)) addNode(t, entityViewNode(id, e, parent));
    if (!t.entityNode.has(e.id)) t.entityNode.set(e.id, id);
  }
  // a source with nothing of its own (it only implements what its header declares) is its header
  for (const [src, header] of pairs) {
    const n = t.nodes.get('f:' + src);
    if (!n || n.children.length || n.parent !== 'f:' + header) continue;
    const h = t.nodes.get(n.parent)!;
    h.children = h.children.filter((c) => c !== n.id);
    t.nodes.delete(n.id);
    t.fileNode.set('f:' + src, h.id);
  }
  for (const e of g.entities) {
    if (e.kind === 'namespace' && e.sub === 'module' && e.def) t.entityNode.set(e.id, 'f:' + e.def.file);
  }
  // a package is the folder its own file is in (Python: __init__.py)
  for (const e of g.entities) {
    if (e.sub !== 'package' || !e.def) continue;
    const dir = t.nodes.get(t.nodes.get('f:' + e.def.file)?.parent ?? '');
    if (dir?.kind === 'dir') dir.tag = 'pkg';
  }
  return t;
}

/**
 * Logical grouping, by the scopes a language has:
 *   namespaces → classes → methods, merged across files (C++)
 *   packages → modules → classes → functions: folder/file-kind, no namespaces (Python)
 *   what is in no scope: in one "(global)" group (C++), or by folder / file like the files view (C)
 */
function buildSymbolsTree(g: CodeGraph): ViewTree {
  const t = newTree('symbols');
  const ents = new Map(g.entities.map((e) => [e.id, e]));
  const fileOf = new Map(g.files.map((f) => [f.path, f]));
  const depthOf = (e: Entity) => {
    let d = 0;
    for (let p = e.parent ? ents.get(e.parent) : undefined; p && d < 64; p = p.parent ? ents.get(p.parent) : undefined) d++;
    return d;
  };
  const globalNodeFor = (lang: Lang): string => {
    const id = 'g:' + familyOf(lang);
    if (!t.nodes.has(id)) addNode(t, { id, kind: 'namespace', label: '(global)', tag: 'ns', parent: null, children: [] });
    return id;
  };
  const fileNodeFor = (path: string): string => {
    const id = 'f:' + path;
    if (t.nodes.has(id)) return id;
    const parts = path.split('/');
    let parent: string | null = null;
    for (let i = 0; i < parts.length - 1; i++) {
      const did = 'd:' + parts.slice(0, i + 1).join('/');
      if (!t.nodes.has(did)) addNode(t, { id: did, kind: 'dir', label: parts[i], tag: 'dir', parent, children: [] });
      parent = did;
    }
    const f = fileOf.get(path);
    addNode(t, {
      id,
      kind: 'file',
      label: parts[parts.length - 1],
      tag: fileTag(path),
      parent,
      children: [],
      file: f,
      loc: { file: path, line: 1, endLine: f?.lines ?? 1 },
    });
    t.fileNode.set('f:' + path, id);
    return id;
  };
  const sorted = [...g.entities].sort((a, b) => depthOf(a) - depthOf(b));
  for (const e of sorted) {
    const id = 'e:' + e.id;
    let parent: string | null = e.parent && ents.has(e.parent) ? 'e:' + e.parent : null;
    if (!parent && e.kind !== 'namespace') {
      const { ungrouped } = LANGS[e.lang];
      const loc = e.def ?? e.decl;
      if (ungrouped === 'file' && !loc) continue;
      if (ungrouped) parent = ungrouped === 'file' ? fileNodeFor(loc!.file) : globalNodeFor(e.lang);
    }
    const node = entityViewNode(id, e, parent);
    if (isFileLevelNamespace(e)) {
      // packages and modules are folders and files, not namespaces
      node.kind = e.sub === 'package' ? 'dir' : 'file';
      if (e.sub === 'module') node.tag = LANGS[e.lang].files.source?.[0] ?? node.tag;
      if (e.sub === 'module' && e.def) {
        node.file = fileOf.get(e.def.file);
        t.fileNode.set('f:' + e.def.file, id);
      }
    }
    addNode(t, node);
    t.entityNode.set(e.id, id);
  }
  return t;
}

/** Merge single-child chains of the same kind: src/ -> net/ becomes "src/net", scopes by their language's separator. */
function compact(t: ViewTree, kind: ViewKind): void {
  const remap = new Map<string, string>();
  for (const id of t.nodes.keys()) {
    const n = t.nodes.get(id);
    if (!n || n.kind !== kind || n.children.length !== 1) continue;
    const c = t.nodes.get(n.children[0])!;
    if (c.kind !== kind || c.entity?.sub === 'module' || n.entity?.sub === 'module') continue;
    // splice n out: c takes its place
    const scope = n.entity ?? c.entity;
    c.label = n.label + (scope ? LANGS[scope.lang].separator : '/') + c.label;
    c.parent = n.parent;
    const siblings = n.parent ? t.nodes.get(n.parent)!.children : t.roots;
    siblings[siblings.indexOf(n.id)] = c.id;
    t.nodes.delete(n.id);
    remap.set(n.id, c.id);
  }
  if (!remap.size) return;
  const resolve = (id: string) => {
    let r = id;
    for (let i = 0; i < 64 && remap.has(r); i++) r = remap.get(r)!;
    return r;
  };
  for (const m of [t.entityNode, t.fileNode]) for (const [k, v] of m) if (remap.has(v)) m.set(k, resolve(v));
}

function finalize(t: ViewTree): void {
  const rank = (n: TNode) => (n.kind === 'dir' ? 0 : n.kind === 'file' ? 1 : n.kind === 'namespace' ? 2 : n.kind === 'class' ? 3 : 4);
  const walk = (id: string, depth: number): number => {
    const n = t.nodes.get(id)!;
    n.depth = depth;
    n.place = t.walk.push(n) - 1;
    n.children.sort((a, b) => {
      const A = t.nodes.get(a)!;
      const B = t.nodes.get(b)!;
      return rank(A) - rank(B) || (A.loc?.line ?? 0) - (B.loc?.line ?? 0) || A.label.localeCompare(B.label);
    });
    let c = n.kind === 'function' ? 1 : 0;
    for (const ch of n.children) c += walk(ch, depth + 1);
    n.fnCount = c;
    n.end = t.walk.length;
    return c;
  };
  t.roots.sort((a, b) => rank(t.nodes.get(a)!) - rank(t.nodes.get(b)!) || t.nodes.get(a)!.label.localeCompare(t.nodes.get(b)!.label));
  for (const r of t.roots) walk(r, 0);
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

export interface ProjectOptions {
  level: ViewKind;
  expand: Set<string>;
  collapse: Set<string>;
  kinds: Set<RelationKind>;
  minConf: Confidence;
  focus?: { id: string; hops: number } | null;
  hideIsolated?: boolean;
}

export interface PNode {
  id: string;
  t: TNode;
  container: boolean;
  parent: string | null;
  children: string[];
  /** relations whose both ends fell inside this block */
  internal: number;
  degIn: number;
  degOut: number;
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

/** Along which of the wires between two blocks a call goes: its own, else one that starts a thread, else one that makes an object, else any. */
const CALLS_FIRST: RelationKind[] = [...new Set<RelationKind>(['call', 'spawn', 'instantiate', ...ALL_KINDS])];

/**
 * Levels that exist in this code base: Namespace only with namespaces, Class only with types that have methods
 * (C structs are not classes), Folder/File only when the grouping has them.
 */
export function availableLevels(tree: ViewTree, g: CodeGraph): ViewKind[] {
  const kinds = new Set<ViewKind>();
  for (const n of tree.nodes.values()) kinds.add(n.kind);
  const out: ViewKind[] = [];
  if (kinds.has('dir')) out.push('dir');
  if (kinds.has('file')) out.push('file');
  if (kinds.has('namespace') && g.entities.some((e) => e.kind === 'namespace' && e.sub === 'namespace')) out.push('namespace');
  if (g.entities.some((e) => e.kind === 'class' && LANGS[e.lang].receiver)) out.push('class');
  out.push('function');
  return out;
}

/** The symbols grouping only differs from files where namespaces and classes merge across files (C++). */
export function hasSymbolsMode(g: CodeGraph): boolean {
  return g.entities.some((e) => LANGS[e.lang].acrossFiles && (e.kind === 'namespace' || e.kind === 'class'));
}

/** What a level is called: folders and files are packages and modules where all the code calls them so (Python). */
export function levelWord(level: ViewKind, g?: CodeGraph): ViewKind | 'package' | 'module' {
  if (level !== 'dir' && level !== 'file') return level;
  const words = new Set(g?.files.map((f) => LANGS[f.lang].levels?.[level] ?? level));
  return words.size === 1 ? [...words][0] : level;
}

const levelCache = new WeakMap<ViewTree, ViewKind[]>();

/** Requested level, snapped to the nearest finer level that exists (or the finest one). */
export function effectiveLevel(tree: ViewTree, level: ViewKind, available?: ViewKind[]): ViewKind {
  const av = available ?? levelCache.get(tree);
  if (!av || av.includes(level)) return level;
  return av.find((l) => RANK[l] >= RANK[level]) ?? av[av.length - 1];
}

export function rememberLevels(tree: ViewTree, g: CodeGraph): ViewKind[] {
  const av = availableLevels(tree, g);
  levelCache.set(tree, av);
  return av;
}

export function isExpanded(tree: ViewTree, n: TNode, o: Pick<ProjectOptions, 'level' | 'expand' | 'collapse'>): boolean {
  if (!n.children.length) return false;
  if (o.collapse.has(n.id)) return false;
  if (o.expand.has(n.id)) return true;
  // a workspace analyzed in part: what holds nothing analyzed opens only when asked (it may be most of the tree)
  if (n.partial) return false;
  const r = RANK[n.kind];
  const L = RANK[effectiveLevel(tree, o.level)];
  if (r < L) return true;
  // nested namespaces / classes open up to show the finest unit of that kind; folders do not (that would
  // spill their loose files onto the Folder level), nor do headers (their source is part of the same unit)
  if (r === L && n.kind !== 'dir' && n.kind !== 'file') return n.children.some((c) => tree.nodes.get(c)!.kind === n.kind);
  return false;
}

/** The relations of a graph that have both ends in a tree: the places there of the nodes that stand for them, and whether a call gives something back. */
interface Ends {
  of: CodeGraph;
  relations: Relation[];
  from: Int32Array;
  to: Int32Array;
  returns: Uint8Array;
}

const endsCache = new WeakMap<ViewTree, Ends>();

/** The tree node that stands for an entity or a file ('f:…'). */
function nodeOf(tree: ViewTree, id: string): TNode | undefined {
  const node = id.startsWith('f:') ? tree.fileNode.get(id) : tree.entityNode.get(id);
  return node === undefined ? undefined : tree.nodes.get(node);
}

/** Worked out once for a tree and a graph: every level and every block opened or closed asks for the same. */
function endsIn(tree: ViewTree, g: CodeGraph): Ends {
  const known = endsCache.get(tree);
  if (known?.of === g) return known;
  const givesBack = new Set(g.entities.filter((e) => e.returns && !/^(void|None|-> None)$/.test(e.returns.trim())).map((e) => e.id));
  const relations: Relation[] = [];
  const [from, to, returns]: number[][] = [[], [], []];
  for (const r of g.relations) {
    const a = nodeOf(tree, r.from);
    const b = nodeOf(tree, r.to);
    if (!a || !b) continue;
    relations.push(r);
    from.push(a.place);
    to.push(b.place);
    returns.push(Number(r.kind === 'call' && givesBack.has(r.to)));
  }
  const ends: Ends = { of: g, relations, from: Int32Array.from(from), to: Int32Array.from(to), returns: Uint8Array.from(returns) };
  endsCache.set(tree, ends);
  return ends;
}

export function project(tree: ViewTree, g: CodeGraph, o: ProjectOptions): Projection {
  const nodes = new Map<string, PNode>();
  const shown: PNode[] = [];
  /** By place in the tree the number of the shown node that stands for what is there, and by that number the one around it (-1: none). */
  const stands = new Int32Array(tree.walk.length);
  const around: number[] = [];
  for (let i = 0; i < tree.walk.length; ) {
    const t = tree.walk[i];
    const container = isExpanded(tree, t, o);
    const v = shown.push({ id: t.id, t, container, parent: t.parent, children: container ? [...t.children] : [], internal: 0, degIn: 0, degOut: 0 }) - 1;
    nodes.set(t.id, shown[v]);
    around.push(t.parent === null ? -1 : stands[tree.nodes.get(t.parent)!.place]);
    const next = container ? i + 1 : t.end;
    stands.fill(v, i, next);
    i = next;
  }
  /** Whether shown node `a` is `b`, or holds it. */
  const holds = (a: number, b: number) => shown[a].t.place <= shown[b].t.place && shown[b].t.place < shown[a].t.end;

  const { relations, from, to, returns } = endsIn(tree, g);
  const minRank = CONF_RANK[o.minConf];
  let edges: PEdge[] = [];
  const known = new Map<number, PEdge>();
  const keyOf = (a: number, b: number, kind: RelationKind) => (a * shown.length + b) * CALLS_FIRST.length + CALLS_FIRST.indexOf(kind);
  for (let k = 0; k < relations.length; k++) {
    const r = relations[k];
    if (!o.kinds.has(r.kind) || CONF_RANK[r.conf] < minRank) continue;
    const a = stands[from[k]];
    const b = stands[to[k]];
    if (holds(a, b) || holds(b, a)) {
      shown[holds(a, b) ? a : b].internal += r.count;
      continue;
    }
    const structural = r.kind === 'include' || r.kind === 'import';
    if (structural && (shown[a].container || shown[b].container)) continue;
    const key = keyOf(a, b, r.kind);
    let e = known.get(key);
    if (!e) {
      // the innermost container around both ends
      let c = around[a];
      while (c >= 0 && !holds(c, b)) c = around[c];
      e = { id: 'e' + edges.length, kind: r.kind, src: shown[a].id, dst: shown[b].id, count: 0, conf: r.conf, rels: [], lca: c < 0 ? null : shown[c].id, returns: false };
      known.set(key, e);
      edges.push(e);
    }
    e.count += r.count;
    e.rels.push(r);
    if (CONF_RANK[r.conf] > CONF_RANK[e.conf]) e.conf = r.conf;
    if (returns[k]) e.returns = true;
  }

  let roots = [...tree.roots];
  const keepOnly = (keep: Set<string>) => {
    for (const id of nodes.keys()) if (!keep.has(id)) nodes.delete(id);
    for (const n of nodes.values()) n.children = n.children.filter((c) => nodes.has(c));
    roots = roots.filter((r) => nodes.has(r));
    edges = edges.filter((e) => nodes.has(e.src) && nodes.has(e.dst));
  };
  const withAncestors = (ids: Iterable<string>) => {
    const keep = new Set<string>();
    for (const id of ids) for (let c: string | null = id; c && !keep.has(c); c = nodes.get(c)?.parent ?? null) keep.add(c);
    return keep;
  };

  if (o.focus) {
    const at = tree.nodes.get(o.focus.id)?.place;
    if (at !== undefined) {
      const start = shown[stands[at]].id;
      const adj = new Map<string, string[]>();
      const link = (a: string, b: string) => (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
      for (const e of edges) {
        link(e.src, e.dst);
        link(e.dst, e.src);
      }
      // a focused container brings its whole visible subtree
      const seeds = [start];
      const stack = [start];
      while (stack.length) {
        const n = nodes.get(stack.pop()!)!;
        for (const c of n.children) {
          seeds.push(c);
          stack.push(c);
        }
      }
      const dist = new Map<string, number>(seeds.map((s) => [s, 0]));
      const queue = [...seeds];
      while (queue.length) {
        const cur = queue.shift()!;
        const d = dist.get(cur)!;
        if (d >= o.focus.hops) continue;
        for (const nb of adj.get(cur) ?? []) {
          if (!dist.has(nb)) {
            dist.set(nb, d + 1);
            queue.push(nb);
          }
        }
      }
      keepOnly(withAncestors(dist.keys()));
    }
  }
  if (o.hideIsolated) {
    const used = new Set<string>();
    for (const e of edges) {
      used.add(e.src);
      used.add(e.dst);
    }
    const leaves = [...nodes.values()].filter((n) => !n.container && used.has(n.id)).map((n) => n.id);
    keepOnly(withAncestors(leaves));
  }

  for (const e of edges) {
    nodes.get(e.src)!.degOut += e.count;
    nodes.get(e.dst)!.degIn += e.count;
  }
  let leaves = 0;
  for (const n of nodes.values()) if (!n.container) leaves++;
  const numberOf = (id: string): number => {
    const t = nodeOf(tree, id);
    if (!t) return -1;
    const v = stands[t.place];
    // (what is out of focus has none)
    return nodes.has(shown[v].id) ? v : -1;
  };
  const repOf = (id: string): string | undefined => shown[numberOf(id)]?.id;
  /** Per pair of blocks the first of its wires in `CALLS_FIRST`: made when a run asks for them. */
  let first: Map<number, PEdge> | undefined;
  const wire = (a: number, b: number, kind?: RelationKind): PEdge | undefined => {
    if (kind) return known.get(keyOf(a, b, kind));
    if (!first) {
      first = new Map();
      for (const [key, e] of known) {
        const pair = Math.floor(key / CALLS_FIRST.length);
        const other = first.get(pair);
        if (!other || CALLS_FIRST.indexOf(e.kind) < CALLS_FIRST.indexOf(other.kind)) first.set(pair, e);
      }
    }
    return first.get(a * shown.length + b);
  };
  return { nodes, roots, edges, leaves, repOf, numberOf, wire };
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

/**
 * Projects, then folds open containers until the picture fits under `limit`, from the inside out so that the outline
 * stays (a big folder shows its subfolders, folded, rather than one block): each round folds open containers holding
 * no open container, those whose folding takes away the most first, as many as should bring the picture under the
 * limit. First those apart from `keep` (what was just opened), then those inside it; never `keep` nor what contains
 * it. Folding adds to `o.collapse` and takes out of `o.expand`; returns what it folded, in order.
 */
export function foldToFit(tree: ViewTree, g: CodeGraph, o: ProjectOptions, keep?: string, limit = VIEW_LIMIT): { proj: Projection; folded: string[] } {
  let proj = project(tree, g, o);
  const folded: string[] = [];
  const chain = new Set(keep ? [keep, ...ancestorsOf(tree, keep)] : []);
  const inKeep = (id: string) => !!keep && ancestorsOf(tree, id).includes(keep);
  for (let round = 0; round < 32 && overLimit(proj, limit); round++) {
    const open = innermostOpen(proj).filter((id) => !chain.has(id));
    const apart = open.filter((id) => !inKeep(id));
    const pick = apart.length ? apart : open;
    if (!pick.length) break;
    const over = { blocks: proj.nodes.size - limit.blocks, wires: proj.edges.length - limit.wires };
    const gain = foldGains(proj, new Set(pick));
    // what counts is what is over the limit, blocks and wires each against its own limit
    const score = (id: string) => {
      const x = gain.get(id)!;
      return (over.blocks > 0 ? x.blocks / limit.blocks : 0) + (over.wires > 0 ? x.wires / limit.wires : 0);
    };
    pick.sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
    let blocks = 0;
    let wires = 0;
    for (const id of pick) {
      if (blocks >= over.blocks && wires >= over.wires) break;
      o.expand.delete(id);
      o.collapse.add(id);
      folded.push(id);
      blocks += gain.get(id)!.blocks;
      wires += gain.get(id)!.wires;
    }
    proj = project(tree, g, o);
  }
  return { proj, folded };
}

/** Open containers that hold no open container (all they show inside are blocks). */
function innermostOpen(p: Projection): string[] {
  const out: string[] = [];
  for (const n of p.nodes.values()) if (n.container && !n.children.some((c) => p.nodes.get(c)?.container)) out.push(n.id);
  return out;
}

/**
 * What folding each of `ids` (open containers holding no open container) would take away from the picture: the blocks
 * inside it, and the wires inside it or merging into one with another of the same kind and far end. Wires: at least
 * that many (folding several of them at once merges more).
 */
function foldGains(p: Projection, ids: ReadonlySet<string>): Map<string, { blocks: number; wires: number }> {
  const gain = new Map<string, { blocks: number; wires: number }>();
  const ends = new Map<string, Set<string>>();
  for (const id of ids) {
    gain.set(id, { blocks: p.nodes.get(id)!.children.length, wires: 0 });
    ends.set(id, new Set());
  }
  const holder = (id: string) => {
    const parent = p.nodes.get(id)?.parent;
    return parent && ids.has(parent) ? parent : undefined;
  };
  const merge = (c: string, key: string) => {
    const seen = ends.get(c)!;
    if (seen.has(key)) gain.get(c)!.wires++;
    else seen.add(key);
  };
  for (const e of p.edges) {
    const a = holder(e.src);
    const b = holder(e.dst);
    if (a && a === b) {
      gain.get(a)!.wires++;
      continue;
    }
    if (a) merge(a, '>' + e.dst + '\u0000' + e.kind);
    if (b) merge(b, '<' + e.src + '\u0000' + e.kind);
  }
  return gain;
}

/** What a level shows with nothing opened or closed by hand: its blocks, and its blocks and open containers. */
function shownAtLevel(tree: ViewTree, level: ViewKind): { leaves: number; all: number } {
  let leaves = 0;
  let all = 0;
  const empty = new Set<string>();
  const o = { level, expand: empty, collapse: empty };
  const walk = (id: string) => {
    const t = tree.nodes.get(id)!;
    all++;
    if (isExpanded(tree, t, o)) t.children.forEach(walk);
    else leaves++;
  };
  tree.roots.forEach(walk);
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
  const order: ViewKind[] = levelCache.get(tree) ?? ['dir', 'file', 'namespace', 'class', 'function'];
  let best: ViewKind = order[0];
  let shown = -1;
  for (const l of order) {
    const s = shownAtLevel(tree, l);
    if (s.leaves > maxBlocks) break;
    // a finer level opens more, so the same number of nodes is the same picture
    if (s.all !== shown) [best, shown] = [l, s.all];
  }
  return best;
}

/** The workspace path a folder or file node stands for (a folder merged with its only subfolder: the deeper one). */
export function pathOfNode(n: TNode): string | undefined {
  if (n.kind === 'file' && n.file) return n.file.path;
  if (n.kind === 'dir' && n.id.startsWith('d:')) return n.id.slice(2);
  return undefined;
}

/** The node that stands for a workspace path: its folder or file, or the folder it was merged into. */
export function nodeOfPath(tree: ViewTree, p: string): string | undefined {
  if (tree.nodes.has('d:' + p)) return 'd:' + p;
  const file = tree.fileNode.get('f:' + p);
  if (file) return file;
  const prefix = 'd:' + p + '/';
  let best: TNode | undefined;
  for (const n of tree.nodes.values()) if (n.kind === 'dir' && n.id.startsWith(prefix) && (!best || n.depth < best.depth)) best = n;
  return best?.id;
}

export function ancestorsOf(tree: ViewTree, id: string): string[] {
  const out: string[] = [];
  for (let c = tree.nodes.get(id)?.parent ?? null; c; c = tree.nodes.get(c)?.parent ?? null) out.push(c);
  return out;
}
