/**
 * The program's edge in C and C++: POSIX socket calls (`socket`, `connect`, `bind`, `listen`, `accept`, `send…`,
 * `recv…`), libcurl requests, Boost.Asio and Beast (sockets, streams, acceptors, resolvers, endpoints, their reads
 * and writes), the client and server libraries in `LIB_FN` and `LIB_CLASSES` (gRPC, ZeroMQ, MQTT, AMQP, database
 * clients, libssh, cpp-httplib, cpprestsdk, POCO, Qt) and files (`fopen`, `open`, `std::ifstream` / `std::ofstream`,
 * the reads and writes through them, `std::filesystem::copy` and `rename`) —
 * with the socket or file each call acts on and its address or path as far as the function tells it: a literal, a
 * `#define` or constant, `getenv`, `argv`, a parameter (followed through its callers by core/analysis/outside.ts, which makes
 * endpoints and wires of all this).
 *
 * A separate pass over the syntax tree the extractor already parsed: it only looks at calls by these names, so the
 * rest of the extraction is untouched. A library is added as a row of `LIB_FN` (functions) or `LIB_CLASSES` (classes:
 * what constructing one and calling its methods do), with no code of its own.
 */
import type { Node } from 'web-tree-sitter';
import type { AddrExpr, BoundaryRole, FileMode, NetProto, RawBoundary, RawConstant, RawEntity, RawPass, SockRef } from '../model';
import type { HandleType } from '../outside';
import { clip, lineOf, lookup, named, table } from './common';

interface SocketApi {
  role: BoundaryRole;
  /** argument counts the POSIX call takes: a method or a function of the program with that name differs */
  arity: number[];
  /** index of the socket argument */
  sock?: number;
}

const SOCKET_API: Record<string, SocketApi> = table({
  socket: { role: 'socket', arity: [3] },
  connect: { role: 'connect', arity: [3], sock: 0 },
  bind: { role: 'listen', arity: [3], sock: 0 },
  listen: { role: 'listen', arity: [2], sock: 0 },
  accept: { role: 'accept', arity: [3], sock: 0 },
  accept4: { role: 'accept', arity: [4], sock: 0 },
  send: { role: 'send', arity: [4], sock: 0 },
  sendto: { role: 'send', arity: [6], sock: 0 },
  sendmsg: { role: 'send', arity: [3], sock: 0 },
  recv: { role: 'recv', arity: [4], sock: 0 },
  recvfrom: { role: 'recv', arity: [6], sock: 0 },
  recvmsg: { role: 'recv', arity: [3], sock: 0 },
});

/** Calls that put a host or a port into an address: where it is among their arguments. */
const ADDR_API: Record<string, { host?: number; port?: number }> = table({
  inet_pton: { host: 1 },
  inet_aton: { host: 0 },
  inet_addr: { host: 0 },
  gethostbyname: { host: 0 },
  getaddrinfo: { host: 0, port: 1 },
  htons: { port: 0 },
});

/** One-argument conversions a host or port goes through without changing what it is (Asio's `make_address` too). */
const CONVERT = new Set([
  ...['atoi', 'atol', 'atoll', 'strtol', 'strtoul', 'htons', 'htonl', 'stoi', 'stol', 'stoul', 'string', 'string_view', 'c_str', 'data', 'to_string'],
  // the string and URL wrappers of libraries: Qt (`QUrl("…")`, `QNetworkRequest(url)`), cpprestsdk (`U("…")`), POCO
  ...['QString', 'QStringLiteral', 'QLatin1String', 'QUrl', 'QNetworkRequest', 'QHostAddress', 'U', 'uri', 'to_string_t', 'URI', 'toStdString', 'toUtf8', 'constData'],
]);
const ASIO_ADDRESS = new Set(['make_address', 'make_address_v4', 'make_address_v6', 'from_string']);

/** Calls opening a file: where the path is, and the mode (`"rb"`) or the flags (`O_WRONLY | O_CREAT`). */
const FILE_OPEN: Record<string, { arity: number[]; path: number; mode?: number; flags?: number; fixed?: FileMode }> = table({
  fopen: { arity: [2], path: 0, mode: 1 },
  freopen: { arity: [3], path: 0, mode: 1 },
  open: { arity: [2, 3], path: 0, flags: 1 },
  openat: { arity: [3, 4], path: 1, flags: 2 },
  creat: { arity: [2], path: 0, fixed: 'w' },
});

