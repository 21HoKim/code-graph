/**
 * Linking Python: every file is a module, packages are folders with an `__init__.py`, and names come from what a module
 * defines and imports. An import finds a module by the path of its file, as Python does: a folder on the way needs no
 * `__init__.py` (PEP 420).
 */
import { ofFamily, type LangOf } from '../../../shared/langs';
import { push, table } from '../../../shared/table';
import { COMMON_METHOD_NAMES } from '../extract/common';
import { memberId, moduleId, packageId } from '../ids';
import type { Diagnostic, Entity, FileFacts, RawCall } from '../model';
import type { Draft } from './draft';
import { dirOf, joinNorm, Nearest, stemOf } from './paths';
import type { FamilyRules, Target } from './rules';

/** The language of a package, which is a folder and no file. */
const LANG: LangOf<'py'> = 'python';

const BUILTINS = new Set(
  (
    'print len range open isinstance issubclass super str int float list dict set tuple sorted enumerate zip map filter ' +
    'min max sum any all getattr setattr hasattr delattr type iter next repr abs round format id hash vars dir callable ' +
    'bytes bytearray memoryview object property staticmethod classmethod input ord chr divmod pow reversed slice ' +
    'frozenset complex bool exec eval compile globals locals breakpoint help NotImplementedError ValueError TypeError ' +
    'KeyError IndexError RuntimeError Exception OSError IOError StopIteration AttributeError AssertionError TimeoutError'
  ).split(' '),
);

/** Names that exist without being bound in the module (for the undefined-name check). */
const BUILTIN_NAMES = new Set(
  (
    'abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex copyright ' +
    'credits delattr dict dir divmod enumerate eval exec exit filter float format frozenset getattr globals hasattr hash help ' +
    'hex id input int isinstance issubclass iter len license list locals map max memoryview min next object oct open ord pow ' +
    'print property quit range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip ' +
    '__import__ __build_class__ NotImplemented Ellipsis _ ' +
    'BaseException BaseExceptionGroup Exception ExceptionGroup ArithmeticError AssertionError AttributeError BlockingIOError ' +
    'BrokenPipeError BufferError BytesWarning ChildProcessError ConnectionAbortedError ConnectionError ConnectionRefusedError ' +
    'ConnectionResetError DeprecationWarning EOFError EncodingWarning EnvironmentError FileExistsError FileNotFoundError ' +
    'FloatingPointError FutureWarning GeneratorExit IOError ImportError ImportWarning IndentationError IndexError ' +
    'InterruptedError IsADirectoryError KeyError KeyboardInterrupt LookupError MemoryError ModuleNotFoundError NameError ' +
    'NotADirectoryError NotImplementedError OSError OverflowError PendingDeprecationWarning PermissionError ProcessLookupError ' +
    'PythonFinalizationError RecursionError ReferenceError ResourceWarning RuntimeError RuntimeWarning StopAsyncIteration ' +
    'StopIteration SyntaxError SyntaxWarning SystemError SystemExit TabError TimeoutError TypeError UnboundLocalError ' +
    'UnicodeDecodeError UnicodeEncodeError UnicodeError UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning ' +
    'ZeroDivisionError WindowsError reveal_type reveal_locals'
  ).split(' '),
);

interface Binding {
  /** Module entity id; undefined = external (unresolved) module. */
  module?: string;
  member?: string;
}

export class PythonRules implements FamilyRules {
  private files: readonly FileFacts[];
  private moduleOfFile = new Map<string, Entity>();
  /** Folders with an `__init__.py`. */
  private packages = new Set<string>();
  /** Modules by where they are: `app/net` for `app/net.py` and for `app/net/__init__.py`, the package first. */
  private moduleAt = new Map<string, Entity>();
  /** Where modules are, by each ending of that (`app/net`, `net`), built when first needed. */
  private places?: Map<string, string[]>;
  /** The modules that an imported name can mean; undefined: none. */
  private named = new Map<string, Nearest<Entity> | undefined>();
  private imports = new Map<string, Map<string, Binding>>();
  private wildcards = new Map<string, string[]>();
  /** Functions outside classes and classes, and methods, that nothing else has the name of: what a name alone tells. */
  private onlyOnes = new Singles();
  private onlyMethods = new Singles();

