/**
 * The entities of one name, of which a call or a type means one: the one that takes as many arguments, in the file
 * nearest to the place it is written at.
 *
 * Most names are of one thing, but some are of thousands: every program of a workspace has its `main`, every file its
 * own `init`. So one is not searched for among all of them, but looked up by what it has in common with that place, and
 * a name of thousands costs a call no more than a name of a few.
 */
import { push } from '../../../shared/table';
import type { Entity } from '../model';
import { dirOf, stemOf } from './paths';

/** So few are gone through one by one. */
const FEW = 8;
const NONE: ReadonlySet<string> = new Set();

/** Places in the list, in its order. */
interface Index {
  /** Those defined or declared in a file. */
  byFile: Map<string, number[]>;
  /** The first of those whose file has a name (a header and its source have it in common), is in a folder, or both. */
  first: { ofStem: Map<string, number>; inDir: Map<string, number>; ofBoth: Map<string, number> };
}

export class Namesakes {
  private index?: Index;
  private byArity?: Map<number, Namesakes>;
  private byEnding?: Map<string, Namesakes>;
  /** A file → the one nearest to it. */
  private near = new Map<string, Entity>();
  /** Those that only their file sees, by it; and what the other files see. */
  private own?: Map<string, Entity[]>;
  private open?: Namesakes;
  private fromFile = new Map<string, Namesakes>();

  /** `only`: the file that sees them, when no other does. */
  constructor(readonly all: Entity[], only?: string) {
    if (only !== undefined) this.own = new Map([[only, [...all]]]);
  }

  add(e: Entity, only?: string): void {
    this.all.push(e);
    if (only !== undefined) push((this.own ??= new Map<string, Entity[]>()), only, e);
    this.index = this.byArity = this.byEnding = this.open = undefined;
    this.near.clear();
    this.fromFile.clear();
  }

  /** Those a file sees, if any: not what only another one does (a `static` function of its source). */
  seenFrom(file: string): Namesakes | undefined {
    if (!this.own) return this;
    const own = this.own.get(file);
    if (!this.open) {
      const hidden = new Set([...this.own.values()].flat());
      this.open = new Namesakes(this.all.filter((e) => !hidden.has(e)));
    }
    if (!own) return this.open.all.length ? this.open : undefined;
    let seen = this.fromFile.get(file);
    if (!seen) this.fromFile.set(file, (seen = new Namesakes([...own, ...this.open.all])));
    return seen;
  }

  /** Those with as many parameters, or all of them when none has. */
  taking(args: number): Namesakes {
    if (this.all.length === 1) return this;
    this.byArity ??= groupsOf(this.all, (e) => e.params?.length ?? 0);
    return this.byArity.get(args) ?? this;
  }

  /** Those a name written with some of its scopes (`net::Router`) can mean. */
  under(name: string): Namesakes {
    let found = this.byEnding?.get(name);
    if (!found) {
      const ending = `::${name}`;
      found = new Namesakes(this.all.filter((e) => e.qname === name || e.qname.endsWith(ending)));
      (this.byEnding ??= new Map<string, Namesakes>()).set(name, found);
    }
    return found;
  }

  /** Those defined or declared in one of the files, in their order. */
  within(files: ReadonlySet<string>): readonly Entity[] {
    if (this.all.length <= files.size) return this.all.filter((e) => filesOf(e).some((f) => files.has(f)));
    const { byFile } = this.indexed();
    const places = new Set<number>();
    for (const file of files) for (const i of byFile.get(file) ?? []) places.add(i);
    return this.at(places);
  }

  /**
   * The one nearest to a file: in it > its header or source > in a file it includes or imports (`known`, always the
   * same for the file) > in its folder.
   */
  nearest(from: string, known = NONE): Entity {
    if (this.all.length <= FEW) return nearestOf(this.all, from, known);
    let found = this.near.get(from);
    if (!found) {
      found = nearestOf(this.all.length <= known.size ? this.all : this.at(this.candidates(from, known)), from, known);
      this.near.set(from, found);
    }
    return found;
  }

  /** The places of those that may be the nearest: of any that have nothing more in common with the file, the first. */
  private candidates(from: string, known: ReadonlySet<string>): Iterable<number> {
    const { byFile, first } = this.indexed();
    const here = byFile.get(from);
    if (here) return here;
    const [stem, dir] = [stemOf(from), dirOf(from)];
    const out = new Set([0, first.ofStem.get(stem) ?? 0, first.inDir.get(dir) ?? 0, first.ofBoth.get(`${dir}/${stem}`) ?? 0]);
    for (const file of known) for (const i of byFile.get(file) ?? []) out.add(i);
    return out;
  }

  private at(places: Iterable<number>): Entity[] {
    return [...places].sort((a, b) => a - b).map((i) => this.all[i]);
  }

  private indexed(): Index {
    if (!this.index) {
      const byFile = new Map<string, number[]>();
      const first = { ofStem: new Map<string, number>(), inDir: new Map<string, number>(), ofBoth: new Map<string, number>() };
      const see = (m: Map<string, number>, key: string, i: number) => {
        if (!m.has(key)) m.set(key, i);
      };
      this.all.forEach((e, i) => {
        const [file, declared] = filesOf(e);
        const dir = dirOf(file);
        see(first.inDir, dir, i);
        for (const f of new Set([file, declared])) {
          push(byFile, f, i);
          see(first.ofStem, stemOf(f), i);
          see(first.ofBoth, `${dir}/${stemOf(f)}`, i);
        }
      });
      this.index = { byFile, first };
    }
    return this.index;
  }
}

/** Adds an entity to those of its name (see `Namesakes.add`). */
export function join(names: Map<string, Namesakes>, name: string, e: Entity, only?: string): void {
  const same = names.get(name);
  if (same) same.add(e, only);
  else names.set(name, new Namesakes([e], only));
}

/** Where an entity is, and where it is declared. */
const filesOf = (e: Entity): [string, string] => [e.def?.file ?? e.decl?.file ?? '', e.decl?.file ?? ''];

function groupsOf<K>(all: readonly Entity[], key: (e: Entity) => K): Map<K, Namesakes> {
  const groups = new Map<K, Namesakes>();
  for (const e of all) {
    const same = groups.get(key(e));
    if (same) same.all.push(e);
    else groups.set(key(e), new Namesakes([e]));
  }
  return groups;
}

/** The nearest of a few, the first of equals. */
function nearestOf(all: readonly Entity[], from: string, known: ReadonlySet<string>): Entity {
  if (all.length === 1) return all[0];
  const dir = dirOf(from);
  const stem = stemOf(from);
  let best = all[0];
  let bestScore = -1;
  for (const e of all) {
    const [file, declared] = filesOf(e);
    let score = 0;
    if (file === from || declared === from) score += 8;
    if (stemOf(file) === stem || stemOf(declared) === stem) score += 4;
    if (known.has(file) || known.has(declared)) score += 3;
    if (dirOf(file) === dir) score += 1;
    if (score > bestScore) {
      best = e;
      bestScore = score;
    }
  }
  return best;
}
