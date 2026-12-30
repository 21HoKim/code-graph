/**
 * CodeGraph semantic model.
 *
 * Everything the analyzer knows about a workspace is expressed with these
 * language-agnostic, JSON-serializable types. The webview never sees syntax
 * trees: it only receives a CodeGraph and projects it to a view.
 *
 * Layers:
 *   FileFacts  (per file, produced by an extractor, cacheable)
 *        │  link()
 *        ▼
 *   CodeGraph  (whole workspace: entities + resolved relations)
 *        │  buildTree()/project()  (webview)
 *        ▼
 *   View graph (abstraction level, aggregation, layout, flow)
 */

import type { Question } from './langserver';
import type { Family, Lang } from '../../shared/langs';

export type { Lang };
export type EntityKind = 'namespace' | 'class' | 'function';
/** `net`: data crossing the program's edge — from a function to an outside endpoint (connecting, sending,
 *  requesting, writing a file) or from one to a function (listening, accepting, receiving, reading a file); see
 *  core/analysis/outside/. */
export type RelationKind = 'call' | 'spawn' | 'instantiate' | 'inherit' | 'include' | 'import' | 'net';
export type Confidence = 'exact' | 'likely' | 'guess';

/** Workspace-relative POSIX path + 1-based inclusive line range. */
export interface Loc {
  file: string;
  line: number;
  endLine: number;
  /** 0-based column where it starts on `line`: tells apart several definitions on one line (`void a() {} void b() {}`). */
  col?: number;
}

export interface Param {
  name?: string;
  type?: string;
}

export interface FileInfo {
  /** 'f:' + path */
  id: string;
  path: string;
  lang: Lang;
  lines: number;
  /** Python: names the file's imports bind to workspace classes and modules (`Config`, `AC`, `x`) → entity id. */
  names?: Record<string, string>;
  /**
   * Set when the workspace was analyzed in part (`CodeGraph.partial`) and this file is outside the folders analyzed:
   * how it was read.
   */
  partial?: FileReading;
}

/** `dependency`: parsed because an analyzed file includes or imports it · `skipped`: only its path is known. */
export type FileReading = 'dependency' | 'skipped';

/**
 * A workspace with more source files than are analyzed at once: what was analyzed (see core/analysis/partial.ts). The folders
 * in `paths` are analyzed in full, with the files they include or import; every other file is known by its path.
 */
export interface PartialInfo {
  /** Source files in the workspace. */
  total: number;
  /** Files analyzed at once (`codeGraph.maxFiles`, CLI `--max-files`). */
  limit: number;
  /** Folders (or files) analyzed, workspace-relative, the one added last at the end. */
  paths: string[];
  /** Files under `paths`. */
  analyzed: number;
  /** Files outside `paths` parsed because analyzed files include or import them. */
  dependencies: number;
  /** Paths asked for but left out: the oldest ones, when the newer ones fill the limit, and any with more files than it. */
  dropped?: string[];
}

export interface Entity {
  /** Stable id, e.g. 'cc:net::Router::route' or 'py:pipeline/runner.py:Runner.start' */
  id: string;
  kind: EntityKind;
  /** class: class|struct|union ; function: function|method|ctor|dtor|decl ; namespace: namespace|package|module */
  sub?: string;
  name: string;
  /** Human readable qualified name: net::Router::route, pipeline.runner.Runner.start */
  qname: string;
  lang: Lang;
  /** Logical parent entity (namespace / class / enclosing function). */
  parent?: string;
  /** Declaration (prototype / header) location. */
  decl?: Loc;
  /** Definition (body) location. */
  def?: Loc;
  params?: Param[];
  returns?: string;
  /** Functions with a body: the members it reads and writes (see `MemberUse`). */
  uses?: MemberUse[];
  /** Functions with a body: the lines of its own `return` statements (`yield` in Python), not those of lambdas,
   *  nested functions or local classes inside it. Empty when it runs to the end. */
  rets?: number[];
  /** Classes: data members, typed as written (Python attributes may have no type). */
  fields?: Param[];
  /** Classes: other names of the same type (C typedef names). */
  aliases?: string[];
  /** static, virtual, override, async, template, extern "C", threadEntry, abstract, property ... */
  flags?: string[];
}