  constructor(private d: Draft) {
    this.files = ofFamily(d.facts, 'py');
  }

  declare(): void {
    this.dependencies();
    this.nameTables();
  }

  dependencies(): void {
    // an imported name is one of the module or a module of its own: that takes what the files declare
    this.entities();
    this.importTables();
  }

  base(_cls: Entity, written: string, f: FileFacts): Target | undefined {
    const to = this.resolveDotted(written.split('.'), f.path).ent;
    return to?.kind === 'class' ? { to, conf: 'exact' } : undefined;
  }

  call(caller: Entity, c: RawCall, f: FileFacts): Target | undefined {
    const cls = this.d.enclosingClass(caller);
    switch (c.form) {
      case 'plain': {
        for (let s: Entity | undefined = caller; s; s = this.d.parentOf(s)) {
          if (s.kind === 'class') continue; // class scope is not visible from methods
          const hit = this.d.members.get(s.id)?.get(c.name);
          if (hit?.length) {
            const t = hit[hit.length - 1];
            if (t.kind !== 'namespace') return { to: t, conf: 'exact' };
          }
          if (s.sub === 'module') break;
        }
        const r = this.resolveName(c.name, f.path);
        if (r.ent && r.ent.kind !== 'namespace') return { to: r.ent, conf: 'exact' };
        if (r.external || BUILTINS.has(c.name)) return undefined;
        const only = this.onlyOnes.get(c.name);
        return only && { to: only, conf: 'guess' };
      }
      case 'super': {
        if (!cls) return undefined;
        for (const b of this.d.basesOf.get(cls.id) ?? []) {
          const base = this.d.entities.get(b);
          const m = base && this.method(base, c.name);
          if (m) return { to: m, conf: 'exact' };
        }
        return undefined;
      }
      case 'member': {
        const q = c.qualifier ?? ['?'];
        if ((q[0] === 'self' || q[0] === 'cls') && cls) {
          if (q.length === 1) {
            const m = this.method(cls, c.name);
            return m ? { to: m, conf: 'exact' } : undefined;
          }
          if (q.length === 2) {
            const t = this.d.fieldType(cls, q[1]);
            if (!t) return undefined;
            const tc = this.resolveDotted(t.split('.'), f.path).ent;
            const m = tc?.kind === 'class' ? this.method(tc, c.name) : undefined;
            return m ? { to: m, conf: 'likely' } : undefined;
          }
          return undefined;
        }
        if (q.length === 1 && c.receiverType) {
          const tc = this.resolveDotted(c.receiverType.split('.'), f.path).ent;
          if (tc?.kind === 'class') {
            const m = this.method(tc, c.name);
            return m ? { to: m, conf: 'likely' } : undefined;
          }
          return undefined;
        }
        if (q[0] !== '?') {
          const owner = this.resolveDotted(q, f.path);
          if (owner.ent) {
            const m = owner.ent.kind === 'class' ? this.method(owner.ent, c.name) : this.memberOf(owner.ent, c.name);
            if (m && m.kind !== 'namespace') return { to: m, conf: 'exact' };
            return undefined;
          }
          if (owner.external) return undefined;
        }
        if (COMMON_METHOD_NAMES.has(c.name) || c.name.startsWith('__')) return undefined;
        const only = this.onlyMethods.get(c.name);
        return only && { to: only, conf: 'guess' };
      }
      case 'new': // C++ forms: Python writes Widget(…) as a plain call and a.b.f(…) as a member call
      case 'qualified':
        return undefined;
    }
  }

