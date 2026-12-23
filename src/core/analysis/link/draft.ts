/**
 * The graph in the making: the entities, relations and problems found so far, with the lookups every family of
 * languages needs. What a language makes of its files and names is in its family's rules (rules.ts).
 */
import type {
  CallSite,
  Confidence,
  Diagnostic,
  Entity,
  FileFacts,
  FileInfo,
  FileReading,
  Loc,
  Param,
  PartialInfo,
  RawEntity,
  Relation,
  RelationKind,
} from '../model';
import type { ComposeEnv } from '../../docker/composeenv';
import { lookup, push } from '../../../shared/table';
import { MAX_QUESTIONS, type Answers, type Question } from '../langserver';
import type { Namesakes } from './namesakes';

export interface LinkOptions {
  root: string;
  /** Extra include directories (workspace-relative) for #include resolution. */
  includePaths?: string[];
  /** Max call sites stored per relation. */
  maxSites?: number;
  /**
   * Only part of the workspace analyzed (core/analysis/partial.ts): how each file outside it was read (a `skipped` file's facts
   * are its path alone). Checks that need every file, such as "declared but never defined in the workspace", are
   * left out, and so are the problems of files outside the part.
   */
  partial?: { files: ReadonlyMap<string, FileReading>; info: PartialInfo };
  /** The environment the workspace's compose services set (core/docker/composeenv.ts): what `getenv("X")` is under Compose. */
  composeEnv?: ComposeEnv;
  /** A language server's answers to the questions of an earlier link (core/analysis/langserver.ts): they go before guesses. */
  answers?: Answers;
}

const CONF_RANK: Record<Confidence, number> = { exact: 3, likely: 2, guess: 1 };

export class Draft {
  readonly entities = new Map<string, Entity>();
  /** In the order found. */
  readonly relations: Relation[] = [];
  readonly files: FileInfo[] = [];
  readonly filePaths = new Set<string>();
  readonly factsByPath = new Map<string, FileFacts>();
  readonly warnings: string[] = [];
  readonly diags: Diagnostic[] = [];
  /** What a language server is to say (`CodeGraph.questions`, core/analysis/langserver.ts). */
  readonly questions: Question[] = [];
  /** An entity's id → what is directly inside it, by name. */
  readonly members = new Map<string, Map<string, Entity[]>>();
  /** A class's id → its bases, in the order written. */
  readonly basesOf = new Map<string, string[]>();
  /** A class's id → what the extractor saw of it. */
  readonly classRaw = new Map<string, { raw: RawEntity; facts: FileFacts }>();
  /** A file → the files of the workspace it includes or imports. */
  readonly dependsOn = new Map<string, Set<string>>();
  /** A class's id → the types of its data members, with the extractor's helpers for receivers (`x[]`, `x#raw`). */
  private fieldsOf = new Map<string, Record<string, string>>();
  /** A file → its keys, with the entities they stand for (`bind`). */
  private bound = new Map<string, Map<string, Entity>>();
  /** The relations of each kind, by where they start and where they lead. */
  private between = new Map<RelationKind, Map<string, Map<string, Relation>>>();
  private maxSites: number;

  constructor(
    readonly facts: readonly FileFacts[],
    readonly opts: LinkOptions,
  ) {
    this.maxSites = opts.maxSites ?? 12;
  }

  // -------------------------------------------------------------------------
  // entities
  // -------------------------------------------------------------------------

  add(e: Entity): Entity {
    let id = e.id;
    for (let i = 2; this.entities.has(id); i++) id = `${e.id}#${i}`;
    e.id = id;
    this.entities.set(id, e);
    if (e.parent) {
      let m = this.members.get(e.parent);
      if (!m) this.members.set(e.parent, (m = new Map<string, Entity[]>()));
      push(m, e.name, e);
    }
    return e;
  }

  /** Adds the class that `r` declares, with its data members and other names. */
  addClass(e: Entity, r: RawEntity, f: FileFacts): Entity {
    this.add(e);
    this.bind(f, r.key, e);
    this.classRaw.set(e.id, { raw: r, facts: f });
    if (r.fields) this.fieldsOf.set(e.id, r.fields);
    e.fields = r.members?.length ? r.members : r.fields ? memberList(r.fields) : undefined;
    if (r.aliases?.length) e.aliases = r.aliases;
    return e;
  }

  /** The entity that a file's key stands for from now on (see `RawEntity.key`). */
  bind(f: FileFacts, key: string, e: Entity): void {
    let keys = this.bound.get(f.path);
    if (!keys) this.bound.set(f.path, (keys = new Map<string, Entity>()));
    keys.set(key, e);
  }

  entityOf(f: FileFacts, key: string): Entity | undefined {
    return this.bound.get(f.path)?.get(key);
  }

