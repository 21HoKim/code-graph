/**
 * The view tree: where everything in a CodeGraph is, for the view to open and close.
 *
 *   files mode:   dir / file / namespace / class / function
 *                 (a C/C++ source sits inside the header it implements: header → source)
 *   symbols mode: namespace / class / function (merged across files)
 *
 * In a workspace analyzed in part (CodeGraph.partial) every node knows whether it holds anything analyzed
 * (`TNode.partial`), and in each folder the folders and files with nothing read are gathered in one block
 * (`TNode.rest`).
 *
 * A save changes one file of thousands: what the others hold is taken from the tree before (`Held`), and only the files
 * and folders around it are made anew.
 *
 * Pure functions, no DOM: unit-tested in Node. A tree is made in slices (shared/slices.ts), as a large one takes a while.
 */
import { entitiesOf, filesOf } from '../core/analysis/lookup';
import type { CodeGraph, Endpoint, Entity, FileInfo, FileReading, Loc } from '../core/analysis/model';
import { familyOf, fileKind, LANGS, roleOf, type Family } from '../shared/langs';
import { push } from '../shared/table';
import { atOnce } from '../shared/slices';

export type ViewKind = 'dir' | 'file' | 'namespace' | 'class' | 'function';
export type GroupMode = 'files' | 'symbols';
export const LEVELS: ViewKind[] = ['dir', 'file', 'namespace', 'class', 'function'];
export const RANK: Record<ViewKind, number> = { dir: 0, file: 1, namespace: 2, class: 3, function: 4 };
/** The container of what the program talks to outside itself (see `outsideOf`). */
export const OUTSIDE = 'net:outside';

/** How much is done before giving way: a few tenths of a millisecond of it. */
const STEP = 500;

export interface TNode {
  id: string;
  kind: ViewKind;
  label: string;
  /** Short badge text: cpp, h, c, py, ns, pkg, mod, class, struct, fn, ... */
  tag: string;
  parent: string | null;
  children: readonly string[];
  entity?: Entity;
  file?: FileInfo;
  loc?: Loc;
  /** Class implementation fragment living in another file than the class itself. */
  fragment?: boolean;
  /** Outside: the container (`OUTSIDE`) or one of its endpoints. */
  outside?: boolean;
  endpoint?: Endpoint;
  /** What the block is wide enough for, when its label may change without the picture moving (see `outsideOf`). */
  widest?: string;
  /** A workspace analyzed in part: nothing in this node was analyzed — files read for what they declare, or not read. */
  partial?: FileReading;
  /** The block gathering a folder's folders and files with nothing read (`partial` is 'skipped'). */
  rest?: boolean;
  /** Number of functions and of files in this subtree (self included). */
  fnCount: number;
  fileCount: number;
}

export class ViewTree {
  constructor(
    readonly mode: GroupMode,
    /** Abstraction levels that exist in this code (see `levelsIn`). */
    readonly levels: readonly ViewKind[],
    readonly roots: readonly string[],
    /** The nodes in the order of a walk through the tree: what a node holds comes right after it. */
    readonly walk: readonly TNode[],
    /** By place in `walk`: the place after the last node inside that one, and how many nodes are around it. */
    readonly end: Int32Array,
    readonly depth: Uint16Array,
    /** By its id the place of a node; by the id of an entity or a file ('f:path') that of the node that stands for it. */
    private readonly places: ReadonlyMap<string, number>,
    private readonly standing: ReadonlyMap<string, number>,
    /** What each file holds, by its path: for the trees that follow this one. */
    readonly held: ReadonlyMap<string, Held>,
  ) {}

  /** The node called `id`. */
  get(id: string): TNode | undefined {
    const at = this.places.get(id);
    return at === undefined ? undefined : this.walk[at];
  }

  /** The node that stands for an entity or a file ('f:path'), and its place in `walk` (-1: none does). */
  nodeFor(id: string): TNode | undefined {
    const at = this.standing.get(id);
    return at === undefined ? undefined : this.walk[at];
  }
  placeFor(id: string): number {
    return this.standing.get(id) ?? -1;
  }

  /** The place of the node called `id` (-1: there is none). */
  placeOf(id: string): number {
    return this.places.get(id) ?? -1;
  }

  /** The node called `id` and every node inside it. */
  within(id: string): readonly TNode[] {
    const at = this.placeOf(id);
    return at < 0 ? [] : this.walk.slice(at, this.end[at]);
  }

