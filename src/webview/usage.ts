/**
 * Where a class's objects live: as members of other classes, as parameters, as return values.
 *
 * Types are written as code writes them — `billing::Customer`, `Address`, `Aggregator`,
 * `std::vector<std::unique_ptr<Interface>>` — so each name in a type is looked up the way the language would:
 * from the scope it is written in outwards (inside class `shop::billing::Customer`, `Address` is
 * `shop::billing::Address` before `shop::Address` or `Address`), then, if nothing matches, as the one class
 * with that name. Two classes called `Address` in different namespaces stay apart.
 */
import { endsReady, entitiesOf, entitiesReady, relationsFrom, relationsTo } from '../core/analysis/lookup';
import type { CodeGraph, Entity } from '../core/analysis/model';
import { LANGS } from '../shared/langs';
import { atOnce, onceFor } from '../shared/slices';
import { lookup, push } from '../shared/table';

export interface TypeUse {
  /** The class holding it, or the function taking / returning it. */
  id: string;
  /** Member or parameter name, when there is one. */
  name?: string;
  /** The type as written. */
  type: string;
}

export interface TypeUsages {
  holders: TypeUse[];
  takers: TypeUse[];
  givers: TypeUse[];
}

const NAME = /(?:::)?[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)*/g;

const sepOf = (e: Entity): string => LANGS[e.lang].separator;

/** A file in relations: this, then its path. */
const FILE = 'f:';
const fileId = (path: string): string => FILE + path;

/** Scopes a name written inside `qname` is looked up in, innermost first, ending with the global one (''). */
export function scopesOf(qname: string, sep: string, includeSelf: boolean): string[] {
  const parts = qname.split(sep);
  const out: string[] = [];
  for (let n = includeSelf ? parts.length : parts.length - 1; n >= 0; n--) out.push(parts.slice(0, n).join(sep));
  return out;
}

/** Where an entity writes the types of its members (a class) or its parameters and return type (a function): a name is looked up from there. */
export class Writer {
  readonly sep: string;
  /** The file, for imports and includes. */
  readonly file?: string;
  private around?: readonly string[];
  constructor(private readonly e: Entity) {
    this.sep = sepOf(e);
    this.file = e.def?.file ?? e.decl?.file;
  }

  /** The scopes to look a name up in, innermost first: from inside a class, from the class or namespace of a function. */
  get scopes(): readonly string[] {
    return (this.around ??= scopesOf(this.e.qname, this.sep, this.e.kind === 'class'));
  }
}

/**
 * Index of classes by every name code may use for them: qualified name, and typedef aliases in the same scope.
 * Lookups follow the language: Python names go through the file's imports first, C/C++ names through the scopes;
 * when several classes still share the name (a `struct buffer` in two `.c` files), the one in the writing file
 * wins, then one in a file it includes, then one in a file including it.
 */
export class TypeIndex {
  private readonly entities: ReadonlyMap<string, Entity>;
  private readonly byQname = new Map<string, string[]>();
  private readonly byName = new Map<string, string[]>();
  private readonly fileNames = new Map<string, Record<string, string>>();
  private readonly closures = new Map<string, Set<string>>();

  constructor(private readonly g: CodeGraph) {
    this.entities = entitiesOf(g);
    for (const f of g.files) if (f.names) this.fileNames.set(f.path, f.names);
  }

  /** Takes in the names of one class; each is told of once, in the order of the graph. */
  add(cls: Entity): void {
    const sep = sepOf(cls);
    const scope = cls.qname.includes(sep) ? cls.qname.slice(0, cls.qname.lastIndexOf(sep)) : '';
    for (const n of new Set([cls.name, ...(cls.aliases ?? [])])) {
      push(this.byQname, scope ? scope + sep + n : n, cls.id);
      push(this.byName, n, cls.id);
    }
  }

  /** The class a name written by `w` refers to. */
  resolve(written: string, w: Writer): string | undefined {
    const { sep, file } = w;
    const name = written.replace(/^::/, '').split(/::|\./).join(sep);
    if (written.startsWith('::')) return this.pick(this.byQname.get(name), file);
    // Python: through the file's imports (`Config`, `AC` for `Config as AC`, `old.Config` for `import legacy as old`)
    const table = file ? this.fileNames.get(file) : undefined;
    if (table) {
      const parts = name.split(sep);
      for (let k = parts.length; k >= 1; k--) {
        const id = lookup(table, parts.slice(0, k).join(sep));
        const e = id ? this.entities.get(id) : undefined;
        if (!e) continue;
        if (k === parts.length) return e.kind === 'class' ? e.id : undefined;
        return this.pick(this.byQname.get([e.qname, ...parts.slice(k)].join(sep)), file);
      }
    }
    for (const s of w.scopes) {
      const hit = this.pick(this.byQname.get(s ? s + sep + name : name), file);
      if (hit) return hit;
    }
    // not reachable from here by its scopes (a using-declaration, an unseen import): a class of that name
    return this.pick(this.byName.get(name.split(sep).pop()!), file);
  }

