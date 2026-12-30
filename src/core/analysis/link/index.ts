/**
 * Linker: turns per-file facts into one CodeGraph.
 *
 * Resolution is static and heuristic (no compiler, no type checker), so every
 * relation carries a confidence:
 *   exact  – found by scoped name lookup (same class, namespace chain, imports)
 *   likely – needed a type inference step or a unique-by-name match
 *   guess  – several candidates, picked the nearest one
 * The view lets users hide guesses. A language-server pass can later upgrade
 * them (see docs/ROADMAP.md).
 *
 * What is here is the same for every language. What a language makes of its
 * files and names is in the rules of its family (rules.ts), one file each.
 */
import { familyOf, LANGS, type Family } from '../../../shared/langs';
import { push } from '../../../shared/table';
import { callName } from '../langserver';
import type { CallSite, CodeGraph, Endpoint, Entity, FileFacts, Lang, RawCall, RelationKind } from '../model';
import { findOutside } from '../outside';
import { CcRules } from './cc';
import { Draft, type LinkOptions } from './draft';
import { PythonRules } from './python';
import type { FamilyRules, Target } from './rules';

export type { LinkOptions } from './draft';

export function link(all: FileFacts[], opts: LinkOptions): CodeGraph {
  return new Linker(all, opts).run();
}

/**
 * The workspace files each file includes (C/C++) or imports (Python), resolved by the same rules as `link`, without
 * the rest of the linking: what partial analysis reads next to the folders it analyzes.
 */
export function fileDependencies(all: FileFacts[], opts: LinkOptions): Map<string, string[]> {
  return new Linker(all, opts).dependencies();
}

class Linker {
  private t0 = Date.now();
  private d: Draft;
  private rules: Record<Family, FamilyRules>;
  private parseMs = 0;
  private callSites = 0;
  private resolved = 0;
  private unresolved = 0;

  constructor(all: FileFacts[], opts: LinkOptions) {
    this.d = new Draft(all, opts);
    this.rules = { cc: new CcRules(this.d), py: new PythonRules(this.d) };
  }

  private rulesOf(lang: Lang): FamilyRules {
    return this.rules[familyOf(lang)];
  }

  run(): CodeGraph {
    const { d } = this;
    const { partial, root } = d.opts;
    this.register();
    for (const rules of Object.values(this.rules)) rules.declare();
    this.inheritance();
    this.calls();
    this.memberUses();
    this.markEntries();
    // with part of the workspace analyzed, what is never defined may well be defined in a file not read
    if (!partial) this.incomplete();
    const outside = this.outside();
    // problems are reported for the files analyzed, not for those read only for what they declare
    const diags = partial ? d.diags.filter((x) => !partial.files.has(x.file)) : d.diags;

    const entities = [...d.entities.values()];
    const { relations } = d;
    return {
      schema: 1,
      root,
      generatedAt: new Date().toISOString(),
      files: d.files.sort((a, b) => a.path.localeCompare(b.path)),
      entities,
      relations,
      stats: {
        files: d.files.length,
        entities: entities.length,
        functions: count(entities, 'function'),
        classes: count(entities, 'class'),
        relations: relations.length,
        callSites: this.callSites,
        resolvedCalls: this.resolved,
        unresolvedCalls: this.unresolved,
        parseMs: this.parseMs,
        linkMs: Date.now() - this.t0,
      },
      diagnostics: diags.length ? diags : undefined,
      warnings: d.warnings.length ? d.warnings.slice(0, 200) : undefined,
      outside,
      ...(d.questions.length ? { questions: d.questions } : {}),
      ...(partial ? { partial: partial.info } : {}),
    };
  }

  /** Includes and imports only (see `fileDependencies`). */
  dependencies(): Map<string, string[]> {
    this.register();
    for (const rules of Object.values(this.rules)) rules.dependencies();
    return new Map([...this.d.dependsOn].map(([file, on]) => [file, [...on]]));
  }

  /** Registers every file; its parse problems become diagnostics. */
  private register(): void {
    const { d } = this;
    const reading = d.opts.partial?.files;
    for (const f of d.facts) {
      this.parseMs += f.parseMs;
      const read = reading?.get(f.path);
      d.files.push({ id: 'f:' + f.path, path: f.path, lang: f.lang, lines: f.lines, ...(read ? { partial: read } : {}) });
      d.filePaths.add(f.path);
      d.factsByPath.set(f.path, f);
      if (f.error) d.warnings.push(`${f.path}: ${f.error.split('\n')[0]}`);
      for (const se of f.syntaxErrors ?? []) {
        // tree-sitter positions are approximate, so these stay at file level; the compiler/python check is authoritative
        d.diags.push({
          file: f.path,
          line: se.line,
          endLine: se.endLine,
          severity: LANGS[f.lang].macros ? 'warning' : 'error',
          source: 'syntax',
          message: `${se.message} (lines ${se.line}–${se.endLine})`,
          target: 'f:' + f.path,
        });
      }
    }
  }

