/**
 * The program's network edge in C and C++: POSIX socket calls (`socket`, `connect`, `bind`, `listen`, `accept`,
 * `send…`, `recv…`) and libcurl requests, with the socket each one acts on and its address as far as the function
 * tells it — a literal, a `#define` or constant, `getenv`, `argv`, a parameter (followed through its callers by
 * core/outside.ts, which makes endpoints and wires of all this).
 *
 * A separate pass over the syntax tree the extractor already parsed: it only looks at calls by these names, so the
 * rest of the extraction is untouched. Socket wrappers (Boost.Asio, Qt, POCO) are not recognised yet.
 */
import type { Node } from 'web-tree-sitter';
import type { AddrExpr, BoundaryRole, NetProto, RawBoundary, RawConstant, RawEntity, RawPass, SockRef } from '../model';
import { clip, lineOf, named } from './common';

interface SocketApi {
  role: BoundaryRole;
  /** argument counts the POSIX call takes: a method or a function of the program with that name differs */
  arity: number[];
  /** index of the socket argument */
  sock?: number;
}

const SOCKET_API: Record<string, SocketApi> = {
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
};

/** Calls that put a host or a port into an address: where it is among their arguments. */
const ADDR_API: Record<string, { host?: number; port?: number }> = {
  inet_pton: { host: 1 },
  inet_aton: { host: 0 },
  inet_addr: { host: 0 },
  gethostbyname: { host: 0 },
  getaddrinfo: { host: 0, port: 1 },
  htons: { port: 0 },
};

/** One-argument conversions a host or port goes through without changing what it is. */
const CONVERT = new Set(['atoi', 'atol', 'atoll', 'strtol', 'strtoul', 'htons', 'htonl', 'stoi', 'stol', 'stoul', 'string', 'string_view', 'c_str', 'data', 'to_string']);

/** Methods reading a setting by key: `cfg.get("local_ip", "0.0.0.0")`, `conf.value("port")`. */
const CONFIG_GETTER = /^(get|get[A-Z]\w*|value|lookup|read|opt|option|setting|param|at)$/;

/** Address constants of the socket API: every address of the machine (`*`), or its loopback. */
const WELL_KNOWN: Record<string, string> = { INADDR_ANY: '*', in6addr_any: '*', INADDR_LOOPBACK: '127.0.0.1', in6addr_loopback: '::1' };
const wellKnown = (name: string): string | undefined => (Object.hasOwn(WELL_KNOWN, name) ? WELL_KNOWN[name] : undefined);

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
}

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

  const visit = (n: Node, fn: Node | null, inBody: boolean, depth: number) => {
    if (depth > 400) return;
    if (FN_NODES.has(n.type)) {
      for (const c of named(n)) visit(c, n, true, depth + 1);
      return;
    }
    if (!inBody) constant(n, constants);
    if (n.type === 'call_expression') call(n, scopeOf(fn));
    // a member taking a parameter (`fd_(fd)` in a constructor, `fd_ = fd;`): a socket handed over, if it is one
    if (fn && (n.type === 'field_initializer' || n.type === 'assignment_expression')) adopt(n, scopeOf(fn));
    else if (n.type === 'identifier' && fn && wellKnown(n.text)) partsOf(scopeOf(fn)).host.push({ text: n.text, value: wellKnown(n.text), line: lineOf(n) });
    for (const c of named(n)) visit(c, fn, inBody, depth + 1);
  };

  const call = (n: Node, s: FnScope) => {
    const args = argNodes(n);
    const line = lineOf(n);
    // arguments whose origin the function tells: an address handed on may end in a connect elsewhere
    if (s.node)
      args.slice(0, 6).forEach((a, i) => {
        const u = unwrap(a);
        if (u.type !== 'identifier' && u.type !== 'conditional_expression' && u.type !== 'call_expression' && u.type !== 'subscript_expression') return;
        const e = resolve(a, s, line, 0);
        if (e.env || e.argv !== undefined || e.config || e.value !== undefined) passes.push({ caller: s.key, line, arg: i, expr: e });
      });
    const name = calleeName(n);
    if (!name) return;
    const addr = ADDR_API[name];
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
    const api = SOCKET_API[name];
    if (!api || !api.arity.includes(args.length)) return;
    const b: RawBoundary = { caller: s.key, line, api: name, role: api.role };
    if (api.sock !== undefined) b.on = sockRef(args[api.sock], s);
    if (name === 'socket') b.proto = protoOf(args.map((a) => a.text).join(' '));
    if (name === 'accept' || name === 'accept4' || name === 'socket') b.into = resultRef(n, s);
    boundaries.push(b);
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
    a = unwrap(a);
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
        for (const d of n.childrenForFieldName('declarator')) {
          if (!d || d.type === 'init_declarator') continue;
          const name = declName(d);
          if (name) declared.add(name);
        }
      }
      for (const c of named(n)) walk(c, depth + 1);
    };
    const body = s.node?.childForFieldName('body');
    if (body) walk(body, 0);
    s.defs = defs;
    s.declared = declared;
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
        const env = cond ? findGetenv(cond) : undefined;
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
    if (b.role !== 'connect' && !(b.role === 'listen' && b.api === 'bind') && b.api !== 'sendto') continue;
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
