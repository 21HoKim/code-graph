/**
 * The program's edge in Python: sockets (`socket`, `create_connection`, `.connect`, `.bind`, `.accept`, `.send…`,
 * `.recv…`), HTTP clients (requests, httpx, urllib, urllib3, http.client, aiohttp, websockets), asyncio streams and
 * event loops, socketserver / http.server servers and web routes (Flask, FastAPI), RPC (gRPC), message queues
 * (ZeroMQ, MQTT, AMQP), database clients, other protocols (SMTP, FTP, SSH) and files (`open`, `pathlib.Path`, the
 * reads and writes through a file, `json.dump(obj, f)` and the like, `shutil.copy`) — with the object each call acts on and its address
 * or path as far as the code tells it: a literal, a module constant, `os.environ`, `sys.argv`, an argparse option,
 * a parameter (followed through its callers by core/analysis/outside.ts, which makes endpoints and wires of all this).
 *
 * A separate pass over the syntax tree the extractor already parsed; names go through the module's imports, so
 * `import socket as so` or `from requests import get` are recognised. A library is added as a row of `FN_API`
 * (functions and classes) or `OBJECT_API` (methods of what a function returns), with no code of its own.
 */
import type { Node } from 'web-tree-sitter';
import type { AddrExpr, BoundaryRole, FileMode, NetProto, RawBoundary, RawConstant, RawEntity, RawPass, SockRef } from '../model';
import type { HandleType } from '../outside';
import { clip, lineOf, lookup, named, table } from './common';

interface Api {
  role: BoundaryRole;
  proto?: NetProto;
  /** argument holding a `(host, port)` address */
  addr?: number;
  host?: number;
  port?: number;
  url?: number;
  /** argument naming the function or class handling what comes in */
  handler?: number;
  /** the result is a socket, connection, session or file that later calls act on */
  into?: boolean;
  /** `open`: the path's argument, and the mode's (`"rb"`) or the flags' (`os.O_WRONLY`) */
  path?: number;
  mode?: number;
  flags?: number;
  /** a read or a write: the argument holding the file or socket (`json.dump(obj, f)`) */
  on?: number;
  /** the port the library uses when none is given (`redis.Redis(host="cache")`) */
  defaultPort?: string;
  /** keyword arguments holding an address `(host, port)` (`create_datagram_endpoint(remote_addr=…)`) */
  addrKw?: string[];
  /** how a file is opened whatever the arguments say (a database file: read and written) */
  fixedMode?: FileMode;
}

/** What a Python annotation says of a handle: a socket, or a file object. */
export function pyHandleType(type: string): HandleType | undefined {
  const t = type.trim();
  if (/^(?:socket\.)?socket$/.test(t)) return { kind: 'socket', proto: 'tcp' };
  if (/\b(?:TextIO|BinaryIO|IO|TextIOWrapper|BufferedReader|BufferedWriter|FileIO)\b/.test(t)) return { kind: 'file' };
  return undefined;
}

/** `"rb"`, `"a+"`: how `open` opens a file. */
function openMode(m: string): FileMode {
  return m.includes('+') ? 'rw' : /^[wax]/.test(m) ? 'w' : 'r';
}

/** `os.O_WRONLY | os.O_CREAT`: how `os.open` opens a file, when written. */
function flagsMode(flags: string): FileMode | undefined {
  if (/\bO_RDWR\b/.test(flags)) return 'rw';
  if (/\bO_WRONLY\b/.test(flags)) return 'w';
  if (/\bO_RDONLY\b/.test(flags)) return 'r';
  return undefined;
}

const HTTP_VERBS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];

/** Functions and classes, by full name. */
const FN_API: Record<string, Api> = table({
  'socket.socket': { role: 'socket', into: true },
  'socket.create_connection': { role: 'connect', proto: 'tcp', addr: 0, into: true },
  'socket.create_server': { role: 'listen', proto: 'tcp', addr: 0, into: true },
  'urllib.request.urlopen': { role: 'request', url: 0 },
  'http.client.HTTPConnection': { role: 'connect', proto: 'http', host: 0, port: 1, into: true },
  'http.client.HTTPSConnection': { role: 'connect', proto: 'https', host: 0, port: 1, into: true },
  'websockets.connect': { role: 'connect', proto: 'ws', url: 0, into: true },
  'websockets.client.connect': { role: 'connect', proto: 'ws', url: 0, into: true },
  'asyncio.open_connection': { role: 'connect', proto: 'tcp', host: 0, port: 1 },
  'asyncio.start_server': { role: 'listen', proto: 'tcp', handler: 0, host: 1, port: 2 },
  'socketserver.TCPServer': { role: 'listen', proto: 'tcp', addr: 0, handler: 1, into: true },
  'socketserver.ThreadingTCPServer': { role: 'listen', proto: 'tcp', addr: 0, handler: 1, into: true },
  'socketserver.ForkingTCPServer': { role: 'listen', proto: 'tcp', addr: 0, handler: 1, into: true },
  'socketserver.UDPServer': { role: 'listen', proto: 'udp', addr: 0, handler: 1, into: true },
  'socketserver.ThreadingUDPServer': { role: 'listen', proto: 'udp', addr: 0, handler: 1, into: true },
  'http.server.HTTPServer': { role: 'listen', proto: 'http', addr: 0, handler: 1, into: true },
  'http.server.ThreadingHTTPServer': { role: 'listen', proto: 'http', addr: 0, handler: 1, into: true },
  'uvicorn.run': { role: 'listen', proto: 'http' },
  'requests.Session': { role: 'socket', proto: 'http', into: true },
  'httpx.Client': { role: 'socket', proto: 'http', into: true },
  'httpx.AsyncClient': { role: 'socket', proto: 'http', into: true },
  'aiohttp.ClientSession': { role: 'socket', proto: 'http', into: true },
  'flask.Flask': { role: 'socket', proto: 'http', into: true },
  'flask.Blueprint': { role: 'socket', proto: 'http', into: true },
  'fastapi.FastAPI': { role: 'socket', proto: 'http', into: true },
  'fastapi.APIRouter': { role: 'socket', proto: 'http', into: true },
  'requests.request': { role: 'request', url: 1 },
  'httpx.request': { role: 'request', url: 1 },
});
for (const v of HTTP_VERBS) {
  FN_API[`requests.${v}`] = { role: 'request', url: 0 };
  FN_API[`httpx.${v}`] = { role: 'request', url: 0 };
}
// files: opened (the built-in `open` unless the module defines its own), and the libraries reading or writing them
for (const f of ['open', 'io.open', 'codecs.open', 'gzip.open', 'bz2.open', 'lzma.open']) FN_API[f] = { role: 'open', path: 0, mode: 1, into: true };
FN_API['os.open'] = { role: 'open', path: 0, flags: 1, into: true };
for (const f of ['json.load', 'pickle.load', 'marshal.load', 'yaml.load', 'yaml.safe_load', 'yaml.full_load', 'tomllib.load', 'csv.reader', 'csv.DictReader', 'shutil.copyfileobj'])
  FN_API[f] = { role: 'read', on: 0 };
