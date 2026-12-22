/**
 * Source instrumentation for Run & Trace (C and C++).
 *
 * Copies the workspace's C/C++ sources and headers into a build directory and
 * inserts one statement right after the `{` of every function body — on the
 * same line, so compiler diagnostics keep their line numbers:
 *
 *   C++   ::cgt::scope cgt_s_(7u, this); ::cgt::arg("cfg", cfg, 1); (void)cgt_at(7u);
 *   C     __attribute__((cleanup(cgt_cleanup_), unused)) unsigned cgt_f_ = (cgt_enter(7u, 0), cgt_arg_i("n", (long long)(n)), cgt_at(7u));
 *
 * and rewrites the function's own `return e;` so the value is recorded before it
 * is returned, on the same lines (see `returnEdits`):
 *
 *   C++   CGT_RETURN(0, (e));   CGT_RETURN_NAME(0, x);
 *   C     do { int cgt_r_ = (e); cgt_ret_i((long long)(cgt_r_)); return cgt_r_; } while (0);
 *
 * The runtime (runtime/c/cg_trace.{h,c}) turns those into per-thread call
 * events. Every inserted id (fid) is recorded with the static entity it belongs
 * to, so the trace needs no symbol lookup. Files are read and written as latin1:
 * byte-exact whatever their encoding.
 *
 * Skipped on purpose: constexpr/consteval functions, coroutines, function-try
 * blocks, bodies the parser could not read cleanly.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Node } from 'web-tree-sitter';
import { ofFamily, roleOf, type LangOf } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { Parsers } from '../analysis/extract';
import { named, ownReturnNodes } from '../analysis/extract/common';
import { CPP_RETURNS, findFnDeclarator } from '../analysis/extract/cpp';
import type { CodeGraph, Entity } from '../analysis/model';
import type { TraceFn } from './trace';

export interface InstrumentInput {
  /** The workspace's source files: its C and C++ sources and headers get probes, the others none. */
  files: readonly SourceFile[];
  outDir: string;
  graph: CodeGraph;
  parsers: Parsers;
}

export interface InstrumentResult {
  fns: TraceFn[];
  /** Files copied / files that received probes. */
  files: number;
  instrumented: number;
  skipped: { file: string; line: number; why: string }[];
}

const INT_TYPEDEF = /^(s?size_t|ptrdiff_t|u?intptr_t|off_t|pid_t|time_t|clock_t|u?int(8|16|32|64)_t|u?int_(fast|least)(8|16|32|64)_t|u?intmax_t|uint|ulong|ushort|uchar|u8|u16|u32|u64|i8|i16|i32|i64|BOOL|DWORD|WORD|BYTE|LONG|ULONG)$/;
const UNSIGNED_TYPEDEF = /^(size_t|uintptr_t|uint\w*|ulong|ushort|uchar|u8|u16|u32|u64|DWORD|WORD|BYTE|ULONG)$/;

interface ParamProbe {
  name: string;
  ref: boolean;
  /** C style: the cgt_arg_* call, or undefined when the type cannot be summarised safely. */
  c?: string;
}

/** Built by a C compiler: probes in C, without the runtime's C++ classes. */
const BUILT_AS_C: Readonly<Record<LangOf<'cc'>, boolean>> = { c: true, cpp: false };

/** Where a definition starts; without a column (a graph from an older version), the first one on its line. */
function defKey(file: string, line: number, col?: number): string {
  return col === undefined ? `${file}:${line}` : `${file}:${line}:${col}`;
}

