/**
 * The handles functions return (`return stream;`, `return dial(host);`), known by where each comes from: a local or a
 * member of the function itself, or a parameter — then the argument of the call at hand, so that a function handing back
 * what it was given (`login(socket)`) does not mix its callers' connections.
 */
import { push } from '../../../shared/table';
import type { CallSite, Entity, Relation } from '../model';
import { place, readPlace } from './places';
import type { Program } from './program';

/** A call and one of the places it is written. */
export interface CallAt {
  r: Relation;
  site: CallSite;
}

export class Results {
  /** function id → place in it (or its result) → the places it takes its handle from */
  private inside = new Map<string, Map<string, string[]>>();
  /** a place in `inside` → the functions it is in */
  private holders = new Map<string, string[]>();
  /** functions returning what one of their places holds, or what another function returns */
  private returning = new Set<string>();
  /** function id → the calls in it whose result it returns or keeps, with the places that take it */
  private inner = new Map<string, (CallAt & { to: string[] })[]>();
  /** places a function opens, connects or accepts a handle in: origins, whatever they held before */
  private own = new Set<string>();

  constructor(
    private program: Program,
    /** What takes the value a call returns. */
    private takers: (c: CallAt) => string[],
    /** The places an argument may name in the function giving it, the first known counts. */
    private named: (arg: string, fn: Entity) => string[],
  ) {}

  /** Whether the function returns something that may be a handle. */
  has(fn: string): boolean {
    return this.returning.has(fn);
  }

  /** The functions that hand on what this place holds, or give it a handle. */
  holding(key: string): readonly string[] {
    return this.holders.get(key) ?? [];
  }

  /** `to` takes the handle `from` holds, both inside function `fn`. */
  handOver(fn: string, from: string, to: string): void {
    const m = this.inside.get(fn) ?? this.inside.set(fn, new Map()).get(fn)!;
    push(m, to, from);
    push(this.holders, from, fn);
    push(this.holders, to, fn);
    if (to === place('result', fn)) this.returning.add(fn);
  }

  /** The function opens, connects or accepts what this place holds. */
  made(key: string): void {
    this.own.add(key);
    // `return fopen(…);`
    const { kind, owner } = readPlace(key);
    if (kind !== 'result') return;
    this.returning.add(owner);
    push(this.holders, key, owner);
  }

  /** Functions returning what another returns (`return dial(host);`), as deep as they go. */
  link(): void {
    const todo = [...this.returning];
    for (let fn = todo.pop(); fn !== undefined; fn = todo.pop()) {
      for (const { r } of this.program.callsTo(fn)) {
        if (r.kind !== 'call' || this.returning.has(r.from) || !r.sites?.some((s) => s.into === 'return')) continue;
        this.returning.add(r.from);
        todo.push(r.from);
      }
    }
  }

  /** Where the result of the call `r` makes at `site` comes from: for each origin, the places it may be (first known). */
  of({ r, site }: CallAt, depth = 0): string[][] {
    const caller = this.program.entity(r.from);
    if (!caller || depth > 6) return [];
    const inside = this.inside.get(r.to);
    const out: string[][] = [];
    const seen = new Set<string>();
    const todo = [place('result', r.to)];
    for (let k = todo.pop(); k !== undefined; k = todo.pop()) {
      if (seen.has(k)) continue;
      seen.add(k);
      const { kind, owner, name } = readPlace(k);
      if (kind === 'param' && owner === r.to) {
        const arg = site.args?.[Number(name)];
        const keys = arg === undefined ? [] : this.named(arg, caller);
        if (keys.length) out.push(keys);
        continue;
      }
      const from = inside?.get(k) ?? [];
      todo.push(...from);
      const calls = this.callsIn(r.to).filter((c) => c.to.includes(k));
      for (const c of calls) {
        // what an inner call returns: its origins in this function, followed on
        for (const keys of this.of(c, depth + 1)) {
          const here = keys.find((x) => inside?.has(x) || isParamOf(x, r.to));
          if (here) todo.push(here);
          else out.push(keys);
        }
      }
      if (this.own.has(k) || (kind !== 'result' && !from.length && !calls.length)) out.push([k]);
    }
    return out;
  }

  /** The calls in a function whose result it returns or keeps. */
  private callsIn(fn: string): readonly (CallAt & { to: string[] })[] {
    let calls = this.inner.get(fn);
    if (!calls) {
      calls = [];
      for (const { r } of this.program.callsBy(fn)) {
        if (r.kind !== 'call' || !this.returning.has(r.to)) continue;
        for (const site of r.sites ?? []) {
          const to = this.takers({ r, site });
          if (to.length) calls.push({ r, site, to });
        }
      }
      this.inner.set(fn, calls);
    }
    return calls;
  }
}

function isParamOf(key: string, fn: string): boolean {
  const { kind, owner } = readPlace(key);
  return kind === 'param' && owner === fn;
}
