/**
 * Outside: what a program talks to beyond itself, from its code alone.
 *
 * The extractors record calls at the program's edge (extract/net-cpp.ts, extract/net-python.ts): sockets, HTTP
 * clients, servers, web routes, files opened, reads and writes, each with the socket, session or file it acts on
 * and its address or path followed back inside its function. Here, with the whole workspace linked:
 *
 *   addresses   names are looked up among the files' constants, parameters through the calls that pass them (one
 *               endpoint per address the callers give), environment variables and program arguments kept as such;
 *               a file's path the same way
 *   handles     a socket or a file is known by where it lives (a local, a parameter, a member, a module variable)
 *               and by its type (`tcp::socket&`, `std::ofstream log_`); what is accepted on a listening socket, or
 *               passed to another function, goes on to the same endpoint
 *   endpoints   one per role, protocol and address: servers the program connects or sends to, addresses it serves,
 *               files it opens
 *   wires       `net` relations: function → endpoint for connecting, sending, requesting and writing; endpoint →
 *               function for listening, accepting, receiving, reading and the handlers and routes serving what
 *               comes in
 *
 * A send or receive on a socket the code never ties to an address gets an endpoint of its own, "decided at run time".
 * A read or a write goes to what its handle turns out to be: a file's endpoint, a socket's, or nothing (a standard
 * stream, a string stream).
 */
import { familyOf, sameFamily, type Family } from '../../../shared/langs';
import { push } from '../../../shared/table';
import type { AddrExpr, AddrInfo, AddrStep, Endpoint, Entity, FileFacts, FileMode, Lang, NetProto, RawBoundary, RawConstant, RawObjectCall, RawPass, RawReturn, Relation, SockRef } from '../model';
import { cppHandleType, cppObjectCall } from '../extract/net-cpp-apis';
import { pyHandleType } from '../extract/net-python-apis';
import { dbFilePath, isFileScheme, parseUrl, schemeProto, withScheme } from '../urls';
import { HandOvers } from './handovers';
import { place, placeOf } from './places';
import { lastName, Program, type OutsideInput, type Site } from './program';

/** What a declared type says of a handle (`tcp::socket&`, `std::ofstream`, `socket.socket`): see `DECLARED_TYPES`. */
export interface HandleType {
  kind: 'socket' | 'file';
  proto?: NetProto;
  mode?: FileMode;
}

/** What a call on an object of a library's class does: it reaches the outside, or sets a part of the address the object connects to next. */
export type ObjectCall = { boundary: RawBoundary } | { part: 'host' | 'port' | 'path'; value: AddrExpr | undefined };

/** What the types a family's code declares, for parameters and members, tell of the outside. */
interface DeclaredTypes {
  handle: (type: string) => HandleType | undefined;
  /** For a scanner that leaves such calls to be told by a type declared elsewhere (`FileFacts.objectCalls`). */
  object?: (type: string, c: RawObjectCall) => ObjectCall | undefined;
}

const DECLARED_TYPES: Readonly<Record<Family, DeclaredTypes>> = {
  cc: { handle: cppHandleType, object: cppObjectCall },
  py: { handle: pyHandleType },
};

export interface Outside {
  endpoints: Endpoint[];
  relations: Relation[];
}

const CLIENT_ROLES = new Set(['connect', 'request']);
const OUT_ROLES = new Set(['connect', 'request', 'send']);
const MAX_SITES = 8;

export function findOutside(i: OutsideInput): Outside | undefined {
  const program = new Program(i);
  const sites: Site[] = [];
  for (const f of i.facts) {
    for (const b of f.boundaries ?? []) {
      const fn = i.entityOf(f, b.caller);
      if (fn) sites.push({ b, f, fn });
    }
  }
  sites.push(...objectSites(program));
  if (!sites.length) return undefined;
  return new OutsideFinder(program, sites).run();
}

/**
 * The calls on objects of a library's class whose type is declared elsewhere (`soci::session db_;` in a header, a
 * parameter): what the class's table says of them, as if the function had told the type. Parts of an address set one by
 * one (`db_.setHostName(h)`) go to the object's next connect.
 */
function objectSites(program: Program): Site[] {
  const { facts, entityOf } = program.input;
  const out: Site[] = [];
  for (const f of facts) {
    const parts = new Map<string, Pick<RawBoundary, 'host' | 'port' | 'path'>>();
    for (const c of f.objectCalls ?? []) {
      const fn = entityOf(f, c.caller);
      if (!fn) continue;
      const type = c.on.param !== undefined ? fn.params?.[c.on.param]?.type : c.on.self?.length === 1 ? program.classOf(fn)?.fields?.find((x) => x.name === c.on.self![0])?.type : undefined;
      const does = type ? DECLARED_TYPES[familyOf(f.lang)].object?.(type, c) : undefined;
      if (!does) continue;
      const object = `${c.caller}|${c.on.param ?? c.on.self!.join('.')}`;
      if ('part' in does) {
        const given = parts.get(object) ?? parts.set(object, {}).get(object)!;
        given[does.part] = does.value;
        continue;
      }
      const b = does.boundary;
      if (b.role === 'connect' && !b.host && !b.port && !b.url) Object.assign(b, parts.get(object));
      out.push({ b: { ...b, on: c.on }, f, fn });
    }
  }
  return out;
}

/** Rounds of handing handles over before giving up: each follows every hand-over once, and they end sooner. */
const FLOW_ROUNDS = 24;