  /** The nodes around the node called `id`, the innermost first. */
  around(id: string): string[] {
    const out: string[] = [];
    for (let c = this.get(id)?.parent ?? null; c; c = this.get(c)?.parent ?? null) out.push(c);
    return out;
  }
}

export interface TreeOptions {
  /** Files mode: a C/C++ source file goes inside the header it implements (default true). */
  pairSources?: boolean;
  /** What files held in trees before this one, by their paths: it goes into the new one as far as it is the same. */
  known?: ReadonlyMap<string, Held>;
}

export function* treeOf(g: CodeGraph, mode: GroupMode, opts: TreeOptions = {}): Generator<void, ViewTree> {
  const held = new Map<string, Held>();
  let roots = mode === 'files' ? yield* byFiles(g, opts, held) : yield* bySymbols(g);
  if (g.partial) roots = yield* inPart(g, roots, mode === 'files');
  if (g.outside?.length) roots.push(outsideOf(g.outside));

  const top = roots.map(joined).sort((a, b) => RANK[a.node.kind] - RANK[b.node.kind] || a.node.label.localeCompare(b.node.label));
  const walk = new Walk();
  yield* walk.add(top);
  const { nodes, ids, at } = walk;
  const places = new Map<string, number>();
  for (let i = 0; i < nodes.length; i++) {
    places.set(nodes[i].id, i);
    if (i % STEP === 0) yield;
  }
  const standing = new Map<string, number>();
  for (let i = 0; i < ids.length; i++) {
    standing.set(ids[i], at[i]);
    if (i % STEP === 0) yield;
  }
  const levels = yield* levelsIn(nodes, g);
  return new ViewTree(mode, levels, top.map((d) => d.node.id), nodes, new Int32Array(walk.end), new Uint16Array(walk.depth), places, standing, held);
}

/** The same at once (tests, tools, and where there is nothing to give way to). */
export const buildTree = (g: CodeGraph, mode: GroupMode, opts?: TreeOptions): ViewTree => atOnce(treeOf(g, mode, opts));

// ---------------------------------------------------------------------------
// nodes on their way into a tree
// ---------------------------------------------------------------------------

interface Draft {
  node: TNode;
  holds: Draft[];
  /** The entities and files it stands for, by their ids. */
  stands: string[];
  /** What a file holds besides the sources inside it. */
  held?: Held;
}

/** The parts of a node that `Walk` works out are not there yet. */
const draft = (node: Omit<TNode, 'parent' | 'children' | 'fnCount' | 'fileCount'>, ...stands: string[]): Draft => ({
  node: { ...node, parent: null, children: [], fnCount: 0, fileCount: 0 },
  holds: [],
  stands,
});

function entityTag(e: Entity): string {
  if (e.kind === 'namespace') return e.sub === 'package' ? 'pkg' : e.sub === 'module' ? 'mod' : 'ns';
  if (e.kind === 'class') return e.sub === 'struct' ? 'struct' : e.sub === 'union' ? 'union' : 'class';
  if (e.sub === 'ctor') return 'new';
  if (e.sub === 'dtor') return 'del';
  return e.sub === 'method' ? 'm' : 'fn';
}

const entityDraft = (id: string, e: Entity, partial: FileReading | undefined, ...stands: string[]): Draft =>
  draft({ id, kind: e.kind, label: e.name, tag: entityTag(e), entity: e, loc: e.def ?? e.decl, ...(partial ? { partial } : {}) }, ...stands);

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const fileDraft = (f: Pick<FileInfo, 'path'> & Partial<FileInfo>, label = nameOf(f.path), file?: FileInfo): Draft =>
  draft({ id: 'f:' + f.path, kind: 'file', label, tag: fileKind(f.path)?.tag ?? '', file, loc: { file: f.path, line: 1, endLine: f.lines ?? 1 } }, 'f:' + f.path);

const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** The folders of a tree, each made with those around it when something goes into it. */
class Folders {
  private readonly made = new Map<string, Draft>();
  constructor(private readonly roots: Draft[]) {}

  get(path: string): Draft | undefined {
    return this.made.get(path);
  }