/**
 * Reads and writes through a stream or a descriptor, with where the handle is for each argument count: a file or a
 * socket, as the handle turns out to be (`read(fd, …)` on a socket receives; Asio's `write(socket, buffer)` sends).
 * `variadic`: the handle's place whatever the count (`fprintf(f, fmt, …)`).
 */
type HandleIo = { role: 'read' | 'write'; on: Record<number, number>; variadic?: number };
const HANDLE_IO: Record<string, HandleIo> = table<HandleIo>({
  fread: { role: 'read', on: { 4: 3 } },
  fgets: { role: 'read', on: { 3: 2 } },
  fgetc: { role: 'read', on: { 1: 0 } },
  getc: { role: 'read', on: { 1: 0 } },
  fscanf: { role: 'read', on: {}, variadic: 0 },
  getline: { role: 'read', on: { 2: 0, 3: 2 } },
  getdelim: { role: 'read', on: { 4: 3 } },
  read: { role: 'read', on: { 2: 0, 3: 0 } },
  pread: { role: 'read', on: { 4: 0 } },
  fwrite: { role: 'write', on: { 4: 3 } },
  fputs: { role: 'write', on: { 2: 1 } },
  fputc: { role: 'write', on: { 2: 1 } },
  putc: { role: 'write', on: { 2: 1 } },
  fprintf: { role: 'write', on: {}, variadic: 0 },
  vfprintf: { role: 'write', on: { 3: 0 } },
  write: { role: 'write', on: { 2: 0, 3: 0 } },
  pwrite: { role: 'write', on: { 4: 0 } },
});

/** Asio's and Beast's free functions on a socket or stream, its first argument: `asio::connect(s, endpoints)`,
 *  `asio::async_write(s, …)`, `http::read(stream, buffer, res)`. */
const ASIO_FN: Record<string, BoundaryRole> = table({
  connect: 'connect',
  async_connect: 'connect',
  write: 'write',
  async_write: 'write',
  read: 'read',
  async_read: 'read',
  read_until: 'read',
  async_read_until: 'read',
  read_header: 'read',
  async_read_header: 'read',
});
/** The namespaces they are called through (`boost::asio::`, Beast's `net::` alias, `http::`, `websocket::`). */
const ASIO_SCOPE = /(?:^|::)(?:asio|net|beast|http|websocket)$/;
/** Their names no other library uses: recognised without a namespace (`using namespace boost::asio`). */
const ASIO_ONLY = new Set(['async_connect', 'async_write', 'async_read', 'async_read_until', 'read_until', 'async_read_header']);

/**
 * Methods of Asio and Beast sockets, streams and acceptors, and of file streams. `own`: a name only a socket has,
 * so the object is one whatever its type; the others (`connect`, `send`, `read`, `open` …) count only on an object
 * known to be a socket or a file (by its type, or by what made it).
 */
const HANDLE_METHOD: Record<string, { role: BoundaryRole; own?: boolean }> = table({
  connect: { role: 'connect' },
  async_connect: { role: 'connect', own: true },
  bind: { role: 'listen' },
  listen: { role: 'listen' },
  accept: { role: 'accept' },
  async_accept: { role: 'accept', own: true },
  send: { role: 'send' },
  async_send: { role: 'send', own: true },
  write_some: { role: 'send', own: true },
  async_write_some: { role: 'send', own: true },
  send_to: { role: 'send', own: true },
  async_send_to: { role: 'send', own: true },
  receive: { role: 'recv' },
  async_receive: { role: 'recv', own: true },
  read_some: { role: 'recv', own: true },
  async_read_some: { role: 'recv', own: true },
  receive_from: { role: 'recv', own: true },
  async_receive_from: { role: 'recv', own: true },
  handshake: { role: 'connect' },
  async_handshake: { role: 'connect' },
  read: { role: 'read' },
  async_read: { role: 'read' },
  getline: { role: 'read' },
  write: { role: 'write' },
  async_write: { role: 'write' },
  put: { role: 'write' },
  open: { role: 'open' },
});

/**
 * A library call at the program's edge, by where its arguments are: the address (`host` and `port`, or a `url`, a
 * `host:port` target or a connection string), the handle it acts on (`sock`), a file's `path`. `anyHost`: the
 * library listens on every address of the machine when only a port is given (`ServerSocket(8080)`).
 */