export interface CallSite {
  file: string;
  line: number;
  /** Argument expressions as written (truncated). This is the "data on the wire". Python keyword arguments are
   *  written `name=value`, unpacked ones `*xs` / `**kw`. */
  args?: string[];
  /** Where the value the call returns goes (see `RawCall.into`). */
  into?: string;
}

/** One of its kind from one end to the other: these three say which it is. */
export interface Relation {
  kind: RelationKind;
  /** Entity id, or file id ('f:...') for include/import. */
  from: string;
  to: string;
  conf: Confidence;
  count: number;
  sites?: CallSite[];
  /** For spawn: the API used (std::thread, pthread_create, threading.Thread, ...). */
  via?: string;
}

export interface GraphStats {
  files: number;
  entities: number;
  functions: number;
  classes: number;
  relations: number;
  callSites: number;
  resolvedCalls: number;
  unresolvedCalls: number;
  parseMs: number;
  linkMs: number;
}

export interface CodeGraph {
  schema: 1;
  root: string;
  generatedAt: string;
  files: FileInfo[];
  entities: Entity[];
  relations: Relation[];
  /** What the program talks to outside itself (servers it connects to, addresses it listens on), found in the code;
   *  `net` relations wire them to the functions doing it. */
  outside?: Endpoint[];
  stats: GraphStats;
  /** Problems found without running a compiler: parse failures, missing implementations, undefined names. */
  diagnostics?: Diagnostic[];
  /** Result of a real compile check, when the producer ran one (CLI `--verify`, exported graphs). */
  compile?: { diagnostics: Diagnostic[]; info: VerifyInfo };
  warnings?: string[];
  /** Set when only part of the workspace was analyzed (more source files than the limit). */
  partial?: PartialInfo;
  /** What a language server could tell more exactly than the linker did (core/analysis/langserver.ts). */
  questions?: Question[];
}

/** Transport (`tcp`, `udp`, `unix`) or the protocol a library speaks over it: HTTP and WebSocket, RPC (`grpc`),
 *  message queues (`zmq`, `amqp`, `mqtt`), databases (`mysql`, `postgres`, `redis`, `mongodb`) and other application
 *  protocols (`smtp`, `ftp`, `ssh`). Shown on the endpoint as written, upper-cased. */
export type NetProto =
  | 'tcp'
  | 'udp'
  | 'unix'
  | 'http'
  | 'https'
  | 'ws'
  | 'wss'
  | 'grpc'
  | 'zmq'
  | 'amqp'
  | 'mqtt'
  | 'mysql'
  | 'postgres'
  | 'redis'
  | 'mongodb'
  | 'smtp'
  | 'ftp'
  | 'ssh';

/** One step in finding an address: a literal, a constant, an environment variable, a program argument… */
export interface AddrStep {
  text: string;
  kind: 'literal' | 'constant' | 'env' | 'argv' | 'config' | 'param' | 'member' | 'expr';
  file?: string;
  line?: number;
}

/** A host, port or URL as far as the code tells it: its value when known, and how it was found (outermost first). */
export interface AddrInfo {
  value?: string;
  steps: AddrStep[];
  /** how to show it while the value is not known: its known parts with what decides the others
   *  (`$CACHE_DIR/blob.bin`, `/var/log/day-{day}.log`) */
  shown?: string;
}

/** How a file is opened: read, written (or appended to), or both. */
export type FileMode = 'r' | 'w' | 'rw';