class OutsideFinder {
  private endpoints = new Map<string, Endpoint>();
  private byId = new Map<string, Endpoint>();
  /** a socket's or a file's place → endpoint ids */
  private sockEnds = new Map<string, Set<string>>();
  private sockProto = new Map<string, NetProto>();
  /** handles made for a database the code names: the scheme of its addresses */
  private sockScheme = new Map<string, string>();
  /** places known to hold sockets, connections, sessions or web apps */
  private sockets = new Set<string>();
  /** places known to hold files (opened, or typed as file streams), with how they are opened when known */
  private files = new Map<string, FileMode | undefined>();
  /** where all of those go from there */
  private handOvers: HandOvers;
  private wires = new Map<string, Relation>();
  /** sites that made endpoints of their own address, and those endpoints */
  private made = new Map<Site, Set<string>>();
  /** sites whose bind only gives a client's socket an address of its own: nothing is served there */
  private localBinds = new Set<Site>();
  // made when first asked for, so that a large workspace costs a lookup per question and only the questions it raises
  private constants?: Map<string, { c: RawConstant; f: FileFacts }[]>;
  /** file path → what its functions know of the arguments they give, by line and argument */
  private argOrigins = new Map<string, Map<string, RawPass>>();
  /** function id → its first site making an address (`role: 'address'`) */
  private addressSite = new Map<string, Site>();
  /** class id → the sites of its methods making an address */
  private addressesIn?: Map<string, Site[]>;
  /** a member's place → the site that sets it from a parameter (`ip_(ip)`) */
  private setFrom?: Map<string, Site>;
  /** function id → what it returns that may be an address or a path */
  private returnsOf?: Map<string, { ret: RawReturn; f: FileFacts }>;

  constructor(
    private program: Program,
    private sites: Site[],
  ) {
    this.handOvers = new HandOvers(program, sites);
    for (const s of sites) if (s.b.role === 'address' && !this.addressSite.has(s.fn.id)) this.addressSite.set(s.fn.id, s);
    this.declaredHandles();
  }

  /** What types say: parameters and members that are sockets or files (`tcp::socket&`, `std::ofstream log_`). */
  private declaredHandles(): void {
    const known = new Map<Lang, Map<string, HandleType | undefined>>();
    const typeOf = (lang: Lang, type: string | undefined): HandleType | undefined => {
      if (!type) return undefined;
      const types = known.get(lang) ?? known.set(lang, new Map()).get(lang)!;
      if (!types.has(type)) types.set(type, DECLARED_TYPES[familyOf(lang)].handle(type));
      return types.get(type);
    };
    for (const e of this.program.input.entities.values()) {
      if (e.kind === 'function')
        e.params?.forEach((p, n) => {
          const h = typeOf(e.lang, p.type);
          if (h) this.typed(place('param', e.id, n), h);
        });
      else if (e.kind === 'class')
        for (const f of e.fields ?? []) {
          const h = f.name ? typeOf(e.lang, f.type) : undefined;
          if (h) this.typed(place('member', e.id, f.name), h);
        }
    }
  }