interface LibCall {
  role: BoundaryRole;
  proto?: NetProto;
  host?: number;
  port?: number;
  url?: number;
  sock?: number;
  path?: number;
  mode?: FileMode;
  anyHost?: boolean;
  /** the result is a handle later calls act on (`void *s = zmq_socket(ctx, ZMQ_REQ)`) */
  into?: boolean;
  /** argument counts it takes, when another function of that name may differ */
  arity?: number[];
  /** a method name only this library uses: recognised on an object whose type the function does not tell (a member) */
  own?: boolean;
}

/**
 * Client and server libraries called as functions, by name as written (`grpc::CreateChannel`, or unqualified after a
 * `using`). Their address is found like a socket's: a literal, a constant, `getenv`, `argv`, a parameter.
 */
const LIB_FN: Record<string, LibCall> = table({
  // RPC
  'grpc::CreateChannel': { role: 'connect', proto: 'grpc', url: 0 },
  'grpc::CreateCustomChannel': { role: 'connect', proto: 'grpc', url: 0 },
  CreateChannel: { role: 'connect', proto: 'grpc', url: 0, arity: [2] },
  // message queues: ZeroMQ, MQTT (Mosquitto, Paho), AMQP (rabbitmq-c)
  zmq_socket: { role: 'socket', proto: 'zmq', into: true },
  zmq_connect: { role: 'connect', proto: 'zmq', sock: 0, url: 1 },
  zmq_bind: { role: 'listen', proto: 'zmq', sock: 0, url: 1 },
  zmq_send: { role: 'send', sock: 0 },
  zmq_recv: { role: 'recv', sock: 0 },
  zmq_msg_send: { role: 'send', sock: 1 },
  zmq_msg_recv: { role: 'recv', sock: 1 },
  mosquitto_connect: { role: 'connect', proto: 'mqtt', host: 1, port: 2 },
  mosquitto_connect_async: { role: 'connect', proto: 'mqtt', host: 1, port: 2 },
  MQTTClient_create: { role: 'connect', proto: 'mqtt', url: 1 },
  MQTTAsync_create: { role: 'connect', proto: 'mqtt', url: 1 },
  amqp_socket_open: { role: 'connect', proto: 'amqp', host: 1, port: 2 },
  // databases: MySQL / MariaDB, PostgreSQL, Redis (hiredis), MongoDB, SQLite (a file)
  mysql_real_connect: { role: 'connect', proto: 'mysql', host: 1, port: 5 },
  PQconnectdb: { role: 'connect', proto: 'postgres', url: 0 },
  PQconnectStart: { role: 'connect', proto: 'postgres', url: 0 },
  PQsetdbLogin: { role: 'connect', proto: 'postgres', host: 0, port: 1 },
  redisConnect: { role: 'connect', proto: 'redis', host: 0, port: 1 },
  redisConnectWithTimeout: { role: 'connect', proto: 'redis', host: 0, port: 1 },
  redisConnectNonBlock: { role: 'connect', proto: 'redis', host: 0, port: 1 },
  redisAsyncConnect: { role: 'connect', proto: 'redis', host: 0, port: 1 },
  redisConnectUnix: { role: 'connect', proto: 'redis', url: 0 },
  mongoc_client_new: { role: 'connect', proto: 'mongodb', url: 0 },
  sqlite3_open: { role: 'open', path: 0, mode: 'rw' },
  sqlite3_open_v2: { role: 'open', path: 0, mode: 'rw' },
  // SSH (libssh): the host and port are options of the session, `ssh_connect` connects (see `SSH_OPTION`)
  ssh_connect: { role: 'connect', proto: 'ssh' },
});

/** `ssh_options_set(session, SSH_OPTIONS_HOST, host)`: an address part for the session's `ssh_connect`. */
const SSH_OPTION: Record<string, 'host' | 'port'> = table({ SSH_OPTIONS_HOST: 'host', SSH_OPTIONS_PORT: 'port', SSH_OPTIONS_PORT_STR: 'port' });

/** Copying or moving a file: its source read, its target written (`std::filesystem::copy`, C's `rename`). */
const FILE_COPY = /^(?:(?:std::)?(?:filesystem|fs)::(?:copy|copy_file|rename)|rename)$/;

/**
 * Library classes: what making one does (`httplib::Client cli("http://host:8080")`) and what its methods do on an
 * object declared of that type (`builder.AddListeningPort("0.0.0.0:50051", …)`). `ctor` may depend on how many
 * arguments are given. `handle`: also a socket (its protocol) for reads, writes and sockets passed on.
 */
