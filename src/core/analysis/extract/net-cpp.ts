/**
 * The program's edge in C and C++: POSIX socket calls (`socket`, `connect`, `bind`, `listen`, `accept`, `send…`,
 * `recv…`), libcurl requests, Boost.Asio and Beast (sockets, streams, acceptors, resolvers, endpoints, their reads
 * and writes), the client and server libraries in `LIB_FN` and `LIB_CLASSES` (gRPC, ZeroMQ, MQTT, AMQP, database
 * clients, libssh, cpp-httplib, cpprestsdk, POCO, Qt) and files (`fopen`, `open`, `std::ifstream` / `std::ofstream`,
 * the reads and writes through them, `std::filesystem::copy` and `rename`) —
 * with the socket or file each call acts on and its address or path as far as the function tells it: a literal, a
 * `#define` or constant, `getenv`, `argv`, a parameter (followed through its callers by core/analysis/outside/, which makes
 * endpoints and wires of all this).
 *
 * A separate pass over the syntax tree the extractor already parsed: it only looks at calls by these names, so the
 * rest of the extraction is untouched. A library is added as a row of `LIB_FN` (functions) or `LIB_CLASSES` (classes:
 * what constructing one and calling its methods do) in net-cpp-apis.ts, with no code of its own.
 */
import type { SyntaxNode as Node } from '../../source/syntaxtree';
import type { AddrExpr, BoundaryRole, NetProto, RawBoundary, RawConstant, RawEntity, RawObjectCall, RawPass, RawReturn, SockRef } from '../model';
import type { HandleType } from '../outside';
import { clip, formatPieces, informative, lineOf, lookup, named } from './common';
import { SOCKET_API, ADDR_API, CONVERT, ASIO_ADDRESS, FILE_OPEN, HANDLE_IO, ASIO_FN, ASIO_SCOPE, ASIO_ONLY, HANDLE_METHOD, type LibCall, LIB_FN, SSH_OPTION, FILE_COPY, libBoundary, libClass, libMethod, mayBeLibMethod, ASIO_SOCKET, ASIO_RESOLVER, ASIO_QUERY, ASIO_ENDPOINT, FILE_STREAM, ASIO_FILE, cppHandleType, fopenMode, flagsMode, CONFIG_GETTER, wellKnown, STD_STREAMS } from './net-cpp-apis';

/** An Asio file opened by its constructor: `(executor, path, stream_file::read_only)`, its path and flags. */
function asioFileArgs(args: Node[]): { path: Node; flags: Node } | undefined {
  return args.length === 3 && /\b(?:stream|random_access)_file::/.test(args[2].text) ? { path: args[1], flags: args[2] } : undefined;
}

const FN_NODES = new Set(['function_definition']);

interface Def {
  line: number;
  end: number;
  value: Node;
  text: string;
}

/** C's string functions writing their first argument: what it holds after them (see `resolve`). */
const STRING_WRITERS = new Set(['sprintf', 'snprintf', 'strcpy', 'strncpy', 'strcat', 'strncat', 'stpcpy', 'strlcpy', 'strlcat']);

interface FnScope {
  key: string;
  node: Node | null;
  params: string[];
  /** a bare name the function does not declare: a member of its class, or a variable of its file */
  member: boolean;
  /** values given to names in the function (declared there or not), for following an address back; `end`: where
   *  the statement giving it ends, so that a use sees only what was given before it */
  defs?: Map<string, Def[]>;
  /** names the function declares: its own locals */
  declared?: Set<string>;
  /** the declared type of each local (`tcp::socket`, `std::ifstream`, `int`): what a handle is */
  types?: Map<string, string>;
  /** Asio endpoints declared in the function (`tcp::endpoint ep(tcp::v4(), 13);`), by name */
  endpoints?: Map<string, { host: AddrExpr; port: AddrExpr }>;
}