export async function instrumentSources(o: InstrumentInput): Promise<InstrumentResult> {
  // definitions by where they start: file, line and column, so that several on one line (`void a() {} void b() {}`,
  // overloads, macros expanding to several) each get their own
  const defs = new Map<string, Entity>();
  for (const e of o.graph.entities) if (e.kind === 'function' && e.def) defs.set(defKey(e.def.file, e.def.line, e.def.col), e);
  const cHeaders = headersIncludedByC(o.graph);
  const fns: TraceFn[] = [];
  const skipped: InstrumentResult['skipped'] = [];
  let instrumented = 0;
  const mains: { file: string; cStyle: boolean }[] = [];
  const outs = new Map<string, string>();
  const files = ofFamily(o.files, 'cc');

  for (const f of files) {
    let text: string;
    try {
      text = fs.readFileSync(f.abs, 'latin1');
    } catch {
      continue;
    }
    const isHeader = roleOf(f.rel) === 'header';
    // a header that any C file includes must stay valid C
    const cStyle = BUILT_AS_C[f.lang] || (isHeader && cHeaders.has(f.rel));
    const tree = (await o.parsers.of(f.lang)).parse(text);
    const edits: Edit[] = [];
    if (tree) {
      for (const fd of tree.rootNode.descendantsOfType('function_definition')) {
        if (!fd || insideFunction(fd)) continue;
        const line = fd.startPosition.row + 1;
        const body = fd.childForFieldName('body');
        if (!body || body.type !== 'compound_statement') {
          if (body) skipped.push({ file: f.rel, line, why: 'function-try-block' });
          continue;
        }
        if (fd.hasError) {
          skipped.push({ file: f.rel, line, why: 'parse error' });
          continue;
        }
        const head = text.slice(fd.startIndex, body.startIndex);
        if (/\b(constexpr|consteval)\b/.test(head) || /\bnaked\b/.test(head)) {
          skipped.push({ file: f.rel, line, why: 'constexpr' });
          continue;
        }
        if (/\bco_(await|yield|return)\b/.test(body.text)) {
          skipped.push({ file: f.rel, line, why: 'coroutine' });
          continue;
        }
        const decl = findFnDeclarator(fd.childForFieldName('declarator'));
        if (!decl) continue;
        const ent = defs.get(defKey(f.rel, line, fd.startPosition.column)) ?? defs.get(defKey(f.rel, line));
        const fid = fns.length;
        fns.push({ id: ent?.id ?? '', name: ent?.qname ?? decl.childForFieldName('declarator')?.text ?? '?', file: f.rel, line });
        const params = paramsOf(decl.childForFieldName('parameters'));
        const early = cStyle ? undefined : initializerProbe(fd, fid, params);
        if (early) edits.push(...early, { at: body.startIndex + 1, text: ` ::cgt::scope cgt_s_(${fid}u, this, ::cgt::entered());` });
        else edits.push({ at: body.startIndex + 1, text: entryProbe(fid, params, cStyle, !cStyle && isMember(fd, head, ent)) });
        edits.push(...returnEdits(text, fd, decl, body, cStyle));
        if (!isHeader && isMain(fd, decl) && !mains.some((m) => m.file === f.rel)) mains.push({ file: f.rel, cStyle });
      }
      tree.delete();
    }
    if (edits.length) instrumented++;
    edits.sort((a, b) => b.at - a.at);
    let out = text;
    for (const e of edits) out = out.slice(0, e.at) + e.text + out.slice(e.end ?? e.at);
    outs.set(f.rel, out);
  }
  // the calibration's id is the one after the program's last function (the runtime's CGT_NFN): known once all are
  for (const m of mains) {
    const out = outs.get(m.file)!;
    outs.set(m.file, out + (out.endsWith('\n') ? '' : '\n') + calibration(fns.length, m.cStyle) + '\n');
  }
  for (const [rel, out] of outs) {
    const dest = path.join(o.outDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, out, 'latin1');
  }
  return { fns, files: files.length, instrumented, skipped };
}

/**
 * The probe at the top of a function body: the call (its id, `this` for a member), each argument summarised, then
 * `cgt_at`: the arguments are in, where a hook stops the call (runtime/c/cg_trace.c "hooks").
 */
function entryProbe(fid: number, params: ParamProbe[], cStyle: boolean, member: boolean): string {
  if (cStyle) {
    const args = params.filter((p) => p.c).map((p) => ', ' + p.c);
    return ` __attribute__((cleanup(cgt_cleanup_), unused)) unsigned cgt_f_ = (cgt_enter(${fid}u, 0)${args.join('')}, cgt_at(${fid}u));`;
  }
  return (
    ` ::cgt::scope cgt_s_(${fid}u${member ? ', this' : ''});` +
    params.map((p) => ` ::cgt::arg("${p.name}", ${p.name}, ${p.ref ? 1 : 0});`).join('') +
    ` (void)cgt_at(${fid}u);`
  );
}

/**
 * A constructor's member initializers run before its body: what they do (a member stream opened, a connection made,
 * a function called) is the constructor's. Its entry probe goes into the first of them, before that initializer's
 * first argument — `in_(path)` becomes `in_((cgt_enter(7u, this), ::cgt::arg("path", path, 1), (void)cgt_at(7u), path))`,
 * the built-in comma leaving `path` as it was — and the body's scope takes the call over without entering it again
 * (`::cgt::scope cgt_s_(7u, this, ::cgt::entered())`). Undefined, and the probe stays at the top of the body, when the
 * first initializer has no argument (`m_()`), expands a pack, or is a braced list whose first argument might be a
 * constant (where `{(…, 3)}` would be a narrowing `{3}` is not): braced lists take it when that argument is a string
 * or uses a parameter. Members initialized before the first one written (declared earlier, or by their default
 * initializer) still run before the probe.
 */