/** Something outside the program: a server it connects to, an address it serves on, a file it reads or writes. */
export interface Endpoint {
  /** 'net:' + a key */
  id: string;
  /** '10.0.0.5:7000', '*:8080', '$PEER_HOST:7000', 'api.example.com', 'config.json' — '?' for what only a run decides */
  label: string;
  /** client: the program connects or sends to it; server: the program listens there, data comes in; file: a file
   *  the program opens */
  role: 'client' | 'server' | 'file';
  proto?: NetProto;
  host?: AddrInfo;
  port?: AddrInfo;
  url?: AddrInfo;
  /** a file's path */
  path?: AddrInfo;
  /** a file: read, written or both, by the functions wired to it */
  access?: FileMode;
  /** known: written in the code (a literal, a constant) · likely: a default that the environment or arguments may
   *  change · unknown: decided at run time (an environment variable, a program argument, input) */
  conf: 'known' | 'likely' | 'unknown';
  /** What a run did there (Run & Trace with a trace loaded; see core/runtime/runio.ts). */
  run?: EndpointRun;
}

/** What a run saw at an endpoint: the addresses (paths) it used there, its calls and the bytes moved. */
export interface EndpointRun {
  /** The trace's endpoints shown here (indices into the trace's io.eps). */
  eps: number[];
  /** Its address in the run, where the code does not tell it: what its block is called while the run is shown. */
  label?: string;
  /** As the run saw them: "db (172.18.0.3:5432)", "*:8080 ← 172.18.0.5", a path. */
  seen: string[];
  calls: number;
  /** Calls per operation: connect, listen, accept, send, recv, open, read, write. */
  ops: Record<string, number>;
  /** Sent or written; received or read. */
  bytesOut: number;
  bytesIn: number;
  errors: number;
  /** The processes that used it, in a run of several (Compose: the containers). */
  procs?: string[];
  /** The code does not tell this endpoint: only the run found it. */
  only?: boolean;
  /** Endpoints on the other side of its connections, in another traced process (a client's server, a server's clients). */
  peers?: string[];
}

/** What the compile check covered (verify/checks.ts). */
export interface VerifyInfo {
  /** How many units each family's own tool checked; none of a family with no files, no tool, or a tool that failed. */
  checked: Partial<Record<Family, number>>;
  /** How many of them this time, as something had changed; nothing had since the others were (left out: all of them). */
  now?: number;
  notes: string[];
  ms: number;
}

// ---------------------------------------------------------------------------
// Problems (static checks, compiler, editor, runtime)
// ---------------------------------------------------------------------------

export type Severity = 'error' | 'warning';

/**
 * syntax     tree-sitter could not parse (coarse, file level)
 * compiler   gcc / clang -fsyntax-only, or a real build
 * linker     undefined references from a real build
 * python     compile() / undefined names / unresolvable relative imports
 * incomplete declared-but-never-defined, or raises NotImplementedError and is called
 * editor     diagnostics from the user's language servers (clangd, Pylance, …)
 * runtime    uncaught exception or crash during Run & Trace
 */
export type DiagSource = 'syntax' | 'compiler' | 'linker' | 'python' | 'incomplete' | 'editor' | 'runtime';

export interface Diagnostic {
  file: string;
  line: number;
  col?: number;
  endLine?: number;
  severity: Severity;
  source: DiagSource;
  message: string;
  /** Entity id or file id ('f:...') the problem belongs to — filled by attachDiagnostics(). */
  target?: string;
}

// ---------------------------------------------------------------------------
// Per-file facts (extractor output). Intentionally unresolved: names are kept
// as written so that a file can be re-extracted alone and re-linked cheaply.
// ---------------------------------------------------------------------------

export type ScopeKind = 'namespace' | 'class' | 'function';

export interface RawEntity {
  /** Unique within the file. */
  key: string;
  kind: EntityKind;
  sub?: string;
  name: string;
  /** Lexical scope as written: namespaces / classes / functions enclosing the symbol. */
  scope: string[];
  scopeKinds: ScopeKind[];
  /** Out-of-line qualifier, e.g. `void Router::start()` -> ['Router']. Resolved by the linker. */
  qualifier?: string[];
  /** Key of the lexically enclosing RawEntity in the same file (class / function), if any. */
  parentKey?: string;
  line: number;
  endLine: number;
  /** 0-based column of `line` where it starts (see `Loc.col`). */
  col?: number;
  isDefinition: boolean;
  params?: Param[];
  returns?: string;
  /** Definitions: lines of the function's own `return` / `co_return` / `yield` statements (see `ownReturns`). */
  rets?: number[];
  flags?: string[];
  /** Base classes as written ('util::Logger', 'Base'). */
  bases?: string[];
  /** Member name -> type name, used to infer receivers of member calls. */
  fields?: Record<string, string>;
  /** Data members for display, in declaration order, typed as written (`int*`, `char[16]`; Python: maybe untyped). */
  members?: Param[];
  /** Other names of the type: C `typedef struct ringbuf {…} ringbuf_t;` → ['ringbuf_t']. */
  aliases?: string[];
}

