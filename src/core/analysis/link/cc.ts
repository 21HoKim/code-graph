/**
 * Linking C and C++: scopes made of namespaces and classes that several files share, includes, `using` directives,
 * overloads, declarations apart from their definitions.
 */
import { ofFamily, roleOf } from '../../../shared/langs';
import { push } from '../../../shared/table';
import { COMMON_METHOD_NAMES } from '../extract/common';
import { inFile, nameId, namespaceId } from '../ids';
import type { Confidence, Diagnostic, Entity, FileFacts, RawCall, RawEntity } from '../model';
import type { Draft } from './draft';
import { join, Namesakes } from './namesakes';
import { dirOf, joinNorm, Nearest } from './paths';
import type { FamilyRules, Target } from './rules';

interface FnRec {
  facts: FileFacts;
  raw: RawEntity;
  qname: string;
  parent?: Entity;
  sub: string;
}

/** A function: its definition, or none in the workspace, and its declarations. */
interface Cluster {
  id: string;
  def?: FnRec;
  decls: FnRec[];
}

/** What stands for an anonymous namespace in a qualified name. */
const ANONYMOUS = '(anonymous)';
/** What may stand before a name written from the global scope (see `scopesOf`): nothing. */
const GLOBAL: readonly string[] = [''];

const id = (name: string): string => nameId('cc', name);

function sigOf(r: RawEntity): string {
  return (r.params ?? [])
    .map((p) => (p.type ?? '').replace(/\b(const|volatile)\b/g, '').replace(/\s+/g, ''))
    .join(',');
}

/** Numbers the things of one name in each file, from 0. */
function numberIn(): (path: string) => number {
  const next = new Map<string, number>();
  return (path) => {
    const n = next.get(path) ?? 0;
    next.set(path, n + 1);
    return n;
  };
}

export class CcRules implements FamilyRules {
  private files: readonly FileFacts[];
  private classByQname = new Map<string, Namesakes>();
  private classesByName = new Map<string, Namesakes>();
  private fnByQname = new Map<string, Namesakes>();
  private fnsByName = new Map<string, Namesakes>();
  /** Of those, the ones outside classes, and the methods. */
  private freeByName = new Map<string, Namesakes>();
  private methodsByName = new Map<string, Namesakes>();
  private namespaces = new Set<string>();
  /** What only its own file sees (`onlyIn`). */
  private own = new Set<Entity>();
  /** Files that another one includes. */
  private includes?: Set<string>;
  /** The files of the workspace by their name, once an include is searched for. */
  private filesByBase?: Map<string, string[]>;
  /** An include as written → the files it can mean. */
  private included = new Map<string, Nearest<string> | undefined>();
  private usingCache = new Map<string, string[]>();
  /** A namespace → `scopesOf` what is in it. */
  private scopes = new Map<string, readonly string[]>();
  /** Whether any file has a `using namespace` directive (see `usingOf`). */
  private anyUsing?: boolean;
  private declared?: { types: Set<string>; values: Set<string> };

  constructor(private d: Draft) {
    this.files = ofFamily(d.facts, 'cc');
  }

  declare(): void {
    // includes first: what `void Router::start()` stands for can take a `using namespace` of a header
    this.dependencies();
    // then namespaces, so out-of-line qualifiers (`void helper::flush()`) can be told apart from classes
    for (const f of this.files) for (const r of f.entities) this.nsEntity(this.nsPrefixParts(r), f);
    this.classes();
    this.functions();
    this.typedefs();
  }

  dependencies(): void {
    for (const f of this.files) {
      for (const inc of f.includes) {
        const target = this.resolveInclude(f.path, inc.path, inc.system);
        if (!target) {
          if (!inc.system) {
            this.d.diags.push({ file: f.path, line: inc.line, severity: 'warning', source: 'compiler', message: `#include "${inc.path}" not found in the workspace` });
          }
          continue;
        }
        this.d.depend('include', f, target, inc.line);
      }
    }
  }

  base(cls: Entity, written: string, f: FileFacts): Target | undefined {
    return this.findClass(written, this.scopesOf(cls), f);
  }

