/**
 * Linking C and C++: scopes made of namespaces and classes that several files share, includes, `using` directives,
 * overloads, declarations apart from their definitions.
 */
import { ofFamily } from '../../../shared/langs';
import { COMMON_METHOD_NAMES } from '../extract/common';
import { inFile, nameId, namespaceId } from '../ids';
import type { Confidence, Diagnostic, Entity, FileFacts, RawCall, RawEntity } from '../model';
import { closest, dirOf, push, type Draft } from './draft';
import type { FamilyRules, Target } from './rules';

interface FnRec {
  facts: FileFacts;
  raw: RawEntity;
  qname: string;
  parent?: Entity;
  sub: string;
}

const id = (name: string): string => nameId('cc', name);

function joinNorm(a: string, b: string): string {
  const out: string[] = [];
  for (const part of (a ? a + '/' + b : b).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function sigOf(r: RawEntity): string {
  return (r.params ?? [])
    .map((p) => (p.type ?? '').replace(/\b(const|volatile)\b/g, '').replace(/\s+/g, ''))
    .join(',');
}

export class CcRules implements FamilyRules {
  private files: readonly FileFacts[];
  private classByQname = new Map<string, Entity[]>();
  private classesByName = new Map<string, Entity[]>();
  private fnByQname = new Map<string, Entity[]>();
  private fnsByName = new Map<string, Entity[]>();
  private methodsByName = new Map<string, Entity[]>();
  private namespaces = new Set<string>();
  private usingCache = new Map<string, string[]>();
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
    const byBase = new Map<string, string[]>();
    for (const p of this.d.filePaths) push(byBase, p.slice(p.lastIndexOf('/') + 1), p);
    const incDirs = this.d.opts.includePaths ?? [];
    for (const f of this.files) {
      for (const inc of f.includes) {
        const target = this.resolveInclude(f.path, inc.path, inc.system, incDirs, byBase);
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
    return this.findClass(written.split('::'), this.nsParts(cls), f);
  }

  call(caller: Entity, c: RawCall, f: FileFacts): Target | undefined {
    const cls = this.d.enclosingClass(caller);
    const ns = this.nsParts(caller);
    switch (c.form) {
      case 'new':
        for (const u of c.usingNames ?? []) {
          const cs = this.classByQname.get(u);
          if (cs?.length) return { to: this.d.nearest(cs, f), conf: 'exact' };
        }
        return this.findClass(c.qualifier ? [...c.qualifier, c.name] : [c.name], ns, f, cls);
      case 'plain': {
        if (cls) {
          const m = this.d.findMethod(cls, c.name);
          if (m) return { to: this.d.pickOverload(m, c.args, f), conf: 'exact' };
        }
        const named = this.byUsingNames(c, f);
        if (named) return named;
        for (let k = ns.length; k >= 0; k--) {
          const fs = this.fnByQname.get([...ns.slice(0, k), c.name].join('::'));
          if (fs?.length) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
          // members of an anonymous namespace are visible in the enclosing one (same TU only)
          const anon = this.fnByQname.get([...ns.slice(0, k), '(anonymous)', c.name].join('::'))?.filter((e) => e.def?.file === f.path);
          if (anon?.length) return { to: this.d.pickOverload(anon, c.args, f), conf: 'exact' };
        }
        for (const u of this.usingOf(f)) {
          const fs = this.fnByQname.get(u + '::' + c.name);
          if (fs?.length) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
        }
        const asClass = this.classByQname.get([...ns, c.name].join('::')) ?? this.classByQname.get(c.name);
        if (asClass?.length) return { to: this.d.nearest(asClass, f), conf: 'likely' };
        const cands = (this.fnsByName.get(c.name) ?? []).filter((e) => this.d.parentOf(e)?.kind !== 'class');
        if (cands.length === 1) return { to: cands[0], conf: 'likely' };
        if (cands.length > 1) return { to: this.d.nearest(cands, f), conf: 'guess' };
        return undefined;
      }
      case 'qualified': {
        const q = c.qualifier ?? [];
        if (q[0] === 'std' || q[0] === 'boost') return undefined;
        const named = this.byUsingNames(c, f);
        if (named) return named;
        for (let k = ns.length; k >= 0; k--) {
          const fs = this.fnByQname.get([...ns.slice(0, k), ...q, c.name].join('::'));
          if (fs?.length) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
        }
        for (const u of this.usingOf(f)) {
          const fs = this.fnByQname.get([u, ...q, c.name].join('::'));
          if (fs?.length) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
        }
        const owner = this.findClass(q, ns, f, cls);
        if (owner) {
          const m = this.d.findMethod(owner.to, c.name);
          if (m) return { to: this.d.pickOverload(m, c.args, f), conf: owner.conf };
        }
        const suffix = '::' + [...q, c.name].join('::');
        const cands = (this.fnsByName.get(c.name) ?? []).filter((e) => e.qname.endsWith(suffix));
        if (cands.length === 1) return { to: cands[0], conf: 'likely' };
        if (cands.length > 1) return { to: this.d.nearest(cands, f), conf: 'guess' };
        return undefined;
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
            const r = this.findClass(t.split('::'), ns, f, cls);
            recv = r?.to;
            conf = r?.conf === 'exact' ? 'likely' : 'guess';
          }
        }
        if (recv) {
          const m = this.d.findMethod(recv, c.name);
          if (m) return { to: this.d.pickOverload(m, c.args, f), conf };
          return undefined;
        }
        if (typed || COMMON_METHOD_NAMES.has(c.name)) return undefined; // known non-workspace type
        const ms = this.methodsByName.get(c.name) ?? [];
        if (ms.length === 1) return { to: ms[0], conf: 'guess' };
        return undefined;
      }
      case 'super': // Python's super().f(); C++ names the base (Base::f()), a qualified call
        return undefined;
    }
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
    const unknown: string[] = [];
    for (const name of c.maybeTypes) {
      const parts = name.split('::');
      const told = this.d.opts.answers?.kindAt(f.path, name);
      if (told === 'value') return true;
      if (told === 'type') continue;
      const last = parts[parts.length - 1];
      if (parts.length === 1 && this.d.fieldType(cls, last) !== undefined) return true;
      if (this.fnsByName.get(last)?.some((e) => parts.length === 1 || e.qname.endsWith('::' + name))) return true;
      if (this.declaredNames().values.has(last)) return true;
      if (this.findClass(parts, this.nsParts(caller), f, cls) || this.declaredNames().types.has(last)) continue;
      unknown.push(name);
    }
    for (const name of unknown) this.d.ask({ ask: 'kind', lang: f.lang, file: f.path, line: c.line, name });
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
        if (this.fnsByName.get(bare)?.length || this.classesByName.get(bare)?.length) return undefined;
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

  isEntry(e: Entity): boolean {
    return e.kind === 'function' && !!e.def && !this.d.parentOf(e) && /^(main|wmain|WinMain|wWinMain)$/.test(e.name);
  }

  /** A function the workspace declares and defines nowhere: the program does not link. */
  unfinished(e: Entity, caller: string): { problem: Diagnostic } | undefined {
    if (!e.decl || !e.flags?.includes('decl') || e.flags.includes('abstract')) return undefined;
    const message = `'${e.qname}' is declared but never defined in the workspace (link error unless a library provides it) — called by ${caller}`;
    return { problem: { file: e.decl.file, line: e.decl.line, severity: 'error', source: 'incomplete', message, target: e.id } };
  }

  // -------------------------------------------------------------------------
  // entities
  // -------------------------------------------------------------------------

  private nsEntity(parts: string[], f: FileFacts): Entity | undefined {
    if (!parts.length) return undefined;
    const q = parts.join('::');
    // each file has an anonymous namespace of its own
    const nsId = namespaceId('cc', parts.includes('(anonymous)') ? inFile(q, f.path) : q);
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
        const local = r.scope.includes('(anonymous)');
        push(groups, local ? inFile(q, f.path) : q, { f, r });
      }
    }
    for (const [gk, recs] of groups) {
      recs.forEach(({ f, r }, i) => {
        const q = [...r.scope, ...(r.qualifier ?? []), r.name].join('::');
        const parentRaw = r.parentKey ? this.d.entityOf(f, r.parentKey) : undefined;
        const parent = parentRaw ?? this.nsEntity(this.nsPrefixParts(r), f);
        const e: Entity = {
          id: id(recs.length === 1 ? gk : inFile(q, f.path, i)),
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
        push(this.classByQname, q, e);
        push(this.classesByName, r.name, e);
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
        const local = !isMember && (!!r.flags?.includes('static') || r.scope.includes('(anonymous)'));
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
      const cls = this.classByQname.get(q);
      if (cls?.length) {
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
    const suffix = '::' + qualifier.join('::');
    const cands = (this.classesByName.get(qualifier[qualifier.length - 1]) ?? []).filter((c) => c.qname.endsWith(suffix));
    if (cands.length) {
      const c = this.d.nearest(cands, f);
      return { parent: c, scope: c.qname.split('::') };
    }
    const parts = [...scope, ...qualifier];
    return { parent: this.nsEntity(parts.slice(0, scope.length), f), scope: parts };
  }

  private fnGroup(gk: string, recs: FnRec[]): void {
    const defs = recs.filter((r) => r.raw.isDefinition);
    const decls = recs.filter((r) => !r.raw.isDefinition);
    const bySig = new Map<string, FnRec[]>();
    for (const d of defs) push(bySig, sigOf(d.raw), d);
    const overloaded = bySig.size > 1;
    type Cluster = { id: string; def?: FnRec; decls: FnRec[] };
    const clusters: Cluster[] = [];
    for (const [s, ds] of bySig) {
      const base = id(overloaded ? `${gk}(${s})` : gk);
      if (ds.length === 1) clusters.push({ id: base, def: ds[0], decls: [] });
      else ds.forEach((d, i) => clusters.push({ id: inFile(base, d.facts.path, i), def: d, decls: [] }));
    }
    for (const dc of decls) {
      const s = sigOf(dc.raw);
      const arity = dc.raw.params?.length ?? 0;
      let target = clusters.find((c) => c.def && sigOf(c.def.raw) === s);
      if (!target) {
        const sameArity = clusters.filter((c) => c.def && (c.def.raw.params?.length ?? 0) === arity);
        if (sameArity.length === 1) target = sameArity[0];
      }
      if (!target && !overloaded && clusters.length === 1 && clusters[0].def) target = clusters[0];
      if (!target) {
        target = clusters.find((c) => !c.def && sigOf(c.decls[0].raw) === s);
        if (!target) {
          target = { id: id(clusters.length ? `${gk}(${s})` : gk), decls: [] };
          clusters.push(target);
        }
      }
      target.decls.push(dc);
    }
    for (const c of clusters) {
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
      push(this.fnByQname, e.qname, e);
      push(this.fnsByName, e.name, e);
      if (this.d.parentOf(e)?.kind === 'class') push(this.methodsByName, e.name, e);
    }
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
      for (const td of f.typedefs ?? []) {
        const parts = td.target.split('::');
        const suffix = '::' + td.target;
        const cands = (this.classesByName.get(parts[parts.length - 1]) ?? []).filter((c) => parts.length === 1 || ('::' + c.qname).endsWith(suffix));
        if (!cands.length) continue;
        const inc = closure(f.path);
        const tiers: ((file: string) => boolean)[] = [(x) => x === f.path, (x) => inc.has(x), (x) => !!includedBy.get(f.path)?.has(x)];
        let pick = cands.length === 1 ? cands : [];
        for (const tier of tiers) {
          const hit = cands.filter((c) => tier(c.def?.file ?? ''));
          if (hit.length) {
            pick = hit;
            break;
          }
        }
        for (const c of pick) if (c.name !== td.name && !c.aliases?.includes(td.name)) (c.aliases ??= []).push(td.name);
      }
    }
  }

  // -------------------------------------------------------------------------
  // what a file sees
  // -------------------------------------------------------------------------

  private resolveInclude(from: string, inc: string, system: boolean, incDirs: string[], byBase: Map<string, string[]>): string | undefined {
    if (!system) {
      const rel = joinNorm(dirOf(from), inc);
      if (this.d.filePaths.has(rel)) return rel;
    }
    for (const d of incDirs) {
      const p = joinNorm(d, inc);
      if (this.d.filePaths.has(p)) return p;
    }
    const base = inc.slice(inc.lastIndexOf('/') + 1);
    const cands = (byBase.get(base) ?? []).filter((p) => p === inc || p.endsWith('/' + inc));
    if (!cands.length) return undefined;
    return closest(cands, from, (p) => p);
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

  /** The names of the namespaces a function or class is in. */
  private nsParts(e: Entity): string[] {
    for (let p = this.d.parentOf(e); p; p = this.d.parentOf(p)) if (p.kind === 'namespace') return p.qname.split('::');
    return [];
  }

  private findClass(parts: string[], nsParts: string[], f: FileFacts, cls?: Entity): Target | undefined {
    if (!parts.length || parts[0] === 'std') return undefined;
    const name = parts.join('::');
    if (cls && parts.length === 1) {
      const nested = this.classByQname.get(cls.qname + '::' + name);
      if (nested?.length) return { to: this.d.nearest(nested, f), conf: 'exact' };
      if (cls.name === name) return { to: cls, conf: 'exact' };
    }
    for (let k = nsParts.length; k >= 0; k--) {
      const cs = this.classByQname.get([...nsParts.slice(0, k), ...parts].join('::'));
      if (cs?.length) return { to: this.d.nearest(cs, f), conf: 'exact' };
    }
    for (const u of this.usingOf(f)) {
      const cs = this.classByQname.get(u + '::' + name);
      if (cs?.length) return { to: this.d.nearest(cs, f), conf: 'exact' };
    }
    const suffix = '::' + name;
    const cs = (this.classesByName.get(parts[parts.length - 1]) ?? []).filter((c) => c.qname === name || c.qname.endsWith(suffix));
    if (cs.length === 1) return { to: cs[0], conf: 'likely' };
    if (cs.length > 1) return { to: this.d.nearest(cs, f), conf: 'guess' };
    return undefined;
  }

  /** A function (or a class, for `Widget(…)`) under one of the names `using` declarations give the call. */
  private byUsingNames(c: RawCall, f: FileFacts): Target | undefined {
    for (const u of c.usingNames ?? []) {
      const fs = this.fnByQname.get(u);
      if (fs?.length) return { to: this.d.pickOverload(fs, c.args, f), conf: 'exact' };
      const cs = this.classByQname.get(u);
      if (cs?.length) return { to: this.d.nearest(cs, f), conf: 'likely' };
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