  /** Puts a node into the folder at `path` ('': none is around it). */
  put(d: Draft, path: string): void {
    let folder = path ? this.made.get(path) : undefined;
    if (path && !folder) {
      folder = draft({ id: 'd:' + path, kind: 'dir', label: nameOf(path), tag: 'dir' });
      this.made.set(path, folder);
      this.put(folder, folderOf(path));
    }
    (folder?.holds ?? this.roots).push(d);
  }
}

/** Folders above files, files above scopes, scopes above functions; then as they are written, then by name. */
function inOrder({ node: a }: Draft, { node: b }: Draft): number {
  return RANK[a.kind] - RANK[b.kind] || (a.loc?.line ?? 0) - (b.loc?.line ?? 0) || a.label.localeCompare(b.label);
}

/** A folder or a scope that holds one other and nothing else is one block with it: src/ → net/ is "src/net", scopes are joined as their language writes them. */
function joined(d: Draft): Draft {
  const { node, holds } = d;
  if (holds.length !== 1 || (node.kind !== 'dir' && node.kind !== 'namespace')) return d;
  const [inner] = holds;
  if (inner.node.kind !== node.kind || inner.node.entity?.sub === 'module' || node.entity?.sub === 'module') return d;
  const scope = node.entity ?? inner.node.entity;
  inner.node.label = node.label + (scope ? LANGS[scope.lang].separator : '/') + inner.node.label;
  inner.stands.push(...d.stands);
  return joined(inner);
}

/** Nodes in the order of a walk: a whole tree, or what one file holds. */
class Walk {
  readonly nodes: TNode[] = [];
  /** As in `ViewTree`. */
  readonly end: number[] = [];
  readonly depth: number[] = [];
  /** The ids of the entities and files nodes stand for, and the places of those nodes. */
  readonly ids: string[] = [];
  readonly at: number[] = [];

  /** Adds nodes with all they hold, in order. `parent`: the node they are in, itself not in this walk. */
  *add(top: readonly Draft[], parent: string | null = null): Generator<void> {
    /** The nodes around the next one, the innermost last, and what is still to come in each (at the top too), the next one last. */
    const around: { draft: Draft; at: number }[] = [];
    const toCome = [[...top].reverse()];
    while (toCome.length) {
      const next = toCome[toCome.length - 1].pop();
      if (!next) {
        toCome.pop();
        const done = around.pop();
        if (!done) return;
        this.close(done.draft, done.at, around);
        continue;
      }
      const { node, stands } = next;
      const at = this.nodes.push(node) - 1;
      this.end.push(at + 1);
      this.depth.push(around.length);
      for (const id of stands) {
        this.ids.push(id);
        this.at.push(at);
      }
      node.parent = around.length ? around[around.length - 1].draft.node.id : parent;
      if (at % STEP === 0) yield;
      if (!next.holds.length && !next.held) {
        this.close(next, at, around);
        continue;
      }
      const holds = next.holds.map(joined).sort(inOrder);
      node.children = [...holds.map((h) => h.node.id), ...(next.held?.top ?? [])];
      around.push({ draft: next, at });
      toCome.push(holds.reverse());
    }
  }

  /** All that a node holds has been added, but for what its file holds (`held`). */
  private close({ node, held }: Draft, at: number, around: readonly { draft: Draft }[]): void {
    if (held) {
      this.take(held.walk, around.length + 1);
      node.fnCount += held.fnCount;
    }
    this.end[at] = this.nodes.length;
    if (node.kind === 'function') node.fnCount++;
    if (node.kind === 'file' && !node.outside) node.fileCount++;
    if (!around.length) return;
    const outer = around[around.length - 1].draft.node;
    outer.fnCount += node.fnCount;
    outer.fileCount += node.fileCount;
  }

  /** Adds what was walked before, with `depth` nodes around it. */
  private take(walk: Walk, depth: number): void {
    const from = this.nodes.length;
    for (let i = 0; i < walk.nodes.length; i++) {
      this.nodes.push(walk.nodes[i]);
      this.end.push(from + walk.end[i]);
      this.depth.push(depth + walk.depth[i]);
    }
    for (let i = 0; i < walk.ids.length; i++) {
      this.ids.push(walk.ids[i]);
      this.at.push(from + walk.at[i]);
    }
  }
}

/**
 * Levels that exist in this code base: Namespace only with namespaces, Class only with types that have methods
 * (C structs are not classes), Folder/File only when the grouping has them.
 */