  call(caller: Entity, c: RawCall, f: FileFacts): Target | undefined {
    const cls = this.d.enclosingClass(caller);
    switch (c.form) {
      case 'new':
        for (const u of c.usingNames ?? []) {
          const cs = this.classByQname.get(u)?.seenFrom(f.path);
          if (cs) return { to: this.d.nearest(cs, f), conf: 'exact' };
        }
        return this.findClass([...(c.qualifier ?? []), c.name].join('::'), this.scopesOf(caller), f, cls);
      case 'plain': {
        if (cls) {
          const m = this.d.findMethod(cls, c.name);
          if (m) return { to: this.d.pickOverload(new Namesakes(m), c.args, f), conf: 'exact' };
        }
        const named = this.byUsingNames(c, f);
        if (named) return named;
        const scopes = this.scopesOf(caller);
        const visible = this.visible(c.name, c, scopes, f);
        if (visible) return visible;
        const asClass = this.classesByName.has(c.name) ? (this.classIn(scopes[0], c.name, f) ?? this.classIn('', c.name, f)) : undefined;
        if (asClass) return { to: this.d.nearest(asClass, f), conf: 'likely' };
        return this.oneOf(this.freeByName.get(c.name)?.seenFrom(f.path), f);
      }
      case 'qualified': {
        // `::f`, `::net::f`: the global scope's alone, whatever the scopes around the call have by that name
        const global = c.qualifier?.[0] === '';
        const q = c.qualifier?.slice(global ? 1 : 0) ?? [];
        if (q[0] === 'std' || q[0] === 'boost') return undefined;
        const named = this.byUsingNames(c, f);
        if (named) return named;
        const scopes = global ? GLOBAL : this.scopesOf(caller);
        const name = [...q, c.name].join('::');
        const visible = this.visible(name, c, scopes, f);
        if (visible) return visible;
        if (global && !q.length) {
          const asClass = this.findClass(`::${name}`, scopes, f);
          return asClass && { to: asClass.to, conf: 'likely' };
        }
        const owner = this.findClass((global ? '::' : '') + q.join('::'), scopes, f, cls);
        if (owner) {
          const m = this.d.findMethod(owner.to, c.name);
          if (m) return { to: this.d.pickOverload(new Namesakes(m), c.args, f), conf: owner.conf };
        }
        return global ? undefined : this.oneOf(this.fnsByName.get(c.name)?.seenFrom(f.path)?.under(name), f);
      }
      case 'member': {
        const q = c.qualifier ?? ['?'];
        let recv: Entity | undefined;
        let typed = false;
        let conf: Confidence = 'exact';
        if (q.length === 1 && q[0] === 'this') recv = cls;
        else if (q[0] !== '?') {
          let t = q[0] === 'this' ? this.d.fieldType(cls, q[1]) : c.receiverType ?? this.d.fieldType(cls, q[0]);
          if (t?.startsWith('[]')) t = this.d.fieldType(cls, t.slice(2) + '[]');
          if (t) {
            typed = true;
            const r = this.findClass(t, this.scopesOf(caller), f, cls);
            recv = r?.to;
            conf = r?.conf === 'exact' ? 'likely' : 'guess';
          }
        }
        if (recv) {
          const m = this.d.findMethod(recv, c.name);
          if (m) return { to: this.d.pickOverload(new Namesakes(m), c.args, f), conf };
          return undefined;
        }
        if (typed || COMMON_METHOD_NAMES.has(c.name)) return undefined; // known non-workspace type
        const ms = this.methodsByName.get(c.name)?.seenFrom(f.path);
        return ms?.all.length === 1 ? { to: ms.all[0], conf: 'guess' } : undefined;
      }
      case 'super': // Python's super().f(); C++ names the base (Base::f()), a qualified call
        return undefined;
    }
  }

  has(name: string): boolean {
    return this.fnsByName.has(name) || this.classesByName.has(name);
  }

  /**
   * `T x(a, f(b))` where the extractor could not tell some names (`RawCall.maybeTypes`): C++ makes it a function
   * declaration only if every one is a type. A data member of the caller's class (or a base) or a function of the
   * workspace is a value: an object is built. A class, typedef or `using` alias of the workspace is a type; all of them
   * types: a declaration. A name the workspace does not declare (a library's) is taken for a value (local function
   * declarations are rare) and asked about; a language server's answer comes first.
   */
  isCall(caller: Entity, c: RawCall, f: FileFacts): boolean | 'unsure' {
    if (!c.maybeTypes?.length) return true;
    const cls = this.d.enclosingClass(caller);
    const ask = (name: string) => this.d.ask({ ask: 'kind', lang: f.lang, file: f.path, line: c.line, name });
    const unknown: string[] = [];
    for (const name of c.maybeTypes) {
      const parts = name.split('::');
      const told = this.d.opts.answers?.kindAt(f.path, name);
      if (told) ask(name);
      if (told === 'value') return true;
      if (told === 'type') continue;
      const last = parts[parts.length - 1];
      if (parts.length === 1 && this.d.fieldType(cls, last) !== undefined) return true;
      const fns = this.fnsByName.get(last)?.seenFrom(f.path);
      if (fns && (parts.length === 1 || fns.under(name).all.length)) return true;
      if (this.declaredNames().values.has(last)) return true;
      if (this.findClass(name, this.scopesOf(caller), f, cls) || this.declaredNames().types.has(last)) continue;
      unknown.push(name);
    }
    unknown.forEach(ask);
    return unknown.length ? 'unsure' : false;
  }