  has(name: string): boolean {
    return this.onlyOnes.has(name) || this.onlyMethods.has(name);
  }

  topLevel(f: FileFacts): Entity | undefined {
    return this.moduleOfFile.get(f.path);
  }

  /** A script: a module with an `if __name__ == "__main__"`, or a package's `__main__.py`. */
  isEntry(e: Entity): boolean {
    if (e.sub !== 'module' || !e.def) return false;
    return !!this.d.factsByPath.get(e.def.file)?.mainGuard || e.def.file.endsWith('__main__.py');
  }

  /** A name neither the file nor Python defines. With a wildcard import, or in a file read in part, nobody can tell. */
  undeclared(c: RawCall, f: FileFacts): Diagnostic | undefined {
    if (c.form !== 'plain' || f.wildcardImport || !f.boundNames || BUILTIN_NAMES.has(c.name) || f.boundNames.includes(c.name)) return undefined;
    return { file: f.path, line: c.line, severity: 'error', source: 'python', message: `name '${c.name}' is not defined` };
  }

  /** A function that raises NotImplementedError and nothing else. */
  unfinished(e: Entity): { problem: (caller: string) => Diagnostic; unlessOverridden: boolean } | undefined {
    const { def } = e;
    if (!def || !e.flags?.includes('notImplemented') || e.flags.includes('abstractmethod')) return undefined;
    const message = `'${e.qname}' is not implemented (raises NotImplementedError) but is called by `;
    return { problem: (caller) => ({ file: def.file, line: def.line, severity: 'error', source: 'incomplete', message: message + caller, target: e.id }), unlessOverridden: true };
  }

  // -------------------------------------------------------------------------
  // entities, imports
  // -------------------------------------------------------------------------

  private entities(): void {
    for (const f of this.files) if (f.path.endsWith('/__init__.py')) this.packages.add(dirOf(f.path));
    const pkgEntity = (dir: string): Entity | undefined => {
      if (!this.packages.has(dir)) return undefined;
      const id = packageId('py', dir);
      const ex = this.d.entities.get(id);
      if (ex) return ex;
      const parent = pkgEntity(dirOf(dir));
      const name = dir.slice(dir.lastIndexOf('/') + 1);
      return this.d.add({
        id,
        kind: 'namespace',
        sub: 'package',
        name,
        qname: parent ? parent.qname + '.' + name : name,
        lang: LANG,
        parent: parent?.id,
        def: this.d.filePaths.has(dir + '/__init__.py') ? { file: dir + '/__init__.py', line: 1, endLine: 1 } : undefined,
      });
    };
    for (const f of this.files) {
      const dir = dirOf(f.path);
      const pkg = pkgEntity(dir);
      const stem = stemOf(f.path);
      const qname = stem === '__init__' && pkg ? pkg.qname : pkg ? pkg.qname + '.' + stem : stem;
      const mod = this.d.add({
        id: moduleId('py', f.path),
        kind: 'namespace',
        sub: 'module',
        name: stem,
        qname,
        lang: f.lang,
        parent: pkg?.id,
        def: { file: f.path, line: 1, endLine: f.lines },
      });
      this.moduleOfFile.set(f.path, mod);
      const at = placeOf(f.path);
      if (!this.moduleAt.has(at) || stem === '__init__') this.moduleAt.set(at, mod);
      for (const r of f.entities) {
        const parent = r.parentKey ? this.d.entityOf(f, r.parentKey) : mod;
        const e: Entity = {
          id: memberId('py', f.path, r.key),
          kind: r.kind,
          sub: r.sub,
          name: r.name,
          qname: `${qname}.${r.scope.length ? r.scope.join('.') + '.' : ''}${r.name}`,
          lang: f.lang,
          parent: (parent ?? mod).id,
          def: this.d.loc(f, r),
          params: r.params,
          returns: r.returns,
          rets: r.rets,
          flags: r.flags,
        };
        if (r.kind === 'class') {
          this.d.addClass(e, r, f);
          this.onlyOnes.add(e);
          continue;
        }
        this.d.add(e);
        this.d.bind(f, r.key, e);
        if (e.sub === 'function') this.onlyOnes.add(e);
        if (this.d.parentOf(e)?.kind === 'class') this.onlyMethods.add(e);
      }
    }
  }

