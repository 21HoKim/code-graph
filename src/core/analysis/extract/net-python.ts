/**
 * The program's edge in Python: sockets (`socket`, `create_connection`, `.connect`, `.bind`, `.accept`, `.send…`,
 * `.recv…`), HTTP clients (requests, httpx, urllib, urllib3, http.client, aiohttp, websockets), asyncio streams and
 * event loops, socketserver / http.server servers and web routes (Flask, FastAPI), RPC (gRPC), message queues
 * (ZeroMQ, MQTT, AMQP), database clients, other protocols (SMTP, FTP, SSH) and files (`open`, `pathlib.Path`, the
 * reads and writes through a file, `json.dump(obj, f)` and the like, `shutil.copy`) — with the object each call acts on and its address
 * or path as far as the code tells it: a literal, a module constant, `os.environ`, `sys.argv`, an argparse option,
 * a parameter (followed through its callers by core/analysis/outside/, which makes endpoints and wires of all this).
 *
 * A separate pass over the syntax tree the extractor already parsed; names go through the module's imports, so
 * `import socket as so` or `from requests import get` are recognised. A library is added as a row of `FN_API`
 * (functions and classes) or `OBJECT_API` (methods of what a function returns) in net-python-apis.ts, with no code of
 * its own.
 */
import type { SyntaxNode as Node } from '../../source/syntaxtree';
import type { AddrExpr, RawBoundary, RawConstant, RawEntity, RawPass, RawReturn, SockRef } from '../model';
import { clip, formatPieces, lineOf, lookup, named } from './common';
import { type Api, openMode, flagsMode, FN_API, FILE_COPY, HANDLE_WRAP, OBJECT_API, PATH_METHODS, PATH_TYPES, METHOD_API, ROUTE_METHODS, CONFIG_GETTER, CONVERT, PATH_JOIN } from './net-python-apis';

interface Scope {
  key: string;
  node: Node | null;
  params: string[];
  /** values given to names, with where the statement giving each ends (a use sees only what was given before it) */
  defs?: Map<string, { line: number; end: number; value: Node; text: string }[]>;
}