  /** A thread that only looks like one (`thread(f)`, `workers_.emplace_back(f)`): what the whole workspace says of it. */
  confirm(caller: Entity, c: RawCall, conf: Confidence, f: FileFacts): Confidence | undefined {
    if (c.assumed) {
      // `thread(f)` with no `using namespace std;` in the file: fine if a header it includes has one; else, if
      // the workspace has its own function or class of that name, the bare name is that one, not a thread
      const [ns, ...rest] = c.assumed.split('::');
      const bare = rest[rest.length - 1];
      if (!this.usingOf(f).includes(ns)) {
        if (this.has(bare)) return undefined;
        conf = 'guess';
      }
    }
    if (c.spawn && c.spawnRecv) {
      // container-based spawn: confirm the container really holds threads
      const cls = this.d.enclosingClass(caller);
      const field = c.spawnRecv.replace(/^this\./, '');
      const type = this.d.fieldType(cls, field);
      if (type === undefined) return 'guess';
      if (!this.d.fieldType(cls, field + '#raw')) return undefined;
    }
    return conf;
  }

  hidden(e: Entity): boolean {
    return this.own.has(e);
  }

  isEntry(e: Entity): boolean {
    return e.kind === 'function' && !!e.def && !this.d.parentOf(e) && /^(main|wmain|WinMain|wWinMain)$/.test(e.name);
  }

  /** A function the workspace declares and defines nowhere: the program does not link. */
  unfinished(e: Entity): { problem: (caller: string) => Diagnostic } | undefined {
    const { decl } = e;
    if (!decl || !e.flags?.includes('decl') || e.flags.includes('abstract')) return undefined;
    const message = `'${e.qname}' is declared but never defined in the workspace (link error unless a library provides it) — called by `;
    return { problem: (caller) => ({ file: decl.file, line: decl.line, severity: 'error', source: 'incomplete', message: message + caller, target: e.id }) };
  }

  // -------------------------------------------------------------------------
  // entities
  // -------------------------------------------------------------------------

  private nsEntity(parts: string[], f: FileFacts): Entity | undefined {
    if (!parts.length) return undefined;
    const q = parts.join('::');
    // each file has an anonymous namespace of its own
    const nsId = namespaceId('cc', parts.includes(ANONYMOUS) ? inFile(q, f.path) : q);
    const ex = this.d.entities.get(nsId);
    if (ex) return ex;
    const parent = this.nsEntity(parts.slice(0, -1), f);
    this.namespaces.add(q);
    return this.d.add({
      id: nsId,
      kind: 'namespace',
      sub: 'namespace',
      name: parts[parts.length - 1],
      qname: q,
      lang: f.lang,
      parent: parent?.id,
    });
  }

  private nsPrefixParts(r: RawEntity): string[] {
    const out: string[] = [];
    for (let i = 0; i < r.scope.length; i++) {
      if (r.scopeKinds[i] !== 'namespace') break;
      out.push(r.scope[i]);
    }
    return out;
  }