  /** What each file's imports bind, and which files they reach. */
  private importTables(): void {
    for (const f of this.files) {
      const binds = new Map<string, Binding>();
      const wild: string[] = [];
      const importRel = (m: Entity | undefined, line: number) => {
        if (m?.def && m.def.file !== f.path) this.d.depend('import', f, m.def.file, line);
      };
      for (const imp of f.imports) {
        if (!imp.names) {
          // import a.b.c [as x]
          const m = this.resolveModule(f.path, imp.module, 0);
          importRel(m, imp.line);
          if (imp.alias) binds.set(imp.alias, { module: m?.id });
          else {
            binds.set(imp.module, { module: m?.id });
            const top = imp.module.split('.')[0];
            if (!binds.has(top)) binds.set(top, { module: this.resolveModule(f.path, top, 0)?.id });
          }
          continue;
        }
        const m = imp.module || imp.level ? this.resolveModule(f.path, imp.module, imp.level) : undefined;
        if (imp.level > 0 && imp.module && !m) {
          this.d.diags.push({
            file: f.path,
            line: imp.line,
            severity: 'error',
            source: 'python',
            message: `cannot resolve relative import '${'.'.repeat(imp.level)}${imp.module}'`,
          });
        }
        for (const { name, alias } of imp.names) {
          if (name === '*') {
            if (m) wild.push(m.id);
            importRel(m, imp.line);
            continue;
          }
          const local = alias ?? name;
          if (m && this.d.members.get(m.id)?.has(name)) {
            binds.set(local, { module: m.id, member: name });
            importRel(m, imp.line);
            continue;
          }
          const sub = this.resolveModule(f.path, imp.module ? imp.module + '.' + name : name, imp.level);
          if (sub) {
            binds.set(local, { module: sub.id });
            importRel(sub, imp.line);
          } else {
            binds.set(local, { module: m?.id, member: m ? name : undefined });
            importRel(m, imp.line);
          }
        }
      }
      this.imports.set(f.path, binds);
      if (wild.length) this.wildcards.set(f.path, wild);
    }
  }

  /** What each file's imported names are (classes and modules only), for type names written with them. */
  private nameTables(): void {
    const infos = new Map(this.d.files.map((x) => [x.path, x]));
    for (const f of this.files) {
      const info = infos.get(f.path);
      if (!info) continue;
      const names: Record<string, string> = table();
      for (const name of this.imports.get(f.path)?.keys() ?? []) {
        const { ent } = this.resolveDotted(name.split('.'), f.path);
        if (ent && (ent.kind === 'class' || ent.kind === 'namespace')) names[name] = ent.id;
      }
      if (Object.keys(names).length) info.names = names;
    }
  }

  // -------------------------------------------------------------------------
  // modules
  // -------------------------------------------------------------------------

  private resolveModule(from: string, module: string, level: number): Entity | undefined {
    const path = module.replaceAll('.', '/');
    // `from .x import y`: from the file's own folder, or `level - 1` above it
    if (level > 0) return this.moduleAt.get(joinNorm(dirOf(from), '../'.repeat(level - 1) + path));
    if (!this.named.has(path)) {
      const places = this.placesNamed(path);
      this.named.set(path, places.length ? new Nearest(places.map((at) => this.moduleAt.get(at)!), (m) => m.def?.file ?? '') : undefined);
    }
    // several: the one next to the file importing it
    return this.named.get(path)?.to(from);
  }

