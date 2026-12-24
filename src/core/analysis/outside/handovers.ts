/**
 * Where handles go. A socket given to another function (`handle(c)`, `self.serve(conn)`) is that function's parameter
 * there: the same socket, with the same endpoints; a member taking a parameter (`fd_(fd)`, `self.sock = sock`), a stream
 * made over it (`ssl::stream<tcp::socket> stream(std::move(socket), ctx)`) and the variable taking what a function
 * returns (`int fd = dial();`) are it too.
 *
 * A large program makes calls by the hundred thousand, and few of them give a handle to anybody or get one. So the calls
 * are not gone through one by one: once a place is known to hold a handle (`learn`), the calls of the functions that can
 * name it are looked at, and those to the functions that can return it, and no others. What is looked at may turn out to
 * hand nothing over; nothing that hands a known handle over is left out.
 */
import { push } from '../../../shared/table';
import type { Entity } from '../model';
import { place, placeOf, readPlace } from './places';
import { lastName, type Calling, type Program, type Site } from './program';
import { Results, type CallAt } from './results';

/** What one place holds, another holds too. */
export interface HandOver {
  from: string;
  to: string;
}

/**
 * A hand-over's place among all of them, which is the same whatever is known when: those inside functions first
 * (`INSIDE`), then those of results (`TAKEN`, `RESULT`), then the arguments.
 */
type Turn = readonly number[];
const INSIDE = 0;
const TAKEN = 1;
const RESULT = 2;
const ARGUMENT = 3;

/** A hand-over before it is known what holds a handle: from the first of `cands` that does. */
interface Pass {
  cands: readonly string[];
  to: string;
  turn: Turn;
}

/** An argument of a call, and the parameter it becomes. */
interface Given {
  text: string;
  to: string;
  turn: Turn;
  call: Calling;
  site: CallAt['site'];
}

/** A variable given as an argument. */
interface Argument extends Given {
  /** Written as a member of the object (`this->x`, `self.x`): no parameter, local or global. */
  own: boolean;
  taken?: boolean;
}

/** A place that takes what a function returns, by the name it is called (`stream.emplace(login(std::move(s)))`). */
interface Taker {
  site: Site;
  name: string;
  to: string;
  turn: number;
}

/** A name on its own, or a member of the object a method runs on. */
const NAME = /^(this->|self\.)?([A-Za-z_]\w*)$/;

export class HandOvers {
  private known = new Set<string>();
  /** Places learnt since the last look at the calls. */
  private fresh: string[] = [];
  /** The hand-overs that may start from a known place, in their turn. */
  private passes: Pass[] = [];
  /** Those inside functions, by the place they start from. */
  private inside = new Map<string, Pass[]>();
  private results: Results;
  /** function id → its places that take a function's result by name */
  private takersIn = new Map<string, Taker[]>();
  private argumentsBy = new Map<string, Map<string, Argument[]>>();
  /** Calls whose result was looked at, functions whose calls were, functions whose nested calls were. */
  private seen = new Set<Calling | string>();
  private nested = new Set<string>();

  constructor(
    private program: Program,
    sites: readonly Site[],
  ) {
    this.results = new Results(
      program,
      (c) => this.takers(c),
      (arg, fn) => this.namedBy(arg, fn),
    );
    this.insideFunctions(sites);
  }

  /** The place holds a handle, as is known from now on. */
  learn(key: string): void {
    if (this.known.has(key)) return;
    this.known.add(key);
    this.fresh.push(key);
  }

  /** Every hand-over from a place known to hold a handle, always in the same order. */
  all(): HandOver[] {
    if (this.fresh.length) {
      for (const key of this.fresh) this.follow(key);
      this.fresh = [];
      this.passes.sort((a, b) => compare(a.turn, b.turn));
    }
    const out: HandOver[] = [];
    for (const { cands, to } of this.passes) {
      const from = cands.find((c) => this.known.has(c));
      if (from && from !== to) out.push({ from, to });
    }
    return out;
  }

  /** The hand-overs a place may be the start of. */
  private follow(key: string): void {
    for (const p of this.inside.get(key) ?? []) this.passes.push(p);
    for (const fn of this.results.holding(key)) if (this.results.has(fn)) this.returned(fn);
    const { kind, owner, name } = readPlace(key);
    if (kind === 'member') for (const fn of this.program.methodsOf(owner)) this.give(fn, name, true);
    else if (kind === 'global') for (const fn of this.program.callersOf(owner)) this.give(fn, name);
    else {
      const fn = this.program.entity(owner);
      if (fn && kind === 'local') this.give(fn, name);
      // of two parameters of one name, the name stands for the first
      const param = fn && kind === 'param' ? fn.params?.[Number(name)]?.name : undefined;
      if (fn && param && paramOf(fn, param) === Number(name)) this.give(fn, param);
    }
  }