const LIB_CLASSES: { type: RegExp; handle?: NetProto; ctor?: (argc: number) => LibCall | undefined; methods?: Record<string, LibCall> }[] = [
  // gRPC
  { type: /\b(?:grpc::)?ServerBuilder\b/, methods: { AddListeningPort: { role: 'listen', proto: 'grpc', url: 0, own: true } } },
  // ZeroMQ (cppzmq)
  {
    type: /\bzmq::socket_t\b/,
    handle: 'zmq',
    methods: { connect: { role: 'connect', proto: 'zmq', url: 0 }, bind: { role: 'listen', proto: 'zmq', url: 0 } },
  },
  // cpp-httplib
  { type: /\bhttplib::SSLClient\b/, ctor: (n) => (n >= 2 ? { role: 'connect', proto: 'https', host: 0, port: 1 } : { role: 'connect', proto: 'https', url: 0 }) },
  { type: /\bhttplib::Client\b/, ctor: (n) => (n >= 2 ? { role: 'connect', proto: 'http', host: 0, port: 1 } : { role: 'connect', proto: 'http', url: 0 }) },
  {
    type: /\bhttplib::(?:SSL)?Server\b/,
    methods: { listen: { role: 'listen', proto: 'http', host: 0, port: 1 }, bind_to_port: { role: 'listen', proto: 'http', host: 0, port: 1 } },
  },
  // cpprestsdk
  { type: /\bhttp_client\b/, ctor: () => ({ role: 'connect', proto: 'http', url: 0 }) },
  { type: /\bhttp_listener\b/, ctor: () => ({ role: 'listen', proto: 'http', url: 0 }) },
  { type: /\bwebsocket_(?:callback_)?client\b/, methods: { connect: { role: 'connect', proto: 'ws', url: 0 } } },
  // POCO
  { type: /\bHTTPSClientSession\b/, ctor: (n) => (n ? { role: 'connect', proto: 'https', host: 0, port: 1 } : undefined) },
  { type: /\bHTTPClientSession\b/, ctor: (n) => (n ? { role: 'connect', proto: 'http', host: 0, port: 1 } : undefined) },
  { type: /\bPoco::Net::(?:StreamSocket|SecureStreamSocket)\b/, handle: 'tcp' },
  { type: /\bPoco::Net::DatagramSocket\b/, handle: 'udp' },
  { type: /\bPoco::Net::(?:ServerSocket|SecureServerSocket)\b/, handle: 'tcp', ctor: (n) => (n === 1 ? { role: 'listen', proto: 'tcp', port: 0, anyHost: true } : undefined) },
  // Qt
  {
    type: /\bQ(?:Tcp|Ssl)Socket\b/,
    handle: 'tcp',
    methods: {
      connectToHost: { role: 'connect', proto: 'tcp', host: 0, port: 1, own: true },
      connectToHostEncrypted: { role: 'connect', proto: 'tcp', host: 0, port: 1, own: true },
    },
  },
  { type: /\bQUdpSocket\b/, handle: 'udp', methods: { writeDatagram: { role: 'send', proto: 'udp', host: 1, port: 2, arity: [3], own: true }, bind: { role: 'listen', proto: 'udp', host: 0, port: 1, arity: [2, 3] } } },
  { type: /\bQLocalSocket\b/, handle: 'unix', methods: { connectToServer: { role: 'connect', proto: 'unix', url: 0, own: true } } },
  { type: /\bQTcpServer\b/, methods: { listen: { role: 'listen', proto: 'tcp', host: 0, port: 1 } } },
  { type: /\bQLocalServer\b/, methods: { listen: { role: 'listen', proto: 'unix', url: 0 } } },
  {
    type: /\bQNetworkAccessManager\b/,
    methods: Object.fromEntries(['get', 'post', 'put', 'head', 'deleteResource', 'sendCustomRequest'].map((m) => [m, { role: 'request', proto: 'http', url: 0 } as LibCall])),
  },
  { type: /\bQWebSocket\b/, handle: 'ws', methods: { open: { role: 'connect', proto: 'ws', url: 0 } } },
];

function libClass(type: string | undefined): (typeof LIB_CLASSES)[number] | undefined {
  return type ? LIB_CLASSES.find((c) => c.type.test(type)) : undefined;
}