  private inheritance(): void {
    const { d } = this;
    for (const [id, { raw, facts }] of d.classRaw) {
      const cls = d.entities.get(id)!;
      const out: string[] = [];
      for (const written of raw.bases ?? []) {
        const t = this.rulesOf(facts.lang).base(cls, written, facts);
        if (!t || t.to === cls) continue;
        out.push(t.to.id);
        d.relate('inherit', id, t.to.id, t.conf, { file: facts.path, line: raw.line });
      }
      if (out.length) d.basesOf.set(id, out);
    }
  }

  // -------------------------------------------------------------------------
  // calls
  // -------------------------------------------------------------------------

  private calls(): void {
    const { d } = this;
    for (const f of d.facts) {
      const rules = this.rulesOf(f.lang);
      const top = rules.topLevel?.(f);
      for (const c of f.calls) {
        const caller = c.caller ? d.entityOf(f, c.caller) : top;
        if (!caller) continue;
        const isCall = rules.isCall?.(caller, c, f) ?? true;
        if (!isCall) continue;
        this.callSites++;
        // where a language server says the call goes, then the linker's own reading
        const told = this.toldTarget(f, c);
        const t = told ?? rules.call(caller, c, f);
        // several definitions of what it found (two programs of one workspace each define `send`): one was picked
        const twin = !told && !!t && this.hasTwin(t.to, f);
        if (twin && t.conf === 'exact') t.conf = 'likely';
        if (told || (t ? t.conf === 'guess' || twin : this.has(c.name))) d.ask({ ask: 'target', lang: f.lang, file: f.path, line: c.line, name: callName(c, f.lang) });
        if (!t) {
          this.unresolved++;
          const problem = rules.undeclared?.(c, f);
          if (problem) d.diags.push(problem);
          continue;
        }
        const sure = isCall === 'unsure' && t.conf === 'exact' ? 'likely' : t.conf;
        const conf = rules.confirm ? rules.confirm(caller, c, sure, f) : sure;
        if (!conf) {
          this.unresolved++;
          continue;
        }
        this.resolved++;
        const kind: RelationKind = c.spawn ? 'spawn' : c.instantiate || t.to.kind === 'class' ? 'instantiate' : 'call';
        if (kind === 'spawn') t.to.flags = [...new Set([...(t.to.flags ?? []), 'threadEntry'])];
        const site: CallSite = { file: f.path, line: c.line, args: c.args };
        if (c.into && kind !== 'spawn') site.into = c.into;
        d.relate(kind, caller.id, t.to.id, conf, site, c.spawn);
      }
    }
  }

  private byFileLoc?: Map<string, Entity[]>;

  /** The function or class a language server says the call goes to: the one defined or declared where it says. */
  private toldTarget(f: FileFacts, c: RawCall): Target | undefined {
    const loc = this.d.opts.answers?.targetAt(f.path, c.line, callName(c, f.lang));
    if (!loc) return undefined;
    if (!this.byFileLoc) {
      this.byFileLoc = new Map();
      for (const e of this.d.entities.values()) {
        if (e.kind === 'namespace') continue;
        for (const l of [e.def, e.decl]) if (l) push(this.byFileLoc, l.file, e);
      }
    }
    let best: Entity | undefined;
    let bestStart = -1;
    for (const e of this.byFileLoc.get(loc.file) ?? []) {
      for (const l of [e.def, e.decl]) {
        if (!l || l.file !== loc.file || l.line > loc.line || l.endLine < loc.line) continue;
        // the innermost one there, the one of that name first
        const start = l.line + (e.name === c.name ? 0.5 : 0);
        if (start > bestStart) {
          best = e;
          bestStart = start;
        }
      }
    }
    return best ? { to: best, conf: 'exact' } : undefined;
  }

  /** Whether some function or class of the workspace has this name. */
  private has(name: string): boolean {
    return this.rules.cc.has(name) || this.rules.py.has(name);
  }

  /** Functions and classes with a twin, and those with one in their own file, once asked for. */
  private twins?: { anywhere: Set<Entity>; inFile: Set<Entity> };