export function scanCppBoundaries(root: Node, entities: RawEntity[]): { boundaries: RawBoundary[]; objectCalls: RawObjectCall[]; constants: RawConstant[]; passes: RawPass[]; returns: RawReturn[] } {
  const constants: RawConstant[] = [];
  const returns: RawReturn[] = [];
  const boundaries: RawBoundary[] = [];
  const objectCalls: RawObjectCall[] = [];
  const passes: RawPass[] = [];
  const scopes = new Map<number, FnScope>();
  const fileScope: FnScope = { key: '', node: null, params: [], member: true };
  const scopeOf = (fn: Node | null): FnScope => {
    if (!fn) return fileScope;
    let s = scopes.get(fn.id);
    if (!s) {
      const line = lineOf(fn);
      const e = entities.find((x) => x.kind === 'function' && x.isDefinition && x.line === line);
      s = { key: e?.key ?? '', node: fn, params: paramNames(fn), member: true };
      scopes.set(fn.id, s);
    }
    return s;
  };
  // address parts per function, to give to its connect / bind / sendto
  const parts = new Map<FnScope, { host: AddrExpr[]; port: AddrExpr[]; name: AddrExpr[] }>();
  const partsOf = (s: FnScope) => parts.get(s) ?? parts.set(s, { host: [], port: [], name: [] }).get(s)!;
  // Asio endpoints a declaration or an initializer binds to directly: not address parts of their function too
  const bound = new Set<number>();

  const visit = (n: Node, fn: Node | null, inBody: boolean, depth: number) => {
    if (depth > 400) return;
    if (FN_NODES.has(n.type)) {
      for (const c of named(n)) visit(c, n, true, depth + 1);
      return;
    }
    if (!inBody) constant(n, constants, (v) => resolve(v, fileScope, lineOf(v), 0));
    if (n.type === 'call_expression') call(n, scopeOf(fn));
    if (fn && n.type === 'declaration') declaration(n, scopeOf(fn));
    if (fn && n.type === 'binary_expression') shift(n, scopeOf(fn));
    if (fn && n.type === 'return_statement') returned(n, scopeOf(fn));
    if (fn && (n.type === 'new_expression' || n.type === 'compound_literal_expression')) construction(n, scopeOf(fn));
    if (fn && n.type === 'compound_literal_expression' && ASIO_ENDPOINT.test(n.childForFieldName('type')?.text ?? '')) endpointParts(n, scopeOf(fn));
    // a member taking a parameter (`fd_(fd)` in a constructor, `fd_ = fd;`): a socket handed over, if it is one
    if (fn && (n.type === 'field_initializer' || n.type === 'assignment_expression')) {
      if (n.type === 'assignment_expression') handOver(n.childForFieldName('right'), sockRef(n.childForFieldName('left')!, scopeOf(fn)), n, scopeOf(fn));
      if (n.type === 'field_initializer') initializer(n, scopeOf(fn));
    } else if (n.type === 'identifier' && fn && wellKnown(n.text)) partsOf(scopeOf(fn)).host.push({ text: n.text, value: wellKnown(n.text), line: lineOf(n) });
    for (const c of named(n)) visit(c, fn, inBody, depth + 1);
  };

  const call = (n: Node, s: FnScope) => {
    const args = argNodes(n);
    const line = lineOf(n);
    recordPasses(args, s, line);
    const f = n.childForFieldName('function');
    if (f?.type === 'field_expression') {
      method(n, f, args, s, line);
      return;
    }
    if (ASIO_ENDPOINT.test(f?.text ?? '')) {
      endpointParts(n, s);
      return;
    }
    const full = f ? f.text.replace(/<[^<>]*>/g, '').replace(/\s+/g, '').replace(/^::/, '') : '';
    const lib = lookup(LIB_FN, full);
    if (lib && (!lib.arity || lib.arity.includes(args.length))) {
      libCall(n, lib, full, args, s, line);
      return;
    }
    if (FILE_COPY.test(full) && full !== 'rename' && args.length >= 2) {
      boundaries.push({ caller: s.key, line, api: full, role: 'open', path: resolve(args[0], s, line, 0), mode: 'r' });
      boundaries.push({ caller: s.key, line, api: full, role: 'open', path: resolve(args[1], s, line, 0), mode: 'w' });
      return;
    }
    if (full === 'ssh_options_set' && args.length === 3) {
      const part = lookup(SSH_OPTION, args[1].text);
      if (part) partsOf(s)[part].push(resolve(args[2], s, line, 0));
      return;
    }
    // a Unix socket's path copied into its address: `strcpy(addr.sun_path, path)`
    if (/^(?:strcpy|strncpy|memcpy|strlcpy|snprintf)$/.test(full) && args.length >= 2 && /(?:\.|->)sun_path$/.test(unwrap(args[0]).text)) {
      const src = full === 'snprintf' ? (args.length === 4 && stringValue(unwrap(args[2])) === '%s' ? args[3] : args[2]) : args[1];
      if (src) partsOf(s).host.push(resolve(src, s, line, 0));
      return;
    }
    const asio = asioCallee(n, args.length);
    if (asio) {
      const on = args[0] ? sockRef(args[0], s) : undefined;
      if (on)
        boundaries.push({
          caller: s.key,
          line,
          api: asio,
          role: ASIO_FN[asio],
          on,
          proto: /(?:^|::)http::/.test(f?.text ?? '') ? 'http' : undefined,
          ...(ASIO_FN[asio] === 'connect' ? endpointOf(args.slice(1), s) : {}),
        });
      return;
    }
    if (construction(n, s)) return;
    const name = calleeName(n);
    if (!name) return;
    const open = lookup(FILE_OPEN, name);
    if (open?.arity.includes(args.length)) {
      const b: RawBoundary = { caller: s.key, line, api: name, role: 'open', path: resolve(args[open.path], s, line, 0) };
      const how = open.mode !== undefined ? stringValue(unwrap(args[open.mode])) : undefined;
      const mode = open.fixed ?? (how !== undefined ? fopenMode(how) : open.flags !== undefined ? flagsMode(args[open.flags].text) : undefined);
      if (mode) b.mode = mode;
      if (name === 'freopen') b.on = sockRef(args[2], s);
      else b.into = resultRef(n, s);
      boundaries.push(b);
      return;
    }
    const io = lookup(HANDLE_IO, name);
    if (io) {
      const at = io.variadic !== undefined ? (args.length > io.variadic + 1 ? io.variadic : undefined) : io.on[args.length];
      const on = at !== undefined && args[at] ? sockRef(args[at], s) : undefined;
      if (on) boundaries.push({ caller: s.key, line, api: name, role: io.role, on });
      return;
    }
    const addr = lookup(ADDR_API, name);
    if (addr) {
      const p = partsOf(s);
      if (addr.host !== undefined && args[addr.host]) p.host.push(resolve(args[addr.host], s, line, 0));
      if (addr.port !== undefined && args[addr.port]) p.port.push(resolve(args[addr.port], s, line, 0));
      return;
    }
    if (name === 'curl_easy_setopt' && args.length === 3 && args[1].text === 'CURLOPT_URL') {
      boundaries.push({ caller: s.key, line, api: 'curl_easy_setopt(CURLOPT_URL)', role: 'request', url: resolve(args[2], s, line, 0) });
      return;
    }
    // the socket API is C's: `std::bind(f, this, _1)` binds a function, not a socket
    const api = f?.text.startsWith('std::') ? undefined : lookup(SOCKET_API, name);
    if (!api || !api.arity.includes(args.length)) return;
    const b: RawBoundary = { caller: s.key, line, api: name, role: api.role };
    if (api.sock !== undefined) b.on = sockRef(args[api.sock], s);
    if (name === 'socket') b.proto = protoOf(args.map((a) => a.text).join(' '));
    if (name === 'accept' || name === 'accept4' || name === 'socket') b.into = resultRef(n, s);
    boundaries.push(b);
  };

  /** A call of a library at the program's edge (`LIB_FN`, `LIB_CLASSES`): its address or path from its arguments. */
  const libCall = (n: Node | null, lib: LibCall, api: string, args: Node[], s: FnScope, line: number, handle?: { on?: SockRef; into?: SockRef }) => {
    const at = (i: number) => (args[i] ? resolve(args[i], s, line, 0) : undefined);
    // a method setting a part of its object's address: for the connect after it in the function
    if (lib.part) {
      const part = at(0);
      if (part) partsOf(s)[lib.part].push(part);
      return;
    }
    const b = libBoundary(lib, { caller: s.key, line, api }, at, (i) => args[i]?.text);
    if (!b) return;
    const on = handle?.on ?? (lib.sock !== undefined && args[lib.sock] ? sockRef(args[lib.sock], s) : undefined);
    if (on) b.on = on;
    const into = handle?.into ?? (lib.into && n ? resultRef(n, s) : undefined);
    if (into) b.into = into;
    boundaries.push(b);
  };

  /**
   * An object made in an expression (`soci::session(backend, dsn)`, `std::ofstream(path)`, `new T(…)`,
   * `std::make_unique<T>(…)`): what making one of that class does, on what the object is stored in. Whether it is one.
   */
  const construction = (n: Node, s: FnScope): boolean => {
    const m = madeObject(n);
    if (!m) return false;
    const ctor = libClass(m.type)?.ctor?.(m.args.length);
    if (ctor) {
      libCall(n, { ...ctor, into: true }, clip(m.type, 30), m.args, s, lineOf(n));
      return true;
    }
    // (a list of streams is none, nor is what a stream's class has: `tcp::socket::max_size()`)
    const args = m.type.indexOf('<');
    const name = args < 0 ? m.type : m.type.slice(0, args) + m.type.slice(m.type.lastIndexOf('>') + 1);
    const h = cppHandleType(name) && !cppHandleType(name.slice(0, Math.max(0, name.lastIndexOf('::')))) ? cppHandleType(m.type) : undefined;
    if (h) handleMade(m.type, h, m.args, resultRef(n, s), s, lineOf(n));
    return !!h;
  };

  /**
   * A stream, a socket or an acceptor made with these arguments: a file stream opened on a path (one made without,
   * `std::ofstream out;`, waits for `out.open(path)`), a socket, one bound to an address.
   */
  const handleMade = (type: string, h: HandleType, args: Node[], into: SockRef | undefined, s: FnScope, line: number) => {
    const made = { caller: s.key, line, api: clip(type, 30), into };
    if (h.kind === 'file') {
      const af = ASIO_FILE.test(type) ? asioFileArgs(args) : undefined;
      if (af) boundaries.push({ ...made, role: 'open', path: resolve(af.path, s, line, 0), mode: flagsMode(af.flags.text) });
      else if (FILE_STREAM.test(type) && args[0]) boundaries.push({ ...made, role: 'open', path: resolve(args[0], s, line, 0), mode: (args[1] && flagsMode(args[1].text)) ?? h.mode });
      return;
    }
    if (into) boundaries.push({ ...made, role: 'socket', proto: h.proto });
    const ep = boundEndpoint(args, s);
    if (ep) boundaries.push({ ...made, role: 'listen', proto: h.proto, ...ep });
  };

  /** Arguments whose origin the function tells: an address or a path handed on may end in a connect or an open
   *  elsewhere (`Server srv(io, std::atoi(argv[1]))` too: a constructor's arguments). */
  const recordPasses = (args: Node[], s: FnScope, line: number) => {
    if (!s.node) return;
    args.slice(0, 6).forEach((a, i) => {
      const u = unwrap(a);
      if (!/^(?:identifier|conditional_expression|call_expression|subscript_expression|parameter_declaration|type_identifier|binary_expression)$/.test(u.type)) return;
      const e = resolve(a, s, line, 0);
      if (e.env || e.argv !== undefined || e.config || e.value !== undefined || e.parts || e.ret) passes.push({ caller: s.key, line, arg: i, expr: e });
    });
  };

  /**
   * A method on an object: a resolver's lookup (the address of what is connected next), or a call on a socket, a
   * stream, an acceptor or a file stream (`socket_.async_read_some(…)`, `stream.connect(results)`, `log_.open(path)`).
   */
  const method = (n: Node, f: Node, args: Node[], s: FnScope, line: number) => {
    const name = f.childForFieldName('field')?.text ?? '';
    const obj = f.childForFieldName('argument');
    if (!obj) return;
    const base = handleNode(obj);
    const type = base?.type === 'identifier' ? localType(base.text, s) : undefined;
    if ((name === 'resolve' || name === 'async_resolve') && args.length >= 2 && (type ? ASIO_RESOLVER.test(type) : /resolver/i.test(base?.text ?? ''))) {
      // `resolve(udp::v4(), host, port)`: the protocol first
      const at = args.length >= 3 && /::v[46]\s*\(\s*\)$/.test(args[0].text) ? 1 : 0;
      const p = partsOf(s);
      p.host.push(resolve(args[at], s, line, 0));
      p.port.push(resolve(args[at + 1], s, line, 0));
      return;
    }
    const lm = libMethod(type, name, args.length);
    if (lm) {
      libCall(n, lm, name, args, s, line, { on: base ? sockRef(base, s) : undefined });
      return;
    }
    // a library's method on an object declared elsewhere: told by that type once linked
    if (type === undefined && base && mayBeLibMethod(name, args.length)) {
      const obj = sockRef(base, s);
      if (obj && obj.local === undefined) objectCalls.push({ caller: s.key, line, method: name, on: obj, args: args.map((a) => resolve(a, s, line, 0)) });
    }
    // a stream made anew over a socket (`stream_.emplace(std::move(socket), ctx)`)
    if ((name === 'emplace' || name === 'reset') && args[0] && base) handOver(args[0], sockRef(base, s), n, s, true);
    const m = lookup(HANDLE_METHOD, name);
    const on = m && base ? sockRef(base, s) : undefined;
    if (!m || !on) return;
    const local = type !== undefined ? cppHandleType(type) : undefined;
    // a local of a type that is no handle (a string stream, a container) is not one
    if (type !== undefined && !local) return;
    // on a file (`file.async_read_some(…)` on an Asio file), sending and receiving are writing and reading
    const role = local?.kind === 'file' ? ({ recv: 'read', send: 'write' } as Partial<Record<BoundaryRole, BoundaryRole>>)[m.role] ?? m.role : m.role;
    const b: RawBoundary = { caller: s.key, line, api: name, role, on };
    if (!m.own && !local) b.method = true; // a member or a parameter: kept if it turns out to be a socket or a file
    if (local?.kind === 'file' && role !== 'open' && role !== 'read' && role !== 'write') return;
    if (m.role === 'open') {
      if (local?.kind === 'socket' || !args[0]) return; // `acceptor.open(protocol)`
      b.path = resolve(args[0], s, line, 0);
      const mode = (args[1] && flagsMode(args[1].text)) ?? local?.mode;
      if (mode) b.mode = mode;
    } else if (m.role === 'accept') b.into = acceptedInto(n, args, s);
    else if (m.role === 'connect' || name === 'bind') Object.assign(b, endpointOf(args, s));
    boundaries.push(b);
  };

  /** Where an accepted connection goes: `acceptor.accept(socket)`, `auto s = acceptor.accept()`, the socket a
   *  completion handler takes (`async_accept([this](error_code ec, tcp::socket socket) { … })`). */
  const acceptedInto = (n: Node, args: Node[], s: FnScope): SockRef | undefined => {
    const first = args[0] && unwrap(args[0]);
    const firstType = first?.type === 'identifier' ? localType(first.text, s) : undefined;
    if (first && (first.type === 'identifier' || first.type === 'field_expression') && !/error_code/.test(firstType ?? '')) return sockRef(first, s);
    for (const a of args) {
      if (a.type !== 'lambda_expression') continue;
      const params = a.childForFieldName('declarator')?.childForFieldName('parameters');
      for (const prm of named(params)) {
        const nm = declName(prm.childForFieldName('declarator'));
        if (nm && ASIO_SOCKET.test(prm.childForFieldName('type')?.text ?? '')) return { local: nm };
      }
    }
    return resultRef(n, s);
  };

  /**
   * A local whose type says what it is: a socket or stream (`tcp::socket s(io)`), one bound to an address
   * (`tcp::acceptor a(io, tcp::endpoint(tcp::v4(), port))`), a file stream opened on a path (`std::ifstream
   * in(path)`), an endpoint or a resolver query (an address for what is connected or bound next).
   */
  const declaration = (n: Node, s: FnScope) => {
    const type = n.childForFieldName('type')?.text ?? '';
    const h = cppHandleType(type);
    // `auto conn = std::move(socket);`, `int c = fd;`
    if (!h) for (const d of n.childrenForFieldName('declarator')) if (d?.type === 'init_declarator') handOver(d.childForFieldName('value'), refOfLocal(d), d, s);
    const address = ASIO_ENDPOINT.test(type) || ASIO_QUERY.test(type);
    for (const d of n.childrenForFieldName('declarator')) {
      if (!d) continue;
      const name = declName(d);
      const args = ctorItems(d);
      const line = lineOf(d);
      if (args.length) recordPasses(args, s, lineOf(n));
      const ctor = name ? libClass(type)?.ctor?.(args.length) : undefined;
      if (ctor) libCall(null, ctor, clip(type, 30), args, s, line, { into: { local: name! } });
      if (!name || (!h && !address)) continue;
      if (address) {
        if (args.length >= 2) (s.endpoints ??= new Map()).set(name, addressParts(args, s, line));
        continue;
      }
      handleMade(type, h!, args, { local: name }, s, line);
      // a stream over a socket (`ssl::stream<tcp::socket> stream(std::move(socket), ctx)`)
      if (h!.kind === 'socket' && args[0]) handOver(args[0], { local: name }, d, s, true);
    }
  };

  /** A member built in a constructor's initializer list: bound to an address (`acceptor_(io, tcp::endpoint(tcp::v4(),
   *  port))`), or a file stream opened on a path (`log_(path)`) when the member turns out to be one. */
  const initializer = (n: Node, s: FnScope) => {
    const field = named(n).find((c) => c.type === 'field_identifier')?.text;
    const list = n.childForFieldName('arguments') ?? named(n).find((c) => c.type === 'argument_list' || c.type === 'initializer_list') ?? null;
    const args = named(list).filter((c) => c.type !== 'comment');
    if (!field || !args.length) return;
    const line = lineOf(n);
    handOver(args[0], { self: [field] }, n, s, true);
    if (args.length <= 3) objectCalls.push({ caller: s.key, line, on: { self: [field] }, args: args.map((a) => resolve(a, s, line, 0)) });
    const ep = boundEndpoint(args, s);
    const af = asioFileArgs(args);
    if (ep) boundaries.push({ caller: s.key, line, api: `${field}(…)`, role: 'listen', ...ep, into: { self: [field] } });
    else if (af) boundaries.push({ caller: s.key, line, api: `${field}(…)`, role: 'open', method: true, on: { self: [field] }, path: resolve(af.path, s, line, 0), mode: flagsMode(af.flags.text) });
    else if (args.length <= 2) {
      const b: RawBoundary = { caller: s.key, line, api: `${field}(${clip(args[0].text, 24)})`, role: 'open', method: true, on: { self: [field] }, path: resolve(args[0], s, line, 0) };
      const mode = args[1] && flagsMode(args[1].text);
      if (mode) b.mode = mode;
      boundaries.push(b);
    }
  };

  /**
   * `tcp::endpoint(tcp::v4(), port)` among a socket's or an acceptor's arguments, or a local endpoint made so: the
   * address it is bound to. Port 0 lets the system pick one, as for a client's socket: no address to serve on.
   */
  const boundEndpoint = (args: Node[], s: FnScope): { host: AddrExpr; port: AddrExpr } | undefined => {
    const found = boundParts(args, s);
    return found && found.port.value !== '0' ? found : undefined;
  };

  /** The endpoint a call is given to connect or bind to, when it is made or named right there. */
  const endpointOf = (args: Node[], s: FnScope): { host: AddrExpr; port: AddrExpr } | undefined => {
    const e = args[0] && unwrap(args[0]);
    return (e?.type === 'identifier' ? s.endpoints?.get(e.text) : undefined) ?? (e ? boundParts([e], s) : undefined);
  };

  const boundParts = (args: Node[], s: FnScope): { host: AddrExpr; port: AddrExpr } | undefined => {
    for (const a of args) {
      const e = unwrap(a);
      const named_ = e.type === 'identifier' || e.type === 'type_identifier' ? s.endpoints?.get(e.text) : undefined;
      if (named_) {
        // its parts were the function's: now this socket's alone
        const p = partsOf(s);
        p.host = p.host.filter((x) => x !== named_.host);
        p.port = p.port.filter((x) => x !== named_.port);
        return named_;
      }
      if (e.type === 'parameter_declaration' && !itemArgs(e) && s.endpoints?.has(e.childForFieldName('type')?.text ?? '')) return boundParts([e.childForFieldName('type')!], s);
      let parts: Node[] | undefined;
      if (e.type === 'call_expression' && ASIO_ENDPOINT.test(e.childForFieldName('function')?.text ?? '')) parts = argNodes(e);
      else if (e.type === 'compound_literal_expression' && ASIO_ENDPOINT.test(e.childForFieldName('type')?.text ?? '')) parts = named(e.childForFieldName('value')).filter((c) => c.type !== 'comment');
      else if (e.type === 'parameter_declaration' && ASIO_ENDPOINT.test(e.childForFieldName('type')?.text ?? '')) parts = itemArgs(e);
      if (!parts || parts.length < 2) continue;
      bound.add(e.id);
      const line = lineOf(e);
      return { host: resolve(parts[0], s, line, 0), port: resolve(parts[1], s, line, 0) };
    }
    return undefined;
  };

  /** An endpoint made in a function (`tcp::endpoint(make_address(host), port)`): an address for its next connect. */
  const endpointParts = (n: Node, s: FnScope) => {
    if (bound.has(n.id)) return;
    const args = n.type === 'call_expression' ? argNodes(n) : named(n.childForFieldName('value')).filter((c) => c.type !== 'comment');
    if (args.length >= 2) addressParts(args, s, lineOf(n));
  };

  const addressParts = (args: Node[], s: FnScope, line: number): { host: AddrExpr; port: AddrExpr } => {
    const p = partsOf(s);
    const host = resolve(args[0], s, line, 0);
    const port = resolve(args[1], s, line, 0);
    p.host.push(host);
    p.port.push(port);
    return { host, port };
  };

  /** `out << x` / `in >> x`: a write or a read if the stream turns out to be a file's or a socket's (a chain once). */
  const shift = (n: Node, s: FnScope) => {
    const op = n.childForFieldName('operator')?.text;
    if (op !== '<<' && op !== '>>') return;
    const up = n.parent;
    if (up?.type === 'binary_expression' && up.childForFieldName('operator')?.text === op && up.childForFieldName('left')?.id === n.id) return;
    if (n.childForFieldName('right')?.type === 'number_literal') return; // a bit shift
    let left = n.childForFieldName('left');
    while (left?.type === 'binary_expression' && left.childForFieldName('operator')?.text === op) left = left.childForFieldName('left');
    if (!left || (left.type !== 'identifier' && left.type !== 'field_expression') || STD_STREAMS.has(left.text)) return;
    const type = left.type === 'identifier' ? localType(left.text, s) : undefined;
    if (type !== undefined && !cppHandleType(type)) return; // a string stream, a number
    const on = sockRef(left, s);
    if (on) boundaries.push({ caller: s.key, line: lineOf(n), api: `operator${op}`, role: op === '<<' ? 'write' : 'read', on, method: true });
  };

  /** The type a local is declared with, when it is written (`auto` tells nothing). */
  const localType = (name: string, s: FnScope): string | undefined => {
    defsOf(s);
    const t = s.types!.get(name) ?? (s.declared!.has(name) || s.params.includes(name) ? undefined : fileTypes().get(name));
    if (t === undefined || !/\bauto\b|\bdecltype\b/.test(t)) return t;
    // `auto db = std::make_shared<T>(…)`, `auto s = T(…)`: the type of what is made there
    const made = s.defs!.get(name)?.[0]?.value;
    const type = made && madeObject(made)?.type;
    return type && (cppHandleType(type) || libClass(type)) ? type : undefined;
  };

  /** The declared types of the file's own variables (`static soci::session db;`), by name. */
  let ofFile: Map<string, string> | undefined;
  const fileTypes = (): Map<string, string> => {
    if (ofFile) return ofFile;
    const types = (ofFile = new Map<string, string>());
    const walk = (n: Node) => {
      for (const c of named(n)) {
        if (/^(?:namespace_definition|declaration_list|linkage_specification|preproc_\w+)$/.test(c.type)) walk(c);
        else if (c.type === 'declaration')
          for (const d of c.childrenForFieldName('declarator')) {
            const name = d && d.type !== 'function_declarator' ? declName(d) : undefined;
            if (name) types.set(name, c.childForFieldName('type')?.text ?? '');
          }
      }
    };
    walk(root);
    return types;
  };

  const adopted: RawBoundary[] = [];
  /**
   * A handle handed over inside a function: a member taking a parameter (`fd_(fd)`, `fd_ = fd;`), a local or a member
   * taking another (`auto conn = std::move(socket);`), a stream made over a socket (`stream.emplace(std::move(s), ctx)`),
   * the function's result (`return stream;`). It is the same connection there, if it is one. `calls`: also what a
   * function returns; elsewhere the call itself says where its result goes (`RawCall.into`).
   */
  const handOver = (from: Node | null, into: SockRef | undefined, at: Node, s: FnScope, calls = false) => {
    const on = from && into ? handedOver(from, s) : undefined;
    if (!on || (on.call && !calls) || JSON.stringify(on) === JSON.stringify(into)) return;
    adopted.push({ caller: s.key, line: lineOf(at), api: clip(at.text, 40), role: 'adopt', on, into });
  };

  /** The handle an expression hands over: a name, moved or not, the one a stream is made over, what a function returns. */
  const handedOver = (n: Node, s: FnScope, depth = 0): SockRef | undefined => {
    n = unwrap(n);
    if (depth > 4) return undefined;
    if (n.type === 'identifier') {
      const type = localType(n.text, s);
      return type !== undefined && NO_HANDLE.test(type) ? undefined : sockRef(n, s);
    }
    if (n.type === 'field_expression') return sockRef(n, s);
    if (n.type === 'parameter_declaration') {
      // an item of `T x(std::move(s), ctx)` the grammar read as a parameter (see `ctorItems`)
      const type = n.childForFieldName('type');
      const items = itemArgs(n);
      if (!items) return type?.type === 'type_identifier' && named(n).length === 1 ? refFor(type.text, s) : undefined;
      return MOVES.test(type?.text ?? '') ? (items[0] ? handedOver(items[0], s, depth + 1) : undefined) : type ? { call: type.text.replace(/\s+/g, '') } : undefined;
    }
    if (n.type === 'initializer_list') return named(n)[0] ? handedOver(named(n)[0], s, depth + 1) : undefined;
    const made = madeObject(n);
    if (made && cppHandleType(made.type)) return made.args[0] ? handedOver(made.args[0], s, depth + 1) : undefined;
    if (n.type !== 'call_expression') return undefined;
    const under = handleNode(n);
    if (under) return sockRef(under, s);
    const f = n.childForFieldName('function');
    const args = argNodes(n);
    if (MOVES.test(f?.text ?? '')) return args[0] ? handedOver(args[0], s, depth + 1) : undefined;
    // the socket a smart pointer or an optional holds
    if (f?.type === 'field_expression' && !args.length && /^(?:get|value|release)$/.test(f.childForFieldName('field')?.text ?? '')) return handedOver(f.childForFieldName('argument')!, s, depth + 1);
    return f && /^(?:identifier|qualified_identifier|field_expression)$/.test(f.type) && !f.text.startsWith('std::') ? { call: f.text.replace(/\s+/g, '') } : undefined;
  };

  const refOfLocal = (d: Node): SockRef | undefined => {
    const name = declName(d);
    return name ? { local: name } : undefined;
  };

  /** A socket argument: a parameter, a local, a member (`this->fd_`, a bare member in a method), a C file variable. */
  const sockRef = (a: Node, s: FnScope): SockRef | undefined => {
    const h = handleNode(a);
    if (!h) return undefined;
    a = h;
    if (a.type === 'identifier') return refFor(a.text, s);
    if (a.type === 'field_expression') {
      const path = fieldPath(a);
      if (!path) return undefined;
      if (path[0] === 'this') return { self: path.slice(1) };
      const base = refFor(path[0], s);
      return base.self ? { self: [...base.self, ...path.slice(1)] } : base;
    }
    return undefined;
  };
  const refFor = (name: string, s: FnScope): SockRef => {
    const i = s.params.indexOf(name);
    if (i >= 0) return { param: i };
    if (s.node && (defsOf(s), s.declared!.has(name))) return { local: name };
    return s.member ? { self: [name] } : { local: name };
  };
  /** Where a call's result goes: `int c = accept(…)`, `fd_ = socket(…)`, `this->fd_ = socket(…)`, `return socket(…)`. */
  const resultRef = (n: Node, s: FnScope): SockRef | undefined => {
    let p = n.parent;
    while (p && (p.type === 'parenthesized_expression' || p.type === 'cast_expression')) p = p.parent;
    if (p?.type === 'init_declarator') {
      const d = declName(p.childForFieldName('declarator'));
      return d ? { local: d } : undefined;
    }
    if (p?.type === 'assignment_expression') {
      const left = p.childForFieldName('left');
      return left ? sockRef(left, s) : undefined;
    }
    return p?.type === 'return_statement' ? { returned: true } : undefined;
  };

  const defsOf = (s: FnScope) => {
    if (s.defs) return s.defs;
    const defs = new Map<string, Def[]>();
    const declared = new Set<string>();
    const types = new Map<string, string>();
    const add = (name: string, n: Node, value: Node) => (defs.get(name) ?? defs.set(name, []).get(name)!).push({ line: lineOf(n), end: n.endIndex, value, text: clip(n.text, 60) });
    const walk = (n: Node, depth: number) => {
      if (depth > 300) return;
      if (n.type === 'init_declarator') {
        const name = declName(n.childForFieldName('declarator'));
        const v = n.childForFieldName('value');
        if (name) declared.add(name);
        if (name && v) add(name, n, v);
      } else if (n.type === 'assignment_expression') {
        const l = n.childForFieldName('left');
        const v = n.childForFieldName('right');
        // `p += "/x"`, `p /= "x"`: the whole assignment, the old value one of its parts
        const op = n.childForFieldName('operator')?.text ?? '=';
        if (l?.type === 'identifier' && v) add(l.text, n, op === '=' ? v : n);
      } else if (n.type === 'call_expression' && STRING_WRITERS.has(calleeName(n) ?? '')) {
        // `snprintf(p, sizeof p, "%s/x", dir)`, `strcat(p, "/x")`: what `p` holds after it
        const dst = argNodes(n)[0];
        const d = dst && unwrap(dst);
        if (d?.type === 'identifier') add(d.text, n, n);
      } else if (n.type === 'declaration') {
        // declared without a value (`int fd;`): still a local
        const type = n.childForFieldName('type')?.text ?? '';
        for (const d of n.childrenForFieldName('declarator')) {
          const name = d && declName(d);
          if (!name) continue;
          types.set(name, type + (/^\s*[*&]/.test(d!.text) ? ' *' : ''));
          if (d!.type !== 'init_declarator') declared.add(name);
        }
      } else if (n.type === 'parameter_declaration' || n.type === 'optional_parameter_declaration') {
        // a lambda's parameter: a local of the function it is written in
        const name = declName(n.childForFieldName('declarator'));
        if (name) {
          declared.add(name);
          types.set(name, n.childForFieldName('type')?.text ?? '');
        }
      }
      for (const c of named(n)) walk(c, depth + 1);
    };
    const body = s.node?.childForFieldName('body');
    if (body) walk(body, 0);
    s.defs = defs;
    s.declared = declared;
    s.types = types;
    return defs;
  };

  /** An address part followed back inside its function. */
  const resolve = (a: Node, s: FnScope, line: number, depth: number, via: { text: string; line: number }[] = []): AddrExpr => {
    a = unwrap(a);
    const base: AddrExpr = { text: clip(a.text, 60), line: lineOf(a), via: via.length ? via : undefined };
    // a value's chain of assignments, parts and conversions: deep enough for real code, bounded all the same
    if (depth > 10) return base;
    switch (a.type) {
      case 'string_literal':
      case 'concatenated_string':
      case 'raw_string_literal':
        return { ...base, value: stringValue(a) };
      case 'number_literal':
        return { ...base, value: a.text };
      case 'parameter_declaration': {
        // an item of `T x(a, f(b))` the grammar read as a parameter (see `ctorItems`): a name, or a call of one
        const type = a.childForFieldName('type');
        const items = itemArgs(a);
        if (!type) return base;
        const decl = a.childForFieldName('declarator');
        if (decl?.type === 'abstract_array_declarator') {
          // `argv[1]`, read as an unnamed array of the type `argv`
          const size = named(decl).find((c) => c.type === 'number_literal')?.text;
          return type.text === 'argv' && size !== undefined ? { ...base, argv: Number(size) } : base;
        }
        if (!items) return resolve(type, s, line, depth, via);
        const last = type.text.replace(/<[^<>]*>/g, '').split('::').pop()?.trim() ?? '';
        if ((CONVERT.has(last) || ASIO_ADDRESS.has(last)) && items[0]) return { ...resolve(items[0], s, line, depth + 1, via), text: base.text, line: base.line };
        if ((last === 'v4' || last === 'v6' || last === 'any') && !items.length) return { ...base, value: '*' };
        if (last === 'loopback' && !items.length) return { ...base, value: /v6/.test(type.text) ? '::1' : '127.0.0.1' };
        return base;
      }
      case 'qualified_identifier': {
        const known = wellKnown(a.text.replace(/\s+/g, ''));
        return known ? { ...base, value: known } : { ...base, name: a.text };
      }
      case 'type_identifier':
      case 'identifier': {
        const known = wellKnown(a.text);
        if (known) return { ...base, value: known };
        const i = s.params.indexOf(a.text);
        // what was given to it before this use: by position, as statements on one line run in order
        const defs = (defsOf(s).get(a.text) ?? []).filter((d) => d.end <= a.startIndex);
        if (i >= 0 && !defs.length) return { ...base, param: i };
        const def = defs[defs.length - 1];
        if (def) return resolve(def.value, s, def.line, depth + 1, [...via, { text: def.text, line: def.line }]);
        if (s.node && s.declared?.has(a.text)) return base;
        return s.member && s.node ? { ...base, self: [a.text], name: a.text } : { ...base, name: a.text };
      }
      case 'call_expression': {
        const name = calleeName(a) ?? memberName(a) ?? castName(a);
        const args = argNodes(a);
        if (name === 'getenv' && args[0]) return { ...base, env: stringValue(args[0]) ?? args[0].text };
        // a conversion, also through a namespace (`fs::path(root)`, `boost::lexical_cast<int>(p)`)
        const last = qualifiedLast(a);
        if ((name && (CONVERT.has(name) || name.endsWith('_cast'))) || (last && (CONVERT.has(last) || last.endsWith('_cast')))) {
          const inner = args[0] ?? objectOf(a);
          if (inner) return { ...resolve(inner, s, line, depth + 1, via), text: base.text, line: base.line };
        }
        // Asio: `make_address(host)`, `address::from_string(host)`; `tcp::v4()` and `address_v4::any()` are every
        // address of the machine, `address_v4::loopback()` its loopback
        if (last && ASIO_ADDRESS.has(last) && args[0]) return { ...resolve(args[0], s, line, depth + 1, via), text: base.text, line: base.line };
        if ((last === 'v4' || last === 'v6' || last === 'any') && !args.length) return { ...base, value: '*' };
        if (last === 'loopback' && !args.length) return { ...base, value: /v6/.test(a.text) ? '::1' : '127.0.0.1' };
        // a setting by key, with its default when one is written
        const key = args[0] && stringValue(args[0]);
        if (memberName(a) && CONFIG_GETTER.test(memberName(a)!) && key !== undefined && args.length <= 2) {
          const d = args[1] ? resolve(args[1], s, line, depth + 1).value : undefined;
          return { ...base, config: key, fallback: d };
        }
        // C's string functions (what their first argument holds after them, see `defsOf`) and formatting
        if (name && STRING_WRITERS.has(name)) {
          if (/^(?:sn?printf)$/.test(name)) return formatted(base, args, name === 'snprintf' ? 2 : 1, 'printf', s, line, depth);
          if (name.endsWith('cat')) return args[1] ? joined(base, [args[0], args[1]], 'concat', s, line, depth) : base;
          return args[1] ? { ...resolve(args[1], s, line, depth + 1, via), text: base.text, line: base.line } : base;
        }
        if ((last ?? name) === 'format' && args[0] && stringValue(unwrap(args[0])) !== undefined) return formatted(base, args, 0, 'brace', s, line, depth);
        // what a function of the program returns (`peer()`, `cfg.data_dir()`), followed there once linked
        const f = a.childForFieldName('function');
        if (f && /^(?:identifier|qualified_identifier|field_expression)$/.test(f.type) && !f.text.startsWith('std::')) return { ...base, ret: f.text.replace(/<[^<>]*>/g, '').replace(/\s+/g, '') };
        return base;
      }
      case 'binary_expression': {
        // `ROOT + "/index.html"`, `std::string("/home/") + name`; `fs::path(root) / "conf"`; `PORT + 1`
        const op = a.childForFieldName('operator')?.text;
        const l = a.childForFieldName('left');
        const r = a.childForFieldName('right');
        if (!l || !r) return base;
        if (op === '+') return joined(base, [l, r], stringy(l) || stringy(r) ? 'concat' : 'add', s, line, depth);
        if (op === '/' && (pathy(l) || pathy(r))) return joined(base, [l, r], 'path', s, line, depth);
        return base;
      }
      case 'assignment_expression': {
        // a value given by `p += "/x"` or `p /= "x"` (see `defsOf`): what `p` held before, and the rest
        const op = a.childForFieldName('operator')?.text;
        const l = a.childForFieldName('left');
        const r = a.childForFieldName('right');
        if (!l || !r || (op !== '+=' && op !== '/=')) return base;
        return joined(base, [l, r], op === '/=' ? 'path' : stringy(r) ? 'concat' : 'add', s, line, depth);
      }
      case 'conditional_expression': {
        // getenv("X") ? getenv("X") : "fallback"
        const cond = a.childForFieldName('condition');
        // `h ? h : "fallback"` with `const char *h = getenv("X")`: the condition's own origin
        const env = cond ? (findGetenv(cond) ?? resolve(cond, s, line, depth + 1).env) : undefined;
        if (env) {
          const alt = a.childForFieldName('alternative');
          const fb = alt ? resolve(alt, s, line, depth + 1) : undefined;
          return { ...base, env, fallback: fb?.value };
        }
        return base;
      }
      case 'subscript_expression': {
        const arr = a.childForFieldName('argument');
        const idx = a.childForFieldName('index') ?? a.childForFieldName('indices');
        const n = idx ? Number(idx.text.replace(/[[\]\s]/g, '')) : NaN;
        if (arr?.text === 'argv' && Number.isInteger(n)) return { ...base, argv: n };
        return base;
      }
      case 'field_expression': {
        const path = fieldPath(a);
        if (path?.[0] === 'this') return { ...base, self: path.slice(1) };
        if (path && s.member && !s.params.includes(path[0]) && (defsOf(s), !s.declared!.has(path[0]))) return { ...base, self: path };
        return base;
      }
      default:
        return base;
    }
  };

  /**
   * What a function returns, when it can be an address or a path (see `RawReturn`): its first such return. A
   * function returning a string, a path or an endpoint: whatever its value comes from; any other (a port number):
   * only a value the code writes, a constant or what the environment or the arguments give.
   */
  const returnedBy = new Set<string>();
  const returned = (n: Node, s: FnScope) => {
    const v = named(n).find((c) => c.type !== 'comment');
    if (v && s.key) handOver(v, { returned: true }, n, s);
    if (!v || !s.key || returnedBy.has(s.key)) return;
    const e = resolve(v, s, lineOf(n), 0);
    const type = s.node?.childForFieldName('type')?.text ?? '';
    const text = /\b(?:char|string|string_view|path|QString|QUrl|endpoint|uri|url)\b/i.test(type);
    if (text ? !informative(e) : !(e.value !== undefined || e.env || e.argv !== undefined || e.config || e.option || e.name)) return;
    returnedBy.add(s.key);
    returns.push({ caller: s.key, line: lineOf(n), value: e });
  };

  /** Parts of a value, each followed like a whole (a part that is itself joined the same way: its parts). */
  const joined = (base: AddrExpr, nodes: Node[], join: NonNullable<AddrExpr['join']>, s: FnScope, line: number, depth: number): AddrExpr => {
    const parts = nodes.flatMap((n) => {
      const e = resolve(n, s, line, depth + 1);
      return e.parts && e.join === join && !e.via ? e.parts : [e];
    });
    return { ...base, parts, join };
  };

  /** A formatted string: the format's text and the arguments where it puts them. */
  const formatted = (base: AddrExpr, args: Node[], at: number, style: 'printf' | 'brace', s: FnScope, line: number, depth: number): AddrExpr => {
    const fmt = args[at] && stringValue(unwrap(args[at]));
    if (fmt === undefined) return base;
    const rest = args.slice(at + 1);
    const parts = formatPieces(fmt, style).map((p): AddrExpr => {
      if ('lit' in p) return { text: p.lit, value: p.lit, line: base.line };
      const n = typeof p.arg === 'number' ? rest[p.arg] : undefined;
      return n ? resolve(n, s, line, depth + 1) : { text: '?', line: base.line };
    });
    return { ...base, parts, join: 'concat' };
  };

  visit(root, null, false, 0);

  // a connect / bind / sendto takes the address parts of its function: the nearest before it, else the first
  const used = new Set<FnScope>();
  for (const b of boundaries) {
    if (b.role !== 'connect' && !(b.role === 'listen' && b.api === 'bind') && !/^(?:sendto|send_to|async_send_to)$/.test(b.api)) continue;
    if (b.host || b.port || b.url) continue; // a library call given its address
    const s = [...scopes.values()].find((x) => x.key === b.caller) ?? (b.caller ? undefined : fileScope);
    const p = s && parts.get(s);
    if (!p) continue;
    used.add(s!);
    const pick = (list: AddrExpr[]) => list.findLast((x) => x.line <= b.line) ?? list[0];
    b.host = pick(p.host);
    b.port = pick(p.port);
    // the database's name: its file, for a database kept in one
    const name = pick(p.name);
    if (name) b.path = name;
  }
  // a function making an address for its callers (`sockaddr_in endpoint(ip, port)`)
  for (const [s, p] of parts) {
    if (used.has(s) || !s.key || (!p.host.length && !p.port.length)) continue;
    boundaries.push({ caller: s.key, line: (p.host[0] ?? p.port[0]).line, api: 'address', role: 'address', host: p.host[0], port: p.port[0] });
  }
  // members taking sockets: only in a file at the network edge
  if (boundaries.length) boundaries.push(...adopted);
  return { boundaries, objectCalls, constants, passes, returns };
}