  loc(f: FileFacts, r: RawEntity): Loc {
    return { file: f.path, line: r.line, endLine: r.endLine, ...(r.col !== undefined ? { col: r.col } : {}) };
  }

  parentOf(e: Entity | undefined): Entity | undefined {
    return e?.parent ? this.entities.get(e.parent) : undefined;
  }

  enclosingClass(e: Entity | undefined): Entity | undefined {
    for (let p = e && e.kind === 'class' ? e : this.parentOf(e); p; p = this.parentOf(p)) if (p.kind === 'class') return p;
    return undefined;
  }

  // -------------------------------------------------------------------------
  // members, inherited ones too
  // -------------------------------------------------------------------------

  private walkClasses(start: Entity, visit: (c: Entity) => boolean): void {
    const seen = new Set<string>();
    const queue = [start.id];
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const c = this.entities.get(id);
      if (!c) continue;
      if (visit(c)) return;
      queue.push(...(this.basesOf.get(id) ?? []));
    }
  }

  /** The methods of that name of a class, or of the nearest base that has any. */
  findMethod(cls: Entity, name: string): Entity[] | undefined {
    let found = this.methodsIn(cls, name);
    if (found || !this.basesOf.has(cls.id)) return found;
    this.walkClasses(cls, (c) => (found = this.methodsIn(c, name)) !== undefined);
    return found;
  }

  private methodsIn(cls: Entity, name: string): Entity[] | undefined {
    const named = this.members.get(cls.id)?.get(name);
    if (!named || named.every(isFunction)) return named;
    const ms = named.filter(isFunction);
    return ms.length ? ms : undefined;
  }

  /** The type of a data member of a class or of the nearest base that has it. */
  fieldType(cls: Entity | undefined, field: string): string | undefined {
    if (!cls) return undefined;
    const typeIn = (id: string): string | undefined => {
      const fields = this.fieldsOf.get(id);
      return (fields && lookup(fields, field)) || undefined;
    };
    let t = typeIn(cls.id);
    if (t !== undefined || !this.basesOf.has(cls.id)) return t;
    this.walkClasses(cls, (c) => (t = typeIn(c.id)) !== undefined);
    return t;
  }

  // -------------------------------------------------------------------------
  // several of one name
  // -------------------------------------------------------------------------

  /** The one that a name written in the file means (see `Namesakes.nearest`). */
  nearest(named: Namesakes, from: FileFacts): Entity {
    return named.all.length === 1 ? named.all[0] : named.nearest(from.path, this.dependsOn.get(from.path));
  }

  /** The overload that takes as many arguments as the call gives, the nearest of several. */
  pickOverload(named: Namesakes, args: string[] | undefined, from: FileFacts): Entity {
    return named.all.length === 1 ? named.all[0] : this.nearest(named.taking(args?.length ?? 0), from);
  }

  // -------------------------------------------------------------------------
  // relations, questions
  // -------------------------------------------------------------------------

  relate(kind: RelationKind, from: string, to: string, conf: Confidence, site?: CallSite, via?: string): void {
    let starts = this.between.get(kind);
    if (!starts) this.between.set(kind, (starts = new Map<string, Map<string, Relation>>()));
    let ends = starts.get(from);
    if (!ends) starts.set(from, (ends = new Map<string, Relation>()));
    let r = ends.get(to);
    if (!r) {
      r = { id: '', kind, from, to, conf, count: 0 };
      if (via) r.via = via;
      ends.set(to, r);
      this.relations.push(r);
    }
    r.count++;
    if (CONF_RANK[conf] > CONF_RANK[r.conf]) r.conf = conf;
    if (site) {
      r.sites ??= [];
      if (r.sites.length < this.maxSites) r.sites.push(site);
    }
  }

  /** The file includes or imports the workspace file `target`, on that line. */
  depend(kind: 'include' | 'import', f: FileFacts, target: string, line: number): void {
    let set = this.dependsOn.get(f.path);
    if (!set) this.dependsOn.set(f.path, (set = new Set()));
    set.add(target);
    this.relate(kind, 'f:' + f.path, 'f:' + target, 'exact', { file: f.path, line });
  }

  /** This was guessed, or is as a language server said: it is asked, unless it said so of the files as they are. */
  ask(q: Question): void {
    if (this.questions.length < MAX_QUESTIONS * 5 && !this.opts.answers?.isDone(q)) this.questions.push(q);
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const isFunction = (e: Entity): boolean => e.kind === 'function';

/** Data members for display: the receiver-inference helpers (`x[]`, `x#raw`) left out. */
function memberList(fields: Record<string, string>): Param[] | undefined {
  const out = Object.entries(fields)
    .filter(([k]) => !k.endsWith('[]') && !k.includes('#'))
    .map(([name, type]) => ({ name, type: lookup(fields, name + '[]') ? `${type}<${lookup(fields, name + '[]')}>` : type }));
  return out.length ? out : undefined;
}
