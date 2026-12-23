/**
 * What a run talked to outside itself — the trace's "io" record (trace.ts RunIo, written by runtime/c/cg_io.c and
 * runtime/python/cg_tracer.py) — made into what the views and the CLI show:
 *
 *   runEndpoints(tr)   the run's endpoints worth showing (files of the system and the interpreter left out), one per
 *                      role and address (a server: per machine and port), with their calls and bytes per function
 *   runLinks(tr, eps)  across the processes of one run (a Compose project): a client's connection paired with the
 *                      server that took it, so a wire can go from the function that sent to the one that received
 *                      (which one received what: ioflow.ts)
 *   overlayIo(g, tr)   the code's Outside endpoints (core/analysis/outside.ts) marked with what the run saw there, endpoints the
 *                      code does not tell added as the run's own, and `net` relations (via 'runtime') for what ran
 *                      without one: function ↔ endpoint, and from the function that sent to the one that received across processes
 *   ioWires(g, tr)     on such a graph: every function ↔ endpoint (and function → function) pair the run used, with
 *                      its calls and bytes — what the viewer lights and thickens
 *   ioMoves(g, tr)     those pairs per thread, with when the run used them — what a replay shows flowing
 *   ioSummary(tr)      one line for the CLI
 *
 * Pure functions, no Node modules: the extension host, the CLI and the viewer use them alike.
 */
import type { CodeGraph, Endpoint, EndpointRun, NetProto, Relation } from '../analysis/model';
import { exchangesOf, toldKey, type Exchanges } from './ioflow';
import { machineOf } from './merge';
import type { IoEndpoint, IoOp, IoRow, RunIo, RunTrace } from './trace';

/** Files of the system and the C library (certificates, locales, name service) and CodeGraph's own: not shown. */
const SYSTEM_FILE =
  /^\/(?:proc|sys|dev|codegraph|run\/systemd|var\/run\/nscd|var\/lib\/sss|lib|lib32|lib64|libx32|usr\/lib(?:32|64|x32)?|usr\/local\/lib\/python[\d.]+|usr\/share\/(?:zoneinfo|locale|i18n|ca-certificates|terminfo|mime|crypto-policies)|etc\/(?:ssl|pki|crypto-policies|gnutls|krb5\.conf(?:\.d)?|ca-certificates|ld\.so\.[^/]+|localtime|timezone|hosts|hostname|resolv\.conf|nsswitch\.conf|gai\.conf|host\.conf|passwd|group|shadow|services|protocols|mime\.types|os-release|lsb-release|machine-id|locale\.[^/]+))(?:\/|$)/;

/** The operations, in the order they are told. */
const OPS: IoOp[] = ['connect', 'listen', 'accept', 'send', 'recv', 'open', 'read', 'write'];
const inOrder = <T>(ops: Partial<Record<IoOp, T>>): [IoOp, T][] => OPS.filter((op) => ops[op] !== undefined).map((op) => [op, ops[op]!]);

/** "connect, send ×3, recv ×3": calls per operation, in the order the operations are told. */
export function opsText(ops: Partial<Record<string, number>>): string {
  return inOrder(ops as Partial<Record<IoOp, number>>)
    .map(([op, n]) => `${op}${n > 1 ? ' ×' + n : ''}`)
    .join(', ');
}

/** Names as text; the first few of many. */
export function someNames(names: readonly string[], max = 6): string {
  return names.slice(0, max).join(', ') + (names.length > max ? ` +${names.length - max}` : '');
}

/** Operations that move something from the program out (to the endpoint), and into it. */
const OUT_OPS = new Set<IoOp>(['connect', 'send', 'write']);
const IN_OPS = new Set<IoOp>(['listen', 'accept', 'recv', 'read']);

/** How one function used an endpoint. */
export interface FnUse {
  calls: number;
  /** calls that went out (connect, send, write, an open for writing) and came in (listen, accept, recv, read …) */
  out: number;
  in: number;
  bytesOut: number;
  bytesIn: number;
  ops: Partial<Record<IoOp, number>>;
  threads: number[];
}

/** One endpoint of the run, as shown: the trace's endpoints with the same role and address gathered. */
export interface RunEndpoint {
  key: string;
  label: string;
  kind: IoEndpoint['kind'];
  role: IoEndpoint['role'];
  /** The trace's endpoints gathered here (indices into tr.io.eps). */
  eps: number[];
  /** Address parts for matching: a socket's ip and port, the name a client looked up, a file's or socket's path. */
  ip?: string;
  port?: string;
  host?: string;
  path?: string;
  /** Processes that used it (indices into tr.procs; none in a trace of one process). */
  procs: number[];
  calls: number;
  ops: Partial<Record<IoOp, number>>;
  bytesOut: number;
  bytesIn: number;
  errors: number;
  /** Per function (index into tr.fns, -1: outside traced functions). */
  fns: Map<number, FnUse>;
  mode?: 'r' | 'w' | 'rw';
}