/** A method of a library class: by the object's type when the function tells it, else by a name only one uses. */
function libMethod(type: string | undefined, name: string, argc: number): LibCall | undefined {
  const fits = (m: LibCall | undefined) => (m && (!m.arity || m.arity.includes(argc)) ? m : undefined);
  if (type !== undefined) {
    const c = libClass(type);
    return c?.methods ? fits(lookup(c.methods, name)) : undefined;
  }
  for (const c of LIB_CLASSES) {
    const m = c.methods && fits(lookup(c.methods, name));
    if (m?.own) return m;
  }
  return undefined;
}

/** Asio and Beast types of sockets, streams and acceptors; resolvers; endpoints (an address and a port). */
const ASIO_SOCKET =
  /\b(?:(?:tcp|udp|icmp)::(?:socket|acceptor)|basic_(?:stream|datagram|raw|seq_packet)_socket|basic_socket_acceptor|tcp_stream|basic_stream|websocket::stream|ssl::stream|(?:stream|datagram|seq_packet)_protocol::(?:socket|acceptor))\b/;
const ASIO_RESOLVER = /\b(?:(?:tcp|udp)::resolver|basic_resolver)\b/;
const ASIO_QUERY = /\bresolver::query\b/;
const ASIO_ENDPOINT = /\b(?:(?:tcp|udp|icmp)::endpoint|basic_endpoint|endpoint_type)\b/;
/** C++ file streams: `std::ifstream` (read), `std::ofstream` (written), `std::fstream` (both). */
const FILE_STREAM = /\b(?:std::)?(?:basic_)?([io]?)fstream\b/;
/** Asio's files (`asio::stream_file`, `random_access_file`): read and written like its sockets. */
const ASIO_FILE = /\b(?:basic_)?(?:stream|random_access)_file\b/;

/** What a C or C++ type says of a handle: a socket (with its protocol) or a file (with how it is opened). */
export function cppHandleType(type: string): HandleType | undefined {
  const f = FILE_STREAM.exec(type);
  if (f) return { kind: 'file', mode: f[1] === 'i' ? 'r' : f[1] === 'o' ? 'w' : 'rw' };
  if (/\bFILE\s*\*/.test(type) || ASIO_FILE.test(type)) return { kind: 'file' };
  const lib = libClass(type)?.handle;
  if (lib) return { kind: 'socket', proto: lib };
  if (ASIO_SOCKET.test(type))
    return { kind: 'socket', proto: /websocket::/.test(type) ? 'ws' : /\budp::|datagram_protocol/.test(type) ? 'udp' : /\blocal::|(?:stream|seq_packet)_protocol/.test(type) ? 'unix' : 'tcp' };
  return undefined;
}

/** `"rb"`, `"a+"`: how `fopen` opens a file. */
function fopenMode(m: string): FileMode {
  return m.includes('+') ? 'rw' : /^[wax]/.test(m) ? 'w' : 'r';
}

/** `O_WRONLY | O_CREAT`, `std::ios::in | std::ios::out`: how `open` or a file stream opens a file, when written. */
function flagsMode(flags: string): FileMode | undefined {
  if (/\bO_RDWR\b|\bread_write\b/.test(flags) || (/\bios(?:_base)?::in\b/.test(flags) && /\bios(?:_base)?::(?:out|app|trunc)\b/.test(flags))) return 'rw';
  if (/\bO_WRONLY\b|\bwrite_only\b|\bios(?:_base)?::(?:out|app|trunc)\b/.test(flags)) return 'w';
  if (/\bO_RDONLY\b|\bread_only\b|\bios(?:_base)?::in\b/.test(flags) || flags.trim() === '0') return 'r';
  return undefined;
}

/** An Asio file opened by its constructor: `(executor, path, stream_file::read_only)`, its path and flags. */
function asioFileArgs(args: Node[]): { path: Node; flags: Node } | undefined {
  return args.length === 3 && /\b(?:stream|random_access)_file::/.test(args[2].text) ? { path: args[1], flags: args[2] } : undefined;
}

/** Methods reading a setting by key: `cfg.get("local_ip", "0.0.0.0")`, `conf.value("port")`. */
const CONFIG_GETTER = /^(get|get[A-Z]\w*|value|lookup|read|opt|option|setting|param|at)$/;

/** Address constants of the socket API: every address of the machine (`*`), or its loopback. */
const WELL_KNOWN: Record<string, string> = table({
  INADDR_ANY: '*',
  in6addr_any: '*',
  INADDR_LOOPBACK: '127.0.0.1',
  in6addr_loopback: '::1',
  // Qt's special addresses
  'QHostAddress::Any': '*',
  'QHostAddress::AnyIPv4': '*',
  'QHostAddress::AnyIPv6': '*',
  'QHostAddress::LocalHost': '127.0.0.1',
  'QHostAddress::LocalHostIPv6': '::1',
});
const wellKnown = (name: string): string | undefined => lookup(WELL_KNOWN, name);

