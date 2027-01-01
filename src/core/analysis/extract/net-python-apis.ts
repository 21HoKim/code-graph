/**
 * The Python calls the scanner in net-python.ts recognises, as tables: sockets, HTTP clients and servers, asyncio,
 * files and paths, and the client libraries (`FN_API` for functions and classes, `OBJECT_API` for the methods of
 * what they return). A library is added as a row here, with no code of its own; C and C++'s tables are in
 * net-cpp-apis.ts.
 */
import type { BoundaryRole, FileMode, NetProto } from '../model';
import type { HandleType } from '../outside';
import { table } from './common';

export interface Api {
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
export function openMode(m: string): FileMode {
  return m.includes('+') ? 'rw' : /^[wax]/.test(m) ? 'w' : 'r';
}

/** `os.O_WRONLY | os.O_CREAT`: how `os.open` opens a file, when written. */
export function flagsMode(flags: string): FileMode | undefined {
  if (/\bO_RDWR\b/.test(flags)) return 'rw';
  if (/\bO_WRONLY\b/.test(flags)) return 'w';
  if (/\bO_RDONLY\b/.test(flags)) return 'r';
  return undefined;
}

export const HTTP_VERBS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];

/** Functions and classes, by full name. */
export const FN_API: Record<string, Api> = table({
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
// any database by its URL, the database named by its scheme (`postgresql+asyncpg://…`, `sqlite:///state.db`)
for (const f of [
  'sqlalchemy.create_engine',
  'sqlalchemy.engine.create_engine',
  'sqlalchemy.ext.asyncio.create_async_engine',
  'databases.Database',
  'dataset.connect',
  'records.Database',
  'playhouse.db_url.connect',
])
  FN_API[f] = { role: 'connect', url: 0, into: true };
// peewee: the database's name first, its address in keywords; SQLite's a file
for (const f of ['peewee.PostgresqlDatabase', 'playhouse.pool.PooledPostgresqlDatabase', 'playhouse.postgres_ext.PostgresqlExtDatabase'])
  FN_API[f] = { role: 'connect', proto: 'postgres', into: true, defaultPort: '5432' };
for (const f of ['peewee.MySQLDatabase', 'playhouse.pool.PooledMySQLDatabase']) FN_API[f] = { role: 'connect', proto: 'mysql', into: true, defaultPort: '3306' };
for (const f of ['peewee.SqliteDatabase', 'playhouse.pool.PooledSqliteDatabase', 'playhouse.sqlite_ext.SqliteExtDatabase']) FN_API[f] = { role: 'open', path: 0, into: true, fixedMode: 'rw' };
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
export const FILE_COPY = new Set(['shutil.copy', 'shutil.copy2', 'shutil.copyfile', 'shutil.move', 'os.rename', 'os.replace']);

/** The event loop's connections and servers (`loop.create_connection(factory, host, port)`). */
export const LOOP_API: Record<string, Api> = table({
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
export const OBJECT_API: Record<string, Record<string, Api>> = table({
  'grpc.server': { add_insecure_port: { role: 'listen', proto: 'grpc', url: 0 }, add_secure_port: { role: 'listen', proto: 'grpc', url: 0 } },
  'grpc.aio.server': { add_insecure_port: { role: 'listen', proto: 'grpc', url: 0 }, add_secure_port: { role: 'listen', proto: 'grpc', url: 0 } },
});
for (const f of ['zmq.Context', 'zmq.Context.instance', 'zmq.asyncio.Context', 'zmq.asyncio.Context.instance']) OBJECT_API[f] = { socket: { role: 'socket', proto: 'zmq', into: true } };
for (const f of ['asyncio.get_event_loop', 'asyncio.get_running_loop', 'asyncio.new_event_loop']) OBJECT_API[f] = LOOP_API;

/** `pathlib.Path(p).read_text()`: a file read or written in one call, its path the `Path`'s. */
export const PATH_METHODS: Record<string, FileMode | undefined> = table({ read_text: 'r', read_bytes: 'r', write_text: 'w', write_bytes: 'w', open: undefined });

export const PATH_TYPES = new Set(['pathlib.Path', 'pathlib.PurePath', 'pathlib.PosixPath', 'pathlib.WindowsPath']);

/** Functions joining path parts (an absolute part starts over). */
export const PATH_JOIN = new Set(['os.path.join', 'posixpath.join', 'ntpath.join']);

/** Calls giving the same connection back under another object: over an argument (`ctx.wrap_socket(sock)`), or over the
 *  object itself (`sock.makefile("rb")`). */
export const HANDLE_WRAP: Record<string, 'object' | { arg: number; kw: string }> = table<'object' | { arg: number; kw: string }>({
  wrap_socket: { arg: 0, kw: 'sock' },
  makefile: 'object',
  dup: 'object',
});

/** Methods, on an object that must turn out to be a socket, connection, session or web app. */
export const METHOD_API: Record<string, Api> = table({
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
export const ROUTE_METHODS = new Set(['route', 'websocket', ...HTTP_VERBS]);

/** Methods reading a setting by key: `cfg.get("host", "localhost")`, `parser.getint("net", "port")`. */
export const CONFIG_GETTER = /^(get|getint|getfloat|getboolean|get_\w+|value|lookup|setting)$/;

/** One-argument conversions a host or port goes through. */
export const CONVERT = new Set(['int', 'str', 'float']);