  private classes(): void {
    const groups = new Map<string, { f: FileFacts; r: RawEntity }[]>();
    for (const f of this.files) {
      for (const r of f.entities) {
        if (r.kind !== 'class') continue;
        const q = [...r.scope, ...(r.qualifier ?? []), r.name].join('::');
        const local = r.scope.includes(ANONYMOUS);
        push(groups, local ? inFile(q, f.path) : q, { f, r });
      }
    }
    for (const [gk, recs] of groups) {
      const number = numberIn();
      recs.forEach(({ f, r }) => {
        const q = [...r.scope, ...(r.qualifier ?? []), r.name].join('::');
        const parentRaw = r.parentKey ? this.d.entityOf(f, r.parentKey) : undefined;
        const parent = parentRaw ?? this.nsEntity(this.nsPrefixParts(r), f);
        const e: Entity = {
          id: id(recs.length === 1 ? gk : inFile(q, f.path, number(f.path))),
          kind: 'class',
          sub: r.sub,
          name: r.name,
          qname: q,
          lang: f.lang,
          parent: parent?.id,
          def: this.d.loc(f, r),
          flags: r.flags,
        };
        this.d.addClass(e, r, f);
        const only = q.includes(ANONYMOUS) ? this.onlyIn(e) : undefined;
        join(this.classByQname, q, e, only);
        join(this.classesByName, r.name, e, only);
      });
    }
  }

  private functions(): void {
    const groups = new Map<string, FnRec[]>();
    for (const f of this.files) {
      for (const r of f.entities) {
        if (r.kind !== 'function') continue;
        const rec = this.fnRec(f, r);
        const isMember = rec.parent?.kind === 'class';
        const local = !isMember && (!!r.flags?.includes('static') || r.scope.includes(ANONYMOUS));
        push(groups, local ? inFile(rec.qname, f.path) : rec.qname, rec);
      }
    }
    for (const [gk, recs] of groups) this.fnGroup(gk, recs);
  }

  private fnRec(f: FileFacts, r: RawEntity): FnRec {
    let parent: Entity | undefined;
    let scope = r.scope;
    if (r.parentKey) {
      parent = this.d.entityOf(f, r.parentKey);
      if (parent) scope = parent.qname.split('::');
    } else if (r.qualifier?.length) {
      const res = this.resolveQualifier(r.scope, r.qualifier, f);
      parent = res.parent;
      scope = res.scope;
    } else {
      parent = this.nsEntity(this.nsPrefixParts(r), f);
    }
    let sub = r.sub ?? 'function';
    if (parent?.kind === 'class') {
      if (r.name === parent.name) sub = 'ctor';
      else if (r.name.startsWith('~')) sub = 'dtor';
      else sub = 'method';
    } else if (sub === 'method' || sub === 'ctor' || sub === 'dtor') sub = 'function';
    return { facts: f, raw: r, qname: [...scope, r.name].join('::'), parent, sub };
  }

  /** `void Router::start()` inside `namespace net {}` -> class net::Router. */
  private resolveQualifier(scope: string[], qualifier: string[], f: FileFacts): { parent?: Entity; scope: string[] } {
    const tryQ = (parts: string[]): { parent?: Entity; scope: string[] } | undefined => {
      const q = parts.join('::');
      const cls = this.classByQname.get(q)?.seenFrom(f.path);
      if (cls) {
        const c = this.d.nearest(cls, f);
        return { parent: c, scope: c.qname.split('::') };
      }
      if (this.namespaces.has(q)) return { parent: this.nsEntity(parts, f), scope: parts };
      return undefined;
    };
    for (let k = scope.length; k >= 0; k--) {
      const r = tryQ([...scope.slice(0, k), ...qualifier]);
      if (r) return r;
    }
    for (const u of this.usingOf(f)) {
      const r = tryQ([...u.split('::'), ...qualifier]);
      if (r) return r;
    }
    const named = this.classesByName.get(qualifier[qualifier.length - 1])?.seenFrom(f.path)?.under(qualifier.join('::'));
    if (named?.all.length) {
      const c = this.d.nearest(named, f);
      return { parent: c, scope: c.qname.split('::') };
    }
    const parts = [...scope, ...qualifier];
    return { parent: this.nsEntity(parts.slice(0, scope.length), f), scope: parts };
  }