  run(): Outside | undefined {
    // what each handle is: a socket created, connected, accepted into; a file opened
    for (const s of this.sites) {
      const b = s.b;
      const into = b.role !== 'adopt' && b.into && this.key(b.into, s);
      if (into && b.role === 'open') this.typed(into, { kind: 'file', mode: b.mode });
      else if (into) {
        this.socket(into);
        // a connection made for a database named by the code (`QSqlDatabase::addDatabase("QPSQL")`): its protocol
        if (b.scheme) this.sockScheme.set(into, b.scheme);
        const proto = b.proto ?? (b.scheme ? schemeProto(`${b.scheme}://`) : undefined);
        if (proto) this.sockProto.set(into, proto);
      }
      // a call naming its handle tells what it is; a method only counts on what is known, a read or a write on either
      const on = b.on && !b.method && b.role !== 'adopt' && b.role !== 'read' && b.role !== 'write' ? this.key(b.on, s) : undefined;
      if (on && b.role === 'open') this.typed(on, { kind: 'file', mode: b.mode });
      else if (on && !this.files.has(on)) this.socket(on);
    }
    // HTTP through a stream (`http::write(stream, req)`): the stream's protocol
    for (const s of this.sites) {
      const k = s.b.proto === 'http' && s.b.on && (s.b.role === 'read' || s.b.role === 'write') ? this.key(s.b.on, s) : undefined;
      if (k && this.sockets.has(k) && (this.sockProto.get(k) ?? 'tcp') === 'tcp') this.sockProto.set(k, 'http');
    }
    this.flowSockets(); // a socket or a file passed on is one there too
    this.findLocalBinds();
    // endpoints from what gives an address or a path
    for (const s of this.sites) {
      const b = s.b;
      if (b.role === 'open') {
        this.openFile(s);
        continue;
      }
      if (this.localBinds.has(s)) {
        this.made.set(s, new Set());
        continue;
      }
      if (b.method && b.on && !this.sockets.has(this.key(b.on, s)!)) continue;
      if (b.role === 'route' || b.role === 'address' || b.role === 'adopt' || b.role === 'read' || b.role === 'write') continue;
      const server = b.role === 'listen';
      if (!(server || CLIENT_ROLES.has(b.role) || (b.role === 'send' && (b.host || b.port)))) continue;
      // the address made by a function it calls, or resolved by one calling it
      if (!b.host && !b.port && !b.url && (b.role === 'connect' || b.api === 'bind')) {
        const h = this.helperAddress(s) ?? (b.role === 'connect' ? this.callerAddress(s) : undefined);
        if (h) {
          const sock = b.on ? this.key(b.on, s) : undefined;
          const host = h.site.b.host && this.addr(h.site.b.host, h.site, { args: h.args, file: h.file, line: h.line, from: s.fn });
          const port = h.site.b.port && this.addr(h.site.b.port, h.site, { args: h.args, file: h.file, line: h.line, from: s.fn });
          const ep = this.endpoint(server ? 'server' : 'client', b.proto ?? (sock ? this.sockProto.get(sock) : undefined), host || undefined, port || undefined);
          if (sock) this.tie(sock, ep.id);
          this.wire(s, ep.id, server ? 'in' : 'out');
          this.made.set(s, new Set([ep.id]));
          continue;
        }
      }
      // a database kept in a file, opened by its name (Qt's `QSQLITE` and `setDatabaseName(path)`)
      if (b.role === 'connect' && b.path && !b.url && isFileScheme(this.schemeOf(s))) {
        const opened: Site = { ...s, b: { ...b, role: 'open', mode: 'rw' } };
        this.openFile(opened);
        this.made.set(s, this.made.get(opened) ?? new Set());
        continue;
      }
      if (!b.host && !b.port && !b.url) continue;
      // `conn.request("GET", "/x")` on a connection: the connection's endpoint, not one of its own
      if (b.method && !b.host && !b.port && !/:\/\//.test(this.urlShape(b.url, s))) continue;
      const sock = b.into ? this.key(b.into, s) : b.on ? this.key(b.on, s) : undefined;
      const mine = new Set<string>();
      for (const ep of this.addressed(s, server ? 'server' : 'client', sock)) {
        if (sock) this.tie(sock, ep.id);
        // a database file the connection opens: read and written
        if (ep.role === 'file') for (const dir of ['in', 'out'] as const) this.wire(s, ep.id, dir);
        else this.wire(s, ep.id, server ? 'in' : 'out');
        mine.add(ep.id);
      }
      this.made.set(s, mine);
    }
    // an acceptor the code never ties to an address: an endpoint of its own, decided at run time, which the
    // connections it accepts share
    this.flowEndpoints(); // (one bound in another function is tied)
    for (const s of this.sites) {
      const k = s.b.role === 'accept' && s.b.on ? this.key(s.b.on, s) : undefined;
      if (k && this.sockets.has(k) && !this.sockEnds.get(k)?.size) this.ends(k, 'server', this.sockProto.get(k));
    }
    // an accepted connection: the listening socket's endpoint
    for (let round = 0; round < FLOW_ROUNDS; round++) {
      let grew = false;
      for (const s of this.sites) {
        if (s.b.role !== 'accept' || !s.b.on || !s.b.into) continue;
        const from = this.sockEnds.get(this.key(s.b.on, s)!);
        const to = this.key(s.b.into, s)!;
        for (const ep of from ?? []) grew = this.tie(to, ep) || grew;
      }
      grew = this.flowEndpoints() || grew;
      if (!grew) break;
    }
    // what acts on a socket or a file: its endpoints, or one decided at run time
    for (const s of this.sites) {
      const b = s.b;
      if (!b.on || b.role === 'socket' || b.role === 'adopt' || b.role === 'address' || b.role === 'open') continue;
      const sock = this.key(b.on, s)!;
      // a read or a write, and sending or receiving on a file (an Asio file's `async_read_some`)
      if (b.role === 'read' || b.role === 'write' || ((b.role === 'recv' || b.role === 'send') && this.files.has(sock) && !this.sockets.has(sock))) {
        this.io(s, sock);
        continue;
      }
      if (b.method && !this.sockets.has(sock)) continue;
      if (b.role === 'route') {
        for (const ep of this.ends(sock, 'server', b.proto ?? 'http')) this.wire(s, ep, 'in', b.url?.value);
        continue;
      }
      if (this.made.has(s)) continue; // wired to the endpoint of its own address above
      const dir = OUT_ROLES.has(b.role) ? 'out' : 'in';
      const role = b.role === 'listen' || b.role === 'accept' ? 'server' : 'client';
      for (const ep of this.ends(sock, role, this.sockProto.get(sock))) this.wire(s, ep, dir);
    }
    // handlers serving what comes in: `start_server(handle, …)`, `TCPServer(…, Handler)`
    for (const s of this.sites) {
      if (!s.b.handler) continue;
      const sock = s.b.into ? this.key(s.b.into, s) : undefined;
      const ends = new Set([...(this.made.get(s) ?? []), ...((sock && this.sockEnds.get(sock)) || [])]);
      for (const h of this.handlers(s)) for (const ep of ends) this.wire({ ...s, fn: h }, ep, 'in');
    }
    if (!this.endpoints.size) return undefined;
    return { endpoints: [...this.endpoints.values()], relations: [...this.wires.values()] };
  }

  // -------------------------------------------------------------------------
  // sockets
  // -------------------------------------------------------------------------

  private key(r: SockRef, s: Pick<Site, 'f' | 'fn'>): string | undefined {
    return placeOf(this.program, r, s);
  }

  /** A handle whose type or making says what it is. */
  private typed(key: string, h: HandleType | undefined): void {
    if (h?.kind === 'socket') {
      this.socket(key);
      if (h.proto && !this.sockProto.has(key)) this.sockProto.set(key, h.proto);
    } else if (h?.kind === 'file' && (!this.files.has(key) || (h.mode && !this.files.get(key)))) this.file(key, h.mode);
  }

  private socket(key: string): void {
    this.sockets.add(key);
    this.handOvers.learn(key);
  }

  private file(key: string, mode: FileMode | undefined): void {
    this.files.set(key, mode);
    this.handOvers.learn(key);
  }

  /**
   * A read or a write through a handle: to the endpoints it is tied to (a file opened, a socket connected), or for a
   * socket tied to none one decided at run time. Nothing for a handle that is neither (a standard stream).
   */
  private io(s: Site, handle: string): void {
    const dir = s.b.role === 'write' || s.b.role === 'send' ? 'out' : 'in';
    const known = this.sockEnds.get(handle);
    if (known?.size) for (const ep of known) this.wire(s, ep, dir);
    else if (this.sockets.has(handle)) for (const ep of this.ends(handle, 'client', this.sockProto.get(handle))) this.wire(s, ep, dir);
  }

  private tie(sock: string, ep: string): boolean {
    const set = this.sockEnds.get(sock) ?? this.sockEnds.set(sock, new Set()).get(sock)!;
    if (set.has(ep)) return false;
    set.add(ep);
    this.handOvers.learn(sock);
    return true;
  }

  /**
   * Binds that only choose the address a socket connects from: to a port the system picks (0), or on a socket that
   * connects, with nothing listening or accepting on it wherever the code hands it. (A UDP socket with a port of its
   * own serves on it, whether or not it also connects.)
   */
  private findLocalBinds(): void {
    const binds = new Set(this.sites.filter((s) => s.b.role === 'listen' && s.b.on && s.b.api === 'bind' && !s.b.url));
    if (!binds.size) return;
    // the same socket under every name it is handed to
    const up = new Map<string, string>();
    const top = (k: string): string => {
      let r = k;
      while (up.has(r)) r = up.get(r)!;
      for (let x = k; x !== r; ) {
        const next = up.get(x)!;
        up.set(x, r);
        x = next;
      }
      return r;
    };
    for (const { from, to } of this.handOvers.all()) {
      const [a, b] = [top(from), top(to)];
      if (a !== b) up.set(a, b);
    }
    const connects = new Set<string>();
    const serves = new Set<string>();
    for (const s of this.sites) {
      if (!s.b.on || binds.has(s)) continue;
      const set = s.b.role === 'connect' ? connects : s.b.role === 'listen' || s.b.role === 'accept' ? serves : undefined;
      const k = set && this.key(s.b.on, s);
      if (k) set.add(top(k));
    }
    for (const s of binds) {
      const k = this.key(s.b.on!, s);
      if (!k || serves.has(top(k))) continue;
      if ((connects.has(top(k)) && this.sockProto.get(k) !== 'udp') || (s.b.port && this.addr(s.b.port, s).value === '0')) this.localBinds.add(s);
    }
  }

  private flowSockets(): void {
    for (let round = 0; round < FLOW_ROUNDS; round++) {
      let grew = false;
      for (const { from, to } of this.handOvers.all()) {
        if (this.sockets.has(from) && !this.sockets.has(to)) {
          this.socket(to);
          const p = this.sockProto.get(from);
          if (p) this.sockProto.set(to, p);
          grew = true;
        }
        if (this.files.has(from) && !this.files.has(to)) {
          this.file(to, this.files.get(from));
          grew = true;
        }
      }
      if (!grew) return;
    }
  }

  private flowEndpoints(): boolean {
    let grew = false;
    for (const { from, to } of this.handOvers.all()) for (const ep of this.sockEnds.get(from) ?? []) grew = this.tie(to, ep) || grew;
    return grew;
  }

  /** A socket's endpoints, or one decided at run time when the code never ties it to an address. */
  private ends(sock: string, role: Endpoint['role'], proto: NetProto | undefined): string[] {
    const known = this.sockEnds.get(sock);
    if (known?.size) return [...known];
    const ep = this.endpoint(role, proto, undefined, undefined, undefined, sock);
    this.tie(sock, ep.id);
    return [ep.id];
  }

  /** The `handle` / `do_GET` … methods of a handler class, or a handler function, by the name the code gives. */
  private handlers(s: Site): Entity[] {
    const name = s.b.handler!.split('.').pop()!;
    const out: Entity[] = [];
    for (const e of this.program.named(name)) {
      if (!sameFamily(e.lang, s.f.lang)) continue;
      if (e.kind === 'function') out.push(e);
      else if (e.kind === 'class')
        for (const m of this.program.inside(e.id)) if (m.kind === 'function' && /^(handle|do_[A-Z]+|setup|finish)$/.test(m.name)) out.push(m);
    }
    return out.slice(0, 12);
  }

  // -------------------------------------------------------------------------
  // addresses and endpoints
  // -------------------------------------------------------------------------

  /**
   * A connect or bind whose function does not make the address itself: the address a function it calls makes
   * (`sockaddr_in a = endpoint(ip_, port_)`), its parameters taken from that call.
   */
  private helperAddress(s: Site): { site: Site; args?: string[]; file?: string; line?: number } | undefined {
    for (const { r } of this.program.callsBy(s.fn.id)) {
      const helper = r.kind === 'call' ? this.addressSite.get(r.to) : undefined;
      if (!helper) continue;
      const call = (r.sites ?? []).find((x) => x.line <= s.b.line) ?? r.sites?.[0];
      return { site: helper, args: call?.args, file: call?.file, line: call?.line };
    }
    return undefined;
  }

  /**
   * A connect given its addresses by a caller (`asio::async_connect(socket_, endpoints)` with the endpoints resolved
   * in `main`, a few calls up), or by another method of its object (a resolve whose handler connects).
   */
  private callerAddress(s: Site): { site: Site; args?: string[]; file?: string; line?: number } | undefined {
    const seen = new Set<string>([s.fn.id]);
    let level = [s.fn.id];
    for (let depth = 0; depth < 3 && level.length; depth++) {
      const next: string[] = [];
      for (const id of level) {
        for (const { r } of this.program.callsTo(id)) {
          if (seen.has(r.from)) continue;
          seen.add(r.from);
          // made by the caller, or by a function it calls (`dial(sock, peer())`)
          const site = this.addressSite.get(r.from) ?? this.calledAddress(r.from, s.fn.id);
          if (site) return { site };
          next.push(r.from);
        }
      }
      level = next;
    }
    const cls = this.program.classOf(s.fn);
    const own = cls && this.addressesOf(cls);
    return own?.length === 1 ? { site: own[0] } : undefined;
  }

  /** The addresses the methods of a class make. */
  private addressesOf(cls: Entity): Site[] | undefined {
    if (!this.addressesIn) {
      this.addressesIn = new Map();
      for (const s of this.sites) {
        const c = s.b.role === 'address' ? this.program.classOf(s.fn) : undefined;
        if (c) push(this.addressesIn, c.id, s);
      }
    }
    return this.addressesIn.get(cls.id);
  }

  /** The database a call was told to use: its own, or the one its handle was made for. */
  private schemeOf(s: Site): string | undefined {
    const h = s.b.on ? this.key(s.b.on, s) : s.b.into ? this.key(s.b.into, s) : undefined;
    return s.b.scheme ?? (h ? this.sockScheme.get(h) : undefined);
  }

  /** What a URL looks like, its parts joined (`f"http://{HOST}:8080/x"`): enough to tell a full URL from a path. */
  private urlShape(x: AddrExpr | undefined, s: Site): string {
    if (!x) return '';
    if (x.value !== undefined || x.fallback !== undefined) return x.value ?? x.fallback!;
    const info = this.addr(x, s);
    return info.value ?? info.shown ?? '';
  }

  /** An address made by a function `fn` calls (not `except`, the function using it). */
  private calledAddress(fn: string, except: string): Site | undefined {
    for (const { r } of this.program.callsBy(fn)) {
      const site = r.kind === 'call' && r.to !== except ? this.addressSite.get(r.to) : undefined;
      if (site) return site;
    }
    return undefined;
  }

  /** The endpoints a connect / bind / request makes: one per address its callers give, at most a few. */
  private addressed(s: Site, role: Endpoint['role'], sock: string | undefined): Endpoint[] {
    const b = s.b;
    const params = [b.host, b.port, b.url].some(usesParam);
    const variants: ((x: AddrExpr | undefined) => AddrInfo | undefined)[] = [];
    const calls: ({ args?: string[]; file?: string; line?: number; from?: Entity } | undefined)[] = [];
    if (params) {
      for (const { r } of this.program.callsTo(s.fn.id).slice(0, MAX_SITES)) {
        const from = this.program.entity(r.from);
        for (const site of (r.sites ?? []).slice(0, MAX_SITES)) {
          const call = { args: site.args, file: site.file, line: site.line, from };
          variants.push((x) => (x ? this.addr(x, s, call) : undefined));
          calls.push(call);
        }
      }
    }
    if (!variants.length) {
      variants.push((x) => (x ? this.addr(x, s) : undefined));
      calls.push(undefined);
    }
    const out = new Map<string, Endpoint>();
    for (const [n, v] of variants.slice(0, MAX_SITES).entries()) {
      // an address handed over whole (a pair a function returns): its two parts
      const whole = b.host && !b.port && !b.url ? this.wholeAddress(b.host, s, calls[n]) : undefined;
      const host = whole ? whole.host : v(b.host);
      const port = whole ? whole.port : v(b.port);
      let url = v(b.url);
      // a connection string given without a scheme, for the database the library was told to use
      const sch = this.schemeOf(s);
      if (url?.value !== undefined && sch) url = { ...url, value: withScheme(url.value, sch) };
      // a database kept in a file (`sqlite:///state.db`): that file; one in memory: nothing outside
      const db = url?.value !== undefined ? dbFilePath(url.value) : undefined;
      if (db === null) continue;
      if (db !== undefined) {
        const ep = this.fileEndpoint({ value: db, steps: url!.steps });
        out.set(ep.id, ep);
        continue;
      }
      const proto = b.proto ?? (sock ? this.sockProto.get(sock) : undefined) ?? (url?.value ? schemeProto(url.value) : undefined) ?? (sch ? schemeProto(`${sch}://`) : undefined);
      const ep = this.endpoint(role, proto, host, port, url);
      out.set(ep.id, ep);
    }
    return [...out.values()];
  }

  /**
   * An address part: its value when the code has one, and the steps that told it. A parameter is followed into
   * the call (`call`) that gave it: a literal, a constant, what the calling function knows of that argument, or a
   * member of the caller set from a parameter of its own (`ip_(ip)` in a constructor), followed to where the object
   * is made.
   */
  private addr(x: AddrExpr, s: Site, call?: { args?: string[]; file?: string; line?: number; from?: Entity }, depth = 0): AddrInfo {
    const here: AddrStep[] = (x.via ?? []).map((v) => ({ text: v.text, kind: 'expr' as const, file: s.f.path, line: v.line }));
    const at = (kind: AddrStep['kind'], text = x.text): AddrStep => ({ text, kind, file: s.f.path, line: x.line });
    const dflt = (t: string) => `${t}${x.fallback !== undefined ? ` (default ${x.fallback})` : ''}`;
    if (x.value !== undefined) return { value: x.value, steps: [...here, at('literal')] };
    if (x.parts && depth < 8) {
      // built from parts: each followed like a whole; shown with what decides the parts not known
      const infos = x.parts.map((p) => this.addr(p, s, call, depth + 1));
      const known = infos.every((i) => i.value !== undefined);
      const value = known ? joinParts(infos.map((i) => i.value!), x.join) : undefined;
      // a part not known: what decides it (`$CACHE_DIR`, `argv[1]`, `{key}`), else the code giving it (`{day}`)
      const token = (i: AddrInfo, p: AddrExpr) => i.shown ?? (partText(i, false) !== '?' ? partText(i, false) : `{${clipText(p.text)}}`);
      const shown = known ? undefined : joinParts(infos.map((i, n) => i.value ?? token(i, x.parts![n])), x.join === 'add' ? 'concat' : x.join);
      return { value, shown, steps: [...here, ...infos.flatMap((i) => i.steps)] };
    }
    if (x.ret && depth < 8) {
      // what a function of the program returns: its return value, followed there
      const r = this.returned(x.ret, s, x.line);
      if (r?.ret.value) {
        const inner = this.addr(r.ret.value, r.site, r.call, depth + 1);
        return { ...inner, steps: [...here, at('expr', `${x.text} → ${r.site.fn.name}`), ...inner.steps] };
      }
    }
    if (x.env) return this.fromEnv(x.env, x.fallback, [...here, at('env', dflt(`$${x.env}`))]);
    if (x.argv !== undefined) return { steps: [...here, at('argv', `argv[${x.argv}]`)] };
    if (x.option) return { value: x.fallback, steps: [...here, at('argv', dflt(x.option))] };
    if (x.config) return { value: x.fallback, steps: [...here, at('config', dflt(`{${x.config}}`))] };
    if (x.param !== undefined && call?.args && depth < 4) {
      const a = call.args[x.param];
      const step: AddrStep = { text: `${s.fn.params?.[x.param]?.name ?? 'parameter'} = ${a ?? '?'}`, kind: 'param', file: call.file, line: call.line };
      if (a === undefined) return { steps: [...here, at('param'), step] };
      const lit = literal(a);
      if (lit !== undefined) return { value: lit, steps: [...here, step] };
      // what the calling function knows of that argument (`host` after `host = getenv("PEER")`)
      const known = this.argOrigin(call.file, call.line, x.param);
      const caller = known && this.program.input.entityOf(known.f, known.p.caller);
      if (known && caller) {
        const inner = this.addr(known.p.expr, { b: s.b, f: known.f, fn: caller }, undefined, depth + 1);
        return { value: inner.value, steps: [...here, step, ...inner.steps] };
      }
      const c = this.constant(a, call.file, s, depth);
      if (c) return { value: c.value, steps: [...here, step, ...c.steps] };
      const m = call.from && this.memberOrigin(call.from, a, depth + 1);
      if (m) return { value: m.value, steps: [...here, step, ...m.steps] };
      return { steps: [...here, step] };
    }
    if (x.param !== undefined) return { steps: [...here, at('param', `${s.fn.params?.[x.param]?.name ?? 'parameter'} (from its callers)`)] };
    if (x.name) {
      const c = this.constant(x.name, s.f.path, s, depth);
      if (c) return { value: c.value, steps: [...here, ...c.steps] };
    }
    if (x.self) {
      const m = this.memberOrigin(s.fn, x.self.join('.'), depth + 1);
      if (m) return { value: m.value, steps: [...here, ...m.steps] };
      return { steps: [...here, at('member', x.self.join('.'))] };
    }
    return { steps: [...here, at('expr')] };
  }

  /**
   * The function a call names (`peer()`, `self.peer()`, `cfg::data_dir()`) and what it returns: among the calls the
   * function makes, else the one function of that name returning something. With the call's arguments, for a
   * return value built from the function's parameters.
   */
  private returned(name: string, s: Site, line: number): { ret: RawReturn; site: Site; call?: { args?: string[]; file?: string; line?: number; from?: Entity } } | undefined {
    const last = lastName(name);
    for (const { r } of this.program.callsBy(s.fn.id)) {
      const fn = r.kind === 'call' ? this.program.entity(r.to) : undefined;
      const got = fn?.name === last ? this.returnedBy(fn) : undefined;
      if (!fn || !got) continue;
      const c = r.sites?.find((x) => x.line === line) ?? r.sites?.[0];
      return { ret: got.ret, site: { b: s.b, f: got.f, fn }, call: c && { args: c.args, file: c.file, line: c.line, from: s.fn } };
    }
    const named = this.program.named(last).filter((e) => e.kind === 'function' && this.returnedBy(e) && sameFamily(e.lang, s.f.lang));
    if (named.length !== 1) return undefined;
    const got = this.returnedBy(named[0])!;
    return { ret: got.ret, site: { b: s.b, f: got.f, fn: named[0] } };
  }

  /** What a function returns that may be an address or a path. */
  private returnedBy(fn: Entity): { ret: RawReturn; f: FileFacts } | undefined {
    if (!this.returnsOf) {
      this.returnsOf = new Map();
      const { facts, entityOf } = this.program.input;
      for (const f of facts) {
        for (const ret of f.returns ?? []) {
          const e = entityOf(f, ret.caller);
          if (e && !this.returnsOf.has(e.id)) this.returnsOf.set(e.id, { ret, f });
        }
      }
    }
    return this.returnsOf.get(fn.id);
  }

  /** What the calling function knows of an argument it gives (`host` after `host = getenv("PEER")`). */
  private argOrigin(file: string | undefined, line: number | undefined, arg: number): { p: RawPass; f: FileFacts } | undefined {
    const f = file !== undefined ? this.program.input.factsByPath.get(file) : undefined;
    if (!f) return undefined;
    let known = this.argOrigins.get(f.path);
    if (!known) {
      known = new Map((f.passes ?? []).map((p) => [`${p.line}|${p.arg}`, p]));
      this.argOrigins.set(f.path, known);
    }
    const p = known.get(`${line}|${arg}`);
    return p && { p, f };
  }

  /**
   * An address handed over whole as one value (`socket.create_connection(peer())`, `dial(peer())` with
   * `def dial(addr): socket.create_connection(addr)`): the host and port of what the function returns.
   */
  private wholeAddress(x: AddrExpr, s: Site, call?: { args?: string[]; file?: string; line?: number; from?: Entity }, depth = 0): { host?: AddrInfo; port?: AddrInfo } | undefined {
    if (depth > 4) return undefined;
    let name = x.ret;
    let at: Site = s;
    let line = x.line;
    if (!name && x.param !== undefined && call?.from) {
      // the argument the caller gave: a call there, or a local of the caller holding what one returned
      const known = this.argOrigin(call.file, call.line, x.param);
      const caller = call.from;
      const callerFacts = this.program.factsOf(caller);
      if (!callerFacts) return undefined;
      at = { b: s.b, f: callerFacts, fn: caller };
      line = call.line ?? line;
      name = known?.p.expr.ret ?? /^([A-Za-z_][\w.:>-]*)\s*\(.*\)$/s.exec(call.args?.[x.param]?.trim() ?? '')?.[1];
    }
    if (!name) return undefined;
    const r = this.returned(name, at, line);
    if (!r?.ret.host && !r?.ret.port) return undefined;
    return { host: r.ret.host && this.addr(r.ret.host, r.site, r.call, depth + 1), port: r.ret.port && this.addr(r.ret.port, r.site, r.call, depth + 1) };
  }

  /** A member of `fn`'s class set from a parameter (`ip_(ip)`, `self.host = host`): that parameter where the object
   *  is made, or where the setting method is called. */
  private memberOrigin(fn: Entity, member: string, depth: number): AddrInfo | undefined {
    const m = /^(?:this->|self\.)?([A-Za-z_][\w.]*)$/.exec(member.trim());
    const cls = m && this.program.classOf(fn);
    if (!m || !cls || depth > 4) return undefined;
    const set = this.setFromParameter(place('member', cls.id, m[1]));
    if (set?.b.on?.param === undefined) return undefined;
    const step: AddrStep = { text: set.b.api, kind: 'member', file: set.f.path, line: set.b.line };
    for (const { r } of this.program.callsTo(set.fn.id)) {
      const from = this.program.entity(r.from);
      for (const site of r.sites ?? []) {
        const info = this.addr({ text: m[1], param: set.b.on.param, line: set.b.line }, set, { args: site.args, file: site.file, line: site.line, from }, depth + 1);
        if (info.value !== undefined || info.steps.some((x) => x.kind !== 'param' && x.kind !== 'expr')) return { value: info.value, steps: [step, ...info.steps] };
      }
    }
    return { steps: [step] };
  }

  /** The site that sets a member from a parameter, the first of several. */
  private setFromParameter(member: string): Site | undefined {
    if (!this.setFrom) {
      this.setFrom = new Map();
      for (const s of this.sites) {
        if (s.b.role !== 'adopt' || s.b.on?.param === undefined || !s.b.into?.self) continue;
        const cls = this.program.classOf(s.fn);
        const key = cls && place('member', cls.id, s.b.into.self.join('.'));
        if (key && !this.setFrom.has(key)) this.setFrom.set(key, s);
      }
    }
    return this.setFrom.get(member);
  }

  /**
   * An environment variable: the value the compose services give it when they agree (`$PEER_HOST = 10.0.0.7` in
   * compose.yaml), else the code's default, with every service's value as a step.
   */
  private fromEnv(name: string, fallback: string | undefined, steps: AddrStep[]): AddrInfo {
    const set = this.program.input.env?.get(name);
    if (!set?.length) return { value: fallback, steps };
    const values = [...new Set(set.map((v) => v.value))];
    const more = set.map((v): AddrStep => ({ text: `$${name} = ${v.value} (${v.service})`, kind: 'env', file: v.file, line: v.line }));
    return { value: values.length === 1 ? values[0] : fallback, steps: [...steps, ...more] };
  }

  /** A constant by name: the file's own first, then the one of that name elsewhere. */
  private constant(name: string, file?: string, s?: Site, depth = 0): AddrInfo | undefined {
    if (!this.constants) {
      this.constants = new Map();
      for (const f of this.program.input.facts) for (const c of f.constants ?? []) push(this.constants, c.name, { c, f });
    }
    const list = this.constants.get(name);
    if (!list?.length) return undefined;
    const { c, f } = list.find((x) => x.f.path === file) ?? list[0];
    const step: AddrStep = { text: name + (c.value !== undefined ? ` = ${c.value}` : ''), kind: 'constant', file: f.path, line: c.line };
    if (c.value !== undefined) return { value: c.value, steps: [step] };
    if (c.expr?.env)
      return this.fromEnv(c.expr.env, c.expr.fallback, [step, { text: `$${c.expr.env}${c.expr.fallback !== undefined ? ` (default ${c.expr.fallback})` : ''}`, kind: 'env', file: f.path, line: c.line }]);
    if (c.expr?.argv !== undefined) return { steps: [step, { text: `argv[${c.expr.argv}]`, kind: 'argv', file: f.path, line: c.line }] };
    if (c.expr?.option) return { value: c.expr.fallback, steps: [step, { text: `${c.expr.option}${c.expr.fallback !== undefined ? ` (default ${c.expr.fallback})` : ''}`, kind: 'argv', file: f.path, line: c.line }] };
    if (c.expr?.config) return { value: c.expr.fallback, steps: [step, { text: `{${c.expr.config}}${c.expr.fallback !== undefined ? ` (default ${c.expr.fallback})` : ''}`, kind: 'config', file: f.path, line: c.line }] };
    // built from parts, another constant, what a function returns: followed like any address, in its file
    if (c.expr && s && depth < 8 && (c.expr.parts || c.expr.ret || (c.expr.name && c.expr.name !== name))) {
      const inner = this.addr(c.expr, { b: s.b, f, fn: s.fn }, undefined, depth + 1);
      return { value: inner.value, shown: inner.shown, steps: [step, ...inner.steps] };
    }
    return { steps: [step] };
  }

  /** A file opened: its endpoint (one per path the callers give), wired in for reading and out for writing. */
  private openFile(s: Site): void {
    const b = s.b;
    const handle = b.into ? this.key(b.into, s) : b.on ? this.key(b.on, s) : undefined;
    // `x.open(path)` on what is not a file stream (an acceptor, a window)
    if (b.method && (!handle || !this.files.has(handle))) return;
    const mode = b.mode ?? (handle ? this.files.get(handle) : undefined) ?? 'rw';
    const variants: (AddrInfo | undefined)[] = [];
    if (usesParam(b.path)) {
      for (const { r } of this.program.callsTo(s.fn.id).slice(0, MAX_SITES)) {
        const from = this.program.entity(r.from);
        for (const site of (r.sites ?? []).slice(0, MAX_SITES)) variants.push(this.addr(b.path!, s, { args: site.args, file: site.file, line: site.line, from }));
      }
    }
    if (!variants.length) variants.push(b.path && this.addr(b.path, s));
    const mine = new Set<string>();
    for (const v of variants.slice(0, MAX_SITES)) {
      const ep = this.fileEndpoint(v, handle);
      if (mine.has(ep.id)) continue;
      mine.add(ep.id);
      if (handle) this.tie(handle, ep.id);
      if (mode !== 'w') this.wire(s, ep.id, 'in');
      if (mode !== 'r') this.wire(s, ep.id, 'out');
    }
    this.made.set(s, mine);
  }

  /** One endpoint per path (or per handle, when nothing tells the path). */
  private fileEndpoint(path: AddrInfo | undefined, handle?: string): Endpoint {
    const label = partText(path, false) || '?';
    const unknown = path?.value === undefined;
    const key = `file|${label}${unknown && label === '?' && handle ? '|' + handle : ''}`;
    let ep = this.endpoints.get(key);
    if (!ep) {
      const steps = path?.steps ?? [];
      const conf: Endpoint['conf'] = unknown ? 'unknown' : steps.some((x) => x.kind === 'env' || x.kind === 'argv' || x.kind === 'config') ? 'likely' : 'known';
      ep = { id: `net:${this.endpoints.size}`, label, role: 'file', path, conf };
      this.endpoints.set(key, ep);
      this.byId.set(ep.id, ep);
    }
    return ep;
  }

  /** One endpoint per role, protocol and address (or per socket, when nothing tells the address). */
  private endpoint(role: Endpoint['role'], proto: NetProto | undefined, host?: AddrInfo, port?: AddrInfo, url?: AddrInfo, sock?: string): Endpoint {
    // a URL known in part (`f"https://api.example.com/{path}"`): its host and port, when those parts are known
    const fromShown = url?.value === undefined && url?.shown ? parseUrl(url.shown) : undefined;
    const u = url?.value ? parseUrl(url.value) : fromShown && !/[?{}$]/.test(fromShown.host + fromShown.port) ? fromShown : undefined;
    // the URL's scheme says more than the library's protocol: `https://` on an HTTP client
    if (u?.proto && (!proto || (proto === 'http' && u.proto === 'https') || (proto === 'ws' && u.proto === 'wss'))) proto = u.proto;
    const hostText = u ? (/^(?:0\.0\.0\.0|::|\[::\]|\*)?$/.test(u.host) ? '*' : u.host) : partText(host, true);
    const portText = u ? u.port : partText(port, false);
    // an IPv6 address in brackets before its port, as in a URL: `[::1]:7000`
    const hostShown = portText && /^[\da-f.]*:[\da-f:.]*$/i.test(hostText) ? `[${hostText}]` : hostText;
    const label = url && !u ? partText(url, true) : `${hostShown}${portText ? ':' + portText : ''}`;
    const unknown = (host?.value === undefined && !u?.host && url?.value === undefined) || (!!port && port.value === undefined && !u);
    const key = `${role}|${proto ?? ''}|${label}${unknown && label.includes('?') && sock ? '|' + sock : ''}`;
    let ep = this.endpoints.get(key);
    if (!ep) {
      const steps = [host, port, url].flatMap((a) => a?.steps ?? []);
      const conf: Endpoint['conf'] = unknown ? 'unknown' : steps.some((x) => x.kind === 'env' || x.kind === 'argv' || x.kind === 'config') ? 'likely' : 'known';
      ep = { id: `net:${this.endpoints.size}`, label, role, proto, host, port, url, conf };
      this.endpoints.set(key, ep);
      this.byId.set(ep.id, ep);
    }
    return ep;
  }

  private wire(s: Site, ep: string, dir: 'in' | 'out', detail?: string): void {
    const [from, to] = dir === 'out' ? [s.fn.id, ep] : [ep, s.fn.id];
    // a file: read, written or both, by what is wired to it
    const e = this.byId.get(ep);
    if (e?.role === 'file') e.access = e.access === (dir === 'in' ? 'w' : 'r') || e.access === 'rw' ? 'rw' : dir === 'in' ? 'r' : 'w';
    const k = `${from}|${to}`;
    let r = this.wires.get(k);
    if (!r) {
      r = { kind: 'net', from, to, conf: 'exact', count: 0, sites: [], via: s.b.api };
      this.wires.set(k, r);
    }
    r.count++;
    if (r.sites!.length < MAX_SITES) r.sites!.push({ file: s.f.path, line: s.b.line, args: [detail ? `${s.b.api} ${detail}` : s.b.api] });
  }
}

/** A host or port as shown: its value (`*` for any address), else what decides it (`$PEER`, `argv[1]`), else `?`. */
function partText(a: AddrInfo | undefined, host: boolean): string {
  if (!a) return host ? '?' : '';
  if (a.value !== undefined) return host && (a.value === '' || a.value === '0.0.0.0' || a.value === '::') ? '*' : a.value;
  if (a.shown !== undefined) return a.shown;
  const last = a.steps[a.steps.length - 1];
  if (last?.kind === 'env' || last?.kind === 'argv' || last?.kind === 'config') return last.text.split(' ')[0];
  return '?';
}

function literal(a: string): string | undefined {
  const m = /^(?:b|f|r|u)?(["'])(.*)\1$/s.exec(a);
  if (m) return m[2];
  if (/^\d+$/.test(a)) return a;
  return undefined;
}

/** Code shown in a label, short. */
function clipText(t: string): string {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length > 24 ? s.slice(0, 23) + '…' : s;
}

/** An address or a path depending on a parameter of its function, itself or in a part: one per caller. */
function usesParam(x: AddrExpr | undefined): boolean {
  return !!x && (x.param !== undefined || !!x.parts?.some(usesParam));
}

/** Parts of a value joined as the code joins them (see `AddrExpr.join`). */
function joinParts(values: string[], join: AddrExpr['join']): string {
  if (join === 'add' && values.length && values.every((v) => /^-?\d+$/.test(v))) return String(values.reduce((a, v) => a + Number(v), 0));
  if (join !== 'path') return values.join('');
  let out = '';
  for (const v of values) out = v.startsWith('/') || !out ? v : `${out.replace(/(?<!\/)\/+$/, '')}/${v.replace(/^\/+/, '')}`;
  return out;
}