  // -------------------------------------------------------------------------
  // inside functions
  // -------------------------------------------------------------------------

  private insideFunctions(sites: readonly Site[]): void {
    const { program, results } = this;
    sites.forEach((s, turn) => {
      if (s.b.role !== 'adopt') {
        // a handle a function makes itself is what it returns, whatever else the name held before
        const ref = s.b.into ?? (s.b.host || s.b.port || s.b.url || s.b.path ? s.b.on : undefined);
        const key = ref && s.b.role !== 'socket' ? placeOf(program, ref, s) : undefined;
        if (key) results.made(key);
        return;
      }
      if (!s.b.on || !s.b.into) return;
      const to = s.b.into.returned ? place('result', s.fn.id) : placeOf(program, s.b.into, s);
      if (!to) return;
      if (s.b.on.call) {
        push(this.takersIn, s.fn.id, { site: s, name: s.b.on.call, to, turn });
        return;
      }
      const from = placeOf(program, s.b.on, s);
      if (!from) return;
      if (s.b.into.returned || !s.b.into.self) results.handOver(s.fn.id, from, to);
      if (!s.b.into.returned) push(this.inside, from, { cands: [from], to, turn: [INSIDE, turn] });
    });
    results.link();
  }

  // -------------------------------------------------------------------------
  // arguments
  // -------------------------------------------------------------------------

  /** The arguments of a function's calls that are written with this name; `member`: `this->x` and `self.x` too. */
  private give(fn: Entity, name: string, member = false): void {
    for (const a of this.argumentsOf(fn).get(name) ?? []) {
      if (a.taken || (a.own && !member)) continue;
      a.taken = true;
      const cands = this.candidates({ own: a.own, name }, fn);
      if (!cands.length) continue;
      this.passes.push({ cands, to: a.to, turn: a.turn });
      // a function may return what it is given
      if (this.results.has(a.call.r.to)) {
        const up = this.result(a.call);
        if (up) this.returned(up);
      }
    }
  }

  /** The variables a function gives to others, by name. */
  private argumentsOf(fn: Entity): Map<string, Argument[]> {
    let known = this.argumentsBy.get(fn.id);
    if (!known) {
      known = new Map();
      for (const g of this.givenBy(fn)) {
        const n = namedIn(g.text);
        if (n) push(known, n.name, { ...g, own: n.own });
      }
      this.argumentsBy.set(fn.id, known);
    }
    return known;
  }