  private fnGroup(gk: string, recs: FnRec[]): void {
    for (const c of this.clusters(gk, recs)) {
      const primary = c.def ?? c.decls[0];
      const flags = new Set<string>();
      for (const r of [primary, ...c.decls]) for (const fl of r.raw.flags ?? []) flags.add(fl);
      if (!c.def) flags.add('decl');
      const withNames = [c.def, ...c.decls].find((r) => r?.raw.params?.some((p) => p.name));
      const e = this.d.add({
        id: c.id,
        kind: 'function',
        sub: primary.sub,
        name: primary.raw.name,
        qname: primary.qname,
        lang: primary.facts.lang,
        parent: (c.def?.parent ?? c.decls.find((d) => d.parent)?.parent)?.id,
        def: c.def ? this.d.loc(c.def.facts, c.def.raw) : undefined,
        decl: c.decls[0] ? this.d.loc(c.decls[0].facts, c.decls[0].raw) : undefined,
        params: (withNames ?? primary).raw.params,
        returns: c.def?.raw.returns ?? c.decls[0]?.raw.returns,
        rets: c.def?.raw.rets,
        flags: flags.size ? [...flags] : undefined,
      });
      for (const r of [c.def, ...c.decls]) if (r) this.d.bind(r.facts, r.raw.key, e);
      const method = this.d.parentOf(e)?.kind === 'class';
      const only = e.qname.includes(ANONYMOUS) || (!method && flags.has('static')) ? this.onlyIn(e) : undefined;
      join(this.fnByQname, e.qname, e, only);
      join(this.fnsByName, e.name, e, only);
      join(method ? this.methodsByName : this.freeByName, e.name, e, only);
    }
  }

  /**
   * The one file that sees something local to the files it is compiled in (`static`, in an anonymous namespace): its
   * source. In a header, or a source that another file includes, others may see it: undefined.
   */
  private onlyIn(e: Entity): string | undefined {
    const file = (e.def ?? e.decl)?.file;
    if (!file || roleOf(file) !== 'source') return undefined;
    this.includes ??= new Set(this.files.flatMap((f) => [...(this.d.dependsOn.get(f.path) ?? [])]));
    if (this.includes.has(file)) return undefined;
    this.own.add(e);
    return file;
  }

  /** The functions behind the definitions and declarations of one name: each definition with the declarations of it. */
  private clusters(gk: string, recs: FnRec[]): Cluster[] {
    const defs = recs.filter((r) => r.raw.isDefinition);
    const decls = recs.filter((r) => !r.raw.isDefinition);
    // one definition, or a declaration alone, as nearly every name has: nothing to tell apart
    if (defs.length === 1) return [{ id: id(gk), def: defs[0], decls }];
    if (!defs.length && decls.length === 1) return [{ id: id(gk), decls }];
    const bySig = new Map<string, FnRec[]>();
    for (const d of defs) push(bySig, sigOf(d.raw), d);
    const overloaded = bySig.size > 1;
    const clusters: Cluster[] = [];
    // the definitions by what tells which ones a declaration may be of, and the declarations of none
    const defined = new Map<string, (from: string) => Cluster>();
    const byArity = new Map<number, string[]>();
    const declared = new Map<string, Cluster>();
    for (const [s, ds] of bySig) {
      const base = id(overloaded ? `${gk}(${s})` : gk);
      const number = numberIn();
      const same = ds.map((def) => ({ id: ds.length === 1 ? base : inFile(base, def.facts.path, number(def.facts.path)), def, decls: [] }));
      clusters.push(...same);
      if (decls.length) defined.set(s, this.nearestTo(same));
      push(byArity, ds[0].raw.params?.length ?? 0, s);
    }
    for (const dc of decls) {
      const s = sigOf(dc.raw);
      const sameArity = byArity.get(dc.raw.params?.length ?? 0);
      const nearest = defined.get(s) ?? (sameArity?.length === 1 ? defined.get(sameArity[0]) : undefined);
      let target = nearest?.(dc.facts.path) ?? declared.get(s);
      if (!target) {
        target = { id: id(clusters.length ? `${gk}(${s})` : gk), decls: [] };
        clusters.push(target);
        declared.set(s, target);
      }
      target.decls.push(dc);
    }
    return clusters;
  }

  /**
   * Of the definitions of one function (each program of a workspace has its own `run`), the one that a declaration in a
   * file is of: in that file, else in one that includes it, else in the one whose path begins most like it.
   */
  private nearestTo(defs: (Cluster & { def: FnRec })[]): (from: string) => Cluster {
    if (defs.length === 1) return () => defs[0];
    const pathOf = (c: { def: FnRec }) => c.def.facts.path;
    const near = new Map<string, Cluster[]>();
    const all = new Nearest(defs, pathOf);
    for (const c of defs) for (const header of this.d.dependsOn.get(pathOf(c)) ?? []) push(near, header, c);
    for (const c of defs) near.set(pathOf(c), [c]);
    return (from) => {
      const some = near.get(from) as typeof defs | undefined;
      return some ? new Nearest(some, pathOf).to(from) : all.to(from);
    };
  }