function initializerProbe(fd: Node, fid: number, params: ParamProbe[]): Edit[] | undefined {
  const list = named(fd).find((c) => c.type === 'field_initializer_list');
  const first = named(list).find((c) => c.type === 'field_initializer');
  const argsNode = named(first).find((c) => c.type === 'argument_list' || c.type === 'initializer_list');
  if (!argsNode || argsNode.text.includes('...')) return undefined;
  const arg = named(argsNode).find((c) => c.type !== 'comment');
  if (!arg) return undefined;
  if (argsNode.type === 'initializer_list') {
    const usesParam = params.some((p) => new RegExp(`\\b${p.name}\\b`).test(arg.text));
    if (arg.type !== 'string_literal' && arg.type !== 'concatenated_string' && !usesParam) return undefined;
  }
  const probe = [`cgt_enter(${fid}u, this)`, ...params.map((p) => `::cgt::arg("${p.name}", ${p.name}, ${p.ref ? 1 : 0})`), `(void)cgt_at(${fid}u)`];
  return [
    { at: arg.startIndex, text: `(${probe.join(', ')}, ` },
    { at: arg.endIndex, text: ')' },
  ];
}

/** `return e;` in C, recording the value of the declared type first (see `returnEdits`). */
function cReturn(type: string, put: (v: string) => string, e: string): string {
  return `do { ${type} cgt_r_ = (${e}); ${put('cgt_r_')}; return cgt_r_; } while (0);`;
}

/** `int main(…)` of the program, outside any class or namespace. */
function isMain(fd: Node, decl: Node): boolean {
  return decl.childForFieldName('declarator')?.text === 'main' && fd.parent?.type === 'translation_unit';
}

/**
 * The tracer's calibration (runtime/c/cg_trace.c `cgt_calibrate`), appended to the program's source with `main`:
 * a function taking an argument and returning it, probed exactly as the instrumenter probes the program's functions,
 * and the same function without probes, both compiled by the program's own compiler with its own flags (C++ at -O0
 * makes real calls of the probes' wrappers, which a calibration compiled with the runtime would not count). They are
 * handed to the runtime before `main` runs; without them it calibrates with its own. One line after the program's
 * last, so every line of the program keeps its number.
 */
function calibration(fid: number, cStyle: boolean): string {
  const x: ParamProbe = { name: 'x', ref: false, c: cPut('arg', 'i', 'x') };
  const ret = cStyle ? cReturn('cgt_ll', (v) => cPut('ret', 'i', v), 'x') : 'CGT_RETURN_NAME(0,x);';
  const attrs = '__attribute__((noinline, used))';
  return [
    "/* CodeGraph Run & Trace: the tracer's calibration, compiled as the program is (not part of your sources) */",
    `static cgt_ll ${attrs} cgt_cal_plain_(cgt_ll x) { __asm__ __volatile__("" ::: "memory"); return x; }`,
    `static cgt_ll ${attrs} cgt_cal_probed_(cgt_ll x) {${entryProbe(fid, [x], cStyle, false)} __asm__ __volatile__("" ::: "memory"); ${ret} }`,
    // the constructor between the header's guards: no warning for it (runtime/c/cg_trace.h CGT_OWN_CTOR_BEGIN_)
    'CGT_OWN_CTOR_BEGIN_ static void __attribute__((constructor, used)) cgt_cal_mine_(void) { cgt_cal_set(cgt_cal_plain_, cgt_cal_probed_); } CGT_OWN_CTOR_END_',
  ].join(' ');
}

/** Text inserted at `at`, or put in place of `at`…`end`. */
interface Edit {
  at: number;
  end?: number;
  text: string;
}

/**
 * The function's own `return e;` statements rewritten so that the value is recorded before it is returned, keeping
 * their lines (`e` is kept as written, newlines included):
 *
 * - C++: `CGT_RETURN(ref, (e));` (cg_trace.h) binds the value, records it and returns it as it was, a reference
 *   staying one; `return x;` of a name becomes `CGT_RETURN_NAME(ref, x);`, which reads x once more and returns it as
 *   written, so a local is still moved or elided
 * - C: `do { T cgt_r_ = (e); cgt_ret_i((long long)(cgt_r_)); return cgt_r_; } while (0);` with the declared type
 *
 * Left as they are: functions that return nothing, constructors and destructors, return types the code does not
 * write (`auto`, `decltype(auto)`, a template parameter: the value might be void), `return {…};`, and in C values
 * that cannot be summarised (structs by value, unknown typedefs).
 */