for (const f of ['json.dump', 'pickle.dump', 'marshal.dump', 'yaml.dump', 'yaml.safe_dump']) FN_API[f] = { role: 'write', on: 1 };
for (const f of ['csv.writer', 'csv.DictWriter']) FN_API[f] = { role: 'write', on: 0 };
// HTTP: urllib3, websocket-client
Object.assign(FN_API, {
  'urllib3.PoolManager': { role: 'socket', proto: 'http', into: true },
  'urllib3.ProxyManager': { role: 'socket', proto: 'http', into: true },
  'urllib3.request': { role: 'request', url: 1 },
  'urllib3.HTTPConnectionPool': { role: 'connect', proto: 'http', host: 0, port: 1, into: true, defaultPort: '80' },
  'urllib3.HTTPSConnectionPool': { role: 'connect', proto: 'https', host: 0, port: 1, into: true, defaultPort: '443' },
  'websocket.create_connection': { role: 'connect', proto: 'ws', url: 0, into: true },
  'websocket.WebSocketApp': { role: 'connect', proto: 'ws', url: 0, into: true },
} satisfies Record<string, Api>);
// RPC: gRPC (a target `host:port`)
for (const f of ['grpc.insecure_channel', 'grpc.secure_channel', 'grpc.aio.insecure_channel', 'grpc.aio.secure_channel'])
  FN_API[f] = { role: 'connect', proto: 'grpc', url: 0, into: true };
// message queues: MQTT (paho), AMQP (pika, aio-pika); ZeroMQ sockets come from a context (`OBJECT_API`)
Object.assign(FN_API, {
  'paho.mqtt.client.Client': { role: 'socket', proto: 'mqtt', into: true },
  'aio_pika.connect': { role: 'connect', proto: 'amqp', url: 0, into: true },
  'aio_pika.connect_robust': { role: 'connect', proto: 'amqp', url: 0, into: true },
  'pika.ConnectionParameters': { role: 'connect', proto: 'amqp', host: 0, port: 1, defaultPort: '5672' },
  'pika.URLParameters': { role: 'connect', proto: 'amqp', url: 0 },
} satisfies Record<string, Api>);
// databases: Redis, PostgreSQL, MySQL / MariaDB, MongoDB (a URL, or a host and a port), SQLite (a file)
for (const f of ['redis.Redis', 'redis.StrictRedis', 'redis.asyncio.Redis', 'redis.asyncio.StrictRedis'])
  FN_API[f] = { role: 'connect', proto: 'redis', host: 0, port: 1, into: true, defaultPort: '6379' };
for (const f of ['redis.from_url', 'redis.Redis.from_url', 'redis.asyncio.from_url']) FN_API[f] = { role: 'connect', proto: 'redis', url: 0, into: true };
for (const f of ['psycopg2.connect', 'psycopg.connect', 'psycopg.AsyncConnection.connect', 'asyncpg.connect', 'asyncpg.create_pool', 'psycopg2.pool.SimpleConnectionPool'])
  FN_API[f] = { role: 'connect', proto: 'postgres', url: f.includes('pool.Simple') ? 2 : 0, into: true, defaultPort: '5432' };
for (const f of ['pymysql.connect', 'MySQLdb.connect', 'mysql.connector.connect', 'aiomysql.connect', 'aiomysql.create_pool', 'mariadb.connect'])
  FN_API[f] = { role: 'connect', proto: 'mysql', host: 0, into: true, defaultPort: '3306' };