  /** Every argument of a function's calls. */
  private givenBy(fn: Entity): Given[] {
    const out: Given[] = [];
    for (const call of this.program.callsBy(fn.id)) {
      const { r, order } = call;
      for (const callee of this.program.reachedBy(r)) {
        const first = this.program.orderOf(callee.id);
        r.sites?.forEach((site, n) => {
          // a thread started on a function: its arguments are the last ones (`std::thread(&S::handle, this, c)`)
          const args = r.kind === 'spawn' ? site.args?.slice(-(callee.params?.length ?? 0) || Infinity) : site.args;
          args?.forEach((text, i) => out.push({ text, to: place('param', callee.id, i), turn: [ARGUMENT, first, order, n, i], call, site }));
        });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // results
  // -------------------------------------------------------------------------

  /** A function that may return a known handle: its calls, and those of the functions returning its result in turn. */
  private returned(fn: string): void {
    const todo = [fn];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      for (const call of this.program.callsTo(id)) {
        const up = this.result(call);
        if (up) todo.push(up);
      }
    }
  }

  /** What takes the result of a call; the calling function, when it may return it in turn. */
  private result(call: Calling): string | undefined {
    const { r, order } = call;
    if (r.kind !== 'call' || this.seen.has(call)) return undefined;
    this.seen.add(call);
    r.sites?.forEach((site, n) => {
      this.takers({ r, site }).forEach((to, t) => {
        if (readPlace(to).kind === 'result') return;
        this.results.of({ r, site }).forEach((cands, k) => this.passes.push({ cands, to, turn: [RESULT, order, n, t, k] }));
      });
    });
    const caller = this.program.entity(r.from);
    if (!caller) return undefined;
    if (!this.nested.has(r.from)) {
      this.nested.add(r.from);
      this.takenByName(caller);
      this.givenOn(caller);
    }
    return this.results.has(r.from) && r.sites?.some((s) => s.into) ? r.from : undefined;
  }

  /** The places of a function that take a result by the name of the function returning it. */
  private takenByName(fn: Entity): void {
    for (const { site, name, to, turn } of this.takersIn.get(fn.id) ?? []) {
      const at = this.returningCall(fn, name, (r) => r.sites?.find((x) => x.line === site.b.line) ?? r.sites?.[0]);
      if (at) this.results.of(at).forEach((cands, k) => this.passes.push({ cands, to, turn: [TAKEN, turn, k] }));
    }
  }

  /** Results given straight on as an argument: `talk(dial(host))`. */
  private givenOn(fn: Entity): void {
    for (const { text, to, turn, site } of this.givenBy(fn)) {
      const name = /^([A-Za-z_][\w.:>-]*)\s*\(/.exec(text.trim())?.[1];
      if (!name || this.namedBy(text, fn).length) continue;
      const inner = this.returningCall(fn, name, (r) => r.sites?.find((x) => x.line === site.line));
      if (inner) this.results.of(inner).forEach((cands, k) => this.passes.push({ cands, to, turn: [...turn, k] }));
    }
  }

  /** The call `fn` makes to a function of that name returning a handle, at the site `pick` chooses. */
  private returningCall(fn: Entity, name: string, pick: (r: CallAt['r']) => CallAt['site'] | undefined): CallAt | undefined {
    const last = lastName(name);
    const r = this.program.callsBy(fn.id).find((c) => c.r.kind === 'call' && this.results.has(c.r.to) && this.program.entity(c.r.to)?.name === last)?.r;
    const site = r && pick(r);
    return r && site ? { r, site } : undefined;
  }

  /** What takes the value a call returns (`CallSite.into`), as places of the caller. */
  private takers({ r, site }: CallAt): string[] {
    if (!site.into) return [];
    if (site.into === 'return') return [place('result', r.from)];
    const fn = this.program.entity(r.from);
    const f = fn && this.program.factsOf(fn);
    if (!fn || !f) return [];
    const m = /^(?:(this->|self\.)?([A-Za-z_]\w*))/.exec(site.into);
    if (!m) return [];
    const p = m[1] ? -1 : paramOf(fn, m[2]);
    if (p >= 0) return [place('param', fn.id, p)];
    const cls = this.program.classOf(fn);
    if (cls && (m[1] || cls.fields?.some((x) => x.name === m[2]))) return [place('member', cls.id, m[2])];
    return [place('local', fn.id, m[2]), place('global', f.path, m[2])];
  }

  // -------------------------------------------------------------------------
  // names
  // -------------------------------------------------------------------------

  /** The places an argument may name in the function giving it. */
  private namedBy(arg: string, fn: Entity): string[] {
    const n = namedIn(arg);
    return n ? this.candidates(n, fn) : [];
  }

  /** The places a name may stand for in a function, first match wins: a parameter, a local, a member, a file or module variable. */
  private candidates({ own, name }: { own: boolean; name: string }, fn: Entity): string[] {
    const f = this.program.factsOf(fn);
    if (!f) return [];
    const cls = this.program.classOf(fn);
    const member = cls ? [place('member', cls.id, name)] : [];
    if (own) return member;
    const p = paramOf(fn, name);
    return [...(p >= 0 ? [place('param', fn.id, p)] : []), place('local', fn.id, name), ...member, place('global', f.path, name)];
  }
}

function paramOf(fn: Entity, name: string): number {
  return (fn.params ?? []).findIndex((x) => x.name === name);
}

/** The variable an argument is, casts and the like around it left out. */
function namedIn(arg: string): { own: boolean; name: string } | undefined {
  const a = arg.trim();
  // a literal names nothing
  if (/^["'\d]/.test(a)) return undefined;
  const m = NAME.exec(a) ?? NAME.exec(bare(a));
  return m ? { own: !!m[1], name: m[2] } : undefined;
}

/**
 * An argument without the casts and address-of around it: `(void *)(intptr_t)c`, `&conn`, `std::move(s)`; a connection
 * accepted right there (`std::thread(session, acceptor.accept())`) goes where the listening socket does.
 */
function bare(a: string): string {
  return a
    .replace(/^(\([^()]*\)\s*)+/, '')
    .replace(/^[&*]\s*/, '')
    .replace(/^std::move\((.*)\)$/, '$1')
    .replace(/^(?:\w+::)*get_lowest_layer\((.*)\)$/, '$1')
    .replace(/(?:(?:\.|->)(?:next_layer|lowest_layer|socket|get)\(\))+$/, '')
    .replace(/^[&*]\s*/, '')
    .replace(/^([A-Za-z_]\w*)\.accept\(\)$/, '$1')
    .trim();
}

function compare(a: Turn, b: Turn): number {
  for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
