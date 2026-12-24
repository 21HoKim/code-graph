/**
 * Change impact ("blast radius"): how far a change to the code reaches, before anything runs.
 *
 *   changed    a function, class, module or file whose code differs from the base version (added, signature,
 *              body), or that the base version has and this one does not (removed)
 *   cut        an unchanged caller of something removed, or of a function whose parameters or return type
 *              changed: as written, it no longer fits — the wire into the changed function is cut
 *   risk       everything depending on a cut block, further up
 *   behavior   everything depending, directly or not, on changed code: it may now behave differently
 *
 * `dist` counts the wires back to the change; the nearest and most severe cause wins. Comparing versions
 * (git) happens in `changes.ts`; "what if this were removed" (`whatIfRemoved`) needs only the graph.
 *
 * Pure functions over the CodeGraph: no Node or DOM dependencies (used by the webview, the CLI and tests).
 */
import { familyOf, LANGS, languageOf } from '../../shared/langs';
import { atOnce, onceFor } from '../../shared/slices';
import { endsReady, entitiesOf, entitiesReady, membersOf, relationsTo } from './lookup';
import type { CodeGraph, Relation } from './model';

export type ChangeKind = 'added' | 'removed' | 'signature' | 'body';

export interface ChangedEntity {
  /** Entity id (removed: the id it had), or 'f:<path>' for a file's code outside its functions and classes. */
  id: string;
  kind: ChangeKind;
  /** Qualified name, and where it is (removed: where it was). */
  qname: string;
  file: string;
  line: number;
  /** Signature changes: the declaration before and after; classes: what changed in the members. */
  before?: string;
  after?: string;
  /** Removed: the functions and classes using it in the base version that are still in the workspace. */
  callers?: string[];
}

export interface ChangedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** Renamed: the path in the base version. */
  from?: string;
}

export interface ChangeSet {
  /** What the workspace is compared with: a commit, branch or tag ('HEAD': the last commit). */
  base: string;
  /** For people: 'HEAD', 'main (merge base 1a2b3c4)', or the name of the block of a what-if. */
  label: string;
  files: ChangedFile[];
  changes: ChangedEntity[];
  /** Made in the view: "what if this were removed", nothing changed on disk. */
  whatIf?: boolean;
}

export type ImpactLevel = 'cut' | 'risk' | 'behavior';

export interface Reached {
  level: ImpactLevel;
  /** Wires back to the change. */
  dist: number;
  /** The relation leading to the next block on the way back to the change (none: a caller in the base version). */
  via?: Relation;
  /** The change this impact comes from. */
  cause: string;
}

export interface Impact {
  changed: Map<string, ChangedEntity>;
  reached: Map<string, Reached>;
  /** Wires from unchanged callers into a function called differently now. */
  cut: Set<Relation>;
  /** Entry points (main, __main__, thread entry functions) that are changed or reached. */
  entries: string[];
}

/** Relations along which a change travels to the code using it. */
const DEPENDENCY: ReadonlySet<string> = new Set(['call', 'spawn', 'instantiate', 'inherit', 'include', 'import']);
/** Relations that hand over arguments, so a new signature no longer fits them. */
const FITS: ReadonlySet<string> = new Set(['call', 'spawn', 'instantiate']);
const RANK: Record<ImpactLevel, number> = { cut: 0, risk: 1, behavior: 2 };

/** How many are gone through before giving way: a few tenths of a millisecond of it. */
const STEP = 1000;

/** Kept for a graph with the changes that were last asked about. */
export const impactOf = onceFor(function* (g: CodeGraph, cs: ChangeSet): Generator<void, Impact> {
  yield* entitiesReady(g);
  yield* endsReady(g);
  const ents = entitiesOf(g);
  const into = relationsTo(g);
  const files = new Set(g.files.map((f) => 'f:' + f.path));
  const known = (id: string) => ents.has(id) || files.has(id);
  const changed = new Map(cs.changes.map((c) => [c.id, c]));
  // a Python module and its file are one: importers point at the file, the module's code is the module entity
  const moduleOf = new Map<string, string>();
  const fileOf = new Map<string, string>();
  for (const e of g.entities) {
    if (e.kind === 'namespace' && e.sub === 'module' && e.def) {
      moduleOf.set('f:' + e.def.file, e.id);
      fileOf.set(e.id, 'f:' + e.def.file);
    }
  }
  yield;
  const reached = new Map<string, Reached>();
  const cut = new Set<Relation>();
  const offer = (id: string, r: Reached): boolean => {
    if (changed.has(id) || !known(id)) return false;
    const cur = reached.get(id);
    if (cur && (RANK[cur.level] < RANK[r.level] || (cur.level === r.level && cur.dist <= r.dist))) return false;
    reached.set(id, r);
    return true;
  };
  // breadth first from the given blocks: everything depending on them gets `level`, one wire further each step
  const spread = function* (from: [string, number, string][], level: ImpactLevel): Generator<void> {
    const queue = [...from];
    let n = 0;
    for (const [cur, d, cause] of queue) {
      if (++n % STEP === 0) yield;
      for (const one of [cur, moduleOf.get(cur), fileOf.get(cur)]) {
        if (one === undefined) continue;
        for (const r of into(one)) if (DEPENDENCY.has(r.kind) && offer(r.from, { level, dist: d + 1, via: r, cause })) queue.push([r.from, d + 1, cause]);
      }
    }
  };

  // 1. what no longer fits: callers of removed code (as the base version had them) and of new signatures
  const overrides = overridesIn(g);
  const cutNodes: [string, number, string][] = [];
  for (const c of cs.changes) {
    if (c.kind === 'removed') {
      for (const caller of c.callers ?? []) if (offer(caller, { level: 'cut', dist: 1, cause: c.id })) cutNodes.push([caller, 1, c.id]);
    } else if (c.kind === 'signature') {
      for (const r of into(c.id)) {
        if (!FITS.has(r.kind) || changed.has(r.from)) continue; // a caller changed along with it is taken as adapted
        cut.add(r);
        if (offer(r.from, { level: 'cut', dist: 1, via: r, cause: c.id })) cutNodes.push([r.from, 1, c.id]);
      }
    }
    // an override of a method that changed its signature or went away no longer overrides it
    if (c.kind === 'removed' || c.kind === 'signature') {
      for (const o of overrides(c)) if (offer(o, { level: 'cut', dist: 1, cause: c.id })) cutNodes.push([o, 1, c.id]);
    }
  }
  yield* spread(cutNodes, 'risk');
  // 2. what may behave differently: everything above changed code
  yield* spread(
    cs.changes.filter((c) => c.kind !== 'removed' && known(c.id)).map((c) => [c.id, 0, c.id] as [string, number, string]),
    'behavior',
  );

  const entries = [...new Set([...changed.keys(), ...reached.keys()])].filter((id) => {
    const f = ents.get(id)?.flags;
    return !!f && (f.includes('entry') || f.includes('threadEntry'));
  });
  return { changed, reached, cut, entries };
});