for (const f of ['pymongo.MongoClient', 'motor.motor_asyncio.AsyncIOMotorClient']) FN_API[f] = { role: 'connect', proto: 'mongodb', url: 0, port: 1, into: true, defaultPort: '27017' };
for (const f of ['sqlite3.connect', 'aiosqlite.connect']) FN_API[f] = { role: 'open', path: 0, into: true, fixedMode: 'rw' };
// other protocols: SMTP, FTP, SSH (paramiko's client connects with `.connect(host, port)`)
Object.assign(FN_API, {
  'smtplib.SMTP': { role: 'connect', proto: 'smtp', host: 0, port: 1, into: true, defaultPort: '25' },
  'smtplib.SMTP_SSL': { role: 'connect', proto: 'smtp', host: 0, port: 1, into: true, defaultPort: '465' },
  'ftplib.FTP': { role: 'connect', proto: 'ftp', host: 0, into: true, defaultPort: '21' },
  'ftplib.FTP_TLS': { role: 'connect', proto: 'ftp', host: 0, into: true, defaultPort: '21' },
  'paramiko.SSHClient': { role: 'socket', proto: 'ssh', into: true },
  'asyncssh.connect': { role: 'connect', proto: 'ssh', host: 0, into: true, defaultPort: '22' },
} satisfies Record<string, Api>);

/** Copying or moving a file: its source read, its target written. */
const FILE_COPY = new Set(['shutil.copy', 'shutil.copy2', 'shutil.copyfile', 'shutil.move', 'os.rename', 'os.replace']);

/** The event loop's connections and servers (`loop.create_connection(factory, host, port)`). */
const LOOP_API: Record<string, Api> = table({
  create_connection: { role: 'connect', proto: 'tcp', host: 1, port: 2 },
  create_server: { role: 'listen', proto: 'tcp', handler: 0, host: 1, port: 2 },
  create_datagram_endpoint: { role: 'connect', proto: 'udp', addrKw: ['remote_addr'] },
  create_unix_connection: { role: 'connect', proto: 'unix', url: 1 },
  create_unix_server: { role: 'listen', proto: 'unix', handler: 0, url: 1 },
  sock_connect: { role: 'connect', addr: 1, on: 0 },
});

/**
 * Methods of what a library function returns, by that function: `ctx = zmq.Context(); s = ctx.socket(zmq.REQ)`,
 * `server = grpc.server(…); server.add_insecure_port("[::]:50051")`, `loop = asyncio.get_running_loop()`.
 */
const OBJECT_API: Record<string, Record<string, Api>> = table({
  'grpc.server': { add_insecure_port: { role: 'listen', proto: 'grpc', url: 0 }, add_secure_port: { role: 'listen', proto: 'grpc', url: 0 } },
  'grpc.aio.server': { add_insecure_port: { role: 'listen', proto: 'grpc', url: 0 }, add_secure_port: { role: 'listen', proto: 'grpc', url: 0 } },
});
for (const f of ['zmq.Context', 'zmq.Context.instance', 'zmq.asyncio.Context', 'zmq.asyncio.Context.instance']) OBJECT_API[f] = { socket: { role: 'socket', proto: 'zmq', into: true } };
for (const f of ['asyncio.get_event_loop', 'asyncio.get_running_loop', 'asyncio.new_event_loop']) OBJECT_API[f] = LOOP_API;

/** `pathlib.Path(p).read_text()`: a file read or written in one call, its path the `Path`'s. */
const PATH_METHODS: Record<string, FileMode | undefined> = table({ read_text: 'r', read_bytes: 'r', write_text: 'w', write_bytes: 'w', open: undefined });
const PATH_TYPES = new Set(['pathlib.Path', 'pathlib.PurePath', 'pathlib.PosixPath', 'pathlib.WindowsPath']);

/** Methods, on an object that must turn out to be a socket, connection, session or web app. */
const METHOD_API: Record<string, Api> = table({
  // `(host, port)`, or a host and a port (paho's and paramiko's `connect(host, port)`), or a URL (ZeroMQ)
  connect: { role: 'connect', addr: 0, port: 1 },
  connect_ex: { role: 'connect', addr: 0 },
  bind: { role: 'listen', addr: 0 },
  listen: { role: 'listen' },
  serve_forever: { role: 'listen' },
  run: { role: 'listen' },
  accept: { role: 'accept', into: true },
  send: { role: 'send' },
  sendall: { role: 'send' },
  sendto: { role: 'send', addr: 1 },
  sendmsg: { role: 'send' },
  sendfile: { role: 'send' },
  recv: { role: 'recv' },
  recv_into: { role: 'recv' },
  recvfrom: { role: 'recv' },
  recvfrom_into: { role: 'recv' },
  recvmsg: { role: 'recv' },
  request: { role: 'request', url: 1 },
  ws_connect: { role: 'connect', proto: 'ws', url: 0 },
  // a file or a socket, as the object turns out to be (a stream reader, a file)
  read: { role: 'read' },
  readline: { role: 'read' },
  readlines: { role: 'read' },
  readinto: { role: 'read' },
  write: { role: 'write' },
  writelines: { role: 'write' },
});
for (const v of HTTP_VERBS) METHOD_API[v] = { role: 'request', url: 0 };

/** Decorators of web routes: `@app.route("/x")`, `@router.get("/x")`, `@bp.post(…)`. */
const ROUTE_METHODS = new Set(['route', 'websocket', ...HTTP_VERBS]);

/** Methods reading a setting by key: `cfg.get("host", "localhost")`, `parser.getint("net", "port")`. */
const CONFIG_GETTER = /^(get|getint|getfloat|getboolean|get_\w+|value|lookup|setting)$/;

/** One-argument conversions a host or port goes through. */
const CONVERT = new Set(['int', 'str', 'float']);

interface Scope {
  key: string;
  node: Node | null;
  params: string[];
  defs?: Map<string, { line: number; value: Node; text: string }[]>;
}