  /**
   * Typedef and `using` names become aliases of the class they name, so a type written with them is found:
   * `typedef struct buffer buffer_t;` in a header, `struct buffer {…}` in a source. When several classes have that
   * name, the one in the same file wins, then one in a file it includes, then one in a file that includes it.
   */
  private typedefs(): void {
    const includes = this.d.dependsOn;
    const includedBy = new Map<string, Set<string>>();
    for (const { path } of this.files) {
      for (const inc of includes.get(path) ?? []) (includedBy.get(inc) ?? includedBy.set(inc, new Set()).get(inc)!).add(path);
    }
    const closure = (file: string): Set<string> => {
      const seen = new Set<string>();
      const todo = [file];
      while (todo.length) {
        for (const n of includes.get(todo.pop()!) ?? []) {
          if (seen.has(n)) continue;
          seen.add(n);
          todo.push(n);
        }
      }
      return seen;
    };
    for (const f of this.files) {
      let below: Set<string> | undefined;
      const near: (() => ReadonlySet<string>)[] = [() => new Set([f.path]), () => (below ??= closure(f.path)), () => includedBy.get(f.path) ?? new Set()];
      for (const td of f.typedefs ?? []) {
        const named = this.classesByName.get(td.target.split('::').pop()!)?.seenFrom(f.path)?.under(td.target);
        if (!named?.all.length) continue;
        let pick: readonly Entity[] = named.all.length === 1 ? named.all : [];
        for (let i = 0; i < near.length && !pick.length; i++) pick = named.within(near[i]());
        for (const c of pick) if (c.name !== td.name && !c.aliases?.includes(td.name)) (c.aliases ??= []).push(td.name);
      }
    }
  }

  // -------------------------------------------------------------------------
  // what a file sees
  // -------------------------------------------------------------------------

  private resolveInclude(from: string, inc: string, system: boolean): string | undefined {
    if (!system) {
      const rel = joinNorm(dirOf(from), inc);
      if (this.d.filePaths.has(rel)) return rel;
    }
    for (const d of this.d.opts.includePaths ?? []) {
      const p = joinNorm(d, inc);
      if (this.d.filePaths.has(p)) return p;
    }
    if (!this.filesByBase) {
      this.filesByBase = new Map();
      for (const p of this.d.filePaths) push(this.filesByBase, p.slice(p.lastIndexOf('/') + 1), p);
    }
    const named = this.filesByBase.get(inc.slice(inc.lastIndexOf('/') + 1));
    if (!named) return undefined;
    if (!this.included.has(inc)) {
      const ending = `/${inc}`;
      const files = named.filter((p) => p === inc || p.endsWith(ending));
      this.included.set(inc, files.length ? new Nearest(files, (p) => p) : undefined);
    }
    return this.included.get(inc)?.to(from);
  }

  /**
   * The `using namespace` directives a C/C++ file sees: its own, then those of the headers it includes, directly or
   * not (a `using namespace std;` in a header holds in every file that includes it).
   */
  private usingOf(f: FileFacts): string[] {
    let out = this.usingCache.get(f.path);
    if (out) return out;
    out = [...f.usingNamespaces];
    // no header has one (any C workspace): nothing to gather from the files it includes
    this.anyUsing ??= this.files.some((x) => x.usingNamespaces.length > 0);
    if (this.anyUsing) {
      // breadth first, each file once
      const seen = new Set([f.path]);
      const todo: string[] = [];
      const visit = (list: Iterable<string> | undefined) => {
        for (const p of list ?? []) {
          if (seen.has(p)) continue;
          seen.add(p);
          todo.push(p);
        }
      };
      visit(this.d.dependsOn.get(f.path));
      for (let i = 0; i < todo.length; i++) {
        const p = todo[i];
        for (const u of this.d.factsByPath.get(p)?.usingNamespaces ?? []) if (!out.includes(u)) out.push(u);
        visit(this.d.dependsOn.get(p));
      }
    }
    this.usingCache.set(f.path, out);
    return out;
  }

  // -------------------------------------------------------------------------
  // names
  // -------------------------------------------------------------------------

  /**
   * What may stand before a name written in a function or class: the namespace it is in and those around that one, the
   * innermost first (`net::http::`, `net::`), then nothing.
   */
  private scopesOf(e: Entity): readonly string[] {
    let p = this.d.parentOf(e);
    while (p && p.kind !== 'namespace') p = this.d.parentOf(p);
    const ns = p?.qname ?? '';
    let scopes = this.scopes.get(ns);
    if (!scopes) {
      const parts = ns ? ns.split('::') : [];
      scopes = [...parts.map((_, i) => parts.slice(0, parts.length - i).join('::') + '::'), ''];
      this.scopes.set(ns, scopes);
    }
    return scopes;
  }