const isLoopback = (ip: string | undefined) => !!ip && (ip.startsWith('127.') || ip === '::1' || ip === 'localhost');

function addrParts(e: IoEndpoint): { ip?: string; port?: string; path?: string } {
  if (e.kind === 'file' || e.kind === 'unix') return e.addr ? { path: e.addr } : {};
  const m = /^\[([^\]]*)\]:(\d+)$/.exec(e.addr) ?? /^([^:]*):(\d+)$/.exec(e.addr);
  return m ? { ip: m[1], port: m[2] } : {};
}

/** The trace's endpoints gathered per role and address, with what was done there; system files left out. */
export function runEndpoints(tr: RunTrace): RunEndpoint[] {
  const io = tr.io;
  if (!io) return [];
  const out: RunEndpoint[] = [];
  const byKey = new Map<string, number>();
  const of = io.eps.map(() => -1);
  io.eps.forEach((e, i) => {
    if (e.kind === 'file' && SYSTEM_FILE.test(e.addr)) return;
    const a = addrParts(e);
    const proc = e.proc ?? -1;
    // a client: by the name it looked up (or the address); a server: per machine and port (a program that serves may do
    // it with several processes on one port); a file: by its path (one outside the workspace is its machine's own: two
    // containers' /tmp/x are two files)
    const machine = machineOfProc(tr, proc);
    let key: string;
    if (!e.addr) key = `${e.role}|${e.kind}|?|${proc}`;
    else if (e.role === 'client') key = `client|${e.kind}|${e.kind === 'unix' ? a.path : `${e.host || a.ip}:${a.port}`}`;
    else if (e.role === 'server') key = `server|${e.kind}|${machine}|${e.kind === 'unix' ? a.path : a.port}`;
    else key = `file|${e.addr.startsWith('/') ? machine : ''}|${e.addr}`;
    let k = byKey.get(key);
    if (k === undefined) {
      k = out.length;
      byKey.set(key, k);
      out.push({ key, label: '', kind: e.kind, role: e.role, eps: [], ...a, procs: [], calls: 0, ops: {}, bytesOut: 0, bytesIn: 0, errors: 0, fns: new Map() });
    }
    const r = out[k];
    r.eps.push(i);
    of[i] = k;
    if (e.host && !r.host) r.host = e.host;
    if (proc >= 0 && !r.procs.includes(proc)) r.procs.push(proc);
    if (e.mode) r.mode = !r.mode || r.mode === e.mode ? e.mode : 'rw';
  });
  for (const r of out) r.label = labelOf(r, io.eps);
  for (const [fn, th, op, ep, n, bytes, , , errors] of io.rows) {
    const k = of[ep];
    if (k === undefined || k < 0) continue;
    const r = out[k];
    const u = r.fns.get(fn) ?? r.fns.set(fn, { calls: 0, out: 0, in: 0, bytesOut: 0, bytesIn: 0, ops: {}, threads: [] }).get(fn)!;
    // an open counts the way the file was opened: in for reading, out for writing
    const dir = op === 'open' ? r.mode : OUT_OPS.has(op) ? 'w' : IN_OPS.has(op) ? 'r' : undefined;
    for (const x of [r, u]) {
      x.calls += n;
      x.ops[op] = (x.ops[op] ?? 0) + n;
      if (op === 'send' || op === 'write') x.bytesOut += bytes;
      if (op === 'recv' || op === 'read') x.bytesIn += bytes;
    }
    r.errors += errors;
    if (dir === 'w' || dir === 'rw') u.out += n;
    if (dir === 'r' || dir === 'rw') u.in += n;
    if (th > 0 && !u.threads.includes(th)) u.threads.push(th);
  }
  return out;
}

function labelOf(r: RunEndpoint, eps: IoEndpoint[]): string {
  if (r.kind === 'file' || r.kind === 'unix') return r.path ?? '?';
  if (r.role === 'client') return r.port ? `${r.host || (r.ip?.includes(':') ? `[${r.ip}]` : r.ip)}:${r.port}` : '?';
  // a server: where it listens ("*:8080"), else the port of the connections it took
  const listening = r.eps.map((i) => eps[i]).find((e) => !e.peer && e.addr);
  return listening?.addr ?? (r.port ? `*:${r.port}` : '?');
}