export function scanPyBoundaries(root: Node, entities: RawEntity[]): { boundaries: RawBoundary[]; constants: RawConstant[]; passes: RawPass[] } {
  const alias = importAliases(root);
  const options = argparseOptions(root);
  // a module defining its own `open` is not calling the built-in one
  const ownOpen = entities.some((e) => e.kind === 'function' && e.name === 'open' && !e.parentKey);
  const boundaries: RawBoundary[] = [];
  const constants: RawConstant[] = [];
  const passes: RawPass[] = [];
  const moduleScope: Scope = { key: '', node: root, params: [] };
  const scopes = new Map<number, Scope>();
  const fns = entities.filter((e) => e.kind === 'function' && e.isDefinition);
  const scopeOf = (fn: Node | null): Scope => {
    if (!fn) return moduleScope;
    let s = scopes.get(fn.id);
    if (!s) {
      const line = lineOf(fn);
      const outer = fn.parent?.type === 'decorated_definition' ? lineOf(fn.parent) : line;
      const e = fns.find((x) => x.line === line || x.line === outer);
      s = { key: e?.key ?? '', node: fn, params: paramNames(fn) };
      scopes.set(fn.id, s);
    }
    return s;
  };

  const dotted = (n: Node | null): string | undefined => {
    if (!n) return undefined;
    if (n.type === 'identifier') return alias.get(n.text) ?? n.text;
    if (n.type === 'attribute') {
      const o = dotted(n.childForFieldName('object'));
      const a = n.childForFieldName('attribute')?.text;
      return o && a ? `${o}.${a}` : undefined;
    }
    return undefined;
  };

  const visit = (n: Node, fn: Node | null, depth: number) => {
    if (depth > 400) return;
    if (n.type === 'function_definition') {
      for (const c of named(n)) visit(c, n, depth + 1);
      return;
    }
    if (n.type === 'decorated_definition') route(n);
    // a decorator's call (`@app.post("/x")`) declares a route, it does not send anything
    if (n.type === 'call' && n.parent?.type !== 'decorator') call(n, scopeOf(fn));
    // `for line in f:` reads the file, if `f` turns out to be one
    if (n.type === 'for_statement') {
      const over = n.childForFieldName('right');
      const s = scopeOf(fn);
      const on = over && (over.type === 'identifier' || over.type === 'attribute') ? sockRef(over, s) : undefined;
      if (on) boundaries.push({ caller: s.key, line: lineOf(n), api: 'for … in', role: 'read', on, method: true });
    }
    if (!fn && n.type === 'assignment' && n.parent?.type === 'expression_statement' && n.parent.parent?.type === 'module') moduleConstant(n);
    // `self.sock = sock`: a member taking a socket given as a parameter, if it is one
    if (fn && n.type === 'assignment') adopt(n, scopeOf(fn));
    for (const c of named(n)) visit(c, fn, depth + 1);
  };

  const call = (n: Node, s: Scope) => {
    const f = n.childForFieldName('function');
    const line = lineOf(n);
    // arguments whose origin the function tells: an address handed on may end in a connect elsewhere
    positional(n)
      .slice(0, 6)
      .forEach((a, i) => {
        if (a.type !== 'identifier' && a.type !== 'call' && a.type !== 'subscript' && a.type !== 'attribute') return;
        const e = resolve(a, s, line, 0);
        if (e.env || e.argv !== undefined || e.option || e.config || e.value !== undefined) passes.push({ caller: s.key, line, arg: i, expr: e });
      });
    const full = dotted(f);
    const api = full && !(full === 'open' && ownOpen) ? lookup(FN_API, full) : undefined;
    if (api) {
      push(n, s, full!, api, line);
      if (full === 'shutil.copyfileobj' && positional(n)[1]) push(n, s, full, { role: 'write', on: 1 }, line);
      return;
    }
    if (full && FILE_COPY.has(full)) {
      const [src, dst] = positional(n);
      if (src) boundaries.push({ caller: s.key, line, api: full, role: 'open', path: resolve(src, s, line, 0), mode: 'r' });
      if (dst) boundaries.push({ caller: s.key, line, api: full, role: 'open', path: resolve(dst, s, line, 0), mode: 'w' });
      return;
    }
    // `print(…, file=f)`: a write to `f`, if it turns out to be a file
    if (full === 'print' && keywords(n).has('file')) {
      const on = sockRef(keywords(n).get('file')!, s);
      if (on) boundaries.push({ caller: s.key, line, api: 'print', role: 'write', on, method: true });
      return;
    }
    // a method on an object: kept when that object turns out to be a socket, connection, session, app or file
    if (f?.type !== 'attribute') return;
    const name = f.childForFieldName('attribute')?.text ?? '';
    if (Object.hasOwn(PATH_METHODS, name) && pathOpen(n, f, name, s, line)) return;
    const on = f.childForFieldName('object');
    const made = on ? madeBy(on, s, line) : undefined;
    const om = made ? lookup(OBJECT_API, made) : undefined;
    if (om) {
      const a = lookup(om, name);
      if (a) push(n, s, name, a, line);
      return;
    }
    const m = lookup(METHOD_API, name);
    if (!m || !on) return;
    const ref = sockRef(on, s);
    if (!ref) return;
    push(n, s, name, m, line, ref);
  };

  /** The library function an object comes from: `zmq.Context()` for `ctx` after `ctx = zmq.Context()`, or called
   *  right there (`asyncio.get_running_loop().create_connection(…)`). */
  const madeBy = (obj: Node, s: Scope, line: number): string | undefined => {
    if (obj.type === 'identifier') {
      const def = (defsOf(s).get(obj.text) ?? []).filter((d) => d.line <= line).pop() ?? (s !== moduleScope ? (defsOf(moduleScope).get(obj.text) ?? []).slice(-1)[0] : undefined);
      obj = def?.value ?? obj;
      while (obj.type === 'await') obj = named(obj)[0] ?? obj;
    }
    return obj.type === 'call' ? dotted(obj.childForFieldName('function')) : undefined;
  };

  const push = (n: Node, s: Scope, api: string, a: Api, line: number, on?: SockRef) => {
    const args = positional(n);
    const kw = keywords(n);
    const b: RawBoundary = { caller: s.key, line, api, role: a.role };
    if (a.proto) b.proto = a.proto;
    if (on) {
      b.on = on;
      b.method = true;
    }
    if (api === 'socket.socket') b.proto = /SOCK_DGRAM/.test(n.text) ? 'udp' : /AF_UNIX/.test(n.text) ? 'unix' : 'tcp';
    const addr = a.addr !== undefined ? (args[a.addr] ?? kw.get('address') ?? kw.get('server_address')) : a.addrKw?.map((k) => kw.get(k)).find(Boolean);
    if (addr) {
      const [h, p] = tupleParts(addr, s, line);
      // `sock.connect("tcp://host:5555")` on a ZeroMQ socket: a URL, not a host
      if (h && !p && /^[\w+.-]+:\/\//.test(h.value ?? h.fallback ?? '')) b.url = h;
      else if (h) b.host = h;
      if (p) b.port = p;
    }
    const hostNode = (a.host !== undefined ? args[a.host] : undefined) ?? kw.get('host') ?? kw.get('hostname');
    const portNode = (a.port !== undefined ? args[a.port] : undefined) ?? kw.get('port');
    const urlNode = (a.url !== undefined ? args[a.url] : undefined) ?? kw.get('url') ?? kw.get('dsn') ?? kw.get('target') ?? kw.get('uri');
    // a library taking a URL or a host first (`MongoClient("mongodb://…")`, `MongoClient("db", 27017)`)
    const url = urlNode ? resolve(urlNode, s, line, 0) : undefined;
    if (url && a.port !== undefined && portNode && a.url === a.port - 1) b.host = url;
    else if (url) b.url = url;
    if (hostNode) b.host = resolve(hostNode, s, line, 0);
    if (portNode) b.port = resolve(portNode, s, line, 0);
    else if (a.defaultPort && b.host) b.port = { text: a.defaultPort, value: a.defaultPort, line };
    if (a.role === 'open') {
      const pathNode = (a.path !== undefined ? args[a.path] : undefined) ?? kw.get('file') ?? kw.get('path') ?? kw.get('filename');
      if (pathNode) b.path = resolve(pathNode, s, line, 0);
      const modeNode = (a.mode !== undefined ? args[a.mode] : undefined) ?? kw.get('mode');
      const flagsNode = (a.flags !== undefined ? args[a.flags] : undefined) ?? kw.get('flags');
      const how = modeNode ? stringValue(modeNode) : undefined;
      // `open(p)` reads: the default mode is "r"
      const mode = a.fixedMode ?? (how !== undefined ? openMode(how) : flagsNode ? flagsMode(flagsNode.text) : a.flags === undefined && !modeNode ? 'r' : undefined);
      if (mode) b.mode = mode;
    }
    if (a.on !== undefined) {
      const h = args[a.on] ? sockRef(args[a.on], s) : undefined;
      if (!h) return;
      b.on = h;
      b.method = true;
    }
    if (api === 'uvicorn.run' && args[0]) b.on = sockRef(args[0], s);
    const h = a.handler !== undefined ? (args[a.handler] ?? kw.get('RequestHandlerClass') ?? kw.get('client_connected_cb')) : undefined;
    if (h && (h.type === 'identifier' || h.type === 'attribute')) b.handler = h.text;
    if (a.into) b.into = resultRef(n, s);
    boundaries.push(b);
  };

  /**
   * `Path("config.json").read_text()`, `p.write_bytes(data)` with `p = Path(…)`, `Path(name).open("w")`: a file
   * opened, read or written in one call, its path the `Path`'s first argument. False for any other object.
   */
  const pathOpen = (n: Node, f: Node, name: string, s: Scope, line: number): boolean => {
    let obj = f.childForFieldName('object');
    const via: { text: string; line: number }[] = [];
    if (obj?.type === 'identifier') {
      const def = (defsOf(s).get(obj.text) ?? []).filter((d) => d.line <= line).pop();
      if (def) {
        via.push({ text: def.text, line: def.line });
        obj = def.value;
      }
    }
    if (obj?.type !== 'call' || !PATH_TYPES.has(dotted(obj.childForFieldName('function')) ?? '')) return false;
    const arg = positional(obj)[0];
    const b: RawBoundary = { caller: s.key, line, api: `Path.${name}`, role: 'open' };
    if (arg) {
      const r = resolve(arg, s, line, 0);
      const steps = [...via, ...(r.via ?? [])];
      b.path = { ...r, via: steps.length ? steps : undefined };
    }
    const how = name === 'open' ? (positional(n)[0] ?? keywords(n).get('mode')) : undefined;
    const mode = PATH_METHODS[name] ?? (how ? (stringValue(how) !== undefined ? openMode(stringValue(how)!) : undefined) : 'r');
    if (mode) b.mode = mode;
    if (name === 'open') b.into = resultRef(n, s);
    boundaries.push(b);
    return true;
  };

  /** `@app.route("/x")`, `@router.get("/x")`: the function serves that path on the app's server. */
  const route = (n: Node) => {
    const def = n.childForFieldName('definition');
    if (def?.type !== 'function_definition') return;
    for (const d of named(n).filter((c) => c.type === 'decorator')) {
      const c = named(d)[0];
      const f = c?.type === 'call' ? c.childForFieldName('function') : undefined;
      if (f?.type !== 'attribute' || !ROUTE_METHODS.has(f.childForFieldName('attribute')?.text ?? '')) continue;
      const app = f.childForFieldName('object');
      if (app?.type !== 'identifier') continue;
      const path = positional(c!)[0];
      const s = scopeOf(def);
      boundaries.push({
        caller: s.key,
        line: lineOf(d),
        api: `${app.text}.${f.childForFieldName('attribute')!.text}`,
        role: 'route',
        proto: 'http',
        on: { global: app.text },
        method: true,
        url: path ? resolve(path, moduleScope, lineOf(d), 0) : undefined,
      });
    }
  };

  const moduleConstant = (n: Node) => {
    const left = n.childForFieldName('left');
    const right = n.childForFieldName('right');
    if (left?.type !== 'identifier' || !right) return;
    const e = resolve(right, moduleScope, lineOf(n), 0);
    if (e.value !== undefined) constants.push({ name: left.text, value: e.value, line: lineOf(n) });
    else if (e.env || e.argv !== undefined || e.option) constants.push({ name: left.text, expr: e, line: lineOf(n) });
  };

  const adopted: RawBoundary[] = [];
  const adopt = (n: Node, s: Scope) => {
    const left = n.childForFieldName('left');
    const right = n.childForFieldName('right');
    if (left?.type !== 'attribute' || right?.type !== 'identifier') return;
    const i = s.params.indexOf(right.text);
    const into = sockRef(left, s);
    if (i >= 0 && into?.self) adopted.push({ caller: s.key, line: lineOf(n), api: clip(n.text, 40), role: 'adopt', on: { param: i }, into });
  };

  /** A receiver or socket argument: a parameter, a local, a member (`self.sock`), a module variable. */
  const sockRef = (a: Node, s: Scope): SockRef | undefined => {
    if (a.type === 'identifier') {
      const i = s.params.indexOf(a.text);
      if (i >= 0) return { param: i };
      if (s !== moduleScope && defsOf(s).has(a.text)) return { local: a.text };
      return { global: a.text };
    }
    if (a.type === 'attribute') {
      const path = attrPath(a);
      if (path?.[0] === 'self' || path?.[0] === 'cls') return { self: path.slice(1) };
    }
    return undefined;
  };

  /** Where a call's result goes: `s = …`, `self.sock = …`, `conn, addr = srv.accept()`, `with … as s`. */
  const resultRef = (n: Node, s: Scope): SockRef | undefined => {
    let p = n.parent;
    while (p && (p.type === 'await' || p.type === 'parenthesized_expression')) p = p.parent;
    if (p?.type === 'assignment') {
      let left = p.childForFieldName('left');
      if (left?.type === 'pattern_list' || left?.type === 'tuple_pattern') left = named(left)[0] ?? null;
      return left ? sockRef(left, s) : undefined;
    }
    if (p?.type === 'as_pattern') {
      const t = p.childForFieldName('alias') ?? named(p).find((c) => c.type === 'as_pattern_target');
      const id = t ? (t.type === 'identifier' ? t : named(t)[0]) : undefined;
      return id ? sockRef(id, s) : undefined;
    }
    return undefined;
  };

  const defsOf = (s: Scope) => {
    if (s.defs) return s.defs;
    const defs = new Map<string, { line: number; value: Node; text: string }[]>();
    const walk = (n: Node, depth: number) => {
      if (depth > 300) return;
      if (n !== s.node && (n.type === 'function_definition' || n.type === 'class_definition' || n.type === 'lambda')) return;
      const add = (id: Node | null | undefined, v: Node) => {
        if (id?.type === 'identifier') (defs.get(id.text) ?? defs.set(id.text, []).get(id.text)!).push({ line: lineOf(n), value: v, text: clip(n.text, 60) });
      };
      if (n.type === 'assignment') {
        const l = n.childForFieldName('left');
        const v = n.childForFieldName('right');
        // `conn, addr = srv.accept()`: each name is the function's own (the value is the whole right side)
        if (v && (l?.type === 'pattern_list' || l?.type === 'tuple_pattern')) for (const c of named(l)) add(c, v);
        else if (v) add(l, v);
      } else if (n.type === 'as_pattern') {
        const t = n.childForFieldName('alias') ?? named(n).find((c) => c.type === 'as_pattern_target');
        add(t?.type === 'identifier' ? t : named(t)[0], n);
      } else if (n.type === 'for_statement') add(n.childForFieldName('left'), n);
      for (const c of named(n)) walk(c, depth + 1);
    };
    walk(s.node === root ? root : (s.node?.childForFieldName('body') ?? root), 0);
    s.defs = defs;
    return defs;
  };

  /** `(host, port)` or a name bound to one: its two parts. */
  const tupleParts = (n: Node, s: Scope, line: number, depth = 0): [AddrExpr?, AddrExpr?] => {
    if (n.type === 'tuple' || n.type === 'parenthesized_expression' || n.type === 'list') {
      const parts = named(n).filter((c) => c.type !== 'comment');
      if (n.type === 'parenthesized_expression' && parts.length === 1) return tupleParts(parts[0], s, line, depth + 1);
      return [parts[0] ? resolve(parts[0], s, line, 0) : undefined, parts[1] ? resolve(parts[1], s, line, 0) : undefined];
    }
    if (n.type === 'identifier' && depth < 4) {
      const defs = (defsOf(s).get(n.text) ?? []).filter((d) => d.line <= line);
      const def = defs[defs.length - 1] ?? (s !== moduleScope ? (defsOf(moduleScope).get(n.text) ?? []).slice(-1)[0] : undefined);
      if (def) return tupleParts(def.value, s, def.line, depth + 1);
    }
    return [resolve(n, s, line, 0)];
  };

  /** An address part followed back inside its function, then the module. */
  const resolve = (a: Node, s: Scope, line: number, depth: number, via: { text: string; line: number }[] = []): AddrExpr => {
    const base: AddrExpr = { text: clip(a.text, 60), line: lineOf(a), via: via.length ? via : undefined };
    if (depth > 4) return base;
    switch (a.type) {
      case 'string':
      case 'concatenated_string':
        return { ...base, value: stringValue(a, (e) => resolve(e, s, line, depth + 1).value) };
      case 'integer':
        return { ...base, value: a.text.replace(/_/g, '') };
      case 'binary_operator': {
        // `BASE + "/items"`: known when both sides are
        const l = a.childForFieldName('left');
        const r = a.childForFieldName('right');
        if (a.childForFieldName('operator')?.text !== '+' || !l || !r) return base;
        const le = resolve(l, s, line, depth + 1);
        const rv = resolve(r, s, line, depth + 1).value;
        if (le.value !== undefined && rv !== undefined) return { ...base, value: le.value + rv };
        // `API + "/items"` with `API = os.environ.get("API_URL", "https://…")`: the same variable, a longer default
        if (le.env && rv !== undefined) return { ...base, env: le.env, fallback: le.fallback !== undefined ? le.fallback + rv : undefined, via: le.via };
        return base;
      }
      case 'parenthesized_expression':
        return named(a)[0] ? resolve(named(a)[0], s, line, depth, via) : base;
      case 'boolean_operator':
      case 'conditional_expression': {
        // `os.environ.get("X") or "fallback"`, `h if h else "fallback"`: the variable, with that default
        const [first, second, third] = named(a);
        const isOr = a.type === 'boolean_operator' && a.childForFieldName('operator')?.text === 'or';
        if (a.type === 'boolean_operator' && !isOr) return base;
        const main = isOr ? first : second;
        const alt = isOr ? second : third;
        const e = main ? resolve(main, s, line, depth + 1) : undefined;
        if (e?.env && alt) return { ...base, env: e.env, fallback: e.fallback ?? resolve(alt, s, line, depth + 1).value, via: e.via };
        return base;
      }
      case 'identifier': {
        const i = s.params.indexOf(a.text);
        const local = (defsOf(s).get(a.text) ?? []).filter((d) => d.line <= line);
        if (i >= 0 && !local.some((d) => d.line < line)) return { ...base, param: i };
        // the function's own assignment before this line, else the module's (a function runs after the module)
        let def = local[local.length - 1];
        let where = s;
        if (!def && s !== moduleScope) {
          def = (defsOf(moduleScope).get(a.text) ?? []).slice(-1)[0];
          where = moduleScope;
        }
        if (def) return resolve(def.value, where, def.line, depth + 1, [...via, { text: def.text, line: def.line }]);
        return { ...base, name: a.text };
      }
      case 'call': {
        const full = dotted(a.childForFieldName('function')) ?? '';
        const args = positional(a);
        if ((full === 'os.environ.get' || full === 'os.getenv') && args[0]) {
          const fb = args[1] ? resolve(args[1], s, line, depth + 1) : undefined;
          return { ...base, env: stringValue(args[0]) ?? args[0].text, fallback: fb?.value };
        }
        if (CONVERT.has(full) && args[0]) return { ...resolve(args[0], s, line, depth + 1, via), text: base.text, line: base.line };
        // a setting by key (the last string argument), with its default when one is written
        const fn = a.childForFieldName('function');
        const method = fn?.type === 'attribute' ? fn.childForFieldName('attribute')?.text : undefined;
        const keys = args.map((x) => stringValue(x));
        if (method && CONFIG_GETTER.test(method) && keys[0] !== undefined && !full.startsWith('os.')) {
          const kw = keywords(a);
          // configparser: (section, option, fallback=…); a mapping: (key, default)
          const parser = kw.has('fallback') || (method !== 'get' && keys.length === 2 && keys[1] !== undefined);
          const key = parser && keys[1] !== undefined ? `${keys[0]}.${keys[1]}` : keys[0];
          const d = kw.get('fallback') ?? kw.get('default') ?? (!parser ? args[1] : undefined);
          return { ...base, config: key, fallback: d ? resolve(d, s, line, depth + 1).value : undefined };
        }
        return base;
      }
      case 'subscript': {
        const v = dotted(a.childForFieldName('value'));
        const idx = a.childForFieldName('subscript');
        if (v === 'os.environ' && idx) return { ...base, env: stringValue(idx) ?? idx.text };
        if (v === 'sys.argv' && idx && /^\d+$/.test(idx.text)) return { ...base, argv: Number(idx.text) };
        return base;
      }
      case 'attribute': {
        const path = attrPath(a);
        if (!path) return base;
        if (path[0] === 'self') return { ...base, self: path.slice(1) };
        const opt = path.length === 2 ? options.get(path[1]) : undefined;
        if (opt) return { ...base, option: opt.flag, fallback: opt.default };
        return base;
      }
      default:
        return base;
    }
  };

  visit(root, null, 0);
  // members taking sockets: only in a module at the network edge
  if (boundaries.length) boundaries.push(...adopted);
  return { boundaries, constants, passes };
}

/** Local names the module's imports bind, as full dotted names: `so` → `socket`, `get` → `requests.get`. */
function importAliases(root: Node): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (n: Node, depth: number) => {
    if (depth > 60) return;
    if (n.type === 'import_statement') {
      for (const c of n.childrenForFieldName('name')) {
        if (c?.type === 'aliased_import') {
          const mod = c.childForFieldName('name')?.text;
          const as = c.childForFieldName('alias')?.text;
          if (mod && as) out.set(as, mod);
        } else if (c?.type === 'dotted_name') out.set(c.text.split('.')[0], c.text.split('.')[0]);
      }
      return;
    }
    if (n.type === 'import_from_statement') {
      const mod = n.childForFieldName('module_name')?.text;
      if (!mod || mod.startsWith('.')) return;
      for (const c of n.childrenForFieldName('name')) {
        if (c?.type === 'aliased_import') {
          const name = c.childForFieldName('name')?.text;
          const as = c.childForFieldName('alias')?.text;
          if (name && as) out.set(as, `${mod}.${name}`);
        } else if (c?.type === 'dotted_name') out.set(c.text, `${mod}.${c.text}`);
      }
      return;
    }
    for (const c of named(n)) walk(c, depth + 1);
  };
  walk(root, 0);
  return out;
}