/** The same at once (tests, tools, and where there is nothing to give way to). */
export const computeImpact = (g: CodeGraph, cs: ChangeSet): Impact => atOnce(impactOf(g, cs));

/** Gives the methods of subclasses with the name of a changed or removed method of their base class. */
function overridesIn(g: CodeGraph): (c: ChangedEntity) => string[] {
  const ents = entitiesOf(g);
  const into = relationsTo(g);
  const membersIn = membersOf(g);
  /** What a method that is gone was called, and the class it belonged to, by its qualified name (`net::Router::route`). */
  let classes: Map<string, string> | undefined;
  const goneMethod = (c: ChangedEntity): { name?: string; owner?: string } => {
    const lang = languageOf(c.file);
    if (!lang) return {};
    if (!classes) {
      classes = new Map();
      for (const e of g.entities) if (e.kind === 'class' && !classes.has(`${familyOf(e.lang)} ${e.qname}`)) classes.set(`${familyOf(e.lang)} ${e.qname}`, e.id);
    }
    const parts = c.qname.split(LANGS[lang].separator);
    const name = parts.pop();
    return { name, owner: classes.get(`${familyOf(lang)} ${parts.join(LANGS[lang].separator)}`) };
  };
  return (c) => {
    const m = ents.get(c.id);
    const { name, owner } = m ? { name: m.name, owner: m.parent } : goneMethod(c);
    if (!name || !owner || (m && m.kind !== 'function')) return [];
    const subs = new Set<string>();
    const queue = [owner];
    for (const base of queue)
      for (const r of into(base)) {
        if (r.kind !== 'inherit' || subs.has(r.from)) continue;
        subs.add(r.from);
        queue.push(r.from);
      }
    return [...subs].flatMap((sub) => membersIn(sub).filter((e) => e.kind === 'function' && e.name === name).map((e) => e.id));
  };
}

/** From a reached block back to its change: [block, next, …, changed], with the relation leaving each step. */
export function impactChain(imp: Impact, id: string, max = 16): { node: string; rel?: Relation }[] {
  const out: { node: string; rel?: Relation }[] = [{ node: id }];
  let cur = id;
  for (let i = 0; i < max; i++) {
    const r = imp.reached.get(cur);
    if (!r) break;
    if (!r.via) {
      out.push({ node: r.cause });
      break;
    }
    out[out.length - 1].rel = r.via;
    // a relation into a Python file stands for its module
    cur = r.via.to;
    out.push({ node: cur });
    if (imp.changed.has(cur)) break;
  }
  return out;
}

/**
 * "What if this were removed": the block (a function, a class with its methods) taken out of today's code, and
 * everything using it now as its callers. Kept for a graph with the block last asked about.
 */
export const removalOf = onceFor(function* (g: CodeGraph, id: string): Generator<void, ChangeSet> {
  yield* entitiesReady(g);
  yield* endsReady(g);
  const ents = entitiesOf(g);
  const into = relationsTo(g);
  const membersIn = membersOf(g);
  // a class goes with its methods (and nested classes); a function with its nested functions
  const gone = new Set<string>([id]);
  for (const x of gone) for (const e of membersIn(x)) gone.add(e.id);
  const changes: ChangedEntity[] = [...gone].map((x) => {
    const e = ents.get(x);
    const loc = e?.def ?? e?.decl;
    const callers = [...new Set(into(x).filter((r) => (FITS.has(r.kind) || r.kind === 'inherit') && !gone.has(r.from)).map((r) => r.from))];
    return { id: x, kind: 'removed', qname: e?.qname ?? x, file: loc?.file ?? '', line: loc?.line ?? 0, callers };
  });
  return { base: 'what-if', label: ents.get(id)?.qname ?? id, files: [], changes, whatIf: true };
});

/** The same at once. */
export const whatIfRemoved = (g: CodeGraph, id: string): ChangeSet => atOnce(removalOf(g, id));

/** Counts for a summary line. */
export function impactCounts(imp: Impact): { changed: number; cut: number; risk: number; behavior: number } {
  const n = { changed: imp.changed.size, cut: 0, risk: 0, behavior: 0 };
  for (const r of imp.reached.values()) n[r.level]++;
  return n;
}