function* levelsIn(nodes: readonly TNode[], g: CodeGraph): Generator<void, ViewKind[]> {
  const kinds = new Set<ViewKind>();
  let read = 0;
  for (const n of nodes) {
    if (++read % STEP === 0) yield;
    kinds.add(n.kind);
    if (kinds.size === LEVELS.length) break;
  }
  let [scopes, methods] = [false, false];
  for (const e of g.entities) {
    if (++read % STEP === 0) yield;
    if (e.kind === 'namespace') scopes ||= e.sub === 'namespace';
    else if (e.kind === 'class') methods ||= LANGS[e.lang].receiver !== undefined;
    if (scopes && methods) break;
  }
  const there: Record<ViewKind, boolean> = { dir: kinds.has('dir'), file: kinds.has('file'), namespace: kinds.has('namespace') && scopes, class: methods, function: true };
  return LEVELS.filter((l) => there[l]);
}

// ---------------------------------------------------------------------------
// files mode
// ---------------------------------------------------------------------------

/** What a file holds besides the sources inside it, and what that was made of: as long as this is the same, so is that. */
export interface Held {
  /** The entities placed in the file, in the order of the graph, and the scopes looked up around them, by their ids. */
  entities: readonly Entity[];
  scopes: ReadonlyMap<string, Entity | undefined>;
  partial?: FileReading;
  walk: Walk;
  /** The nodes directly in the file. */
  top: readonly string[];
  fnCount: number;
}

/** A module is its file and a package its folder: neither is a scope inside a file. */
const isFileOrFolder = (e: Entity): boolean => e.kind === 'namespace' && (e.sub === 'module' || e.sub === 'package');

function* byFiles(g: CodeGraph, { pairSources: pair = true, known }: TreeOptions, held: Map<string, Held>): Generator<void, Draft[]> {
  const pairs = pair ? yield* pairsOf(g) : new Map<string, string>();
  /** By file: the entities placed in it, the ids of its modules, the sources inside it. */
  const placed = new Map<string, Entity[]>();
  const modules = new Map<string, string[]>();
  const sources = new Map<string, FileInfo[]>();
  const packages: string[] = [];
  let n = 0;
  for (const e of g.entities) {
    if (++n % STEP === 0) yield;
    const { def, decl } = e;
    if (e.kind === 'namespace') {
      if (def && e.sub === 'module') push(modules, def.file, e.id);
      if (def && e.sub === 'package') packages.push(folderOf(def.file));
      continue;
    }
    // declared in the header its source implements: it is part of what the header offers, so it goes there
    const loc = decl && def && pairs.get(def.file) === decl.file ? decl : (def ?? decl);
    if (loc) push(placed, loc.file, e);
  }

  const fileOf = function* (f: FileInfo, label?: string): Generator<void, Draft> {
    if (++n % STEP === 0) yield;
    const d = fileDraft(f, label, f);
    d.stands.push(...(modules.get(f.path) ?? []));
    const entities = placed.get(f.path);
    if (!entities) return d;
    const before = known?.get(f.path);
    d.held = before && standsFor(before, f, entities, g) ? before : yield* heldBy(f, entities, g);
    held.set(f.path, d.held);
    return d;
  };
  for (const f of g.files) {
    const header = pairs.get(f.path);
    if (header) push(sources, header, f);
  }
  const roots: Draft[] = [];
  const folders = new Folders(roots);
  for (const f of g.files) {
    if (pairs.has(f.path)) continue;
    const d = yield* fileOf(f);
    for (const s of sources.get(f.path) ?? []) {
      // from another folder (include/ vs src/): say where it lives
      const inside = yield* fileOf(s, folderOf(s.path) === folderOf(f.path) ? undefined : s.path);
      // a source with nothing of its own (it only implements what its header declares) is its header
      if (inside.held) d.holds.push(inside);
      else d.stands.push(...inside.stands);
    }
    folders.put(d, folderOf(f.path));
  }
  // a package is the folder its own file is in (Python: __init__.py)
  for (const path of packages) {
    const folder = folders.get(path);
    if (folder) folder.node.tag = 'pkg';
  }
  return roots;
}

function standsFor(h: Held, f: FileInfo, entities: readonly Entity[], g: CodeGraph): boolean {
  if (h.partial !== f.partial || h.entities.length !== entities.length) return false;
  for (let i = 0; i < entities.length; i++) if (h.entities[i] !== entities[i]) return false;
  const now = entitiesOf(g);
  for (const [id, e] of h.scopes) if (now.get(id) !== e) return false;
  return true;
}