/** argparse options: `add_argument("--host", default="…")` → dest `host`. */
function argparseOptions(root: Node): Map<string, { flag: string; default?: string }> {
  const out = new Map<string, { flag: string; default?: string }>();
  const walk = (n: Node, depth: number) => {
    if (depth > 200) return;
    if (n.type === 'call') {
      const f = n.childForFieldName('function');
      if (f?.type === 'attribute' && f.childForFieldName('attribute')?.text === 'add_argument') {
        const flags = positional(n).map((a) => stringValue(a)).filter((x): x is string => !!x);
        const long = flags.find((x) => x.startsWith('--')) ?? flags[0];
        const kw = keywords(n);
        const dest = kw.get('dest') ? stringValue(kw.get('dest')!) : long?.replace(/^-+/, '').replace(/-/g, '_');
        const d = kw.get('default');
        if (dest && long) out.set(dest, { flag: long, default: d ? (stringValue(d) ?? (d.type === 'integer' ? d.text : undefined)) : undefined });
      }
    }
    for (const c of named(n)) walk(c, depth + 1);
  };
  walk(root, 0);
  return out;
}

function positional(call: Node): Node[] {
  return named(call.childForFieldName('arguments')).filter((a) => a.type !== 'keyword_argument' && a.type !== 'comment' && a.type !== 'list_splat' && a.type !== 'dictionary_splat');
}

