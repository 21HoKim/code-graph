/**
 * A graph sent to the view as what changed since the graph sent before it. Saving a file changes a few of a large
 * workspace's tens of thousands of entities and relations, yet the whole graph (tens of MB) would be serialized,
 * copied to the view and read again on every save; a patch carries the changed items only.
 *
 * The host diffs the graph it sends against the one it sent before (`diffGraph`), the view rebuilds the new graph
 * from the one it holds (`applyGraphPatch`). The result is equal to the graph the host sent, item for item: the
 * unchanged items are the view's own objects, kept. Each graph sent carries a number; a patch names the number of
 * the graph it applies to, and a view that does not hold that one asks for the whole graph again.
 */
import type { CodeGraph, Entity, FileInfo, Relation } from '../core/analysis/model';

/** Items of an array in order: `keep` items of the base starting at `from`, or new items. */
export type Run<T> = { from: number; keep: number } | { add: T[] };

export interface GraphPatch {
  /** The number of the graph this patch applies to. */
  base: number;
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
export function diffGraph(prev: CodeGraph, next: CodeGraph, base: number): GraphPatch | undefined {
  const byIndex = numberedByIndex(next.relations) && numberedByIndex(prev.relations);
  const entities = diffArray(prev.entities, next.entities, (e) => e.id);
  const relations = diffArray(prev.relations, next.relations, relationKey, byIndex ? 'id' : undefined);
  const files = diffArray(prev.files, next.files, (f) => f.path);
  const added = [entities, relations, files].reduce((n, runs) => n + runs.reduce((m, r) => m + ('add' in r ? r.add.length : 0), 0), 0);
  const total = next.entities.length + next.relations.length + next.files.length;
  if (added > total * MOST) return undefined;
  const { entities: _e, relations: _r, files: _f, ...rest } = next;
  return { base, entities, relations, files, ...(byIndex ? { relationIds: 'index' as const } : {}), rest };
}

/** The graph `patch` describes, built on `base` (the graph it names). `base` is not changed. */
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

function relationKey(r: Relation): string {
  return `${r.kind}|${r.from}|${r.to}`;
}

function numberedByIndex(rs: readonly Relation[]): boolean {
  for (let i = 0; i < rs.length; i++) if (rs[i].id !== 'r' + i) return false;
  return true;
}

/**
 * `next` as runs over `prev`: an item equal to the item of `prev` with its key (`ignore`: a field left out of the
 * comparison) is kept from there, consecutive ones in one run; any other item is sent.
 */
function diffArray<T extends object>(prev: readonly T[], next: readonly T[], key: (x: T) => string, ignore?: string): Run<T>[] {
  const at = new Map<string, number>();
  prev.forEach((x, i) => at.set(key(x), i));
  const runs: Run<T>[] = [];
  let last: Run<T> | undefined;
  for (const x of next) {
    const i = at.get(key(x));
    if (i !== undefined && same(prev[i], x, ignore)) {
      if (last && 'keep' in last && last.from + last.keep === i) last.keep++;
      else runs.push((last = { from: i, keep: 1 }));
    } else if (last && 'add' in last) last.add.push(x);
    else runs.push((last = { add: [x] }));
  }
  return runs;
}

function applyArray<T>(base: readonly T[], runs: readonly Run<T>[]): T[] {
  const out: T[] = [];
  for (const r of runs) {
    if ('add' in r) {
      for (const x of r.add) out.push(x);
      continue;
    }
    if (r.from < 0 || r.from + r.keep > base.length) throw new Error('graph patch out of range');
    for (let i = r.from; i < r.from + r.keep; i++) out.push(base[i]);
  }
  return out;
}

/**
 * Equal as JSON values (what the view receives): an absent field and one set to undefined are alike. `ignore`: a
 * field of the top-level object left out.
 */
export function same(a: unknown, b: unknown, ignore?: string): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const y = b as unknown[];
    if (a.length !== y.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], y[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let n = 0;
  for (const k in x) {
    if (k === ignore || x[k] === undefined) continue;
    if (!same(x[k], y[k])) return false;
    n++;
  }
  for (const k in y) if (k !== ignore && y[k] !== undefined) n--;
  return n === 0;
}