  /** The function a call reaches by its written name in the namespaces around it, or by a `using namespace` of the file. */
  private visible(name: string, c: RawCall, scopes: readonly string[], f: FileFacts): Target | undefined {
    // a library's, as most calls are
    if (!this.fnsByName.has(c.name)) return undefined;
    for (const scope of scopes) {
      // members of an anonymous namespace are visible in the enclosing one (same TU only)
      const fs = this.fnByQname.get(scope + name)?.seenFrom(f.path) ?? this.fnByQname.get(`${scope}${ANONYMOUS}::${name}`)?.seenFrom(f.path);
      if (fs) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
    }
    for (const u of this.usingOf(f)) {
      const fs = this.fnByQname.get(`${u}::${name}`)?.seenFrom(f.path);
      if (fs) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
    }
    return undefined;
  }

  /** The classes of that name in a scope, or in its anonymous namespace. */
  private classIn(scope: string, name: string, f: FileFacts): Namesakes | undefined {
    return this.classByQname.get(scope + name)?.seenFrom(f.path) ?? this.classByQname.get(`${scope}${ANONYMOUS}::${name}`)?.seenFrom(f.path);
  }

  /**
   * The class of a name (`Router`, `net::Router`) written in one of the `scopes` of file `f`, inside class `cls`;
   * `::Router`: the global scope's, wherever it is written.
   */
  private findClass(name: string, scopes: readonly string[], f: FileFacts, cls?: Entity): Target | undefined {
    const global = name.startsWith('::');
    if (global) [name, scopes, cls] = [name.slice(2), GLOBAL, undefined];
    const at = name.lastIndexOf('::');
    const last = at < 0 ? name : name.slice(at + 2);
    if (!last || name.startsWith('std::') || name === 'std') return undefined;
    // a library's
    const named = this.classesByName.get(last)?.seenFrom(f.path);
    if (!named) return undefined;
    if (cls && at < 0) {
      const nested = this.classByQname.get(cls.qname + '::' + name)?.seenFrom(f.path);
      if (nested) return { to: this.d.nearest(nested, f), conf: 'exact' };
      if (cls.name === name) return { to: cls, conf: 'exact' };
    }
    for (const scope of scopes) {
      const cs = this.classIn(scope, name, f);
      if (cs) return { to: this.d.nearest(cs, f), conf: 'exact' };
    }
    for (const u of this.usingOf(f)) {
      const cs = this.classByQname.get(u + '::' + name)?.seenFrom(f.path);
      if (cs) return { to: this.d.nearest(cs, f), conf: 'exact' };
    }
    return global ? undefined : this.oneOf(named.under(name), f);
  }

  /** What a name alone tells: the only one there is, or a guess at the nearest. */
  private oneOf(named: Namesakes | undefined, f: FileFacts): Target | undefined {
    if (!named?.all.length) return undefined;
    return { to: this.d.nearest(named, f), conf: named.all.length === 1 ? 'likely' : 'guess' };
  }

  /** A function (or a class, for `Widget(…)`) under one of the names `using` declarations give the call. */
  private byUsingNames(c: RawCall, f: FileFacts): Target | undefined {
    for (const u of c.usingNames ?? []) {
      const fs = this.fnByQname.get(u)?.seenFrom(f.path);
      if (fs) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
      const cs = this.classByQname.get(u)?.seenFrom(f.path);
      if (cs) return { to: this.d.nearest(cs, f), conf: 'likely' };
    }
    return undefined;
  }

  /** Every type name the C/C++ files declare (classes, enums, typedef and `using` aliases of any type), and every
   *  value they declare outside functions (variables, enumerators, macros). */
  private declaredNames(): { types: Set<string>; values: Set<string> } {
    if (!this.declared) {
      this.declared = { types: new Set(), values: new Set() };
      for (const f of this.files) {
        for (const n of [...(f.typeNames ?? []), ...(f.typedefs ?? []).map((t) => t.name)]) this.declared.types.add(n);
        for (const n of f.valueNames ?? []) this.declared.values.add(n);
      }
    }
    return this.declared;
  }
}