export type CallForm = 'plain' | 'qualified' | 'member' | 'super' | 'new';

export interface RawCall {
  /** RawEntity.key of the enclosing function; '' = file/module level code. */
  caller: string;
  form: CallForm;
  name: string;
  /** qualified: ['net','helper'], [''] and ['','net'] from the global scope (`::f`, `::net::f`) ; member: receiver path (['self'], ['this'], ['q_'], ['os','path']) */
  qualifier?: string[];
  /** Type of the receiver, if the extractor could infer it locally. */
  receiverType?: string;
  line: number;
  args?: string[];
  /** Where the value it returns goes in the caller: the variable or member it is stored in (`n` in
   *  `int n = g(x);`, `cfg.port` in `cfg.port = g();`, `self.sock` in `self.sock = g()`), or `return` when the
   *  caller hands it straight back. None when it is used inside an expression, passed on or dropped. */
  into?: string;
  /** Function reference handed to a thread / task API instead of a direct call. */
  spawn?: string;
  /** For container-based spawns (`workers_.emplace_back(&C::run, this)`) the receiver, so the
   *  linker can confirm via the field's declared type that it really holds threads. */
  spawnRecv?: string;
  /** Object construction (new T, T x(...), make_unique<T>, Python Class()). */
  instantiate?: boolean;
  /** C/C++: full names the call's name may mean through `using ns::f;` or a `using namespace` inside the function,
   *  which the file's `usingNamespaces` do not cover; tried before the name is looked up elsewhere. */
  usingNames?: string[];
  /**
   * C++ `T x(a, f(b))`, which reads as a function declaration if every name in it is a type: the names the file could
   * not tell (a member declared in a header, a global of another file). The linker keeps the call when one of them is
   * not a type of the workspace (`exact` when it is a member or function it knows, `likely` otherwise) and drops it
   * when all are; a language server's answer goes first (core/analysis/langserver.ts).
   */
  maybeTypes?: string[];
  /** C/C++ spawn through a bare library name the file never brings in (`thread(f)` with no `using namespace std;`):
   *  the name it is taken for (`std::thread`). The linker keeps it when an included header has that `using`. */
  assumed?: string;
}

/** What a call at the program's edge does: open a socket, connect, listen (bind / listen / serve), accept, send,
 *  receive, or make an HTTP request; `route`: a function serving an HTTP path (Flask, FastAPI…); `open`: open a file
 *  (`path`, `mode`); `read` / `write`: read or write through a handle that may be a file or a socket (`read(fd, …)`,
 *  `f.write(…)`, `out << x`), told apart by what the handle turns out to be. Not calls of their own: `address`, a
 *  function putting a host and port into an address for its caller to connect or bind with (`sockaddr_in
 *  endpoint(ip, port)`); `adopt`, a socket or file handed over
 *  inside a function: a member taking a parameter (`fd_(fd)`), a stream made over a socket, a function's result. */
export type BoundaryRole =
  | 'socket'
  | 'connect'
  | 'listen'
  | 'accept'
  | 'send'
  | 'recv'
  | 'request'
  | 'route'
  | 'address'
  | 'adopt'
  | 'open'
  | 'read'
  | 'write';

/** A socket or connection as code names it: a local, a parameter, a member of the object a method runs on, or a
 *  variable of the file or module. */
export interface SockRef {
  local?: string;
  param?: number;
  /** `this->fd_`, `self.sock`, a bare member in a method (C: a variable of the file): the member path */
  self?: string[];
  /** a module-level variable (Python) */
  global?: string;
  /** what a function of the program returns (`stream.emplace(login(std::move(s)))`): its name as called */
  call?: string;
  /** what the function itself returns: where it hands a handle (`return stream;`) or makes one (`return socket(…);`) */
  returned?: true;
}