  /** One class of several with the same name: the writer's own file, then its includes, then its includers. */
  private pick(ids: string[] | undefined, file: string | undefined): string | undefined {
    if (!ids?.length) return undefined;
    if (ids.length === 1) return ids[0];
    if (!file) return undefined;
    const inc = this.closure(file);
    const includes = (f: string) => relationsTo(this.g)(fileId(file)).some((r) => r.kind === 'include' && r.from === fileId(f));
    const tiers: ((f: string) => boolean)[] = [(f) => f === file, (f) => inc.has(f), includes];
    for (const tier of tiers) {
      const hit = ids.filter((id) => tier(this.entities.get(id)?.def?.file ?? ''));
      if (hit.length === 1) return hit[0];
      if (hit.length) return undefined;
    }
    return undefined;
  }

  /** Every file that a file includes, and those include. */
  private closure(file: string): Set<string> {
    let seen = this.closures.get(file);
    if (seen) return seen;
    seen = new Set();
    const todo = [fileId(file)];
    while (todo.length) {
      for (const r of relationsFrom(this.g)(todo.pop()!)) {
        const included = r.to.slice(FILE.length);
        if (r.kind !== 'include' || seen.has(included)) continue;
        seen.add(included);
        todo.push(r.to);
      }
    }
    this.closures.set(file, seen);
    return seen;
  }

  /** The classes a type (as written) mentions. */
  classesIn(type: string, w: Writer): Set<string> {
    const out = new Set<string>();
    for (const m of type.matchAll(NAME)) {
      const id = this.resolve(m[0], w);
      if (id) out.add(id);
    }
    return out;
  }
}

/** How many entities are gone through before giving way: a few tenths of a millisecond of it. */
const STEP = 200;

/** The names of a graph's classes, worked out once for each graph (in slices: `typesReady`). */
export const typesReady = onceFor(function* (g: CodeGraph): Generator<void, TypeIndex> {
  yield* entitiesReady(g);
  yield* endsReady(g);
  const index = new TypeIndex(g);
  let n = 0;
  for (const e of g.entities) {
    if (e.kind !== 'class') continue;
    if (++n % STEP === 0) yield;
    index.add(e);
  }
  return index;
});
export const typesOf = (g: CodeGraph): TypeIndex => atOnce(typesReady(g));

/** Where the objects of every class live, by the class: all of them at once, as each asks for every type written anywhere. */
export const usagesReady = onceFor(function* (g: CodeGraph): Generator<void, ReadonlyMap<string, TypeUsages>> {
  const index = yield* typesReady(g);
  yield;
  const out = new Map<string, TypeUsages>();
  const of = (cls: string): TypeUsages => {
    let known = out.get(cls);
    if (!known) out.set(cls, (known = { holders: [], takers: [], givers: [] }));
    return known;
  };
  let n = 0;
  for (const x of g.entities) {
    if (++n % STEP === 0) yield;
    if (x.kind === 'class') {
      const w = new Writer(x);
      for (const f of x.fields ?? []) if (f.type) for (const cls of index.classesIn(f.type, w)) if (cls !== x.id) of(cls).holders.push({ id: x.id, name: f.name, type: f.type });
    } else if (x.kind === 'function') {
      const w = new Writer(x);
      // (what a class's own methods take and give is not said of it; of several parameters the first is)
      const taken = new Set([x.parent]);
      for (const p of x.params ?? [])
        for (const cls of p.type ? index.classesIn(p.type, w) : []) {
          if (taken.has(cls)) continue;
          taken.add(cls);
          of(cls).takers.push({ id: x.id, name: p.name, type: p.type! });
        }
      for (const cls of x.returns ? index.classesIn(x.returns, w) : []) if (cls !== x.parent) of(cls).givers.push({ id: x.id, type: x.returns! });
    }
  }
  return out;
});

export const typeUsages = (g: CodeGraph, target: Entity): TypeUsages => atOnce(usagesReady(g)).get(target.id) ?? { holders: [], takers: [], givers: [] };