/** What a file holds: each of its entities in the scopes around it. */
function* heldBy(f: FileInfo, entities: readonly Entity[], g: CodeGraph): Generator<void, Held> {
  const all = entitiesOf(g);
  const scopes = new Map<string, Entity | undefined>();
  const scopeOf = (e: Entity): Entity | undefined => {
    if (!e.parent) return undefined;
    const scope = all.get(e.parent);
    scopes.set(e.parent, scope);
    return scope && !isFileOrFolder(scope) ? scope : undefined;
  };
  const drafts = new Map<string, Draft>();
  const put = (e: Entity, d: Draft): void => {
    const scope = scopeOf(e);
    let around = scope && drafts.get(scope.id);
    if (scope && !around) {
      // it is somewhere else itself: a namespace, or a class whose methods are written here
      around = entityDraft(`f:${f.path}|${scope.id}`, scope, f.partial);
      const home = scope.def ?? scope.decl;
      if (scope.kind === 'class' && home && home.file !== f.path) around.node.fragment = true;
      drafts.set(scope.id, around);
      put(scope, around);
    }
    (around?.holds ?? top).push(d);
  };
  const top: Draft[] = [];
  let n = 0;
  for (const e of entities) {
    if (++n % STEP === 0) yield;
    drafts.set(e.id, entityDraft(`f:${f.path}|${e.id}`, e, f.partial, e.id));
  }
  for (const e of entities) {
    if (++n % STEP === 0) yield;
    put(e, drafts.get(e.id)!);
  }
  const walk = new Walk();
  const inside = top.map(joined).sort(inOrder);
  yield* walk.add(inside, 'f:' + f.path);
  return { entities, scopes, ...(f.partial ? { partial: f.partial } : {}), walk, top: inside.map((d) => d.node.id), fnCount: inside.reduce((n, d) => n + d.node.fnCount, 0) };
}

const stem = (path: string): string => nameOf(path).replace(/\.[^.]+$/, '');

interface Header {
  path: string;
  /** Its place among the files, and the name it has in common with its source. */
  place: number;
  name: string;
}

/**
 * Source → the header it implements, in languages that have headers (C, C++): the one declaring most of what the
 * source defines, else a header of the same name that the source includes or that sits next to it.
 * Callers see the header; the source is how it works inside.
 */
function* pairsOf(g: CodeGraph): Generator<void, Map<string, string>> {
  const headers = new Map<string, Header>();
  /** What a source and its header have in common, by the path of the source. */
  const names = new Map<string, string>();
  /** By folder and name, the headers there. */
  const nextTo = new Map<string, Header[]>();
  let n = 0;
  for (const [place, { path, lang, partial }] of g.files.entries()) {
    if (++n % STEP === 0) yield;
    // in a workspace analyzed in part, among the files analyzed (the others stay where they are)
    if (partial) continue;
    const name = `${familyOf(lang)}:${stem(path)}`;
    if (roleOf(path) !== 'header') {
      names.set(path, name);
      continue;
    }
    const header = { path, place, name };
    headers.set(path, header);
    push(nextTo, `${folderOf(path)}/${name}`, header);
  }
  const out = new Map<string, string>();
  if (!headers.size) return out;
  /** By source: the headers that declare what it defines, with how much of it; and which of its includes count. */
  const declares = new Map<string, Map<Header, number>>();
  for (const { decl, def } of g.entities) {
    if (++n % STEP === 0) yield;
    if (!decl || !def || decl.file === def.file) continue;
    const header = headers.get(decl.file);
    if (!header || headers.has(def.file)) continue;
    let there = declares.get(def.file);
    if (!there) declares.set(def.file, (there = new Map<Header, number>()));
    there.set(header, (there.get(header) ?? 0) + 1);
  }
  const includes = new Map<string, Header[]>();
  for (const r of g.relations) {
    if (++n % STEP === 0) yield;
    if (r.kind !== 'include') continue;
    const header = headers.get(r.to.slice(2));
    const source = r.from.slice(2);
    if (header && (names.get(source) === header.name || declares.get(source)?.has(header))) push(includes, source, header);
  }
  for (const [path, name] of names) {
    if (++n % STEP === 0) yield;
    const declared = declares.get(path);
    const near = new Set([...(nextTo.get(`${folderOf(path)}/${name}`) ?? []), ...(includes.get(path) ?? [])]);
    let best: Header | undefined;
    let most = 0;
    for (const h of new Set([...near, ...(declared?.keys() ?? [])])) {
      const many = declared?.get(h) ?? 0;
      if (!many && h.name !== name) continue;
      const score = many * 10 + (h.name === name ? 5 : 0) + (near.has(h) || folderOf(h.path) === folderOf(path) ? 1 : 0);
      // (as much for one as for another: the first of the files)
      if (score > most || (score === most && best && h.place < best.place)) [best, most] = [h, score];
    }
    if (best) out.set(path, best.path);
  }
  return out;
}