  /**
   * Where the modules are whose path ends with an imported one, wherever the search path of their program starts. Not
   * inside a package, unless there are no others: its modules are imported by the package's name.
   */
  private placesNamed(path: string): string[] {
    if (!this.places) {
      this.places = new Map();
      for (const at of this.moduleAt.keys()) {
        push(this.places, at, at);
        for (let i = at.indexOf('/'); i >= 0; i = at.indexOf('/', i + 1)) push(this.places, at.slice(i + 1), at);
      }
    }
    const all = this.places.get(path) ?? [];
    const outside = all.filter((at) => !this.packages.has(at.slice(0, -path.length - 1)));
    return outside.length ? outside : all;
  }

  // -------------------------------------------------------------------------
  // names
  // -------------------------------------------------------------------------

  private memberOf(owner: Entity, name: string, depth = 0): Entity | undefined {
    const hit = this.d.members.get(owner.id)?.get(name);
    if (hit?.length) return hit[hit.length - 1];
    if (owner.sub === 'module' || owner.sub === 'package') {
      const file = owner.def?.file;
      const sub = file?.endsWith('/__init__.py') && this.moduleAt.get(`${dirOf(file)}/${name}`);
      if (sub) return sub;
      // re-export: `from .runner import Runner` inside pipeline/__init__.py
      const b = file && depth < 6 ? this.imports.get(file)?.get(name) : undefined;
      if (b?.module) {
        const m = this.d.entities.get(b.module);
        if (m) return b.member ? this.memberOf(m, b.member, depth + 1) : m;
      }
    }
    return undefined;
  }

  /** Name visible at module level of `file`: definitions, imports, wildcard imports. */
  private resolveName(name: string, file: string): { ent?: Entity; external?: boolean } {
    const mod = this.moduleOfFile.get(file);
    if (mod) {
      const own = this.memberOf(mod, name);
      if (own && own.sub !== 'module') return { ent: own };
    }
    const b = this.imports.get(file)?.get(name);
    if (b) {
      if (!b.module) return { external: true };
      const m = this.d.entities.get(b.module);
      if (!m) return { external: true };
      if (!b.member) return { ent: m };
      const mem = this.memberOf(m, b.member);
      return mem ? { ent: mem } : { external: true };
    }
    for (const w of this.wildcards.get(file) ?? []) {
      const m = this.d.entities.get(w);
      const mem = m && this.memberOf(m, name);
      if (mem) return { ent: mem };
    }
    return {};
  }

  private resolveDotted(parts: string[], file: string): { ent?: Entity; external?: boolean } {
    const binds = this.imports.get(file);
    for (let k = parts.length; k >= 1; k--) {
      let start: { ent?: Entity; external?: boolean };
      if (k === 1) start = this.resolveName(parts[0], file);
      else {
        const b = binds?.get(parts.slice(0, k).join('.'));
        if (!b) continue;
        start = b.module ? { ent: this.d.entities.get(b.module) } : { external: true };
      }
      if (!start.ent) return start;
      let ent: Entity | undefined = start.ent;
      for (let i = k; i < parts.length && ent; i++) ent = this.memberOf(ent, parts[i]);
      return { ent };
    }
    return {};
  }

  private method(cls: Entity, name: string): Entity | undefined {
    const ms = this.d.findMethod(cls, name);
    return ms?.length ? ms[ms.length - 1] : undefined;
  }
}

/** Where a module is, as imports name it: `app/net` for `app/net.py` and `app/net/__init__.py`. */
const placeOf = (file: string): string => (file.endsWith('/__init__.py') ? dirOf(file) : file.slice(0, file.lastIndexOf('.')));

/** Entities by name: the one that has it, none where several do. */
class Singles {
  private byName = new Map<string, Entity | undefined>();

  add(e: Entity): void {
    this.byName.set(e.name, this.byName.has(e.name) ? undefined : e);
  }

  get(name: string): Entity | undefined {
    return this.byName.get(name);
  }

  /** Whether any has the name. */
  has(name: string): boolean {
    return this.byName.has(name);
  }
}