function returnEdits(text: string, fd: Node, decl: Node, body: Node, cStyle: boolean): Edit[] {
  const ret = returnOf(fd, decl, cStyle);
  if (!ret) return [];
  const out: Edit[] = [];
  for (const r of ownReturnNodes(body, CPP_RETURNS)) {
    if (r.type !== 'return_statement') continue;
    const kw = r.child(0);
    const semi = r.child(r.childCount - 1);
    const value = named(r).filter((c) => c.type !== 'comment');
    if (kw?.type !== 'return' || semi?.type !== ';' || value.length !== 1 || value[0].type === 'initializer_list') continue;
    const e = text.slice(kw.endIndex, semi.startIndex);
    if (/^[ \t\f\v]*#/m.test(e)) continue; // a preprocessor line inside: left as written
    const ref = ret.ref ? 1 : 0;
    let rewritten: string;
    if (ret.c) rewritten = cReturn(ret.c.type, ret.c.put, e);
    else if (value[0].type === 'identifier') rewritten = `CGT_RETURN_NAME(${ref},${e});`;
    else rewritten = `CGT_RETURN(${ref}, (${e}));`;
    out.push({ at: r.startIndex, end: r.endIndex, text: rewritten });
  }
  return out;
}

/**
 * What a function returns, as `returnEdits` needs it: whether it is a reference, and in C the declared type with
 * the probe summarising it. Undefined when its returns are left alone.
 */
function returnOf(fd: Node, decl: Node, cStyle: boolean): { ref: boolean; c?: { type: string; put: (v: string) => string } } | undefined {
  // the declarators between the type and the function's own: `*` and `&` of the return type
  let ptr = 0;
  let ref = false;
  for (let d = fd.childForFieldName('declarator'); d && d.id !== decl.id; ) {
    if (d.type === 'pointer_declarator') ptr++;
    else if (d.type === 'reference_declarator') ref = true;
    else return undefined; // a function returning a function pointer and the like
    d = d.childForFieldName('declarator') ?? named(d).find((c) => c.type.endsWith('declarator')) ?? null;
  }
  const type = fd.childForFieldName('type');
  const name = decl.childForFieldName('declarator');
  if (!type) return name?.type === 'operator_cast' && !cStyle ? { ref: false } : undefined; // `operator int()`; constructors, destructors
  const trailing = named(decl).find((c) => c.type === 'trailing_return_type');
  const written = (trailing ?? type).text.replace(/^->\s*/, '').trim();
  if (ptr === 0 && !ref && /^(const\s+|volatile\s+)*void$/.test(written)) return undefined;
  if (/\b(auto|decltype|typename)\b|::type\b|\b(result_of|invoke_result)\b/.test(written)) return undefined;
  if (templateParams(fd).has(written.replace(/\b(const|volatile)\b|[&*\s]/g, ''))) return undefined;
  if (!cStyle) return { ref };
  if (ref) return undefined;
  const kind = cKind(type, ptr, false);
  if (!kind) return undefined;
  const quals = named(fd)
    .filter((c) => c.type === 'type_qualifier')
    .map((c) => c.text)
    .join(' ');
  return { ref: false, c: { type: `${quals ? quals + ' ' : ''}${type.text}${ptr ? ' ' + '*'.repeat(ptr) : ''}`, put: (v) => cPut('ret', kind, v) } };
}

/** Names of the template parameters in reach of a definition (`T` in `template <class T> T f(T x)`). */
function templateParams(n: Node): Set<string> {
  const out = new Set<string>();
  for (let p = n.parent; p; p = p.parent) {
    if (p.type !== 'template_declaration') continue;
    for (const prm of named(p.childForFieldName('parameters'))) {
      const id = named(prm).find((c) => c.type === 'type_identifier' || c.type === 'identifier');
      if (id) out.add(id.text);
    }
  }
  return out;
}

function insideFunction(n: Node): boolean {
  for (let p = n.parent; p; p = p.parent) if (p.type === 'function_definition' || p.type === 'lambda_expression') return true;
  return false;
}

/** Can the body use `this`? (methods, constructors, destructors that are not static or friends) */
function isMember(fd: Node, head: string, ent: Entity | undefined): boolean {
  if (/\b(static|friend)\b/.test(head)) return false;
  if (ent) return (ent.sub === 'method' || ent.sub === 'ctor' || ent.sub === 'dtor') && !ent.flags?.includes('static');
  for (let p = fd.parent; p; p = p.parent) {
    if (p.type === 'field_declaration_list') return true;
    if (p.type === 'namespace_definition' || p.type === 'translation_unit') return false;
  }
  return false;
}

function paramsOf(list: Node | null): ParamProbe[] {
  const out: ParamProbe[] = [];
  for (const p of named(list)) {
    if (p.type !== 'parameter_declaration' && p.type !== 'optional_parameter_declaration') continue;
    if (/\bvolatile\b/.test(p.text)) continue;
    const d = p.childForFieldName('declarator');
    if (!d || d.text.includes('...')) continue;
    let cur: Node | null = d;
    let ptr = 0;
    let ref = false;
    let arr = false;
    let name: string | undefined;
    for (let guard = 0; cur && guard < 12 && !name; guard++) {
      switch (cur.type) {
        case 'identifier':
          name = cur.text;
          break;
        case 'pointer_declarator':
          ptr++;
          cur = cur.childForFieldName('declarator');
          break;
        case 'reference_declarator':
          ref = true;
          cur = named(cur)[0] ?? null;
          break;
        case 'array_declarator':
          arr = true;
          cur = cur.childForFieldName('declarator');
          break;
        case 'parenthesized_declarator':
        case 'attributed_declarator':
          cur = named(cur).find((c) => c.type !== 'attribute_specifier' && c.type !== 'attribute_declaration') ?? null;
          break;
        default:
          cur = null; // function pointers, member pointers, anything unusual
      }
    }
    if (!name) continue;
    out.push({ name, ref, c: cArg(name, p.childForFieldName('type'), ptr, arr) });
  }
  return out;
}

/** Summarise a C parameter from its declared type (no templates in C). */
function cArg(name: string, type: Node | null, ptr: number, arr: boolean): string | undefined {
  const kind = cKind(type, ptr, arr);
  return kind && cPut('arg', kind, name);
}

/** How a C value of a declared type is summarised: text, pointer, number, true / false; undefined: it is not. */
type CKind = 's' | 'p' | 'd' | 'b' | 'u' | 'i';

function cKind(type: Node | null, ptr: number, arr: boolean): CKind | undefined {
  const t = type?.text.trim() ?? '';
  if (ptr === 1 && !arr && /\bchar\b/.test(t)) return 's';
  if (ptr > 0 || arr) return 'p';
  if (!type) return undefined;
  if (type.type === 'primitive_type' || type.type === 'sized_type_specifier') {
    if (/\bvoid\b/.test(t)) return undefined;
    if (/\b(float|double)\b/.test(t)) return 'd';
    if (/\b(bool|_Bool)\b/.test(t)) return 'b';
    if (/\bunsigned\b/.test(t) || UNSIGNED_TYPEDEF.test(t)) return 'u';
    return 'i';
  }
  if (type.type === 'type_identifier' && INT_TYPEDEF.test(t)) return UNSIGNED_TYPEDEF.test(t) ? 'u' : 'i';
  if (type.type === 'enum_specifier') return 'i';
  return undefined; // structs by value, unknown typedefs
}

/** The probe call for a C value `v`: an argument named `v` (`cgt_arg_i("n", …)`) or the value returned (`cgt_ret_i(…)`). */
function cPut(to: 'arg' | 'ret', kind: CKind, v: string): string {
  const head = to === 'arg' ? `cgt_arg_${kind}(${JSON.stringify(v)}, ` : `cgt_ret_${kind}(`;
  switch (kind) {
    case 's':
      return `${head}(const char *)(${v}))`;
    case 'p':
      return `${head}(const void *)(${v}))`;
    case 'd':
      return `${head}(double)(${v}))`;
    case 'b':
      return `${head}(${v}) ? 1 : 0)`;
    case 'u':
      return `${head}(cgt_ull)(${v}))`;
    case 'i':
      return `${head}(cgt_ll)(${v}))`;
  }
}

/** Headers reachable through #include from any C translation unit. */
function headersIncludedByC(g: CodeGraph): Set<string> {
  const lang = new Map(g.files.map((f) => [f.path, f.lang]));
  const out = new Map<string, string[]>();
  for (const r of g.relations) {
    if (r.kind !== 'include' || !r.from.startsWith('f:') || !r.to.startsWith('f:')) continue;
    const a = r.from.slice(2);
    (out.get(a) ?? out.set(a, []).get(a)!).push(r.to.slice(2));
  }
  const seen = new Set<string>();
  const stack = ofFamily(g.files, 'cc').filter((f) => BUILT_AS_C[f.lang] && roleOf(f.path) === 'source').map((f) => f.path);
  while (stack.length) {
    const f = stack.pop()!;
    for (const h of out.get(f) ?? []) {
      if (seen.has(h)) continue;
      seen.add(h);
      if (lang.get(h) !== undefined) stack.push(h);
    }
  }
  return seen;
}