function keywords(call: Node): Map<string, Node> {
  const out = new Map<string, Node>();
  for (const a of named(call.childForFieldName('arguments'))) {
    if (a.type !== 'keyword_argument') continue;
    const k = a.childForFieldName('name')?.text;
    const v = a.childForFieldName('value');
    if (k && v) out.set(k, v);
  }
  return out;
}

function attrPath(n: Node): string[] | undefined {
  const out: string[] = [];
  let cur: Node | null = n;
  for (let i = 0; cur && i < 8; i++) {
    if (cur.type === 'attribute') {
      out.unshift(cur.childForFieldName('attribute')?.text ?? '');
      cur = cur.childForFieldName('object');
    } else if (cur.type === 'identifier') {
      out.unshift(cur.text);
      return out;
    } else return undefined;
  }
  return undefined;
}

/** Parameter names as the extractor numbers them: a method's `self` / `cls` left out, as calls on an object do. */
function paramNames(fn: Node): string[] {
  const out = named(fn.childForFieldName('parameters')).map((p) => {
    if (p.type === 'identifier') return p.text;
    const id = p.childForFieldName('name') ?? named(p).find((c) => c.type === 'identifier');
    return id?.text ?? '';
  });
  const inClass = fn.parent?.type === 'block' && (fn.parent.parent?.type === 'class_definition' || fn.parent.parent?.parent?.type === 'class_definition');
  const decorated = fn.parent?.type === 'decorated_definition' && fn.parent.parent?.type === 'block' && fn.parent.parent.parent?.type === 'class_definition';
  if ((inClass || decorated) && (out[0] === 'self' || out[0] === 'cls')) out.shift();
  return out;
}

/** A string's value; an f-string's with what its parts resolve to (`{HOST}` kept when unknown). */
function stringValue(n: Node, part?: (e: Node) => string | undefined): string | undefined {
  if (n.type === 'concatenated_string') return named(n).map((c) => stringValue(c, part) ?? '').join('');
  if (n.type !== 'string') return undefined;
  let out = '';
  for (const c of named(n)) {
    if (c.type === 'string_content' || c.type === 'escape_sequence') out += c.text;
    else if (c.type === 'interpolation') {
      const e = c.childForFieldName('expression') ?? named(c)[0];
      const v = e && part ? part(e) : undefined;
      out += v ?? `{${e?.text ?? ''}}`;
    }
  }
  return out;
}
