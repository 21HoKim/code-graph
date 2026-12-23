/**
 * A graph on its way to the view, as bytes (pack.ts), and as what changed since the graph sent before it. Saving a file
 * changes a few of a large workspace's tens of thousands of entities and relations, yet the whole graph (megabytes)
 * would be written, copied to the view and read again on every save; a patch carries the changed items only.
 *
 * The workspace compares the newest graph with the one it gave before (`sendGraph`), the view rebuilds it from the one
 * it holds (`receiveGraph`). The result is equal to the graph sent, item for item: the unchanged items are the view's
 * own objects, kept. Each graph carries a number; what is sent as a change names the number of the graph it changes,
 * and a view that does not hold that one asks for the whole graph again.
 */
import type { CodeGraph, Entity, FileInfo, Relation } from '../core/analysis/model';
import { pack, unpack } from './pack';

export interface NumberedGraph {
  seq: number;
  graph: CodeGraph;
}

/** The graph numbered `seq`: all of it, or what changed since the one numbered `base`; no bytes: it is the one held. */
export interface GraphSent {
  seq: number;
  base?: number;
  bytes?: ArrayBuffer;
}

/** `now`, for a view that holds `held`. */
export function sendGraph(now: NumberedGraph, held?: NumberedGraph): GraphSent {
  const { seq, graph } = now;
  if (held?.seq === seq) return { seq };
  const patch = held && diffGraph(held.graph, graph);
  return patch ? { seq, base: held.seq, bytes: pack(patch) } : { seq, bytes: pack(graph) };
}

/** The graph sent, for a view that holds `held`; undefined when it is told by another graph than that. */
export function receiveGraph({ seq, base, bytes }: GraphSent, held?: NumberedGraph): CodeGraph | undefined {
  if (!bytes) return held?.seq === seq ? held.graph : undefined;
  if (base === undefined) return unpack<CodeGraph>(bytes);
  return held?.seq === base ? applyGraphPatch(held.graph, unpack<GraphPatch>(bytes)) : undefined;
}

/** Items of an array in order: `keep` items of the base starting at `from`, or new items. */
export type Run<T> = { from: number; keep: number } | { add: T[] };

export interface GraphPatch {
  entities: Run<Entity>[];
  relations: Run<Relation>[];
  files: Run<FileInfo>[];
  /** Relations numbered by their place (`r0`, `r1`, …, as the linker numbers them): ids set again after the change. */
  relationIds?: 'index';
  /** Every other field of the graph, whole. */
  rest: Omit<CodeGraph, Patched>;
}

type Patched = 'entities' | 'relations' | 'files';

/** Above this share of new items, the whole graph is sent: a patch would save little and cost a diff. */
const MOST = 0.5;

/**
 * What changed from `prev` to `next`, or undefined when most of it did (send `next` whole). Neither graph is changed.
 */
export function diffGraph(prev: CodeGraph, next: CodeGraph): GraphPatch | undefined {
  const byIndex = numberedByIndex(next.relations) && numberedByIndex(prev.relations);
  const entities = diffArray(prev.entities, next.entities, ['id']);
  const relations = diffArray(prev.relations, next.relations, ['kind', 'from', 'to'], byIndex ? 'id' : undefined);
  const files = diffArray(prev.files, next.files, ['path']);
  const added = [entities, relations, files].reduce((n, runs) => n + runs.reduce((m, r) => m + ('add' in r ? r.add.length : 0), 0), 0);
  const total = next.entities.length + next.relations.length + next.files.length;
  if (added > total * MOST) return undefined;
  const { entities: _e, relations: _r, files: _f, ...rest } = next;
  return { entities, relations, files, ...(byIndex ? { relationIds: 'index' as const } : {}), rest };
}

/** The graph `patch` describes, built on `base`, which is not changed. */
export function applyGraphPatch(base: CodeGraph, patch: GraphPatch): CodeGraph {
  let relations = applyArray(base.relations, patch.relations);
  if (patch.relationIds === 'index') relations = relations.map((r, i) => (r.id === 'r' + i ? r : { ...r, id: 'r' + i }));
  return {
    ...patch.rest,
    entities: applyArray(base.entities, patch.entities),
    relations,
    files: applyArray(base.files, patch.files),
  } as CodeGraph;
}

function numberedByIndex(rs: readonly Relation[]): boolean {
  for (let i = 0; i < rs.length; i++) if (rs[i].id !== 'r' + i) return false;
  return true;
}

/** How far ahead to look for where two lists go on alike. */
const NEAR = 64;

/**
 * `next` as runs over `prev`: an item equal to the item of `prev` it is by its `key` fields (`ignore`: a field left out
 * of the comparison) is kept from there, consecutive ones in one run; any other item is sent.
 *
 * The two are walked side by side, as most of one is the other: where they part, something was added or is gone, and a
 * little further they go on alike. Only where they do not, every item is looked up.
 */
function diffArray<T extends object>(prev: readonly T[], next: readonly T[], key: readonly (keyof T)[], ignore?: string): Run<T>[] {
  const near = (list: readonly T[], from: number, x: T) => {
    for (let i = from; i < Math.min(list.length, from + NEAR); i++) if (key.every((k) => list[i][k] === x[k])) return i;
    return undefined;
  };
  const keyOf = (x: T) => key.map((k) => x[k]).join('|');
  let places: Map<string, number> | undefined;
  /** Where `prev` has the item that number `i` of `next` is, when `prev` goes on at `at`. */
  const placeOf = (i: number, at: number) => {
    const ahead = near(prev, at, next[i]);
    if (ahead !== undefined) return ahead;
    // new, as what `prev` goes on with comes a little later
    if (at < prev.length && near(next, i + 1, prev[at]) !== undefined) return undefined;
    places ??= new Map(prev.map((x, k) => [keyOf(x), k]));
    return places.get(keyOf(next[i]));
  };

  const runs: Run<T>[] = [];
  let last: Run<T> | undefined;
  let at = 0;
  next.forEach((x, i) => {
    const from = placeOf(i, at);
    if (from !== undefined) at = from + 1;
    if (from !== undefined && same(prev[from], x, ignore)) {
      if (last && 'keep' in last && last.from + last.keep === from) last.keep++;
      else runs.push((last = { from, keep: 1 }));
    } else if (last && 'add' in last) last.add.push(x);
    else runs.push((last = { add: [x] }));
  });
  return runs;
}

function applyArray<T extends object>(base: readonly T[], runs: readonly Run<T>[]): T[] {
  const parts = runs.map((r) => {
    if ('add' in r) return r.add;
    if (r.from < 0 || r.from + r.keep > base.length) throw new Error('graph patch out of range');
    return base.slice(r.from, r.from + r.keep);
  });
  return parts.flat() as T[];
}

/**
 * Equal as JSON values (what the view receives): an absent field and one set to undefined are alike. `ignore`: a
 * field of the top-level object left out. Most of what two graphs of a workspace hold is the very same object, as read
 * of a file that has not changed: nothing in it needs to be looked at.
 */
export function same(a: unknown, b: unknown, ignore?: string): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const y = b as unknown[];
    if (a.length !== y.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== y[i] && !same(a[i], y[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let n = 0;
  for (const k in x) {
    if (k === ignore || x[k] === undefined) continue;
    if (x[k] !== y[k] && !same(x[k], y[k])) return false;
    n++;
  }
  for (const k in y) if (k !== ignore && y[k] !== undefined) n--;
  return n === 0;
}