/**
 * `#define PORT 7000`, `const char *HOST = "…"`, `constexpr uint16_t kPort = 7000;` outside functions; one whose
 * value is built or read (`const std::string CFG = ROOT + "/app.toml"`, `getenv("X")`): how, followed once linked.
 */
function constant(n: Node, out: RawConstant[], resolve: (v: Node) => AddrExpr): void {
  if (n.type === 'preproc_def') {
    const name = n.childForFieldName('name')?.text;
    const v = n.childForFieldName('value')?.text.trim();
    if (name && v && /^("[^"]*"|-?\d[\w.]*)$/.test(v)) out.push({ name, value: v.replace(/^"|"$/g, ''), line: lineOf(n) });
    return;
  }
  if (n.type !== 'declaration' && n.type !== 'field_declaration') return;
  const quals = new Set(named(n).filter((c) => c.type === 'type_qualifier').map((c) => c.text));
  if (!quals.has('const') && !quals.has('constexpr') && !/\bconst\b/.test(n.childForFieldName('declarator')?.text ?? '')) return;
  for (const d of n.childrenForFieldName('declarator')) {
    if (d?.type !== 'init_declarator') continue;
    const name = declName(d.childForFieldName('declarator'));
    const v = d.childForFieldName('value');
    if (!name || !v) continue;
    const value = v.type === 'number_literal' ? v.text : v.type.endsWith('string_literal') || v.type === 'concatenated_string' ? stringValue(v) : undefined;
    if (value !== undefined) {
      out.push({ name, value, line: lineOf(d) });
      continue;
    }
    const e = resolve(v);
    if (e.value !== undefined) out.push({ name, value: e.value, line: lineOf(d) });
    else if (e.env || e.argv !== undefined || e.config || e.parts || e.ret || e.name) out.push({ name, expr: e, line: lineOf(d) });
  }
}

/**
 * Asio's or Beast's free function called (`boost::asio::connect`, `net::async_write`, `http::read`), or one of their
 * names only they use alone (`async_write`), or `connect(socket, endpoints)` with two arguments (POSIX's takes three).
 */
function asioCallee(call: Node, argc: number): string | undefined {
  const f = call.childForFieldName('function');
  if (!f) return undefined;
  if (f.type === 'identifier') return ASIO_ONLY.has(f.text) || (f.text === 'connect' && argc === 2) ? f.text : undefined;
  if (f.type !== 'qualified_identifier') return undefined;
  const parts = f.text.replace(/<[^<>]*>/g, '').split('::').map((x) => x.trim());
  const name = parts.pop() ?? '';
  return Object.hasOwn(ASIO_FN, name) && ASIO_SCOPE.test(parts.join('::')) ? name : undefined;
}

/**
 * The handle an expression stands for: itself, or the socket under a stream (`ws.next_layer()`,
 * `beast::get_lowest_layer(stream)`, `stream.socket()`). Undefined for any other call.
 */
function handleNode(a: Node): Node | undefined {
  a = unwrap(a);
  for (let i = 0; i < 4 && a.type === 'call_expression'; i++) {
    const f = a.childForFieldName('function');
    const args = argNodes(a);
    if (f?.type === 'field_expression' && /^(?:next_layer|lowest_layer|socket)$/.test(f.childForFieldName('field')?.text ?? '') && !args.length) a = unwrap(f.childForFieldName('argument')!);
    else if (/(?:^|::)get_lowest_layer$/.test(f?.text ?? '') && args.length === 1) a = unwrap(args[0]);
    else return undefined;
  }
  return a.type === 'call_expression' ? undefined : a;
}

/** The type and the arguments of an object an expression makes: `T(a)`, `T{a}`, `new T(a)`, `std::make_unique<T>(a)`. */
function madeObject(n: Node): { type: string; args: Node[] } | undefined {
  const items = (list: Node | null) => named(list).filter((c) => c.type !== 'comment');
  if (n.type === 'new_expression') return { type: n.childForFieldName('type')?.text ?? '', args: items(n.childForFieldName('arguments')) };
  if (n.type === 'compound_literal_expression') return { type: n.childForFieldName('type')?.text ?? '', args: items(n.childForFieldName('value')) };
  if (n.type !== 'call_expression') return undefined;
  const f = n.childForFieldName('function')?.text ?? '';
  const held = /^(?:std::|boost::)?make_(?:unique|shared)\s*<(.*)>$/s.exec(f);
  // `T(a)` reads like a call: a class by its last name (`soci::session`, `ssl::stream<tcp::socket>`)
  return { type: held ? held[1] : f, args: argNodes(n) };
}

/** Calls giving their argument back as it is. */
const MOVES = /^(?:std::)?(?:move|forward\s*<.*>|ref)$/s;

/** Declared types that are no handle, whatever they are given (a flag, a text, a list). */
const NO_HANDLE = /^(?:const\s+)?(?:bool|char|double|float|size_t|(?:std::)?(?:string|string_view|size_t|vector|map|set|unordered_\w+|chrono)\b)/;

function calleeName(call: Node): string | undefined {
  const f = call.childForFieldName('function');
  if (!f) return undefined;
  if (f.type === 'identifier') return f.text;
  // `::connect(…)`, `std::stoi(…)`
  if (f.type === 'qualified_identifier') {
    const scope = f.childForFieldName('scope')?.text ?? '';
    if (scope === '' || scope === 'std') return f.childForFieldName('name')?.text;
  }
  return undefined;
}

/**
 * The arguments of `T x(a, b)` / `T x{a, b}`, and of `T x(a, f(b))` / `T x(io, atoi(argv[1]))` that the grammar reads
 * as the declaration of a function `x` whose parameters have the types `a` and `f` (C++ reads a variable when an item
 * cannot be a parameter; see the extractor's `ctorArgs`) — items read back as values by `resolve`. None for a real
 * declaration (`int f(int n)`: a named parameter).
 */
function ctorItems(d: Node): Node[] {
  if (d.type === 'init_declarator') {
    const v = d.childForFieldName('value');
    return v?.type === 'argument_list' || v?.type === 'initializer_list' ? named(v).filter((c) => c.type !== 'comment') : [];
  }
  if (d.type !== 'function_declarator') return [];
  const items = named(d.childForFieldName('parameters')).filter((c) => c.type !== 'comment');
  const item = (p: Node): boolean =>
    p.type === 'parameter_declaration' && (named(p).length === 1 || (itemArgs(p)?.every(item) ?? p.childForFieldName('declarator')?.type === 'abstract_array_declarator'));
  return items.every(item) ? items : [];
}

/** `f(a, b)` read as a parameter's type `f` with an unnamed function declarator: its items; undefined for a name. */
function itemArgs(p: Node): Node[] | undefined {
  const decl = p.childForFieldName('declarator');
  if (decl?.type !== 'abstract_function_declarator' || decl.childForFieldName('declarator') || named(p).length !== 2) return undefined;
  return named(decl.childForFieldName('parameters')).filter((c) => c.type !== 'comment');
}

/** `asio::ip::make_address(…)`, `tcp::v4()`: the last name of a qualified function. */
function qualifiedLast(call: Node): string | undefined {
  const f = call.childForFieldName('function');
  return f?.type === 'qualified_identifier' ? f.text.replace(/<[^<>]*>/g, '').split('::').pop()?.trim() : undefined;
}

/** `s.c_str()`: the method's name, for conversions. */
function memberName(call: Node): string | undefined {
  const f = call.childForFieldName('function');
  return f?.type === 'field_expression' ? f.childForFieldName('field')?.text : undefined;
}

/** `static_cast<uint16_t>(port)`: the cast's name. */
function castName(call: Node): string | undefined {
  const f = call.childForFieldName('function');
  return f?.type === 'template_function' ? f.childForFieldName('name')?.text : undefined;
}

function objectOf(call: Node): Node | undefined {
  const f = call.childForFieldName('function');
  return f?.type === 'field_expression' ? (f.childForFieldName('argument') ?? undefined) : undefined;
}

function argNodes(call: Node): Node[] {
  return named(call.childForFieldName('arguments')).filter((a) => a.type !== 'comment');
}

/** `(struct sockaddr *)&a`, `(x)`, `&x`: the value inside. */
function unwrap(n: Node): Node {
  for (let i = 0; i < 6; i++) {
    if (n.type === 'parenthesized_expression' || n.type === 'pointer_expression') n = named(n)[0] ?? n;
    else if (n.type === 'cast_expression') n = n.childForFieldName('value') ?? n;
    else break;
  }
  return n;
}

function fieldPath(n: Node): string[] | undefined {
  const out: string[] = [];
  let cur: Node | null = n;
  for (let i = 0; cur && i < 8; i++) {
    if (cur.type === 'field_expression') {
      out.unshift(cur.childForFieldName('field')?.text ?? '');
      cur = cur.childForFieldName('argument');
    } else if (cur.type === 'identifier' || cur.type === 'this') {
      out.unshift(cur.text);
      return out;
    } else if (cur.type === 'parenthesized_expression' || cur.type === 'pointer_expression') cur = named(cur)[0] ?? null;
    else return undefined;
  }
  return undefined;
}

function declName(d: Node | null): string | undefined {
  for (let i = 0; d && i < 8; i++) {
    if (d.type === 'identifier' || d.type === 'field_identifier') return d.text;
    d = d.childForFieldName('declarator') ?? named(d).find((c) => c.type === 'identifier') ?? null;
  }
  return undefined;
}

function paramNames(fn: Node): string[] {
  let d: Node | null = fn.childForFieldName('declarator');
  for (let i = 0; d && d.type !== 'function_declarator' && i < 8; i++) d = d.childForFieldName('declarator');
  const list = d?.childForFieldName('parameters');
  return named(list)
    .filter((p) => p.type === 'parameter_declaration' || p.type === 'optional_parameter_declaration')
    .map((p) => declName(p.childForFieldName('declarator')) ?? '');
}

/** A part of a `+` that is a string for certain: a literal, `std::string(…)`, `to_string(…)`, such a `+`. */
function stringy(n: Node): boolean {
  n = unwrap(n);
  if (/^(?:string_literal|concatenated_string|raw_string_literal)$/.test(n.type)) return true;
  if (n.type === 'call_expression') return /^(?:string|to_string|string_view|format|path|u8path|basic_string)$/.test(qualifiedLast(n) ?? calleeName(n) ?? '');
  if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '+')
    return [n.childForFieldName('left'), n.childForFieldName('right')].some((c) => !!c && stringy(c));
  return false;
}

