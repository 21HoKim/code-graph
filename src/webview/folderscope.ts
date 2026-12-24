/**
 * The view of one folder: the picture drawn from the part of the graph that lives in a workspace folder, as if that
 * folder were the workspace. Only the tree the picture is built from is cut down; the graph itself stays whole, so the
 * details panel still lists callers and callees outside the folder, and runs, problems and change impact still read
 * every file.
 *
 * The same rule holds for every language: a file belongs to the folder by its path, a symbol by the file that defines
 * it (or declares it, when it has no definition), and a namespace, class, package or module that holds something in
 * the folder is kept around it, wherever it is defined itself.
 */
import { entitiesOf, entitiesReady } from '../core/analysis/lookup';
import type { CodeGraph, Entity, Relation } from '../core/analysis/model';
import { isUnder } from '../core/analysis/partial';
import { atOnce, onceFor } from '../shared/slices';

/** A folder's path as it is written here, however it was asked for; null: the whole workspace. */
export const folderPath = (p: string | null): string | null => (p ? p.replace(/(?<!\/)\/+$/, '') : null);

/** Workspace folders holding at least one file of the graph, with how many they hold, shortest path first. */
export function graphFolders(g: CodeGraph): { path: string; files: number }[] {
  const count = new Map<string, number>();
  for (const f of g.files) {
    for (let i = f.path.indexOf('/'); i > 0; i = f.path.indexOf('/', i + 1)) {
      const d = f.path.slice(0, i);
      count.set(d, (count.get(d) ?? 0) + 1);
    }
  }
  return [...count]
    .map(([path, files]) => ({ path, files }))
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
}

/** How many are gone through before giving way: a few tenths of a millisecond of it. */
const STEP = 1000;

/**
 * The graph as seen from folder `dir`: its files, the symbols placed in them with what holds those symbols, the
 * relations between what is kept, and the outside endpoints those relations reach. Undefined when nothing of the
 * graph lives there (the folder is gone, or it holds no source file). Kept for a graph with the folder last shown.
 */
export const partIn = onceFor(function* (g: CodeGraph, dir: string): Generator<void, CodeGraph | undefined> {
  const files = g.files.filter((f) => isUnder(f.path, dir));
  if (!files.length) return undefined;
  yield* entitiesReady(g);
  const byId = entitiesOf(g);
  const kept = new Set<string>();
  let n = 0;
  const keep = (e: Entity | undefined) => {
    // a symbol in the folder brings what holds it (namespace, class, package, module), as the tree nests them
    for (let c = e; c && !kept.has(c.id); c = c.parent ? byId.get(c.parent) : undefined) kept.add(c.id);
  };
  for (const e of g.entities) {
    if (++n % STEP === 0) yield;
    const home = e.def ?? e.decl;
    if (home && isUnder(home.file, dir)) keep(e);
  }
  const fileIds = new Set(files.map((f) => f.id));
  const outsideIds = new Set((g.outside ?? []).map((ep) => ep.id));
  const inside = (id: string) => kept.has(id) || fileIds.has(id) || outsideIds.has(id);
  const relations: Relation[] = [];
  for (const r of g.relations) {
    if (++n % STEP === 0) yield;
    if (inside(r.from) && inside(r.to) && !(outsideIds.has(r.from) && outsideIds.has(r.to))) relations.push(r);
  }
  const reached = new Set<string>();
  for (const r of relations) for (const id of [r.from, r.to]) if (outsideIds.has(id)) reached.add(id);
  return {
    ...g,
    files,
    entities: g.entities.filter((e) => kept.has(e.id)),
    relations,
    outside: g.outside?.filter((ep) => reached.has(ep.id)),
  };
});

/** The same at once. */
export const folderGraph = (g: CodeGraph, dir: string): CodeGraph | undefined => atOnce(partIn(g, dir));
