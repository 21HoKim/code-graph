/**
 * Outside: what a program talks to beyond itself, from its code alone.
 *
 * The extractors record calls at the network edge (extract/net-cpp.ts, extract/net-python.ts): sockets, HTTP
 * clients, servers, web routes, each with the socket or session it acts on and its address followed back inside
 * its function. Here, with the whole workspace linked:
 *
 *   addresses   names are looked up among the files' constants, parameters through the calls that pass them (one
 *               endpoint per address the callers give), environment variables and program arguments kept as such
 *   sockets     a socket is known by where it lives (a local, a parameter, a member, a module variable); what is
 *               accepted on a listening socket, or passed to another function, goes on to the same endpoint
 *   endpoints   one per role, protocol and address: servers the program connects or sends to, addresses it serves
 *   wires       `net` relations: function → endpoint for connecting, sending and requesting; endpoint → function
 *               for listening, accepting, receiving and the handlers and routes serving what comes in
 *
 * A send or receive on a socket the code never ties to an address gets an endpoint of its own, "decided at run time".
 */
import type { AddrExpr, AddrInfo, AddrStep, Endpoint, Entity, FileFacts, NetProto, RawBoundary, RawConstant, RawPass, Relation, SockRef } from './model';

export interface OutsideInput {
  facts: FileFacts[];
  entities: Map<string, Entity>;
  /** The entity a function key of a file stands for ('' = the file's own code: a Python module). */
  entityOf(f: FileFacts, key: string): Entity | undefined;
  /** Resolved calls, to follow parameters back to their callers and sockets on to their callees. */
  calls: Relation[];
}

export interface Outside {
  endpoints: Endpoint[];
  relations: Relation[];
}

interface Site {
  b: RawBoundary;
  f: FileFacts;
  fn: Entity;
}

const CLIENT_ROLES = new Set(['connect', 'request']);
const OUT_ROLES = new Set(['connect', 'request', 'send']);
const MAX_SITES = 8;

export function findOutside(i: OutsideInput): Outside | undefined {
  const sites: Site[] = [];
  for (const f of i.facts) {
    for (const b of f.boundaries ?? []) {
      const fn = i.entityOf(f, b.caller);
      if (fn) sites.push({ b, f, fn });
    }
  }
  if (!sites.length) return undefined;
  return new OutsideFinder(i, sites).run();
}

class OutsideFinder {
  private constants = new Map<string, { c: RawConstant; f: FileFacts }[]>();
  /** what a call's argument is known to be: file|line|index → its origin, and the calling function's site */
  private argOrigins = new Map<string, { p: RawPass; f: FileFacts }>();
  private callers = new Map<string, Relation[]>();
  private endpoints = new Map<string, Endpoint>();
  /** socket identity → endpoint ids */
  private sockEnds = new Map<string, Set<string>>();
  private sockProto = new Map<string, NetProto>();
  /** identities known to be sockets, connections, sessions or web apps */
  private sockets = new Set<string>();
  private wires = new Map<string, Relation>();
  /** sites that made endpoints of their own address, and those endpoints */
  private made = new Map<Site, Set<string>>();

  constructor(
    private i: OutsideInput,
    private sites: Site[],
  ) {
    for (const f of i.facts) for (const c of f.constants ?? []) (this.constants.get(c.name) ?? this.constants.set(c.name, []).get(c.name)!).push({ c, f });
    for (const f of i.facts) for (const p of f.passes ?? []) this.argOrigins.set(`${f.path}|${p.line}|${p.arg}`, { p, f });
    for (const r of i.calls) {
      if (r.kind === 'call' || r.kind === 'spawn') (this.callers.get(r.to) ?? this.callers.set(r.to, []).get(r.to)!).push(r);
      // `Peer(host)`: its constructor's caller
      if (r.kind === 'instantiate')
        for (const c of this.constructors(r.to)) (this.callers.get(c.id) ?? this.callers.set(c.id, []).get(c.id)!).push({ ...r, to: c.id, kind: 'call' });
    }
  }

