/**
 * Health of the circuit: where it is broken and how far the damage spreads.
 *
 *   broken     a block that has an error (compile error, parse failure, missing implementation,
 *              undefined name, runtime exception…)
 *   cut        a wire that leads into a broken block — current cannot pass
 *   affected   every block that (transitively) depends on a broken one: callers, creators, subclasses,
 *              includers / importers. `dist` = how many hops away the break is.
 *   unpowered  blocks the program's entry points (main, __main__) can only reach *through* a broken
 *              block: with the break, current never arrives there
 *   dead       wires that carry no current any more (they leave a broken or unpowered block)
 *
 * Pure functions over the CodeGraph: no Node or DOM dependencies (used by the webview and tests).
 */
import { roleOf } from '../../shared/langs';
import { atOnce, onceFor } from '../../shared/slices';
import { push } from '../../shared/table';
import { endsReady, filesOf, relationsFrom, relationsTo } from '../analysis/lookup';
import type { CodeGraph, Diagnostic, Relation } from '../analysis/model';

export interface Affected {
  dist: number;
  /** relation that links this block to the next block on the way to the break */
  via: Relation;
  /** the broken block this impact comes from */
  cause: string;
}

export interface Health {
  /** Problems by what they are in. A module and its file break together: one list under both ids. */
  broken: Map<string, Diagnostic[]>;
  /** The modules of `broken` that have the list of their file: the same problems, to be counted once. */
  sameAsFile: Set<string>;
  warnings: Map<string, Diagnostic[]>;
  affected: Map<string, Affected>;
  unpowered: Set<string>;
  cut: Set<Relation>;
  dead: Set<Relation>;
  errors: number;
  warningCount: number;
}

const DEPENDENCY: ReadonlySet<string> = new Set(['call', 'spawn', 'instantiate', 'inherit', 'include', 'import']);
/** Problems that stop a file from compiling (so everything including it fails too). */
const COMPILE_BREAKING: ReadonlySet<string> = new Set(['compiler', 'syntax', 'editor']);
/** Failures that take a whole file down (the module cannot be imported / the TU cannot start). */
const WHOLE_FILE = /^(SyntaxError|IndentationError|TabError|cannot resolve relative import)|No such file or directory|file not found/;
const CURRENT: ReadonlySet<string> = new Set(['call', 'spawn', 'instantiate']);

/** How many are gone through before giving way: a few tenths of a millisecond of it. */
const STEP = 1000;

/** Gives every diagnostic a target: the innermost function/class containing its line, else its file. */
function* attached(g: CodeGraph, diags: readonly Diagnostic[]): Generator<void, Diagnostic[]> {
  /** What is in the files with problems whose target is not known yet. */
  const inside = new Map<string, { id: string; line: number; end: number }[]>();
  for (const d of diags) if (!d.target) inside.set(d.file, []);
  let n = 0;
  if (inside.size)
    for (const e of g.entities) {
      if (++n % STEP === 0) yield;
      if (e.kind === 'namespace' && e.sub !== 'module') continue;
      for (const loc of [e.def, e.decl]) if (loc) inside.get(loc.file)?.push({ id: e.id, line: loc.line, end: loc.endLine });
    }
  const files = filesOf(g);
  const out: Diagnostic[] = [];
  for (const d of diags) {
    if (d.target) {
      out.push(d);
      continue;
    }
    const known = files.has(d.file) ? 'f:' + d.file : undefined;
    let best: { id: string; line: number; end: number } | undefined;
    if (!known || !WHOLE_FILE.test(d.message))
      for (const r of inside.get(d.file) ?? []) {
        if (++n % STEP === 0) yield;
        if (d.line < r.line || d.line > r.end) continue;
        if (!best || r.end - r.line < best.end - best.line) best = r;
      }
    out.push({ ...d, target: best?.id ?? known });
  }
  return out;
}

/** The same at once (tests, tools). */
export const attachDiagnostics = (g: CodeGraph, diags: readonly Diagnostic[]): Diagnostic[] => atOnce(attached(g, diags));

/** Kept for a graph with the problems it had last. */
export const healthOf = onceFor(examine, (a: readonly Diagnostic[], b: readonly Diagnostic[]) => a.length === b.length && a.every((d, i) => d === b[i]));