/** A client's connection paired with the server that took it (indices into the runEndpoints list). */
export interface RunLink {
  client: number;
  server: number;
}

/** What a process ran on: its container, '' for the machine of the run itself (and in a trace of one process). */
function machineOfProc(tr: RunTrace, p: number): string {
  const proc = tr.procs?.[p];
  return proc ? (proc.machine ?? machineOf(proc.name)).toLowerCase() : '';
}

/**
 * Clients paired with the servers that took their connections, across the processes of a run (or inside one): same
 * kind and port, and the address the client reached is the server's — one of its machine's own addresses, the
 * address a connection it took came in on, its container's name (Compose's DNS), or loopback on the same machine.
 * Unix sockets: the same path.
 */
export function runLinks(tr: RunTrace, eps: RunEndpoint[]): RunLink[] {
  const io = tr.io;
  if (!io) return [];
  const servers = eps.map((r, i) => ({ r, i })).filter((x) => x.r.role === 'server' && (x.r.port || x.r.path));
  const out: RunLink[] = [];
  eps.forEach((c, ci) => {
    if (c.role !== 'client' || (!c.port && !c.path)) return;
    for (const { r: s, i: si } of servers) {
      if (s.kind !== c.kind) continue;
      if (c.kind === 'unix') {
        if (c.path === s.path) out.push({ client: ci, server: si });
        continue;
      }
      if (c.port !== s.port) continue;
      if (serves(tr, c, s)) out.push({ client: ci, server: si });
    }
  });
  return out;
}

function serves(tr: RunTrace, c: RunEndpoint, s: RunEndpoint): boolean {
  const io = tr.io!;
  const cp = c.procs.length ? c.procs : [-1];
  const sp = s.procs.length ? s.procs : [-1];
  const machines = new Set(sp.map((p) => machineOfProc(tr, p)));
  if (isLoopback(c.ip)) return cp.some((p) => machines.has(machineOfProc(tr, p)));
  // the server's own addresses: its machine's, and those connections came in on
  const own = new Set<string>();
  for (const p of sp) for (const ip of (p >= 0 ? tr.procs?.[p]?.ips : io.ips) ?? []) own.add(ip);
  for (const i of s.eps) {
    const ip = addrParts(io.eps[i]).ip;
    if (ip && ip !== '*') own.add(ip);
  }
  if (c.ip && own.has(c.ip)) return true;
  // a name the client looked up: the server's container (Compose's DNS), short or qualified
  const host = c.host?.toLowerCase();
  return !!host && [...machines].some((n) => !!n && (host === n || host.startsWith(n + '.')));
}

/** What the views are made of, worked out once per trace: it does not change. */
interface IoView {
  eps: RunEndpoint[];
  links: RunLink[];
  /** by index into io.eps: which of `eps` it is, -1 for one not shown */
  of: number[];
  exchanges: Exchanges;
}
const views = new WeakMap<RunTrace, IoView>();