  run(): Outside | undefined {
    // what each socket is: created, connected, accepted into
    for (const s of this.sites) {
      const into = s.b.role !== 'adopt' && s.b.into && this.key(s.b.into, s);
      if (into) {
        this.sockets.add(into);
        if (s.b.proto) this.sockProto.set(into, s.b.proto);
      }
      if (s.b.on && !s.b.method && s.b.role !== 'adopt') this.sockets.add(this.key(s.b.on, s)!);
    }
    this.flowSockets(); // a socket passed on is a socket there too
    // endpoints from what gives an address
    for (const s of this.sites) {
      const b = s.b;
      if (b.method && b.on && !this.sockets.has(this.key(b.on, s)!)) continue;
      if (b.role === 'route' || b.role === 'address' || b.role === 'adopt') continue;
      const server = b.role === 'listen';
      if (!(server || CLIENT_ROLES.has(b.role) || (b.role === 'send' && (b.host || b.port)))) continue;
      // the address made by a function it calls
      if (!b.host && !b.port && !b.url && (b.role === 'connect' || b.api === 'bind')) {
        const h = this.helperAddress(s);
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
      if (!b.host && !b.port && !b.url) continue;
      // `conn.request("GET", "/x")` on a connection: the connection's endpoint, not one of its own
      if (b.method && !b.host && !b.port && !/:\/\//.test(b.url?.value ?? '')) continue;
      const sock = b.into ? this.key(b.into, s) : b.on ? this.key(b.on, s) : undefined;
      const mine = new Set<string>();
      for (const ep of this.addressed(s, server ? 'server' : 'client', sock)) {
        if (sock) this.tie(sock, ep.id);
        this.wire(s, ep.id, server ? 'in' : 'out');
        mine.add(ep.id);
      }
      this.made.set(s, mine);
    }
    // an accepted connection: the listening socket's endpoint
    for (let round = 0; round < 4; round++) {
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
    // what acts on a socket: its endpoints, or one decided at run time
    for (const s of this.sites) {
      const b = s.b;
      if (!b.on || b.role === 'socket' || b.role === 'adopt' || b.role === 'address') continue;
      const sock = this.key(b.on, s)!;
      if (b.method && !this.sockets.has(sock)) continue;
      if (b.role === 'route') {
        for (const ep of this.ends(sock, s, 'server', b.proto ?? 'http')) this.wire(s, ep, 'in', b.url?.value);
        continue;
      }
      if (this.made.has(s)) continue; // wired to the endpoint of its own address above
      const dir = OUT_ROLES.has(b.role) ? 'out' : 'in';
      const role = b.role === 'listen' || b.role === 'accept' ? 'server' : 'client';
      for (const ep of this.ends(sock, s, role, this.sockProto.get(sock))) this.wire(s, ep, dir);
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

  /** Where a socket lives, as one key across the workspace. */
  private key(r: SockRef, s: { f: FileFacts; fn: Entity }): string | undefined {
    if (r.param !== undefined) return `P|${s.fn.id}|${r.param}`;
    if (r.local !== undefined) return `L|${s.fn.id}|${r.local}`;
    if (r.global !== undefined) return `G|${s.f.path}|${r.global}`;
    if (r.self?.length) {
      const cls = this.classOf(s.fn);
      return cls ? `M|${cls.id}|${r.self.join('.')}` : `G|${s.f.path}|${r.self.join('.')}`;
    }
    return undefined;
  }

  private constructors(cls: string): Entity[] {
    const c = this.i.entities.get(cls);
    if (c?.kind !== 'class') return [];
    return [...this.i.entities.values()].filter((e) => e.parent === cls && e.kind === 'function' && (e.sub === 'ctor' || e.name === '__init__' || e.name === c.name));
  }

  private classOf(e: Entity | undefined): Entity | undefined {
    for (let p = e?.parent ? this.i.entities.get(e.parent) : undefined; p; p = p.parent ? this.i.entities.get(p.parent) : undefined) if (p.kind === 'class') return p;
    return undefined;
  }

  private tie(sock: string, ep: string): boolean {
    const set = this.sockEnds.get(sock) ?? this.sockEnds.set(sock, new Set()).get(sock)!;
    if (set.has(ep)) return false;
    set.add(ep);
    return true;
  }

  /**
   * A socket passed to another function (`handle(c)`, `self.serve(conn)`) is that function's parameter there: the
   * same socket, with the same endpoints; a member taking a parameter (`fd_(fd)`, `self.sock = sock`) is it too.
   */
  private passes(): { from: string; to: string }[] {
    const out: { from: string; to: string }[] = [];
    for (const s of this.sites) {
      if (s.b.role !== 'adopt' || !s.b.on || !s.b.into) continue;
      const from = this.key(s.b.on, s);
      const to = this.key(s.b.into, s);
      if (from && to) out.push({ from, to });
    }
    const known = new Set([...this.sockets, ...this.sockEnds.keys()]);
    for (const list of this.callers.values()) {
      for (const r of list) {
        const caller = this.i.entities.get(r.from);
        const callee = this.i.entities.get(r.to);
        if (!caller || !callee) continue;
        const f = this.factsOf(caller);
        if (!f) continue;
        for (const site of r.sites ?? []) {
          // a thread started on a function: its arguments are the last ones (`std::thread(&S::handle, this, c)`)
          const args = r.kind === 'spawn' ? (site.args ?? []).slice(-(callee.params?.length ?? 0) || Infinity) : (site.args ?? []);
          args.forEach((a, i) => {
            const from = this.argKey(a.trim(), caller, f, known);
            if (from) out.push({ from, to: `P|${callee.id}|${i}` });
          });
        }
      }
    }
    return out;
  }

  /** A call argument naming a socket of the caller: a parameter, a local, a member, a file or module variable. */
  private argKey(a: string, fn: Entity, f: FileFacts, known: Set<string>): string | undefined {
    // casts and address-of around it: `(void *)(intptr_t)c`, `&conn`, `std::move(s)`
    a = a.replace(/^(\([^()]*\)\s*)+/, '').replace(/^[&*]\s*/, '').replace(/^std::move\((.*)\)$/, '$1').trim();
    const m = /^(?:(this->|self\.)?([A-Za-z_]\w*))$/.exec(a);
    if (!m) return undefined;
    const name = m[2];
    const cands: string[] = [];
    if (m[1]) {
      const cls = this.classOf(fn);
      if (cls) cands.push(`M|${cls.id}|${name}`);
    } else {
      const p = (fn.params ?? []).findIndex((x) => x.name === name);
      if (p >= 0) cands.push(`P|${fn.id}|${p}`);
      cands.push(`L|${fn.id}|${name}`);
      const cls = this.classOf(fn);
      if (cls) cands.push(`M|${cls.id}|${name}`);
      cands.push(`G|${f.path}|${name}`);
    }
    return cands.find((k) => known.has(k));
  }

  private flowSockets(): void {
    for (let round = 0; round < 4; round++) {
      let grew = false;
      for (const { from, to } of this.passes()) {
        if (this.sockets.has(from) && !this.sockets.has(to)) {
          this.sockets.add(to);
          const p = this.sockProto.get(from);
          if (p) this.sockProto.set(to, p);
          grew = true;
        }
      }
      if (!grew) return;
    }
  }

  private flowEndpoints(): boolean {
    let grew = false;
    for (const { from, to } of this.passes()) for (const ep of this.sockEnds.get(from) ?? []) grew = this.tie(to, ep) || grew;
    return grew;
  }

  /** A socket's endpoints, or one decided at run time when the code never ties it to an address. */
  private ends(sock: string, s: Site, role: Endpoint['role'], proto: NetProto | undefined): string[] {
    const known = this.sockEnds.get(sock);
    if (known?.size) return [...known];
    const ep = this.endpoint(role, proto, undefined, undefined, undefined, sock);
    this.tie(sock, ep.id);
    void s;
    return [ep.id];
  }

  /** The `handle` / `do_GET` … methods of a handler class, or a handler function, by the name the code gives. */
  private handlers(s: Site): Entity[] {
    const name = s.b.handler!.split('.').pop()!;
    const out: Entity[] = [];
    for (const e of this.i.entities.values()) {
      if (e.name !== name || (e.lang === 'python') !== (s.f.lang === 'python')) continue;
      if (e.kind === 'function') out.push(e);
      else if (e.kind === 'class')
        for (const m of this.i.entities.values()) if (m.parent === e.id && m.kind === 'function' && /^(handle|do_[A-Z]+|setup|finish)$/.test(m.name)) out.push(m);
    }
    return out.slice(0, 12);
  }

  private factsOf(e: Entity): FileFacts | undefined {
    const file = e.def?.file ?? e.decl?.file;
    return file ? this.i.facts.find((f) => f.path === file) : undefined;
  }

  // -------------------------------------------------------------------------
  // addresses and endpoints
  // -------------------------------------------------------------------------

  /**
   * A connect or bind whose function does not make the address itself: the address a function it calls makes
   * (`sockaddr_in a = endpoint(ip_, port_)`), its parameters taken from that call.
   */
  private helperAddress(s: Site): { site: Site; args?: string[]; file?: string; line?: number } | undefined {
    for (const r of this.i.calls) {
      if (r.kind !== 'call' || r.from !== s.fn.id) continue;
      const helper = this.sites.find((x) => x.b.role === 'address' && x.fn.id === r.to);
      if (!helper) continue;
      const call = (r.sites ?? []).find((x) => x.line <= s.b.line) ?? r.sites?.[0];
      return { site: helper, args: call?.args, file: call?.file, line: call?.line };
    }
    return undefined;
  }

  /** The endpoints a connect / bind / request makes: one per address its callers give, at most a few. */
  private addressed(s: Site, role: Endpoint['role'], sock: string | undefined): Endpoint[] {
    const b = s.b;
    const params = [b.host, b.port, b.url].some((x) => x?.param !== undefined);
    const variants: ((x: AddrExpr | undefined) => AddrInfo | undefined)[] = [];
    if (params) {
      for (const r of (this.callers.get(s.fn.id) ?? []).slice(0, MAX_SITES)) {
        const from = this.i.entities.get(r.from);
        for (const site of (r.sites ?? []).slice(0, MAX_SITES)) variants.push((x) => (x ? this.addr(x, s, { args: site.args, file: site.file, line: site.line, from }) : undefined));
      }
    }
    if (!variants.length) variants.push((x) => (x ? this.addr(x, s) : undefined));
    const out = new Map<string, Endpoint>();
    for (const v of variants.slice(0, MAX_SITES)) {
      const host = v(b.host);
      const port = v(b.port);
      const url = v(b.url);
      const proto = b.proto ?? (sock ? this.sockProto.get(sock) : undefined) ?? (url?.value ? schemeProto(url.value) : undefined);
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
    if (x.env) return { value: x.fallback, steps: [...here, at('env', dflt(`$${x.env}`))] };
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
      const known = this.argOrigins.get(`${call.file}|${call.line}|${x.param}`);
      const caller = known && this.i.entityOf(known.f, known.p.caller);
      if (known && caller) {
        const inner = this.addr(known.p.expr, { b: s.b, f: known.f, fn: caller }, undefined, depth + 1);
        return { value: inner.value, steps: [...here, step, ...inner.steps] };
      }
      const c = this.constant(a, call.file);
      if (c) return { value: c.value, steps: [...here, step, ...c.steps] };
      const m = call.from && this.memberOrigin(call.from, a, depth + 1);
      if (m) return { value: m.value, steps: [...here, step, ...m.steps] };
      return { steps: [...here, step] };
    }
    if (x.param !== undefined) return { steps: [...here, at('param', `${s.fn.params?.[x.param]?.name ?? 'parameter'} (from its callers)`)] };
    if (x.name) {
      const c = this.constant(x.name, s.f.path);
      if (c) return { value: c.value, steps: [...here, ...c.steps] };
    }
    if (x.self) {
      const m = this.memberOrigin(s.fn, x.self.join('.'), depth + 1);
      if (m) return { value: m.value, steps: [...here, ...m.steps] };
      return { steps: [...here, at('member', x.self.join('.'))] };
    }
    return { steps: [...here, at('expr')] };
  }

  /** A member of `fn`'s class set from a parameter (`ip_(ip)`, `self.host = host`): that parameter where the object
   *  is made, or where the setting method is called. */
  private memberOrigin(fn: Entity, member: string, depth: number): AddrInfo | undefined {
    const m = /^(?:this->|self\.)?([A-Za-z_][\w.]*)$/.exec(member.trim());
    const cls = m && this.classOf(fn);
    if (!m || !cls || depth > 4) return undefined;
    const set = this.sites.find((x) => x.b.role === 'adopt' && x.b.into?.self?.join('.') === m[1] && this.classOf(x.fn)?.id === cls.id);
    if (set?.b.on?.param === undefined) return undefined;
    const step: AddrStep = { text: set.b.api, kind: 'member', file: set.f.path, line: set.b.line };
    for (const r of this.callers.get(set.fn.id) ?? []) {
      const from = this.i.entities.get(r.from);
      for (const site of r.sites ?? []) {
        const info = this.addr({ text: m[1], param: set.b.on.param, line: set.b.line }, set, { args: site.args, file: site.file, line: site.line, from }, depth + 1);
        if (info.value !== undefined || info.steps.some((x) => x.kind !== 'param' && x.kind !== 'expr')) return { value: info.value, steps: [step, ...info.steps] };
      }
    }
    return { steps: [step] };
  }

  /** A constant by name: the file's own first, then the one of that name elsewhere. */
  private constant(name: string, file?: string): AddrInfo | undefined {
    const list = this.constants.get(name);
    if (!list?.length) return undefined;
    const { c, f } = list.find((x) => x.f.path === file) ?? list[0];
    const step: AddrStep = { text: name + (c.value !== undefined ? ` = ${c.value}` : ''), kind: 'constant', file: f.path, line: c.line };
    if (c.value !== undefined) return { value: c.value, steps: [step] };
    if (c.expr?.env) return { value: c.expr.fallback, steps: [step, { text: `$${c.expr.env}${c.expr.fallback !== undefined ? ` (default ${c.expr.fallback})` : ''}`, kind: 'env', file: f.path, line: c.line }] };
    if (c.expr?.argv !== undefined) return { steps: [step, { text: `argv[${c.expr.argv}]`, kind: 'argv', file: f.path, line: c.line }] };
    if (c.expr?.option) return { value: c.expr.fallback, steps: [step, { text: `${c.expr.option}${c.expr.fallback !== undefined ? ` (default ${c.expr.fallback})` : ''}`, kind: 'argv', file: f.path, line: c.line }] };
    if (c.expr?.config) return { value: c.expr.fallback, steps: [step, { text: `{${c.expr.config}}${c.expr.fallback !== undefined ? ` (default ${c.expr.fallback})` : ''}`, kind: 'config', file: f.path, line: c.line }] };
    return { steps: [step] };
  }

  /** One endpoint per role, protocol and address (or per socket, when nothing tells the address). */
  private endpoint(role: Endpoint['role'], proto: NetProto | undefined, host?: AddrInfo, port?: AddrInfo, url?: AddrInfo, sock?: string): Endpoint {
    const u = url?.value ? parseUrl(url.value) : undefined;
    if (u && !proto) proto = u.proto;
    const hostText = u?.host ?? partText(host, true);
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
    }
    return ep;
  }

  private wire(s: Site, ep: string, dir: 'in' | 'out', detail?: string): void {
    const [from, to] = dir === 'out' ? [s.fn.id, ep] : [ep, s.fn.id];
    const k = `${from}|${to}`;
    let r = this.wires.get(k);
    if (!r) {
      r = { id: '', kind: 'net', from, to, conf: 'exact', count: 0, sites: [], via: s.b.api };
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

function schemeProto(u: string): NetProto | undefined {
  const m = /^(\w+):\/\//.exec(u);
  const s = m?.[1].toLowerCase();
  return s === 'http' || s === 'https' || s === 'ws' || s === 'wss' ? s : undefined;
}

/** `https://api.example.com:8443/x` → host and port (the scheme's default port when none is written). */
function parseUrl(u: string): { proto?: NetProto; host: string; port: string } | undefined {
  const m = /^(\w+):\/\/(\[[^\]]+\]|[^/:?#]+)(?::(\d+|\{[^}]*\}))?/.exec(u);
  if (!m) return undefined;
  const proto = schemeProto(u);
  const def = proto === 'https' || proto === 'wss' ? '443' : proto === 'http' || proto === 'ws' ? '80' : '';
  return { proto, host: m[2], port: m[3] ?? def };
}