/** An address part as written, followed back inside its function (see `RawBoundary`). */
export interface AddrExpr {
  /** as written (clipped) */
  text: string;
  value?: string;
  /** an environment variable (`getenv("X")`, `os.environ.get("X", fallback)`) */
  env?: string;
  fallback?: string;
  /** a program argument (`argv[1]`, `sys.argv[1]`) */
  argv?: number;
  /** a name to look up (a `#define`, a constant, a module-level name) */
  name?: string;
  /** a parameter of the function: followed through its callers */
  param?: number;
  /** a member of the object (`self.host`, `cfg_.host`): its path */
  self?: string[];
  /** a command-line option (`args.host` with `add_argument("--host", default=…)`) */
  option?: string;
  /** a setting read by key (`cfg.get("local_ip", "0.0.0.0")`, `config["server"]["host"]`) */
  config?: string;
  line: number;
  /** the assignments followed to get here, inside the function */
  via?: { text: string; line: number }[];
  /**
   * A value built from parts (`root + "/index.html"`, `os.path.join(d, f)`, `f"{d}/x"`, `snprintf(p, n, "%s/x", d)`):
   * each part followed like a whole, then joined — `concat` as written, `path` as path parts (an absolute part
   * starts over), `add` for a `+` whose operands' types the code does not show (numbers added, else joined)
   */
  parts?: AddrExpr[];
  join?: 'concat' | 'path' | 'add';
  /** what a function of the program returns (`peer()`, `cfg::data_dir()`): its name as called */
  ret?: string;
}

/** What a function returns, when that can be an address or a path: one value, or an address's two parts
 *  (`return ("10.0.0.5", 7000)`). Followed when another function uses what it returns (`AddrExpr.ret`). */
export interface RawReturn {
  /** RawEntity.key of the function */
  caller: string;
  line: number;
  value?: AddrExpr;
  host?: AddrExpr;
  port?: AddrExpr;
}

/**
 * A call at the program's edge: a socket API, an HTTP client, a server's route, a file opened, read or written.
 * Recorded with the socket or file it acts on, where its result goes and its address or path as far as the function
 * tells them; core/analysis/outside/ makes the endpoints and `net` wires of them.
 */
export interface RawBoundary {
  /** RawEntity.key of the enclosing function; '' = file / module level code. */
  caller: string;
  line: number;
  /** the API as written after resolving import aliases: `connect`, `socket.create_connection`, `requests.get` */
  api: string;
  role: BoundaryRole;
  proto?: NetProto;
  /** the socket it acts on (methods on a socket object: only when that object is known to be one) */
  on?: SockRef;
  /** a method of an object that must turn out to be a socket or a session */
  method?: boolean;
  /** where its result goes: `c` in `int c = accept(fd, …)`, `self.sock = socket.socket(…)` */
  into?: SockRef;
  host?: AddrExpr;
  port?: AddrExpr;
  url?: AddrExpr;
  /** `open`: the file's path, and how it is opened when the code says (`"rb"`, `O_WRONLY`, `std::ofstream`) */
  path?: AddrExpr;
  mode?: FileMode;
  /** a handler serving what comes in: a function or class name (`start_server(handle, …)`, `TCPServer(…, Handler)`) */
  handler?: string;
  /** the database a library was told to use, as a URL scheme (`soci::session(soci::postgresql, "host=db")`): the
   *  scheme of `url` when its value is written without one */
  scheme?: string;
}

/**
 * A method called on an object whose type the file does not tell (a member declared in a header, a parameter), or a
 * member built in an initializer list, by a name a client or server library's class uses (`db_.open(backend, dsn)`):
 * core/analysis/outside/ looks up the declared type and keeps it when that is such a class.
 */
export interface RawObjectCall {
  caller: string;
  line: number;
  /** the method; absent for the object's construction */
  method?: string;
  on: SockRef;
  args: AddrExpr[];
}