function viewOf(tr: RunTrace): IoView {
  let v = views.get(tr);
  if (!v) {
    const eps = runEndpoints(tr);
    const links = runLinks(tr, eps);
    const of = (tr.io?.eps ?? []).map(() => -1);
    eps.forEach((r, k) => r.eps.forEach((i) => (of[i] = k)));
    views.set(tr, (v = { eps, links, of, exchanges: tr.io ? exchangesOf(tr.io, { of, links }) : { list: [], openings: [], told: new Map() } }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// overlay on the static graph
// ---------------------------------------------------------------------------

/** How well a static endpoint's address fits what the run saw: the same, not told by the code, or another. */
type Fit = 'same' | 'open' | 'differs';

/** A static endpoint's transport, from its protocol (an application protocol runs over TCP). */
function transportOf(p: NetProto | undefined): IoEndpoint['kind'] | undefined {
  return p === 'udp' || p === 'unix' ? p : p ? 'tcp' : undefined;
}

function urlParts(u: string | undefined): { host?: string; port?: string } {
  const m = u ? /^[a-z][\w+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]*\]|[^:/?#]*)(?::(\d+))?/i.exec(u) : null;
  return m ? { host: m[1].replace(/^\[|\]$/g, ''), port: m[2] } : {};
}

const trimDot = (p: string) => p.replace(/^\.\//, '');

function pathFits(code: string | undefined, run: string | undefined): Fit {
  if (!code || !run) return 'open';
  const a = trimDot(code);
  const b = trimDot(run);
  return a === b || b.endsWith('/' + a) || a.endsWith('/' + b) ? 'same' : 'differs';
}

function addrFit(s: Endpoint, r: RunEndpoint): Fit {
  if (r.role === 'file') return pathFits(s.path?.value, r.path);
  const kind = transportOf(s.proto);
  if (kind && kind !== r.kind) return 'differs';
  if (r.kind === 'unix') return pathFits(s.path?.value ?? s.host?.value ?? (s.conf === 'known' ? s.label : undefined), r.path);
  const u = urlParts(s.url?.value);
  const port = s.port?.value ?? u.port;
  const host = s.host?.value ?? u.host;
  const parts: Fit[] = [];
  // port 0: any port the system gives
  if (port && port !== '0' && r.port) parts.push(port === r.port ? 'same' : 'differs');
  if (r.role === 'client' && host && host !== '*' && (r.host || r.ip)) {
    const h = host.toLowerCase();
    const same = h === r.host?.toLowerCase() || h === r.ip || ((h === 'localhost' || isLoopback(h)) && isLoopback(r.ip));
    parts.push(same ? 'same' : 'differs');
  }
  return parts.includes('differs') ? 'differs' : parts.includes('same') ? 'same' : 'open';
}

/** How a file the code opens fits how the run opened it: one it only writes is not one the run read. */
function accessFits(s: Endpoint, r: RunEndpoint): boolean {
  return r.role !== 'file' || !s.access || !r.mode || s.access === 'rw' || r.mode === 'rw' || s.access === r.mode;
}

/**
 * The static endpoint each run endpoint is (undefined: none, one of the run's own): the same role and an address that
 * fits, best with the same functions. An endpoint whose address the code does not tell stands for one address of the
 * run, the best fit: other addresses its functions used are blocks of their own, not all one "?" (`like`: the
 * endpoint such an address came through, for its protocol).
 */
function matchStatic(eps: RunEndpoint[], outside: Endpoint[], wired: Map<string, Set<string>>, idsOf: (r: RunEndpoint) => Set<string>): { is?: Endpoint; like?: Endpoint }[] {
  const pairs: { r: number; s: Endpoint; score: number }[] = [];
  const byRole = new Map<string, Endpoint[]>();
  for (const s of outside) (byRole.get(s.role) ?? byRole.set(s.role, []).get(s.role)!).push(s);
  eps.forEach((r, i) => {
    const ids = idsOf(r);
    for (const s of byRole.get(r.role) ?? []) {
      const fit = addrFit(s, r);
      const byFn = [...(wired.get(s.id) ?? [])].some((f) => ids.has(f));
      // a known address that is another, or nothing but a role in common: not this one
      if (fit === 'differs' && (!byFn || s.conf === 'known')) continue;
      if (fit === 'open' && !byFn) continue;
      const score = (fit === 'same' ? 8 : fit === 'open' ? 2 : 0) + (byFn ? 6 : 0) + (accessFits(s, r) ? 1 : 0);
      if (score > 1) pairs.push({ r: i, s, score });
    }
  });
  // the surest first; as listed among equals
  pairs.sort((a, b) => b.score - a.score);
  const out: { is?: Endpoint; like?: Endpoint }[] = eps.map(() => ({}));
  const holds = new Map<string, string>();
  for (const { r, s } of pairs) {
    const m = out[r];
    if (m.is) continue;
    m.like ??= s;
    const held = holds.get(s.id);
    // the same address in another process (two replicas): the same endpoint of the code
    if (s.conf !== 'known' && held !== undefined && held !== eps[r].label) continue;
    holds.set(s.id, eps[r].label);
    m.is = s;
  }
  return out;
}

/** "db (172.18.0.3:5432)", "*:8080 ← 172.18.0.5", a path: what the run saw at one of the trace's endpoints. */
function seenText(e: IoEndpoint): string {
  if (!e.addr) return '';
  if (e.role === 'client') return e.host && !e.addr.startsWith(e.host + ':') ? `${e.host} (${e.addr})` : e.addr;
  if (e.role === 'server') return e.peer ? `${e.addr} ← ${e.peer}` : e.addr;
  return e.addr;
}

const MAX_SEEN = 12;

/**
 * The graph with what the run did outside itself: the static endpoints it used marked (`run`), the ones only the
 * run found added (ids 'net:run:N'), and `net` relations via 'runtime' for each function ↔ endpoint the run used
 * without the code saying so, and between the functions of a client and a server a connection paired (runLinks): from
 * the one that sent to the one that received, both ways.
 * The graph itself is not changed.
 */
export function overlayIo(g: CodeGraph, tr: RunTrace): CodeGraph {
  const io = tr.io;
  if (!io?.eps.length) return g;
  const view = viewOf(tr);
  const { eps, links } = view;
  if (!eps.length) return g;
  const fnId = fnIdsOf(g, tr);
  const outside = g.outside ?? [];
  const wired = new Map<string, Set<string>>();
  const have = new Set<string>();
  for (const r of g.relations) {
    if (r.kind !== 'net') continue;
    have.add(r.from + '\u0001' + r.to);
    const [ep, fn] = r.from.startsWith('net:') ? [r.from, r.to] : [r.to, r.from];
    (wired.get(ep) ?? wired.set(ep, new Set()).get(ep)!).add(fn);
  }

  // every run endpoint: the static one it is, or one of its own
  const runs = new Map<string, EndpointRun>();
  const added: Endpoint[] = [];
  const shownAs: string[] = [];
  const matches = matchStatic(eps, outside, wired, (r) => new Set([...r.fns.keys()].map(fnId).filter((x): x is string => !!x)));
  for (const [k, r] of eps.entries()) {
    const { is: s, like } = matches[k];
    let id: string;
    if (s) id = s.id;
    else {
      id = `net:run:${added.length}`;
      added.push({
        id,
        label: r.label,
        role: r.role,
        ...(r.kind !== 'file' ? { proto: like?.proto && transportOf(like.proto) === r.kind ? like.proto : (r.kind as NetProto) } : {}),
        ...(r.role === 'file' ? { access: r.mode ?? 'r' } : {}),
        conf: 'known',
      });
    }
    shownAs.push(id);
    const run = runs.get(id) ?? runs.set(id, { eps: [], seen: [], calls: 0, ops: {}, bytesOut: 0, bytesIn: 0, errors: 0, ...(s ? (s.conf === 'unknown' && s.label.includes('?') && r.label !== '?' ? { label: r.label } : {}) : { only: true }) }).get(id)!;
    run.eps.push(...r.eps);
    for (const i of r.eps) {
      const text = seenText(io.eps[i]);
      if (text && !run.seen.includes(text) && run.seen.length < MAX_SEEN) run.seen.push(text);
    }
    run.calls += r.calls;
    run.bytesOut += r.bytesOut;
    run.bytesIn += r.bytesIn;
    run.errors += r.errors;
    for (const [op, n] of inOrder(r.ops)) run.ops[op] = (run.ops[op] ?? 0) + n;
    const names = r.procs.map((p) => tr.procs?.[p]?.name).filter((x): x is string => !!x);
    if (names.length) run.procs = [...new Set([...(run.procs ?? []), ...names])];
  }

  // function ↔ endpoint (and function → function) wires the code does not have, at the function's definition
  const relations: Relation[] = [];
  const byId = new Map(g.entities.map((e) => [e.id, e]));
  for (const w of wiresOf(view, shownAs, fnId)) {
    if (have.has(w.from + '\u0001' + w.to)) continue;
    const e = byId.get(w.from.startsWith('net:') ? w.to : w.from);
    const d = e?.def ?? e?.decl;
    const sites = d ? [{ file: d.file, line: d.line, args: [w.text] }] : undefined;
    relations.push({ id: `rt:net:${relations.length}`, kind: 'net', from: w.from, to: w.to, conf: w.sure ? 'exact' : 'likely', count: w.n, via: 'runtime', ...(sites ? { sites } : {}) });
  }
  // the two ends of a connection between traced processes know of each other
  for (const { client, server } of links) {
    const ca = runs.get(shownAs[client])!;
    const sa = runs.get(shownAs[server])!;
    if (!ca.peers?.includes(shownAs[server])) (ca.peers ??= []).push(shownAs[server]);
    if (!sa.peers?.includes(shownAs[client])) (sa.peers ??= []).push(shownAs[client]);
  }

  // the analysis's endpoints stay as they are (the graph is kept for the next run); those made here take their run
  const marked = outside.map((e) => (runs.has(e.id) ? { ...e, run: runs.get(e.id) } : e));
  for (const e of added) e.run = runs.get(e.id);
  return {
    ...g,
    outside: [...marked, ...added],
    relations: relations.length ? [...g.relations, ...relations] : g.relations,
  };
}

const SENDS: IoOp[] = ['send', 'write'];
const RECEIVES: IoOp[] = ['recv', 'read'];
const did = (u: FnUse, ops: IoOp[]): boolean => ops.some((op) => u.ops[op]);

/** What went from one side of a pair of endpoints to the other: a function that sent, the one it reached. */
interface Reach {
  /** whether the client is the one that sent */
  out: boolean;
  from: number;
  to: number;
  n: number;
  bytes: number;
  threads: number[];
  /** false: one of several it can have been */
  sure: boolean;
  /** told by the connection itself, with the time of each (Exchanges) */
  told: boolean;
}

/**
 * Who reached whom over a link, both ways. The order of the bytes tells it (ioflow.ts). Where it does not — an older
 * trace, a connection only one end of which could be followed, a datagram lost — the totals are left: each function
 * with bytes the order does not account for may have sent them to any with such bytes on the other side.
 */
function reachedOver(v: IoView, l: RunLink): Reach[] {
  const out: Reach[] = [];
  const at = new Map<string, Reach>();
  const put = (r: Reach) => {
    const key = `${r.out}|${r.from}|${r.to}`;
    const had = at.get(key);
    if (!had) {
      at.set(key, r);
      out.push(r);
      return;
    }
    had.n += r.n;
    had.bytes += r.bytes;
    had.sure &&= r.sure;
    had.told ||= r.told;
    for (const th of r.threads) if (!had.threads.includes(th)) had.threads.push(th);
  };
  const mine = <T extends RunLink>(list: T[]) => list.filter((x) => x.client === l.client && x.server === l.server);
  for (const x of mine(v.exchanges.list)) put({ out: x.out, from: x.from, to: x.to, n: x.n, bytes: x.bytes, threads: x.th > 0 ? [x.th] : [], sure: x.sure, told: true });

  const rest = (k: number, dir: 0 | 1, f: number, u: FnUse) => {
    const told = v.exchanges.told.get(toldKey(k, dir, f));
    return told === undefined ? undefined : (dir ? u.bytesIn : u.bytesOut) - told;
  };
  const several = v.links.filter((x) => x.client === l.client || x.server === l.server).length > 1;
  const guess = (sent: boolean) => {
    const [from, to] = sent ? [l.client, l.server] : [l.server, l.client];
    const tos = [...v.eps[to].fns].filter(([f, x]) => did(x, RECEIVES) && (rest(to, 1, f, x) ?? 1) > 0).map(([f]) => f);
    const froms = [...v.eps[from].fns].filter(([f, x]) => did(x, SENDS) && (rest(from, 0, f, x) ?? 1) > 0);
    for (const [f, u] of froms) {
      const left = rest(from, 0, f, u);
      const reach = (t: number, sure: boolean) =>
        put({ out: sent, from: f, to: t, n: (u.ops.send ?? 0) + (u.ops.write ?? 0) + (sent ? (u.ops.connect ?? 0) : 0), bytes: left ?? u.bytesOut, threads: [...u.threads], sure, told: false });
      for (const t of tos) reach(t, froms.length === 1 && tos.length === 1 && !several);
      // nothing was seen to be received there at all: the nearest there is
      if (sent && ![...v.eps[to].fns.values()].some((x) => did(x, RECEIVES))) for (const t of takersOf(v.eps[to])) reach(t, false);
    }
  };
  guess(true);
  guess(false);

  // a connection only opened reaches the function that took it
  const openings = mine(v.exchanges.openings);
  for (const [f, u] of v.eps[l.client].fns) {
    if (!u.ops.connect || did(u, SENDS)) continue;
    const own = openings.filter((o) => o.from === f);
    if (own.length) for (const o of own) put({ out: true, from: f, to: o.to, n: 1, bytes: 0, threads: o.th > 0 ? [o.th] : [], sure: true, told: true });
    else {
      const takers = takersOf(v.eps[l.server]);
      for (const t of takers) put({ out: true, from: f, to: t, n: u.ops.connect, bytes: 0, threads: [...u.threads], sure: takers.length === 1 && !several, told: false });
    }
  }
  return out;
}

/** The functions of a server that took its connections (accept) — else the nearest there is. */
function takersOf(s: RunEndpoint): number[] {
  for (const op of ['accept', 'recv', 'read', 'listen'] satisfies IoOp[]) {
    const fns = [...s.fns].filter(([, x]) => x.ops[op]).map(([f]) => f);
    if (fns.length) return fns;
  }
  return [];
}

/** A pair the run used: function → endpoint (out), endpoint → function (in), or from the function that sent to the one
 *  that received across processes. */
export interface IoWire {
  from: string;
  to: string;
  /** calls, and the bytes that went that way */
  n: number;
  bytes: number;
  threads: number[];
  /** what was done: "send ×3, recv ×3 · 1.2 KB" */
  text: string;
  /** seen; false: between functions of two processes, one of several that can have been the other's partner */
  sure: boolean;
}

function wiresOf(v: IoView, shownAs: string[], fnId: (f: number) => string | undefined): IoWire[] {
  const m = new Map<string, IoWire>();
  const put = (w: IoWire) => {
    const key = w.from + '\u0001' + w.to;
    const had = m.get(key);
    if (!had) {
      m.set(key, w);
      return;
    }
    had.n += w.n;
    had.bytes += w.bytes;
    had.sure &&= w.sure;
    for (const th of w.threads) if (!had.threads.includes(th)) had.threads.push(th);
  };
  const text = (what: string, bytes: number) => [what, bytes ? fmtBytes(bytes) : ''].filter(Boolean).join(' · ');
  v.eps.forEach((r, k) => {
    const ep = shownAs[k];
    if (!ep) return;
    for (const [f, u] of r.fns) {
      const id = fnId(f);
      if (!id) continue;
      const ops = opsText(u.ops);
      if (u.out) put({ from: id, to: ep, n: u.out, bytes: u.bytesOut, threads: [...u.threads], text: text(ops, u.bytesOut), sure: true });
      if (u.in) put({ from: ep, to: id, n: u.in, bytes: u.bytesIn, threads: [...u.threads], text: text(ops, u.bytesIn), sure: true });
    }
  });
  // across processes: the function that sent (or connected) → the one that received it
  for (const l of v.links) {
    const { kind, label } = { kind: v.eps[l.client].kind, label: v.eps[l.server].label };
    for (const r of reachedOver(v, l)) {
      const from = fnId(r.from);
      const to = fnId(r.to);
      if (from && to && from !== to) put({ from, to, n: r.n, bytes: r.bytes, threads: r.threads, text: text(`${kind} ${label}`, r.bytes), sure: r.sure });
    }
  }
  return [...m.values()];
}

/** The ids of the trace's functions that are functions (or modules) of the graph, for wiring. */
function fnIdsOf(g: CodeGraph, tr: RunTrace): (f: number) => string | undefined {
  const kindOf = new Map(g.entities.map((e) => [e.id, e.kind]));
  return (f: number) => {
    const id = f >= 0 ? tr.fns[f]?.id : undefined;
    const k = id ? kindOf.get(id) : undefined;
    return id && (k === 'function' || k === 'namespace') ? id : undefined;
  };
}

/** The Outside endpoint of the graph each of the trace's (index into io.eps) is shown as. */
function shownIn(g: CodeGraph): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of g.outside ?? []) for (const i of e.run?.eps ?? []) out.set(i, e.id);
  return out;
}

/**
 * On a graph made by overlayIo: every pair the run used — function → endpoint, endpoint → function, client function →
 * server function — with its calls, bytes and threads, whether the code has the wire or the run added it.
 */
export function ioWires(g: CodeGraph, tr: RunTrace): IoWire[] {
  if (!tr.io?.eps.length) return [];
  const v = viewOf(tr);
  const byRun = shownIn(g);
  return wiresOf(v, v.eps.map((r) => byRun.get(r.eps[0]) ?? ''), fnIdsOf(g, tr));
}

/** What one function did on one thread along one wire: `n` times between `first` and `last`. */
export interface IoMove {
  from: string;
  to: string;
  fn: number;
  th: number;
  n: number;
  first: number;
  last: number;
  /** When, where the trace tells it (a move of what it does not tell has none): in time order. */
  at?: number[];
}

/**
 * On a graph made by overlayIo: the same pairs as ioWires, told apart by thread and with when they were used, for a
 * replay to show what goes out and comes in as it happens. The connections tell when each function moved something;
 * of the rest the trace keeps the first and the last time of each operation and how many there were.
 */
export function ioMoves(g: CodeGraph, tr: RunTrace): IoMove[] {
  const io = tr.io;
  if (!io?.eps.length) return [];
  const v = viewOf(tr);
  const byRun = shownIn(g);
  const fnId = fnIdsOf(g, tr);
  const out: IoMove[] = [];

  // what the connections tell of each row: how many of its calls, and when
  const timed = new Map<string, { n: number; at: number[] }>();
  const rowKey = (ep: number, dir: number, fn: number, th: number) => `${ep}|${dir}|${fn}|${th}`;
  for (const [c, dir, fn, th, n, , first, last] of io.flow ?? []) {
    const key = rowKey(io.conns![c].ep, dir, fn, th);
    const t = timed.get(key) ?? timed.set(key, { n: 0, at: [] }).get(key)!;
    t.n += n;
    t.at.push(first);
    if (last > first) t.at.push(last);
  }
  for (const t of timed.values()) t.at.sort((a, b) => a - b);

  for (const [fn, th, op, ep, n, , first, last] of io.rows) {
    const k = v.of[ep];
    const id = fnId(fn);
    const box = byRun.get(ep);
    if (k < 0 || !id || !box) continue;
    const dir = op === 'open' ? (v.eps[k].mode ?? 'r') : OUT_OPS.has(op) ? 'w' : 'r';
    const t = op === 'send' || op === 'recv' ? timed.get(rowKey(ep, op === 'send' ? 0 : 1, fn, th)) : undefined;
    const moves = [...(t ? [{ fn, th, n: t.n, first: t.at[0], last: t.at.at(-1)!, at: t.at }] : []), ...(n > (t?.n ?? 0) ? [{ fn, th, n: n - (t?.n ?? 0), first, last }] : [])];
    for (const m of moves) {
      if (dir !== 'r') out.push({ from: id, to: box, ...m });
      if (dir !== 'w') out.push({ from: box, to: id, ...m });
    }
  }
  movesAcross(v, io, fnId, out);
  return out;
}

/** ... and between the functions of two processes: when it was sent, as the connection tells, else as the rows do. */
function movesAcross(v: IoView, io: RunIo, fnId: (f: number) => string | undefined, out: IoMove[]): void {
  const told = new Map<string, IoMove>();
  const add = (from: number, to: number, th: number, n: number, t: number) => {
    const [a, b] = [fnId(from), fnId(to)];
    if (!a || !b || a === b) return;
    const key = `${from}|${to}|${th}`;
    const m = told.get(key) ?? told.set(key, { from: a, to: b, fn: from, th, n: 0, first: t, last: t, at: [] }).get(key)!;
    m.n += n;
    m.first = Math.min(m.first, t);
    m.last = Math.max(m.last, t);
    m.at!.push(t);
  };
  const { list, openings } = v.exchanges;
  for (const x of list) add(x.from, x.to, x.th, x.n, x.t);
  for (const o of openings) {
    // as ioWires: a function that also sends reaches the one that receives it, whose wire the connection opens
    const u = v.eps[o.client].fns.get(o.from);
    if (u && !did(u, SENDS)) add(o.from, o.to, o.th, 1, o.t);
  }
  for (const m of told.values()) m.at!.sort((a, b) => a - b);
  out.push(...told.values());

  // the wires the connections do not tell
  const rows = new Map<string, IoRow[]>();
  for (const r of io.rows) {
    if (!OUT_OPS.has(r[2])) continue;
    const key = `${v.of[r[3]]}|${r[0]}`;
    (rows.get(key) ?? rows.set(key, []).get(key)!).push(r);
  }
  for (const l of v.links) {
    for (const r of reachedOver(v, l)) {
      const [a, b] = [fnId(r.from), fnId(r.to)];
      if (r.told || !a || !b || a === b) continue;
      for (const [, th, , , n, , first, last] of rows.get(`${r.out ? l.client : l.server}|${r.from}`) ?? []) out.push({ from: a, to: b, fn: r.from, th, n, first, last });
    }
  }
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
}

/** "client tcp db:5432 ↑1.2 KB ↓3.4 KB · server tcp *:8080 ×5 · file data/out.txt (w) ↑200 B · 1 connection to a traced
 * server" — the busiest first. */
export function ioSummary(tr: RunTrace, max = 6): string | undefined {
  const eps = runEndpoints(tr);
  if (!eps.length) return undefined;
  const sorted = [...eps].sort((a, b) => b.bytesOut + b.bytesIn - (a.bytesOut + a.bytesIn) || b.calls - a.calls);
  const items = sorted.slice(0, max).map((r) => {
    const what = r.role === 'file' ? `file ${r.label}${r.mode ? ` (${r.mode})` : ''}` : `${r.role} ${r.kind} ${r.label}`;
    const moved = [r.bytesOut ? `↑${fmtBytes(r.bytesOut)}` : '', r.bytesIn ? `↓${fmtBytes(r.bytesIn)}` : ''].filter(Boolean).join(' ');
    const procs = r.procs.length && tr.procs ? ` [${someNames(r.procs.map((p) => tr.procs![p]?.name))}]` : '';
    return `${what}${procs} ${moved || `×${r.calls}`}${r.errors ? ` (${r.errors} failed)` : ''}`;
  });
  const more = eps.length - items.length;
  const links = runLinks(tr, eps).length;
  return items.join(' · ') + (more > 0 ? ` · +${more} more` : '') + (links ? ` · ${links} connection${links > 1 ? 's' : ''} to a traced server` : '') + (tr.io?.lost ? ` · ${tr.io.lost} not kept` : '');
}