/** A part of a `/` that makes it a path's: a literal, or a `path` made of something. */
function pathy(n: Node): boolean {
  n = unwrap(n);
  if (/^(?:string_literal|concatenated_string|raw_string_literal)$/.test(n.type)) return true;
  if (n.type === 'call_expression') return /^(?:path|u8path)$/.test(qualifiedLast(n) ?? calleeName(n) ?? '');
  if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '/') return [n.childForFieldName('left'), n.childForFieldName('right')].some((c) => !!c && pathy(c));
  return false;
}

function stringValue(n: Node): string | undefined {
  if (n.type === 'concatenated_string') return named(n).map((c) => stringValue(c) ?? '').join('');
  if (n.type === 'raw_string_literal') return n.text.replace(/^R"[^(]*\(|\)[^)]*"$/g, '');
  if (n.type === 'string_literal') return named(n).filter((c) => c.type === 'string_content' || c.type === 'escape_sequence').map((c) => c.text).join('');
  return undefined;
}

function findGetenv(n: Node): string | undefined {
  if (n.type === 'call_expression' && calleeName(n) === 'getenv') {
    const a = argNodes(n)[0];
    return a ? (stringValue(a) ?? a.text) : undefined;
  }
  for (const c of named(n)) {
    const e = findGetenv(c);
    if (e) return e;
  }
  return undefined;
}

/** `SOCK_DGRAM` → udp, `AF_UNIX` → unix, else tcp. */
function protoOf(args: string): NetProto {
  if (/\bAF_(UNIX|LOCAL)\b|\bPF_(UNIX|LOCAL)\b/.test(args)) return 'unix';
  if (/\bSOCK_DGRAM\b/.test(args)) return 'udp';
  return 'tcp';
}