/** The same at once (tests). */
export const pairSources = (g: CodeGraph): Map<string, string> => atOnce(pairsOf(g));

// ---------------------------------------------------------------------------
// symbols mode
// ---------------------------------------------------------------------------

/**
 * Logical grouping, by the scopes a language has:
 *   namespaces → classes → methods, merged across files (C++)
 *   packages → modules → classes → functions: folder/file-kind, no namespaces (Python)
 *   what is in no scope: in one "(global)" group (C++), or by folder / file like the files view (C)
 */
function* bySymbols(g: CodeGraph): Generator<void, Draft[]> {
  const files = filesOf(g);
  const drafts = new Map<string, Draft>();
  let n = 0;
  for (const e of g.entities) {
    if (++n % STEP === 0) yield;
    const d = entityDraft('e:' + e.id, e, undefined, e.id);
    if (isFileOrFolder(e)) {
      // packages and modules are folders and files, not namespaces
      d.node.kind = e.sub === 'package' ? 'dir' : 'file';
      if (e.sub === 'module') d.node.tag = LANGS[e.lang].files.source?.[0] ?? d.node.tag;
      if (e.sub === 'module' && e.def) {
        d.node.file = files.get(e.def.file);
        d.stands.push('f:' + e.def.file);
      }
    }
    drafts.set(e.id, d);
  }
  const roots: Draft[] = [];
  const folders = new Folders(roots);
  /** The groups of what is in no scope: a program's (by family) and a file's (by path). */
  const programs = new Map<Family, Draft>();
  const alone = new Map<string, Draft>();
  for (const e of g.entities) {
    if (++n % STEP === 0) yield;
    const d = drafts.get(e.id)!;
    const around = e.parent ? drafts.get(e.parent) : undefined;
    const ungrouped = e.kind === 'namespace' ? undefined : LANGS[e.lang].ungrouped;
    if (around) around.holds.push(d);
    else if (!ungrouped) roots.push(d);
    else if (ungrouped === 'program') {
      const family = familyOf(e.lang);
      let group = programs.get(family);
      if (!group) {
        programs.set(family, (group = draft({ id: 'g:' + family, kind: 'namespace', label: '(global)', tag: 'ns' })));
        roots.push(group);
      }
      group.holds.push(d);
    } else {
      const path = (e.def ?? e.decl)?.file;
      if (path === undefined) continue;
      let file = alone.get(path);
      if (!file) {
        const f = files.get(path);
        alone.set(path, (file = fileDraft(f ?? { path }, undefined, f)));
        folders.put(file, folderOf(path));
      }
      file.holds.push(d);
    }
  }
  return roots;
}

/** The symbols grouping only differs from files where namespaces and classes merge across files (C++). */
export function hasSymbolsMode(g: CodeGraph): boolean {
  return g.files.some((f) => LANGS[f.lang].acrossFiles) && g.entities.some((e) => LANGS[e.lang].acrossFiles && (e.kind === 'namespace' || e.kind === 'class'));
}

// ---------------------------------------------------------------------------
// both
// ---------------------------------------------------------------------------

/** Room for the address a run finds where the code tells none: the block keeps its size, and the others their place. */
const WIDEST_ADDRESS = '255.255.255.255:65535';

/**
 * What the program talks to outside itself: one container at the top, as a file is (a block next to the files at
 * the File level, open below it), and a block per endpoint inside it (a server, a client, a file). The `net` wires
 * reach them like any other.
 */