  /** Another function or class that file `f` may mean has the same language, qualified name and parameters (not an
   *  overload: a second definition of the same thing). The one in `f` itself is meant before those of other files. */
  private hasTwin(e: Entity, f: FileFacts): boolean {
    if (!this.twins) {
      const { anywhere, inFile } = (this.twins = { anywhere: new Set(), inFile: new Set() });
      // nearly every qualified name is of one: only those of several are compared
      const first = new Map<string, Entity>();
      const several = new Map<string, Entity[]>();
      for (const x of this.d.entities.values()) {
        if (x.kind === 'namespace') continue;
        const other = first.get(x.qname);
        if (!other) first.set(x.qname, x);
        else if (several.has(x.qname)) push(several, x.qname, x);
        else several.set(x.qname, [other, x]);
      }
      for (const same of several.values()) {
        const bySig = new Map<string, Entity[]>();
        for (const x of same) push(bySig, `${x.lang}:${x.kind}(${(x.params ?? []).map((p) => p.type ?? '').join(',')})`, x);
        for (const list of bySig.values()) {
          if (list.length < 2) continue;
          const rules = this.rulesOf(list[0].lang);
          const open = rules.hidden ? list.filter((x) => !rules.hidden!(x)) : list;
          if (open.length > 1) for (const x of open) anywhere.add(x);
          const inTheirs = new Map<string | undefined, Entity>();
          for (const x of list) {
            const other = inTheirs.get(x.def?.file);
            if (other) inFile.add(other).add(x);
            else inTheirs.set(x.def?.file, x);
          }
        }
      }
    }
    return (e.def?.file === f.path ? this.twins.inFile : this.twins.anywhere).has(e);
  }

  // -------------------------------------------------------------------------
  // what the calls show
  // -------------------------------------------------------------------------

  /** Members each function reads and writes, as the extractor saw them; which class they belong to is worked out
   *  by the view (webview/members.ts), with the same type lookup as the class panel. */
  private memberUses(): void {
    const { d } = this;
    for (const f of d.facts) {
      for (const a of f.accesses ?? []) {
        const e = d.entityOf(f, a.fn);
        if (e?.kind !== 'function') continue;
        const { fn: _fn, ...use } = a;
        if (use.implicit) {
          // a bare name: keep it only when the method's class (or a base) has a member by that name
          if (d.fieldType(d.enclosingClass(e), use.path[0]) === undefined) continue;
          delete use.implicit;
        }
        (e.uses ??= []).push(use);
      }
    }
  }

  /** Program entry points. */
  private markEntries(): void {
    for (const e of this.d.entities.values()) {
      if (this.rulesOf(e.lang).isEntry?.(e)) e.flags = [...new Set([...(e.flags ?? []), 'entry'])];
    }
  }

  /** Called code that cannot run: declared and never defined, a stub (see `FamilyRules.unfinished`). */
  private incomplete(): void {
    const { d } = this;
    const found = new Map<string, NonNullable<ReturnType<NonNullable<FamilyRules['unfinished']>>> & { e: Entity }>();
    for (const e of d.entities.values()) {
      const u = e.kind === 'function' ? this.rulesOf(e.lang).unfinished?.(e) : undefined;
      if (u) found.set(e.id, { ...u, e });
    }
    if (!found.size) return;
    // who calls each of them first
    const callers = new Map<string, string>();
    for (const r of d.relations) {
      if ((r.kind === 'call' || r.kind === 'spawn') && r.conf !== 'guess' && found.has(r.to) && !callers.has(r.to)) callers.set(r.to, r.from);
    }
    const subclasses = new Map<string, string[]>();
    for (const [cls, bases] of d.basesOf) for (const b of bases) push(subclasses, b, cls);
    const overridden = (cls: Entity, name: string): boolean => {
      const seen = new Set<string>();
      const queue = [...(subclasses.get(cls.id) ?? [])];
      while (queue.length) {
        const id = queue.shift()!;
        if (seen.has(id)) continue;
        seen.add(id);
        if (d.members.get(id)?.get(name)?.some((m) => m.kind === 'function')) return true;
        queue.push(...(subclasses.get(id) ?? []));
      }
      return false;
    };
    for (const [id, { e, problem, unlessOverridden }] of found) {
      const by = callers.get(id);
      if (!by) continue;
      const cls = d.parentOf(e);
      if (unlessOverridden && cls?.kind === 'class' && overridden(cls, e.name)) continue;
      d.diags.push(problem(d.entities.get(by)?.qname ?? by));
    }
  }

  /** What the code talks to outside the program, wired to the functions doing it (see outside/index.ts). */
  private outside(): Endpoint[] | undefined {
    const { d } = this;
    const r = findOutside({
      facts: d.facts,
      factsByPath: d.factsByPath,
      entities: d.entities,
      members: d.members,
      entityOf: (f, key) => (key ? d.entityOf(f, key) : this.rulesOf(f.lang).topLevel?.(f)),
      calls: d.relations,
      env: d.opts.composeEnv,
    });
    if (!r) return undefined;
    for (const rel of r.relations) d.relations.push(rel);
    return r.endpoints;
  }
}

function count(entities: readonly Entity[], kind: Entity['kind']): number {
  let n = 0;
  for (const e of entities) if (e.kind === kind) n++;
  return n;
}