const FN_NODES = new Set(['function_definition']);

interface FnScope {
  key: string;
  node: Node | null;
  params: string[];
  /** a bare name the function does not declare: a member of its class, or a variable of its file */
  member: boolean;
  /** values given to names in the function (declared there or not), for following an address back */
  defs?: Map<string, { line: number; value: Node; text: string }[]>;
  /** names the function declares: its own locals */
  declared?: Set<string>;
  /** the declared type of each local (`tcp::socket`, `std::ifstream`, `int`): what a handle is */
  types?: Map<string, string>;
  /** Asio endpoints declared in the function (`tcp::endpoint ep(tcp::v4(), 13);`), by name */
  endpoints?: Map<string, { host: AddrExpr; port: AddrExpr }>;
}

/** The standard streams: never a file the program opens. */
const STD_STREAMS = new Set(['cout', 'cerr', 'clog', 'cin', 'wcout', 'wcerr', 'wclog', 'wcin', 'stdout', 'stderr', 'stdin']);

export function scanCppBoundaries(root: Node, entities: RawEntity[]): { boundaries: RawBoundary[]; constants: RawConstant[]; passes: RawPass[] } {
  const constants: RawConstant[] = [];
  const boundaries: RawBoundary[] = [];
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
  const parts = new Map<FnScope, { host: AddrExpr[]; port: AddrExpr[] }>();
  const partsOf = (s: FnScope) => parts.get(s) ?? parts.set(s, { host: [], port: [] }).get(s)!;
  // Asio endpoints a declaration or an initializer binds to directly: not address parts of their function too
  const bound = new Set<number>();

  const visit = (n: Node, fn: Node | null, inBody: boolean, depth: number) => {
    if (depth > 400) return;
    if (FN_NODES.has(n.type)) {
      for (const c of named(n)) visit(c, n, true, depth + 1);
      return;
    }
    if (!inBody) constant(n, constants);
    if (n.type === 'call_expression') call(n, scopeOf(fn));
    if (fn && n.type === 'declaration') declaration(n, scopeOf(fn));
    if (fn && n.type === 'binary_expression') shift(n, scopeOf(fn));
    if (fn && n.type === 'compound_literal_expression' && ASIO_ENDPOINT.test(n.childForFieldName('type')?.text ?? '')) endpointParts(n, scopeOf(fn));
    // a member taking a parameter (`fd_(fd)` in a constructor, `fd_ = fd;`): a socket handed over, if it is one
    if (fn && (n.type === 'field_initializer' || n.type === 'assignment_expression')) {
      adopt(n, scopeOf(fn));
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
      if (on) boundaries.push({ caller: s.key, line, api: asio, role: ASIO_FN[asio], on, proto: /(?:^|::)http::/.test(f?.text ?? '') ? 'http' : undefined });
      return;
    }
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
    const api = /^std::/.test(f?.text ?? '') ? undefined : lookup(SOCKET_API, name);
    if (!api || !api.arity.includes(args.length)) return;
    const b: RawBoundary = { caller: s.key, line, api: name, role: api.role };
    if (api.sock !== undefined) b.on = sockRef(args[api.sock], s);
    if (name === 'socket') b.proto = protoOf(args.map((a) => a.text).join(' '));
    if (name === 'accept' || name === 'accept4' || name === 'socket') b.into = resultRef(n, s);
    boundaries.push(b);
  };

  /** A call of a library at the program's edge (`LIB_FN`, `LIB_CLASSES`): its address or path from its arguments. */
  const libCall = (n: Node | null, lib: LibCall, api: string, args: Node[], s: FnScope, line: number, handle?: { on?: SockRef; into?: SockRef }) => {
    const at = (i?: number) => (i !== undefined && args[i] ? resolve(args[i], s, line, 0) : undefined);
    const b: RawBoundary = { caller: s.key, line, api, role: lib.role };
    if (lib.proto) b.proto = lib.proto;
    if (lib.role === 'open') {
      b.path = at(lib.path);
      if (lib.mode) b.mode = lib.mode;
    } else {
      const host = at(lib.host);
      const port = at(lib.port);
      const url = at(lib.url);
      if (host) b.host = host;
      else if (lib.anyHost && port) b.host = { text: '*', value: '*', line };
      if (port) b.port = port;
      if (url) b.url = url;
    }
    const on = handle?.on ?? (lib.sock !== undefined && args[lib.sock] ? sockRef(args[lib.sock], s) : undefined);
    if (on) b.on = on;
    const into = handle?.into ?? (lib.into && n ? resultRef(n, s) : undefined);
    if (into) b.into = into;
    boundaries.push(b);
  };

  /** Arguments whose origin the function tells: an address or a path handed on may end in a connect or an open
   *  elsewhere (`Server srv(io, std::atoi(argv[1]))` too: a constructor's arguments). */
  const recordPasses = (args: Node[], s: FnScope, line: number) => {
    if (!s.node) return;
    args.slice(0, 6).forEach((a, i) => {
      const u = unwrap(a);
      if (!/^(?:identifier|conditional_expression|call_expression|subscript_expression|parameter_declaration|type_identifier)$/.test(u.type)) return;
      const e = resolve(a, s, line, 0);
      if (e.env || e.argv !== undefined || e.config || e.value !== undefined) passes.push({ caller: s.key, line, arg: i, expr: e });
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
      if (h!.kind === 'file') {
        // a stream opened on a path; one declared without (`std::ofstream out;`) waits for `out.open(path)`
        const af = ASIO_FILE.test(type) ? asioFileArgs(args) : undefined;
        if (af) boundaries.push({ caller: s.key, line, api: clip(type, 30), role: 'open', path: resolve(af.path, s, line, 0), mode: flagsMode(af.flags.text), into: { local: name } });
        else if (FILE_STREAM.test(type) && args[0])
          boundaries.push({ caller: s.key, line, api: clip(type, 30), role: 'open', path: resolve(args[0], s, line, 0), mode: (args[1] && flagsMode(args[1].text)) ?? h!.mode, into: { local: name } });
        continue;
      }
      boundaries.push({ caller: s.key, line, api: clip(type, 30), role: 'socket', proto: h!.proto, into: { local: name } });
      const ep = boundEndpoint(args, s);
      if (ep) boundaries.push({ caller: s.key, line, api: clip(type, 30), role: 'listen', proto: h!.proto, ...ep, into: { local: name } });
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
    const t = s.types!.get(name);
    return t === undefined || /\bauto\b|\bdecltype\b/.test(t) ? undefined : t;
  };

  const adopted: RawBoundary[] = [];
  const adopt = (n: Node, s: FnScope) => {
    let left: Node | null;
    let right: Node | undefined;
    if (n.type === 'field_initializer') {
      left = named(n).find((c) => c.type === 'field_identifier') ?? null;
      const args = named(n.childForFieldName('arguments') ?? named(n).find((c) => c.type === 'argument_list') ?? null);
      right = args.length === 1 ? args[0] : undefined;
    } else {
      left = n.childForFieldName('left');
      right = n.childForFieldName('right') ?? undefined;
    }
    // `ip_(std::move(ip))`
    if (right?.type === 'call_expression' && /^(std::)?move$/.test(right.childForFieldName('function')?.text ?? '')) right = argNodes(right)[0];
    if (!left || !right || right.type !== 'identifier') return;
    const i = s.params.indexOf(right.text);
    if (i < 0) return;
    const into = left.type === 'field_identifier' ? { self: [left.text] } : sockRef(left, s);
    if (into?.self) adopted.push({ caller: s.key, line: lineOf(n), api: n.type === 'field_initializer' ? `${left.text}(${right.text})` : clip(n.text, 40), role: 'adopt', on: { param: i }, into });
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
  /** Where a call's result goes: `int c = accept(…)`, `fd_ = socket(…)`, `this->fd_ = socket(…)`. */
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
    return undefined;
  };

  const defsOf = (s: FnScope) => {
    if (s.defs) return s.defs;
    const defs = new Map<string, { line: number; value: Node; text: string }[]>();
    const declared = new Set<string>();
    const types = new Map<string, string>();
    const walk = (n: Node, depth: number) => {
      if (depth > 300) return;
      if (n.type === 'init_declarator') {
        const name = declName(n.childForFieldName('declarator'));
        const v = n.childForFieldName('value');
        if (name) declared.add(name);
        if (name && v) (defs.get(name) ?? defs.set(name, []).get(name)!).push({ line: lineOf(n), value: v, text: clip(n.text, 60) });
      } else if (n.type === 'assignment_expression') {
        const l = n.childForFieldName('left');
        const v = n.childForFieldName('right');
        if (l?.type === 'identifier' && v) (defs.get(l.text) ?? defs.set(l.text, []).get(l.text)!).push({ line: lineOf(n), value: v, text: clip(n.text, 60) });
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
    if (depth > 4) return base;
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
        if (i >= 0 && !defsOf(s).get(a.text)?.some((d) => d.line < line)) return { ...base, param: i };
        const defs = (defsOf(s).get(a.text) ?? []).filter((d) => d.line <= line);
        const def = defs[defs.length - 1];
        if (def) return resolve(def.value, s, def.line, depth + 1, [...via, { text: def.text, line: def.line }]);
        if (s.node && s.declared?.has(a.text)) return base;
        return s.member && s.node ? { ...base, self: [a.text], name: a.text } : { ...base, name: a.text };
      }
      case 'call_expression': {
        const name = calleeName(a) ?? memberName(a) ?? castName(a);
        const args = argNodes(a);
        if (name === 'getenv' && args[0]) return { ...base, env: stringValue(args[0]) ?? args[0].text };
        if (name && (CONVERT.has(name) || /_cast$/.test(name))) {
          const inner = args[0] ?? objectOf(a);
          if (inner) return { ...resolve(inner, s, line, depth + 1, via), text: base.text, line: base.line };
        }
        // Asio: `make_address(host)`, `address::from_string(host)`; `tcp::v4()` and `address_v4::any()` are every
        // address of the machine, `address_v4::loopback()` its loopback
        const last = qualifiedLast(a);
        if (last && ASIO_ADDRESS.has(last) && args[0]) return { ...resolve(args[0], s, line, depth + 1, via), text: base.text, line: base.line };
        if ((last === 'v4' || last === 'v6' || last === 'any') && !args.length) return { ...base, value: '*' };
        if (last === 'loopback' && !args.length) return { ...base, value: /v6/.test(a.text) ? '::1' : '127.0.0.1' };
        // a setting by key, with its default when one is written
        const key = args[0] && stringValue(args[0]);
        if (memberName(a) && CONFIG_GETTER.test(memberName(a)!) && key !== undefined && args.length <= 2) {
          const d = args[1] ? resolve(args[1], s, line, depth + 1).value : undefined;
          return { ...base, config: key, fallback: d };
        }
        return base;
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
    const pick = (list: AddrExpr[]) => [...list].filter((x) => x.line <= b.line).pop() ?? list[0];
    b.host = pick(p.host);
    b.port = pick(p.port);
  }
  // a function making an address for its callers (`sockaddr_in endpoint(ip, port)`)
  for (const [s, p] of parts) {
    if (used.has(s) || !s.key || (!p.host.length && !p.port.length)) continue;
    boundaries.push({ caller: s.key, line: (p.host[0] ?? p.port[0]).line, api: 'address', role: 'address', host: p.host[0], port: p.port[0] });
  }
  // members taking sockets: only in a file at the network edge
  if (boundaries.length) boundaries.push(...adopted);
  return { boundaries, constants, passes };
}

/** `#define PORT 7000`, `const char *HOST = "…"`, `constexpr uint16_t kPort = 7000;` outside functions. */
function constant(n: Node, out: RawConstant[]): void {
  if (n.type === 'preproc_def') {
    const name = n.childForFieldName('name')?.text;
    const v = n.childForFieldName('value')?.text.trim();
    if (name && v && /^("[^"]*"|-?\d[\w.]*)$/.test(v)) out.push({ name, value: v.replace(/^"|"$/g, ''), line: lineOf(n) });
    return;
  }
  if (n.type !== 'declaration' && n.type !== 'field_declaration') return;
  const quals = named(n).filter((c) => c.type === 'type_qualifier').map((c) => c.text);
  if (!quals.includes('const') && !quals.includes('constexpr') && !/\bconst\b/.test(n.childForFieldName('declarator')?.text ?? '')) return;
  for (const d of n.childrenForFieldName('declarator')) {
    if (d?.type !== 'init_declarator') continue;
    const name = declName(d.childForFieldName('declarator'));
    const v = d.childForFieldName('value');
    if (!name || !v) continue;
    const value = v.type === 'number_literal' ? v.text : v.type.endsWith('string_literal') || v.type === 'concatenated_string' ? stringValue(v) : undefined;
    if (value !== undefined) out.push({ name, value, line: lineOf(d) });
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