/** A call argument whose value or origin its function tells (see `FileFacts.passes`). */
export interface RawPass {
  caller: string;
  line: number;
  arg: number;
  expr: AddrExpr;
}

/** A named value a file defines: `#define PORT 7000`, `static const char *HOST = "…"`, Python `PORT = 7000`. */
export interface RawConstant {
  name: string;
  value?: string;
  /** set from the environment / an argument, with a fallback */
  expr?: AddrExpr;
  line: number;
}

export interface RawInclude {
  path: string;
  system: boolean;
  line: number;
}

export interface RawImport {
  /** Dotted module path as written (without leading dots). */
  module: string;
  /** Relative import level (number of leading dots). */
  level: number;
  /** from-import names; undefined for `import x` */
  names?: { name: string; alias?: string }[];
  /** `import a.b as c` */
  alias?: string;
  line: number;
}

/**
 * A function reading or writing a member: `cfg.link.peer`, `p->len = 0`, `self.port`, or a bare `port_` inside a
 * method. Which class each step belongs to is worked out later, from the types of the base and of each member.
 */
export interface MemberUse {
  /** The base is the object the method runs on (`this`, `self`, or a bare member name inside a method). */
  self?: boolean;
  /** Type of the base variable as known in the function (a parameter or local), when it is not `self`. */
  type?: string;
  /** Member names from the base on: `cfg.link.peer` → ['link', 'peer']; a bare `port_` → ['port_']. */
  path: string[];
  /** The last member is assigned, incremented or has its address taken. */
  write?: boolean;
  /** A bare name inside a method: only a member if the class has one by that name. */
  implicit?: boolean;
  /** Lines it is written on (the first few). */
  lines: number[];
}

export interface RawAccess extends MemberUse {
  /** RawEntity.key of the function. */
  fn: string;
}

export interface RawTypedef {
  /** The new name. */
  name: string;
  /** The type it names, as written without `struct`/`class` (`buffer`, `net::Packet`). */
  target: string;
  /** Namespaces / classes it is written in. */
  scope: string[];
  line: number;
}

export interface FileFacts {
  path: string;
  lang: Lang;
  lines: number;
  hash: string;
  entities: RawEntity[];
  calls: RawCall[];
  includes: RawInclude[];
  imports: RawImport[];
  usingNamespaces: string[];
  parseMs: number;
  error?: string;
  /** Regions tree-sitter could not parse (imprecise: error recovery can swallow neighbouring code). */
  syntaxErrors?: { line: number; endLine: number; message: string }[];
  /** Members read and written in function bodies. */
  accesses?: RawAccess[];
  /** C/C++: `typedef struct buffer buffer_t;`, `typedef Foo Bar;`, `using Bar = Foo;` — other names of a class
   *  that may be defined in another file. */
  typedefs?: RawTypedef[];
  /** C/C++: every type name the file declares (classes, enums, typedef and `using` aliases of any type): what makes
   *  `T x(Name)` a declaration (see `RawCall.maybeTypes`). */
  typeNames?: string[];
  /** C/C++: values the file declares outside functions (variables, enumerators, macros): what makes `T x(Name)` an
   *  object built from them. */
  valueNames?: string[];
  /** Python: every name bound anywhere in the module (defs, assignments, params, imports, …). */
  boundNames?: string[];
  /** Calls at the program's edge (sockets, HTTP clients, served routes). */
  boundaries?: RawBoundary[];
  /** Calls on objects that may be a library's, told by a type declared elsewhere. */
  objectCalls?: RawObjectCall[];
  /** Named values the file defines, for addresses written as names. */
  constants?: RawConstant[];
  /** Call arguments naming something the function knows the value or origin of (`connect_to(host)` after
   *  `host = getenv("PEER")`): an address handed to a parameter is followed back through them. */
  passes?: RawPass[];
  /** What functions return that may be an address or a path, for the functions using it. */
  returns?: RawReturn[];
  /** Python: `from x import *` present, so unbound names cannot be judged. */
  wildcardImport?: boolean;
  /** Python: has `if __name__ == "__main__":` — a program entry point. */
  mainGuard?: boolean;
}
