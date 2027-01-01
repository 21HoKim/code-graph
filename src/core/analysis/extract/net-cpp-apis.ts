/**
 * The C and C++ calls the scanner in net-cpp.ts recognises, as tables: POSIX sockets and their addresses, files,
 * Boost.Asio and Beast, and the client and server libraries (`LIB_FN` for functions, `LIB_CLASSES` for classes).
 * A library is added as a row here, with no code of its own; Python's tables are in net-python-apis.ts.
 */
import type { AddrExpr, BoundaryRole, FileMode, NetProto, RawBoundary, RawObjectCall } from '../model';
import type { HandleType, ObjectCall } from '../outside';
import { backendScheme } from '../urls';
import { lookup, table } from './common';

export interface SocketApi {
  role: BoundaryRole;
  /** argument counts the POSIX call takes: a method or a function of the program with that name differs */
  arity: number[];
  /** index of the socket argument */
  sock?: number;
}

export const SOCKET_API: Record<string, SocketApi> = table({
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
export const ADDR_API: Record<string, { host?: number; port?: number }> = table({
  inet_pton: { host: 1 },
  inet_aton: { host: 0 },
  inet_addr: { host: 0 },
  gethostbyname: { host: 0 },
  getaddrinfo: { host: 0, port: 1 },
  htons: { port: 0 },
});

/** One-argument conversions a host or port goes through without changing what it is (Asio's `make_address` too). */
export const CONVERT = new Set([
  'atoi', 'atol', 'atoll', 'strtol', 'strtoul', 'htons', 'htonl', 'stoi', 'stol', 'stoul', 'string', 'string_view', 'c_str', 'data', 'to_string', 'path', 'u8path', 'native', 'generic_string',
  // the string and URL wrappers of libraries: Qt (`QUrl("…")`, `QNetworkRequest(url)`), cpprestsdk (`U("…")`), POCO
  'QString', 'QStringLiteral', 'QLatin1String', 'QUrl', 'QNetworkRequest', 'QHostAddress', 'U', 'uri', 'to_string_t', 'URI', 'toStdString', 'toUtf8', 'constData',
]);

export const ASIO_ADDRESS = new Set(['make_address', 'make_address_v4', 'make_address_v6', 'from_string']);

/** Calls opening a file: where the path is, and the mode (`"rb"`) or the flags (`O_WRONLY | O_CREAT`). */
export const FILE_OPEN: Record<string, { arity: number[]; path: number; mode?: number; flags?: number; fixed?: FileMode }> = table({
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
export type HandleIo = { role: 'read' | 'write'; on: Record<number, number>; variadic?: number };

export const HANDLE_IO: Record<string, HandleIo> = table<HandleIo>({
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
export const ASIO_FN: Record<string, BoundaryRole> = table({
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
export const ASIO_SCOPE = /(?:^|::)(?:asio|net|beast|http|websocket)$/;

/** Their names no other library uses: recognised without a namespace (`using namespace boost::asio`). */
export const ASIO_ONLY = new Set(['async_connect', 'async_write', 'async_read', 'async_read_until', 'read_until', 'async_read_header']);

/**
 * Methods of Asio and Beast sockets, streams and acceptors, and of file streams. `own`: a name only a socket has,
 * so the object is one whatever its type; the others (`connect`, `send`, `read`, `open` …) count only on an object
 * known to be a socket or a file (by its type, or by what made it).
 */
export const HANDLE_METHOD: Record<string, { role: BoundaryRole; own?: boolean }> = table({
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
export interface LibCall {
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
  /** the argument naming the database to use (`soci::postgresql`, `"MySQL"`, `"QPSQL"`): the scheme of its address */
  backend?: number;
  /** only when that argument names a database this knows: a class name others use too (`session` after a `using`) */
  needsBackend?: boolean;
  /** the scheme of its address when written without one (`pqxx::connection("host=db")`: PostgreSQL's) */
  scheme?: string;
  /** a method setting a part of its object's address for a later connect (Qt's `db.setHostName(h)`; `name`: the
   *  database's name, its file for a database kept in one) */
  part?: 'host' | 'port' | 'name';
}

/**
 * Client and server libraries called as functions, by name as written (`grpc::CreateChannel`, or unqualified after a
 * `using`). Their address is found like a socket's: a literal, a constant, `getenv`, `argv`, a parameter.
 */
export const LIB_FN: Record<string, LibCall> = table({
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
  // Qt SQL: a connection made for a driver (`"QPSQL"`), its address set by its methods, then opened (`QSqlDatabase`)
  'QSqlDatabase::addDatabase': { role: 'socket', backend: 0, into: true },
  // MySQL Connector/C++ (X DevAPI)
  'mysqlx::getSession': { role: 'connect', proto: 'mysql', url: 0, into: true, arity: [1] },
});

/** A database connection made from a connection string, the database named before it or by its URL (soci, POCO). */
const dbSession = (needsBackend?: boolean) => (n: number): LibCall | undefined =>
  n === 2 ? { role: 'connect', backend: 0, url: 1, needsBackend } : n === 1 && !needsBackend ? { role: 'connect', url: 0 } : undefined;

/** `ssh_options_set(session, SSH_OPTIONS_HOST, host)`: an address part for the session's `ssh_connect`. */
export const SSH_OPTION: Record<string, 'host' | 'port'> = table({ SSH_OPTIONS_HOST: 'host', SSH_OPTIONS_PORT: 'port', SSH_OPTIONS_PORT_STR: 'port' });

/** Copying or moving a file: its source read, its target written (`std::filesystem::copy`, C's `rename`). */
export const FILE_COPY = /^(?:(?:std::)?(?:filesystem|fs)::(?:copy|copy_file|rename)|rename)$/;

/**
 * Library classes: what making one does (`httplib::Client cli("http://host:8080")`) and what its methods do on an
 * object declared of that type (`builder.AddListeningPort("0.0.0.0:50051", …)`). `ctor` may depend on how many
 * arguments are given. `handle`: also a socket (its protocol) for reads, writes and sockets passed on.
 */
export const LIB_CLASSES: { type: RegExp; handle?: NetProto; ctor?: (argc: number) => LibCall | undefined; methods?: Record<string, LibCall | LibCall[]> }[] = [
  // databases: soci, POCO Data (a database by name and a connection string, or a URL naming it), libpqxx, MySQL
  // Connector/C++, redis-plus-plus, mongocxx, Qt SQL. `session` and `Session` alone (after a `using`) only with a
  // database named before the connection string
  {
    type: /\bsoci::session\b/,
    ctor: dbSession(),
    methods: { open: [{ role: 'connect', backend: 0, url: 1, arity: [2] }, { role: 'connect', url: 0, arity: [1] }] },
  },
  { type: /^session$/, ctor: dbSession(true), methods: { open: { role: 'connect', backend: 0, url: 1, arity: [2], needsBackend: true } } },
  { type: /\bPoco::Data::Session\b/, ctor: dbSession() },
  { type: /^Session$/, ctor: dbSession(true) },
  { type: /\bpqxx::(?:connection|lazyconnection|asyncconnection)\b/, ctor: (n) => (n ? { role: 'connect', proto: 'postgres', scheme: 'postgresql', url: 0 } : undefined) },
  { type: /\bmysqlx::Session\b/, ctor: (n) => (n === 1 ? { role: 'connect', proto: 'mysql', scheme: 'mysqlx', url: 0 } : n >= 2 ? { role: 'connect', proto: 'mysql', host: 0, port: 1 } : undefined) },
  { type: /\bsql::(?:mysql::MySQL_)?Driver\b/, methods: { connect: { role: 'connect', proto: 'mysql', url: 0, arity: [3] } } },
  { type: /\bsw::redis::Redis(?:Cluster)?\b/, ctor: (n) => (n ? { role: 'connect', proto: 'redis', url: 0 } : undefined) },
  { type: /\bmongocxx::client\b/, ctor: (n) => (n ? { role: 'connect', proto: 'mongodb', url: 0 } : undefined) },
  {
    type: /\bQSqlDatabase\b/,
    methods: {
      setHostName: { role: 'connect', part: 'host' },
      setPort: { role: 'connect', part: 'port' },
      setDatabaseName: { role: 'connect', part: 'name' },
      open: { role: 'connect' },
    },
  },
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

/** Any of them, in one test: asked of every object a function makes, nearly none of which is one. */
const ANY_LIB_CLASS = new RegExp(LIB_CLASSES.map((c) => c.type.source).join('|'));

export function libClass(type: string | undefined): (typeof LIB_CLASSES)[number] | undefined {
  return type && ANY_LIB_CLASS.test(type) ? LIB_CLASSES.find((c) => c.type.test(type)) : undefined;
}

/** A method of a library class: by the object's type when the function tells it, else by a name only one uses. */
export function libMethod(type: string | undefined, name: string, argc: number): LibCall | undefined {
  const fits = (m: LibCall | LibCall[] | undefined) => (Array.isArray(m) ? m : m ? [m] : []).find((x) => !x.arity || x.arity.includes(argc));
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

/** Methods of the library classes by name, for a call on an object whose type is declared elsewhere. */
const LIB_METHODS = new Map<string, LibCall[]>();
for (const c of LIB_CLASSES) for (const [name, m] of Object.entries(c.methods ?? {})) LIB_METHODS.set(name, [...(LIB_METHODS.get(name) ?? []), ...(Array.isArray(m) ? m : [m])]);

/** Whether a method of this name with that many arguments may be a library class's (see `RawObjectCall`). */
export function mayBeLibMethod(name: string, argc: number): boolean {
  return !!LIB_METHODS.get(name)?.some((m) => (!m.arity || m.arity.includes(argc)) && argc > Math.max(-1, m.host ?? -1, m.port ?? -1, m.url ?? -1, m.path ?? -1, m.part ? 0 : -1));
}

/**
 * The boundary a library call makes: its address or path from its arguments (`at`: an argument followed back, `text`:
 * one as written). Undefined for a call that needs a database it does not name.
 */
export function libBoundary(lib: LibCall, call: { caller: string; line: number; api: string }, at: (i: number) => AddrExpr | undefined, text: (i: number) => string | undefined): RawBoundary | undefined {
  const arg = (i: number | undefined) => (i === undefined ? undefined : at(i));
  const written = lib.backend !== undefined ? text(lib.backend) : undefined;
  const backend = written !== undefined ? backendScheme(written) : undefined;
  if (lib.needsBackend && !backend) return undefined;
  const b: RawBoundary = { ...call, role: lib.role };
  if (lib.proto) b.proto = lib.proto;
  const sch = backend ?? lib.scheme;
  if (sch) b.scheme = sch;
  if (lib.role === 'open') {
    b.path = arg(lib.path);
    if (lib.mode) b.mode = lib.mode;
    return b;
  }
  const host = arg(lib.host);
  const port = arg(lib.port);
  const url = arg(lib.url);
  if (host) b.host = host;
  else if (lib.anyHost && port) b.host = { text: '*', value: '*', line: call.line };
  if (port) b.port = port;
  if (url) b.url = url;
  return b;
}

/** What a call on an object of the type `type` does, or its making (no `method`), where it is a library's class. */
export function cppObjectCall(type: string, c: RawObjectCall): ObjectCall | undefined {
  const lib = c.method ? libMethod(type, c.method, c.args.length) : libClass(type)?.ctor?.(c.args.length);
  if (!lib) return undefined;
  if (lib.part) return { part: lib.part === 'name' ? 'path' : lib.part, value: c.args[0] };
  const api = c.method ?? `${type}(…)`;
  const boundary = libBoundary(lib, { caller: c.caller, line: c.line, api }, (n) => c.args[n], (n) => c.args[n]?.text);
  return boundary && { boundary };
}

/** Asio and Beast types of sockets, streams and acceptors; resolvers; endpoints (an address and a port). */
export const ASIO_SOCKET =
  /\b(?:(?:tcp|udp|icmp)::(?:socket|acceptor)|basic_(?:stream|datagram|raw|seq_packet)_socket|basic_socket_acceptor|tcp_stream|basic_stream|websocket::stream|ssl::stream|(?:stream|datagram|seq_packet)_protocol::(?:socket|acceptor))\b/;

export const ASIO_RESOLVER = /\b(?:(?:tcp|udp)::resolver|basic_resolver)\b/;

export const ASIO_QUERY = /\bresolver::query\b/;

export const ASIO_ENDPOINT = /\b(?:(?:tcp|udp|icmp)::endpoint|basic_endpoint|endpoint_type)\b/;

/** C++ file streams: `std::ifstream` (read), `std::ofstream` (written), `std::fstream` (both). */
export const FILE_STREAM = /\b(?:std::)?(?:basic_)?([io]?)fstream\b/;

/** Asio's files (`asio::stream_file`, `random_access_file`): read and written like its sockets. */
export const ASIO_FILE = /\b(?:basic_)?(?:stream|random_access)_file\b/;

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
export function fopenMode(m: string): FileMode {
  return m.includes('+') ? 'rw' : /^[wax]/.test(m) ? 'w' : 'r';
}

/** `O_WRONLY | O_CREAT`, `std::ios::in | std::ios::out`: how `open` or a file stream opens a file, when written. */
export function flagsMode(flags: string): FileMode | undefined {
  if (/\bO_RDWR\b|\bread_write\b/.test(flags) || (/\bios(?:_base)?::in\b/.test(flags) && /\bios(?:_base)?::(?:out|app|trunc)\b/.test(flags))) return 'rw';
  if (/\bO_WRONLY\b|\bwrite_only\b|\bios(?:_base)?::(?:out|app|trunc)\b/.test(flags)) return 'w';
  if (/\bO_RDONLY\b|\bread_only\b|\bios(?:_base)?::in\b/.test(flags) || flags.trim() === '0') return 'r';
  return undefined;
}

/** Methods reading a setting by key: `cfg.get("local_ip", "0.0.0.0")`, `conf.value("port")`. */
export const CONFIG_GETTER = /^(get|get[A-Z]\w*|value|lookup|read|opt|option|setting|param|at)$/;

/** Address constants of the socket API: every address of the machine (`*`), or its loopback. */
export const WELL_KNOWN: Record<string, string> = table({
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

export const wellKnown = (name: string): string | undefined => lookup(WELL_KNOWN, name);

/** The standard streams: never a file the program opens. */
export const STD_STREAMS = new Set(['cout', 'cerr', 'clog', 'cin', 'wcout', 'wcerr', 'wclog', 'wcin', 'stdout', 'stderr', 'stdin']);