export function scanPyBoundaries(root: Node, entities: RawEntity[]): { boundaries: RawBoundary[]; constants: RawConstant[]; passes: RawPass[]; returns: RawReturn[] } {
  const alias = importAliases(root);
  const options = argparseOptions(root);
  // a module defining its own `open` is not calling the built-in one
  const ownOpen = entities.some((e) => e.kind === 'function' && e.name === 'open' && !e.parentKey);
  const boundaries: RawBoundary[] = [];
  const constants: RawConstant[] = [];
  const passes: RawPass[] = [];
  const returns: RawReturn[] = [];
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
    // `with ctx.wrap_socket(raw) as tls:`
    if (fn && n.type === 'as_pattern') handOver(named(n)[0], asTarget(n, scopeOf(fn)), n, scopeOf(fn));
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
    if (fn && n.type === 'return_statement') {
      handOver(named(n)[0], { returned: true }, n, scopeOf(fn));
      returned(n, scopeOf(fn));
    }
    for (const c of named(n)) visit(c, fn, depth + 1);
  };

  const call = (n: Node, s: Scope) => {
    const f = n.childForFieldName('function');
    const line = lineOf(n);
    // arguments whose origin the function tells: an address handed on may end in a connect elsewhere
    positional(n)
      .slice(0, 6)
      .forEach((a, i) => {
        if (!/^(?:identifier|call|subscript|attribute|binary_operator|string)$/.test(a.type)) return;
        const e = resolve(a, s, line, 0);
        if (e.env || e.argv !== undefined || e.option || e.config || e.value !== undefined || e.parts || e.ret) passes.push({ caller: s.key, line, arg: i, expr: e });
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
      const def = (defsOf(s).get(obj.text) ?? []).findLast((d) => d.line <= line) ?? (s !== moduleScope ? (defsOf(moduleScope).get(obj.text) ?? []).slice(-1)[0] : undefined);
      obj = def?.value ?? obj;
    } else if (obj.type === 'attribute') {
      // `self.ctx`, set by any method of the class (`self.ctx = zmq.Context()` in `__init__`)
      const path = attrPath(obj);
      if (path?.length === 2 && (path[0] === 'self' || path[0] === 'cls')) obj = membersOf(s).get(path[1]) ?? obj;
    }
    while (obj.type === 'await') obj = named(obj)[0] ?? obj;
    return obj.type === 'call' ? dotted(obj.childForFieldName('function')) : undefined;
  };

  /** The calls whose results the class around a method keeps in its members (`self.ctx = zmq.Context()`), the first of each. */
  const members = new Map<number, Map<string, Node>>();
  const membersOf = (s: Scope): Map<string, Node> => {
    let cls: Node | null = s.node;
    while (cls && cls.type !== 'class_definition') cls = cls.parent;
    if (!cls) return new Map();
    const known = members.get(cls.id);
    if (known) return known;
    const out = new Map<string, Node>();
    members.set(cls.id, out);
    const walk = (n: Node, depth: number) => {
      if (depth > 300) return;
      if (n.type === 'assignment') {
        const left = n.childForFieldName('left');
        let right = n.childForFieldName('right');
        while (right?.type === 'await') right = named(right)[0] ?? null;
        const path = left?.type === 'attribute' ? attrPath(left) : undefined;
        if (right?.type === 'call' && path?.length === 2 && (path[0] === 'self' || path[0] === 'cls') && !out.has(path[1])) out.set(path[1], right);
      }
      for (const c of named(n)) if (c.type !== 'class_definition') walk(c, depth + 1);
    };
    for (const c of named(cls)) walk(c, 0);
    return out;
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
      const def = (defsOf(s).get(obj.text) ?? []).findLast((d) => d.line <= line);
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
    else if (e.env || e.argv !== undefined || e.option || e.config || e.parts || e.ret) constants.push({ name: left.text, expr: e, line: lineOf(n) });
  };

  /**
   * What a function returns, when it can be an address or a path (see `RawReturn`): its first such return — a pair
   * (`return ("10.0.0.5", 7000)`), or a value the code writes, builds or reads from the environment, the arguments, a
   * setting or a constant.
   */
  const returnedBy = new Set<string>();
  const returned = (n: Node, s: Scope) => {
    let v = named(n).find((c) => c.type !== 'comment');
    if (!v || !s.key || returnedBy.has(s.key)) return;
    while (v.type === 'parenthesized_expression' && named(v).length === 1) v = named(v)[0];
    const line = lineOf(n);
    const pair = v.type === 'tuple' || v.type === 'expression_list' ? named(v).filter((c) => c.type !== 'comment') : undefined;
    if (pair) {
      if (pair.length !== 2) return;
      returnedBy.add(s.key);
      returns.push({ caller: s.key, line, host: resolve(pair[0], s, line, 0), port: resolve(pair[1], s, line, 0) });
      return;
    }
    const e = resolve(v, s, line, 0);
    if (!(e.value !== undefined || e.env || e.argv !== undefined || e.option || e.config || e.name || e.parts)) return;
    returnedBy.add(s.key);
    returns.push({ caller: s.key, line, value: e });
  };

  const adopted: RawBoundary[] = [];
  /** `self.sock = sock`, `tls = ctx.wrap_socket(raw)`, `f = sock.makefile("rb")`: the same connection there, if it is one. */
  const adopt = (n: Node, s: Scope) => {
    const left = n.childForFieldName('left');
    if (left?.type === 'attribute' || left?.type === 'identifier') handOver(n.childForFieldName('right') ?? undefined, sockRef(left, s), n, s);
  };

  const handOver = (from: Node | undefined, into: SockRef | undefined, at: Node, s: Scope) => {
    const on = from && into ? handedOver(from, s) : undefined;
    if (on && JSON.stringify(on) !== JSON.stringify(into)) adopted.push({ caller: s.key, line: lineOf(at), api: clip(at.text, 40), role: 'adopt', on, into });
  };

  /** The handle an expression hands over: a name, or the one a stream or a file is made over (`HANDLE_WRAP`). */
  const handedOver = (n: Node, s: Scope, depth = 0): SockRef | undefined => {
    while (n.type === 'await' || (n.type === 'parenthesized_expression' && named(n).length === 1)) n = named(n)[0];
    if (n.type === 'identifier' || n.type === 'attribute') return sockRef(n, s);
    if (n.type !== 'call' || depth > 4) return undefined;
    const f = n.childForFieldName('function');
    const wrap = lookup(HANDLE_WRAP, (f?.type === 'attribute' ? f.childForFieldName('attribute')?.text : f?.text) ?? '');
    const over = wrap === 'object' ? f?.childForFieldName('object') : wrap ? (positional(n)[wrap.arg] ?? keywords(n).get(wrap.kw)) : undefined;
    return over ? handedOver(over, s, depth + 1) : undefined;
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

  /** Where a call's result goes: `s = …`, `self.sock = …`, `conn, addr = srv.accept()`, `with … as s`, `return …`. */
  const resultRef = (n: Node, s: Scope): SockRef | undefined => {
    let p = n.parent;
    while (p && (p.type === 'await' || p.type === 'parenthesized_expression')) p = p.parent;
    if (p?.type === 'assignment') {
      let left = p.childForFieldName('left');
      if (left?.type === 'pattern_list' || left?.type === 'tuple_pattern') left = named(left)[0] ?? null;
      return left ? sockRef(left, s) : undefined;
    }
    if (p?.type === 'as_pattern') return asTarget(p, s);
    return p?.type === 'return_statement' ? { returned: true } : undefined;
  };

  /** The name `with … as s` or `except … as e` gives. */
  const asTarget = (p: Node, s: Scope): SockRef | undefined => {
    const t = p.childForFieldName('alias') ?? named(p).find((c) => c.type === 'as_pattern_target');
    const id = t ? (t.type === 'identifier' ? t : named(t)[0]) : undefined;
    return id ? sockRef(id, s) : undefined;
  };

  const defsOf = (s: Scope) => {
    if (s.defs) return s.defs;
    const defs = new Map<string, { line: number; end: number; value: Node; text: string }[]>();
    const walk = (n: Node, depth: number) => {
      if (depth > 300) return;
      if (n !== s.node && (n.type === 'function_definition' || n.type === 'class_definition' || n.type === 'lambda')) return;
      const add = (id: Node | null | undefined, v: Node) => {
        if (id?.type === 'identifier') (defs.get(id.text) ?? defs.set(id.text, []).get(id.text)!).push({ line: lineOf(n), end: n.endIndex, value: v, text: clip(n.text, 60) });
      };
      // `p += "/x"`, `p /= "x"`: the whole statement, the old value one of its parts
      if (n.type === 'augmented_assignment') add(n.childForFieldName('left'), n);
      else if (n.type === 'assignment') {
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
    // a value's chain of assignments, parts and conversions: deep enough for real code, bounded all the same
    if (depth > 10) return base;
    switch (a.type) {
      case 'string':
      case 'concatenated_string': {
        // an f-string: its text and the values it puts in (`f"{root}/day-{day}.log"`)
        const pieces = fstringPieces(a);
        if (!pieces.some((p) => typeof p !== 'string')) return { ...base, value: pieces.join('') };
        const parts = pieces.map((p): AddrExpr => (typeof p === 'string' ? { text: p, value: p, line: base.line } : resolve(p, s, line, depth + 1)));
        return { ...base, parts, join: 'concat' };
      }
      case 'integer':
        return { ...base, value: a.text.replace(/_/g, '') };
      case 'binary_operator': {
        // `BASE + "/items"`, `Path(root) / "conf"`, `"%s/day-%d.log" % (root, day)`: each part followed, joined once
        // what they are is known (across files too)
        const l = a.childForFieldName('left');
        const r = a.childForFieldName('right');
        const op = a.childForFieldName('operator')?.text;
        if (!l || !r) return base;
        if (op === '+') return joined(base, [l, r], isStr(l) || isStr(r) ? 'concat' : 'add', s, line, depth);
        if (op === '/' && (isPath(l) || isPath(r))) return joined(base, [l, r], 'path', s, line, depth);
        if (op === '%' && isStr(l) && stringValue(l) !== undefined) {
          const items = r.type === 'tuple' || r.type === 'parenthesized_expression' ? named(r).filter((c) => c.type !== 'comment') : [r];
          return formatted(base, stringValue(l)!, 'printf', items, new Map(), s, line, depth);
        }
        return base;
      }
      case 'augmented_assignment': {
        // a value given by `p += "/x"` or `p /= "x"` (see `defsOf`): what `p` held before, and the rest
        const l = a.childForFieldName('left');
        const r = a.childForFieldName('right');
        const op = a.childForFieldName('operator')?.text;
        if (!l || !r || (op !== '+=' && op !== '/=')) return base;
        return joined(base, [l, r], op === '/=' ? 'path' : isStr(r) ? 'concat' : 'add', s, line, depth);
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
        // what the function gave it before this use: by position, as statements on one line run in order
        const local = (defsOf(s).get(a.text) ?? []).filter((d) => d.end <= a.startIndex);
        if (i >= 0 && !local.length) return { ...base, param: i };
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
        // paths joined (`os.path.join(root, "x")`, `Path(root, "x")`), and a format filled in (`"{}/x".format(root)`)
        if (PATH_JOIN.has(full) || PATH_TYPES.has(full)) return args.length === 1 ? { ...resolve(args[0], s, line, depth + 1, via), text: base.text, line: base.line } : args.length ? joined(base, args, 'path', s, line, depth) : base;
        const fnNode = a.childForFieldName('function');
        const obj = fnNode?.type === 'attribute' ? fnNode.childForFieldName('object') : undefined;
        if (fnNode?.type === 'attribute' && fnNode.childForFieldName('attribute')?.text === 'format' && obj && stringValue(obj) !== undefined)
          return formatted(base, stringValue(obj)!, 'brace', args, keywords(a), s, line, depth);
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
        // what a function of the program returns (`peer()`, `self.peer()`), followed there once linked
        if (fn && (fn.type === 'identifier' || fn.type === 'attribute') && !lookup(FN_API, full)) return { ...base, ret: fn.text };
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

  /** Parts of a value, each followed like a whole (a part that is itself joined the same way: its parts). */
  const joined = (base: AddrExpr, nodes: Node[], join: NonNullable<AddrExpr['join']>, s: Scope, line: number, depth: number): AddrExpr => {
    const parts = nodes.flatMap((n) => {
      const e = resolve(n, s, line, depth + 1);
      return e.parts && e.join === join && !e.via ? e.parts : [e];
    });
    return { ...base, parts, join };
  };

  /** A formatted string: the format's text and the arguments where it puts them (by position or by name). */
  const formatted = (base: AddrExpr, fmt: string, style: 'printf' | 'brace', args: Node[], kw: Map<string, Node>, s: Scope, line: number, depth: number): AddrExpr => {
    const parts = formatPieces(fmt, style).map((p): AddrExpr => {
      if ('lit' in p) return { text: p.lit, value: p.lit, line: base.line };
      const n = typeof p.arg === 'number' ? args[p.arg] : kw.get(p.arg);
      return n ? resolve(n, s, line, depth + 1) : { text: '?', line: base.line };
    });
    return { ...base, parts, join: 'concat' };
  };

  visit(root, null, 0);
  // members taking sockets: only in a module at the network edge
  if (boundaries.length) boundaries.push(...adopted);
  return { boundaries, constants, passes, returns };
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
/** A string node is one for certain; with no `{…}` of an f-string. */
function isStr(n: Node): boolean {
  return n.type === 'string' || n.type === 'concatenated_string';
}

/** A part of a `/` that makes it a path's: a string, or a `Path` made of something (`Path(root) / "x"`). */
function isPath(n: Node): boolean {
  if (isStr(n)) return true;
  if (n.type === 'call') return /(?:^|\.)(?:Path|PurePath|PosixPath|WindowsPath)$/.test(n.childForFieldName('function')?.text ?? '');
  if (n.type === 'binary_operator' && n.childForFieldName('operator')?.text === '/') return [n.childForFieldName('left'), n.childForFieldName('right')].some((c) => !!c && isPath(c));
  return false;
}

/** An f-string's pieces: its text, and the expressions it puts in. */
function fstringPieces(n: Node): (string | Node)[] {
  if (n.type === 'concatenated_string') return named(n).flatMap((c) => fstringPieces(c));
  const out: (string | Node)[] = [];
  for (const c of named(n)) {
    if (c.type === 'string_content' || c.type === 'escape_sequence') {
      if (typeof out[out.length - 1] === 'string') out[out.length - 1] += c.text;
      else out.push(c.text);
    } else if (c.type === 'interpolation') {
      const e = c.childForFieldName('expression') ?? named(c)[0];
      if (e) out.push(e);
    }
  }
  return out;
}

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
