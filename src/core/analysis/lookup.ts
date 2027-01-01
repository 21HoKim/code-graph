/**
 * What is looked up in a graph again and again: its files by their paths, its entities by their ids, its relations by
 * their ends. Worked out when first asked for and kept as long as the graph is. A graph that differs from another in its
 * relations only (what a run adds to them) shares the rest with it.
 *
 * Asked for, it is there at once; whoever has time before that works it out in slices (`entitiesReady`, `endsReady`).
 */
import type { CodeGraph, Entity, FileInfo, Relation } from './model';
import { atOnce, onceFor } from '../../shared/slices';
import { push } from '../../shared/table';

type Files = Pick<CodeGraph, 'files'>;
type Entities = Pick<CodeGraph, 'entities'>;
type Relations = Pick<CodeGraph, 'relations'>;

/** How many are gone through before giving way: a few tenths of a millisecond of it. */
const STEP = 1000;

const by = <T extends object>(name: (one: T) => string) =>
  onceFor(function* (all: readonly T[]): Generator<void, ReadonlyMap<string, T>> {
    const out = new Map<string, T>();
    let n = 0;
    for (const one of all) {
      if (++n % STEP === 0) yield;
      out.set(name(one), one);
    }
    return out;
  });
const byPath = by((f: FileInfo) => f.path);
const byId = by((e: Entity) => e.id);

/** By the id of a scope what is right in it, in the order of the graph. */
const byScope = onceFor(function* (entities: readonly Entity[]): Generator<void, ReadonlyMap<string, readonly Entity[]>> {
  const out = new Map<string, Entity[]>();
  let n = 0;
  for (const e of entities) {
    if (++n % STEP === 0) yield;
    if (e.parent) push(out, e.parent, e);
  }
  return out;
});

const byEnd = (end: 'from' | 'to') =>
  onceFor(function* (relations: readonly Relation[]): Generator<void, ReadonlyMap<string, readonly Relation[]>> {
    const out = new Map<string, Relation[]>();
    let n = 0;
    for (const r of relations) {
      if (++n % STEP === 0) yield;
      push(out, r[end], r);
    }
    return out;
  });
const [leaving, entering] = [byEnd('from'), byEnd('to')];

const none: readonly never[] = [];
/** Looks lists up in a map; where there is none, an empty one. */
const listsIn = <T>(m: ReadonlyMap<string, readonly T[]>) => (id: string): readonly T[] => m.get(id) ?? none;

export const filesOf = (g: Files): ReadonlyMap<string, FileInfo> => atOnce(byPath(g.files));
export const entitiesOf = (g: Entities): ReadonlyMap<string, Entity> => atOnce(byId(g.entities));
/** Gives the entities whose scope is the one called by an id. */
export const membersOf = (g: Entities): ((id: string) => readonly Entity[]) => listsIn(atOnce(byScope(g.entities)));
/** Gives the relations that start at an entity or a file, by its id, in the order of the graph; and those that end there. */
export const relationsFrom = (g: Relations): ((id: string) => readonly Relation[]) => listsIn(atOnce(leaving(g.relations)));
export const relationsTo = (g: Relations): ((id: string) => readonly Relation[]) => listsIn(atOnce(entering(g.relations)));

export function* entitiesReady(g: Files & Entities): Generator<void> {
  yield* byPath(g.files);
  yield* byId(g.entities);
  yield* byScope(g.entities);
}
/** `only`: those that start somewhere, or those that end there. */
export function* endsReady(g: Relations, only?: 'from' | 'to'): Generator<void> {
  if (only !== 'to') yield* leaving(g.relations);
  if (only !== 'from') yield* entering(g.relations);
}