function outsideOf(endpoints: readonly Endpoint[]): Draft {
  const all = draft({ id: OUTSIDE, kind: 'file', label: 'Outside', tag: 'net', outside: true });
  for (const ep of endpoints)
    all.holds.push(
      draft(
        {
          id: ep.id,
          kind: 'namespace',
          label: ep.run?.label ?? ep.label,
          ...(ep.label.includes('?') && ep.label.length < WIDEST_ADDRESS.length ? { widest: WIDEST_ADDRESS } : {}),
          tag: ep.role === 'file' ? 'file' : (ep.proto ?? 'net'),
          outside: true,
          endpoint: ep,
        },
        ep.id,
      ),
    );
  return all;
}

/** How much of a file was read, the least first. */
const READ: readonly (FileReading | 'analyzed')[] = ['skipped', 'dependency', 'analyzed'];

/**
 * A workspace analyzed in part: every node is told what it holds, something analyzed (no mark), or only files read for
 * what they declare ('dependency'), or nothing read ('skipped').
 *
 * With `gather`, in each folder that holds something read, its folders and files with nothing read go into one block
 * (opened on request, as any of them): the picture shows the part analyzed and what it uses, not every folder of the tree.
 */
function* inPart(g: CodeGraph, roots: Draft[], gather: boolean): Generator<void, Draft[]> {
  const files = filesOf(g);
  let n = 0;
  // every node before what it holds, which stands together
  const all = [...roots];
  const first: number[] = [];
  for (const d of all) {
    if (++n % STEP === 0) yield;
    first.push(all.length);
    for (const inside of d.holds) all.push(inside);
  }
  // so from the end what a node holds is told before the node
  const most = new Int8Array(all.length);
  for (let i = all.length - 1; i >= 0; i--) {
    if (++n % STEP === 0) yield;
    const { node, holds } = all[i];
    const own = node.file ?? (node.loc && files.get(node.loc.file));
    let best = own || node.loc ? READ.indexOf(own?.partial ?? 'analyzed') : -1;
    for (let k = 0; k < holds.length; k++) best = Math.max(best, most[first[i] + k]);
    const read = READ[best] ?? 'analyzed';
    most[i] = READ.indexOf(read);
    if (read !== 'analyzed') node.partial = read;
  }
  if (!gather) return roots;
  for (const d of all) {
    if (++n % STEP === 0) yield;
    if (d.node.kind === 'dir' && d.node.partial !== 'skipped') d.holds = withRest(d.holds, d.node);
  }
  return withRest(roots);
}

/** What a folder holds (or the roots), with what has nothing read in one block, if it is several and not all. */
function withRest(holds: Draft[], folder?: TNode): Draft[] {
  const rest = holds.filter((d) => d.node.partial === 'skipped');
  if (rest.length < 2 || rest.length === holds.length) return holds;
  const gathered = draft({ id: 'rest:' + (folder?.id.slice(2) ?? ''), kind: 'dir', label: '', tag: 'dir', partial: 'skipped', rest: true });
  gathered.holds = rest;
  return [...holds.filter((d) => d.node.partial !== 'skipped'), gathered];
}

/** What a level is called: folders and files are packages and modules where all the code calls them so (Python). */
export function levelWord(level: ViewKind, g?: CodeGraph): ViewKind | 'package' | 'module' {
  if (level !== 'dir' && level !== 'file') return level;
  const words = new Set(g?.files.map((f) => LANGS[f.lang].levels?.[level] ?? level));
  return words.size === 1 ? [...words][0] : level;
}

/** The workspace path a folder or file node stands for (a folder merged with its only subfolder: the deeper one). */
export function pathOfNode(n: TNode): string | undefined {
  if (n.kind === 'file' && n.file) return n.file.path;
  if (n.kind === 'dir' && n.id.startsWith('d:')) return n.id.slice(2);
  return undefined;
}

/** The node that stands for a workspace path: its folder or file, or the folder it was merged into. */
export function nodeOfPath(tree: ViewTree, p: string): string | undefined {
  const own = tree.get('d:' + p) ?? tree.nodeFor('f:' + p);
  if (own) return own.id;
  // the outermost folder inside it
  const inside = 'd:' + p + '/';
  let best = -1;
  tree.walk.forEach((n, i) => {
    if (n.kind === 'dir' && n.id.startsWith(inside) && (best < 0 || tree.depth[i] < tree.depth[best])) best = i;
  });
  return best < 0 ? undefined : tree.walk[best].id;
}