function* examine(g: CodeGraph, given: readonly Diagnostic[]): Generator<void, Health> {
  const diags = yield* attached(g, given);
  const broken = new Map<string, Diagnostic[]>();
  const warnings = new Map<string, Diagnostic[]>();
  let errors = 0;
  let warningCount = 0;
  for (const d of diags) {
    if (!d.target) continue;
    push(d.severity === 'error' ? broken : warnings, d.target, d);
    if (d.severity === 'error') errors++;
    else warningCount++;
  }
  const sameAsFile = new Set<string>();
  const affected = new Map<string, Affected>();
  const unpowered = new Set<string>();
  const cut = new Set<Relation>();
  const dead = new Set<Relation>();
  const health: Health = { broken, sameAsFile, warnings, affected, unpowered, cut, dead, errors, warningCount };
  // nothing is broken, and nothing suffers from it
  if (!broken.size) return health;

  // python module code is "the module" in the graph; files hold include/import edges
  const moduleOfFile = new Map<string, string>();
  for (const e of g.entities) if (e.kind === 'namespace' && e.sub === 'module' && e.def) moduleOfFile.set('f:' + e.def.file, e.id);
  yield;
  // a broken file breaks its python module too (and vice versa), so both edge kinds see it
  for (const [fid, mid] of moduleOfFile) {
    const ofFile = broken.get(fid);
    const ofModule = broken.get(mid);
    if (!ofFile === !ofModule) continue;
    if (ofFile) broken.set(mid, ofFile);
    if (ofModule) broken.set(fid, ofModule);
    sameAsFile.add(mid);
  }

  // where the break propagates from: broken blocks, plus headers that no longer compile
  const seeds = new Set<string>(broken.keys());
  for (const ds of broken.values()) {
    for (const d of ds) if (COMPILE_BREAKING.has(d.source) && roleOf(d.file) === 'header') seeds.add('f:' + d.file);
  }
  // a file that fails as a whole takes every symbol defined in it down with it
  const brokenFiles = new Set([...seeds].filter((id) => id.startsWith('f:')).map((id) => id.slice(2)));
  if (brokenFiles.size) {
    for (const e of g.entities) {
      const f = (e.def ?? e.decl)?.file;
      if (f && brokenFiles.has(f)) seeds.add(e.id);
    }
  }
  yield;
  yield* endsReady(g);
  const [into, outOf] = [relationsTo(g), relationsFrom(g)];
  let n = 0;

  // cut wires and upstream impact (breadth-first: nearest break wins)
  const queue: string[] = [];
  for (const b of seeds) {
    for (const r of into(b)) if (DEPENDENCY.has(r.kind)) cut.add(r);
    queue.push(b);
  }
  const causeOf = new Map<string, string>([...seeds].map((b) => [b, b]));
  const distOf = new Map<string, number>([...seeds].map((b) => [b, 0]));
  for (const cur of queue) {
    if (++n % STEP === 0) yield;
    const d = distOf.get(cur)!;
    for (const r of into(cur)) {
      const dep = r.from;
      if (!DEPENDENCY.has(r.kind) || seeds.has(dep) || distOf.has(dep)) continue;
      distOf.set(dep, d + 1);
      causeOf.set(dep, causeOf.get(cur)!);
      affected.set(dep, { dist: d + 1, via: r, cause: causeOf.get(cur)! });
      queue.push(dep);
      // an importing/including file means its module code depends on the break as well
      const mod = moduleOfFile.get(dep);
      if (mod && !broken.has(mod) && !distOf.has(mod)) {
        distOf.set(mod, d + 1);
        causeOf.set(mod, causeOf.get(cur)!);
        affected.set(mod, { dist: d + 1, via: r, cause: causeOf.get(cur)! });
        queue.push(mod);
      }
    }
  }

  // downstream: what can current still reach from the entry points?
  const entries = g.entities.filter((e) => e.flags?.includes('entry')).map((e) => e.id);
  const reach = function* (blockBroken: boolean): Generator<void, Set<string>> {
    const seen = new Set<string>(entries);
    // (a set is gone through with what is added meanwhile)
    for (const cur of seen) {
      if (++n % STEP === 0) yield;
      if (blockBroken && seeds.has(cur)) continue; // a break stops the current here
      for (const r of outOf(cur)) if (CURRENT.has(r.kind)) seen.add(r.to);
    }
    return seen;
  };
  if (entries.length) {
    const all = yield* reach(false);
    const powered = yield* reach(true);
    for (const id of all) if (!powered.has(id) && !seeds.has(id)) unpowered.add(id);
    for (const id of [...seeds, ...unpowered]) for (const r of outOf(id)) if (CURRENT.has(r.kind)) dead.add(r);
  }
  return health;
}

/** The same at once (tests, tools, and where there is nothing to give way to). */
export const computeHealth = (g: CodeGraph, diags: readonly Diagnostic[]): Health => atOnce(healthOf(g, diags));

/** Walk the impact chain from an affected block back to the break: [block, next, …, broken]. */
export function impactPath(h: Health, id: string, max = 12): { node: string; rel?: Relation }[] {
  const out: { node: string; rel?: Relation }[] = [{ node: id }];
  let cur = id;
  for (let i = 0; i < max; i++) {
    const a = h.affected.get(cur);
    if (!a) break;
    out[out.length - 1].rel = a.via;
    cur = a.via.to;
    out.push({ node: cur });
    if (h.broken.has(cur)) break;
  }
  return out;
}
