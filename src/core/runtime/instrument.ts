/**
 * Source instrumentation for Run & Trace (C and C++): a file's text with probes in it. The copies of a workspace's files
 * that a build reads instead of them are kept by tracedsources.ts.
 *
 * One statement goes right after the `{` of every function body — on the
 * same line, so compiler diagnostics keep their line numbers:
 *
 *   C++   ::cgt::scope cgt_s_(7u, this); ::cgt::arg("cfg", cfg, 1); (void)cgt_at(7u);
 *   C     __attribute__((cleanup(cgt_cleanup_), unused)) unsigned cgt_f_ = (cgt_enter(7u, 0), cgt_arg_i("n", (long long)(n)), cgt_at(7u));
 *
 * and the function's own `return e;` is rewritten so the value is recorded before it
 * is returned, on the same lines (see `returnEdits`):
 *
 *   C++   CGT_RETURN(0, (e));   CGT_RETURN_NAME(0, x);
 *   C     do { int cgt_r_ = (e); cgt_ret_i((long long)(cgt_r_)); return cgt_r_; } while (0);
 *
 * The runtime (runtime/c/cg_trace.{h,c}) turns those into per-thread call
 * events. Every number put into a probe is told with the function it stands for
 * (functiontable.ts), so the trace needs no symbol lookup. Files are read and written as latin1:
 * byte-exact whatever their encoding, and parsed as the analysis parses them (extract/newer-syntax.ts): what a
 * function is and where it starts is the same in both.
 *
 * Skipped on purpose: constexpr/consteval functions, coroutines, function-try
 * blocks, bodies the parser could not read cleanly, bodies that an #if chain
 * begun before them ends in (the `{` is only one of several).
 */
import type { Parser } from 'web-tree-sitter';
import { rootOf, type SyntaxNode as Node } from '../source/syntaxtree';
import type { LangOf } from '../../shared/langs';
import { named, ownReturnNodes } from '../analysis/extract/common';
import { CPP_RETURNS, fnDeclarator, type FnDeclarator } from '../analysis/extract/cpp';
import { parseNewer } from '../analysis/extract/newer-syntax';

/** A file to put probes into. */
export interface Uninstrumented {
  /** Byte by byte, one character each. */
  text: string;
  lang: LangOf<'cc'>;
  isHeader: boolean;
  /** Its probes have to be valid C: a C compiler reads it. */
  cStyle: boolean;
}

/** What that takes to know of the rest of the workspace. */
export interface Surroundings {
  /** What a name stands for that the workspace defines as a macro for the head of a function: an attribute, a keyword or nothing. */
  macro(name: string): string | undefined;
  /** Whether the function whose definition starts there is called on an object, as its declaration in a class says. */
  isMethod(line: number, col: number): boolean;
  /** Numbers for so many functions. */
  numbers(count: number): readonly number[];
}

export interface Instrumented {
  text: string;
  /** The functions that have a probe, in the order of their definitions, with the numbers in them. */
  fns: { number: number; line: number; col: number; name: string }[];
  /** Those that have none, and why. */
  skipped: { line: number; why: string }[];
}

const INT_TYPEDEF = /^(s?size_t|ptrdiff_t|u?intptr_t|off_t|pid_t|time_t|clock_t|u?int(8|16|32|64)_t|u?int_(fast|least)(8|16|32|64)_t|u?intmax_t|uint|ulong|ushort|uchar|u8|u16|u32|u64|i8|i16|i32|i64|BOOL|DWORD|WORD|BYTE|LONG|ULONG)$/;
const UNSIGNED_TYPEDEF = /^(size_t|uintptr_t|uint\w*|ulong|ushort|uchar|u8|u16|u32|u64|DWORD|WORD|BYTE|ULONG)$/;

interface ParamProbe {
  name: string;
  ref: boolean;
  /** C style: the cgt_arg_* call, or undefined when the type cannot be summarised safely. */
  c?: string;
}

/** A function definition that takes a probe. */
interface Definition {
  fd: Node;
  fn: FnDeclarator;
  body: Node;
  head: Head;
  line: number;
  col: number;
}

export function instrument(parser: Parser, file: Uninstrumented, around: Surroundings): Instrumented {
  const { text, lang, cStyle } = file;
  const parsed = parseNewer(parser, lang, text);
  if (!parsed) return { text, fns: [], skipped: [] };
  const { tree, text: read } = parsed;
  const { definitions, skipped } = definitionsIn(rootOf(tree, read), text, read, around);
  const numbers = around.numbers(definitions.length);
  const fns = definitions.map(({ fn, line, col }, i) => ({ number: numbers[i], line, col, name: fn.parts.join('::') }));
  let out = edited(text, definitions.flatMap((d, i) => probes(d, numbers[i], text, cStyle, around)));
  if (!file.isHeader && definitions.some(isMain)) out += `${out.endsWith('\n') ? '' : '\n'}${calibration(cStyle)}\n`;
  tree.delete();
  return { text: out, fns, skipped };
}

function definitionsIn(root: Node, text: string, read: string, around: Surroundings): { definitions: Definition[] } & Pick<Instrumented, 'skipped'> {
  const definitions: Definition[] = [];
  const skipped: Instrumented['skipped'] = [];
  for (const fd of root.descendantsOfType('function_definition')) {
    if (insideFunction(fd)) continue;
    const line = fd.startPosition.row + 1;
    const skip = (why: string) => void skipped.push({ line, why });
    const body = fd.childForFieldName('body');
    if (!body || body.type !== 'compound_statement') {
      if (body) skip('function-try-block');
      continue;
    }
    if (fd.hasError) {
      skip('parse error');
      continue;
    }
    const fn = fnDeclarator(fd.childForFieldName('declarator'));
    if (!fn) continue;
    const head = headOf(fd, fn, body, text, read, around);
    if (FIXED_BODY.test(head.meaning)) skip('constexpr');
    else if (/\bco_(await|yield|return)\b/.test(body.text)) skip('coroutine');
    else if (endsChain(text.slice(body.startIndex, body.endIndex))) skip('#if around its {');
    else definitions.push({ fd, fn, body, head, line, col: fd.startPosition.column });
  }
  return { definitions, skipped };
}

/** The probes of a function: where its body begins, or before a constructor's first initializer, and at its returns. */
function probes({ fd, fn, body, head, line, col }: Definition, number: number, text: string, cStyle: boolean, around: Surroundings): Edit[] {
  const params = head.varies ? [] : paramsOf(fn.node.childForFieldName('parameters'));
  const at = body.startIndex + 1;
  const early = cStyle ? undefined : initializerProbe(fd, number, params, text);
  const entry = early
    ? [...early, { at, text: ` ::cgt::scope cgt_s_(${number}u, this, ::cgt::entered());` }]
    : [{ at, text: entryProbe(`${number}u`, params, cStyle, !cStyle && isMember(fd, head.meaning, () => around.isMethod(line, col))) }];
  return head.varies ? entry : [...entry, ...returnEdits(text, fd, fn, body, cStyle, head)];
}

/** Text inserted at `at`, or put in place of `at`…`end`. */
interface Edit {
  at: number;
  end?: number;
  text: string;
}

/** None of the edits lies within another; those at one place follow each other as they are given. */
function edited(text: string, edits: Edit[]): string {
  const parts: string[] = [];
  let from = 0;
  for (const e of edits.sort((a, b) => a.at - b.at)) {
    parts.push(text.slice(from, e.at), e.text);
    from = e.end ?? e.at;
  }
  return parts.join('') + text.slice(from);
}

/** What stands before a function's body. */
interface Head {
  /** Its text, followed by what the macros in it stand for. */
  meaning: string;
  /** What the macros in it stand for, as far as the workspace defines them. */
  macros: string;
  /** It has a macro that the workspace does not define. */
  unknown: boolean;
  /** An #if in it: its type and its parameters are those of one branch. */
  varies: boolean;
}

/** `read`: the text as it was parsed, where spaces stand for the macros of a declaration (extract/macros.ts). */
function headOf(fd: Node, fn: FnDeclarator, body: Node, text: string, read: string, around: Surroundings): Head {
  let from = fd.startIndex;
  while (from > 0 && /\s/.test(read[from - 1])) from--;
  // a macro stands on the lines before it, not before the last directive on them
  const directive = text.slice(from, fd.startIndex).split('\n').findLastIndex((l) => /^\s*#/.test(l));
  for (let i = 0; i <= directive; i++) from = text.indexOf('\n', from) + 1;
  const written = text.slice(from, body.startIndex);
  const { bodies, unknown } = macrosIn(written, read.slice(from, body.startIndex), around);
  const stand = bodies.join('\n');
  // (an #if that begins behind the parameters is one among a constructor's initializers)
  const varies = hasDirective(text, from, fn.node.endIndex) || endsChain(text.slice(fn.node.endIndex, body.startIndex));
  return { meaning: `${written}\n${stand}`, macros: stand, unknown, varies };
}

/** What the macros in a head stand for, and those in that. `written`: the head; `read`: the same with spaces for the macros in it. */
function macrosIn(written: string, read: string, around: Surroundings): { bodies: string[]; unknown: boolean } {
  const bodies = new Map<string, string>();
  let unknown = false;
  const look = (text: string, leftOut: (at: number) => boolean) => {
    for (const { 0: word, index } of text.matchAll(/[A-Za-z_]\w*/g)) {
      const macro = leftOut(index);
      if (bodies.has(word) || (!macro && !/^[A-Z_][A-Z\d_]+$/.test(word))) continue;
      const body = around.macro(word);
      if (body === undefined) unknown ||= macro;
      else {
        bodies.set(word, body);
        look(body, () => false); // `#define SHAPE_API EXPORT`
      }
    }
  };
  look(written, (at) => read[at] === ' ' && written[at] !== ' ');
  return { bodies: [...bodies.values()], unknown };
}

/** Whether a preprocessor line starts in `text[from, to)`. */
function hasDirective(text: string, from: number, to: number): boolean {
  return /\n[ \t]*#/.test(text.slice(from, to));
}

/**
 * Functions that take no probe: evaluated by the compiler (`constexpr`), without a prologue of their own (`naked`), or
 * run by another processor. The macros of libraries outside the workspace tell by their names.
 */
const FIXED_BODY = /\b(?:constexpr|consteval|naked|__device__|__global__|__kernel|[A-Z\d_]*(?:CONSTEXPR|CONSTEVAL|NAKED)[A-Z\d_]*)\b/;

/** Whether an #if chain begun before `part` of a text goes on or ends in it. */
function endsChain(part: string): boolean {
  let depth = 0;
  for (const [, word] of part.matchAll(/^[ \t]*#[ \t]*(if|el|endif)/gm)) {
    if (word === 'if') depth++;
    else if (depth === 0) return true;
    else if (word === 'endif') depth--;
  }
  return false;
}

/**
 * The probe at the top of a function body: the call (its id, `this` for a member), each argument summarised, then
 * `cgt_at`: the arguments are in, where a hook stops the call (runtime/c/cg_trace.c "hooks").
 */
function entryProbe(fid: string, params: ParamProbe[], cStyle: boolean, member: boolean): string {
  if (cStyle) {
    const args = params.filter((p) => p.c).map((p) => ', ' + p.c);
    return ` __attribute__((cleanup(cgt_cleanup_), unused)) unsigned cgt_f_ = (cgt_enter(${fid}, 0)${args.join('')}, cgt_at(${fid}));`;
  }
  return (
    ` ::cgt::scope cgt_s_(${fid}${member ? ', this' : ''});` +
    params.map((p) => ` ::cgt::arg("${p.name}", ${p.name}, ${p.ref ? 1 : 0});`).join('') +
    ` (void)cgt_at(${fid});`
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
 * or uses a parameter; nor when an `#if` may leave that initializer out. Members initialized before the first one
 * written (declared earlier, or by their default initializer) still run before the probe.
 */
function initializerProbe(fd: Node, fid: number, params: ParamProbe[], text: string): Edit[] | undefined {
  const list = named(fd).find((c) => c.type === 'field_initializer_list');
  const first = named(list).find((c) => c.type === 'field_initializer');
  const argsNode = named(first).find((c) => c.type === 'argument_list' || c.type === 'initializer_list');
  if (!argsNode || argsNode.text.includes('...') || hasDirective(text, fd.startIndex, argsNode.endIndex)) return undefined;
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
function isMain({ fd, fn }: Definition): boolean {
  return fn.parts.join('::') === 'main' && fd.parent?.type === 'translation_unit';
}

/**
 * The tracer's calibration (runtime/c/cg_trace.c `cgt_calibrate`), appended to the program's source with `main`:
 * a function taking an argument and returning it, probed exactly as the instrumenter probes the program's functions,
 * and the same function without probes, both compiled by the program's own compiler with its own flags (C++ at -O0
 * makes real calls of the probes' wrappers, which a calibration compiled with the runtime would not count). They are
 * handed to the runtime before `main` runs; without them it calibrates with its own. One line after the program's
 * last, so every line of the program keeps its number.
 */
function calibration(cStyle: boolean): string {
  const x: ParamProbe = { name: 'x', ref: false, c: cPut('arg', 'i', 'x') };
  const ret = cStyle ? cReturn('cgt_ll', (v) => cPut('ret', 'i', v), 'x') : 'CGT_RETURN_NAME(0,x);';
  const attrs = '__attribute__((noinline, used))';
  return [
    "/* CodeGraph Run & Trace: the tracer's calibration, compiled as the program is (not part of your sources) */",
    `static cgt_ll ${attrs} cgt_cal_plain_(cgt_ll x) { __asm__ __volatile__("" ::: "memory"); return x; }`,
    `static cgt_ll ${attrs} cgt_cal_probed_(cgt_ll x) {${entryProbe('CGT_CAL_FN', [x], cStyle, false)} __asm__ __volatile__("" ::: "memory"); ${ret} }`,
    // the constructor between the header's guards: no warning for it (runtime/c/cg_trace.h CGT_OWN_CTOR_BEGIN_)
    'CGT_OWN_CTOR_BEGIN_ static void __attribute__((constructor, used)) cgt_cal_mine_(void) { cgt_cal_set(cgt_cal_plain_, cgt_cal_probed_); } CGT_OWN_CTOR_END_',
  ].join(' ');
}

/** `0`, `NULL`, `(0)`: what a pointer can be returned as, but not from a variable that holds it. */
function isLiteral(n: Node): boolean {
  if (n.type === 'parenthesized_expression') return named(n).length === 1 && isLiteral(named(n)[0]);
  return n.type === 'number_literal' || n.type === 'null';
}

/**
 * The function's own `return e;` statements rewritten so that the value is recorded before it is returned, keeping
 * their lines (`e` is kept as written, newlines included):
 *
 * - C++: `CGT_RETURN(ref, (e));` (cg_trace.h) binds the value, records it and returns it as it was, a reference
 *   staying one; `return x;` of a name becomes `CGT_RETURN_NAME(ref, x);`, which reads x once more and returns it as
 *   written, so a local is still moved or elided. So does `return 0;`, a null pointer only while it is written as 0
 * - C: `do { T cgt_r_ = (e); cgt_ret_i((long long)(cgt_r_)); return cgt_r_; } while (0);` with the declared type
 *
 * Left as they are: functions that return nothing, constructors and destructors, return types the code does not
 * write (`auto`, `decltype(auto)`, a template parameter: the value might be void), `return {…};`, and in C values
 * that cannot be summarised (structs by value, unknown typedefs).
 */
function returnEdits(text: string, fd: Node, fn: FnDeclarator, body: Node, cStyle: boolean, head: Head): Edit[] {
  const ret = returnOf(text, fd, fn, cStyle, head);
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
    else if (value[0].type === 'identifier' || isLiteral(value[0])) rewritten = `CGT_RETURN_NAME(${ref},${e});`;
    else rewritten = `CGT_RETURN(${ref}, (${e}));`;
    out.push({ at: r.startIndex, end: r.endIndex, text: rewritten });
  }
  return out;
}

/**
 * What a function returns, as `returnEdits` needs it: whether it is a reference, and in C the declared type with
 * the probe summarising it. Undefined when its returns are left alone.
 */
function returnOf(text: string, fd: Node, fn: FnDeclarator, cStyle: boolean, head: Head): { ref: boolean; c?: { type: string; put: (v: string) => string } } | undefined {
  // the declarators between the type and the function's own: `*` and `&` of the return type
  let ptr = 0;
  let ref = false;
  for (let d = fn.converts ? null : fd.childForFieldName('declarator'); d && d.id !== fn.node.id; ) {
    if (d.type === 'pointer_declarator') ptr++;
    else if (d.type === 'reference_declarator') ref = true;
    else return undefined; // a function returning a function pointer and the like
    d = d.childForFieldName('declarator') ?? named(d).find((c) => c.type.endsWith('declarator')) ?? null;
  }
  const type = fd.childForFieldName('type');
  if (!type && !fn.converts) return undefined; // constructors, destructors
  const trailing = named(fn.node).find((c) => c.type === 'trailing_return_type');
  const written = fn.converts ?? (trailing ?? type!).text.replace(/^->\s*/, '').trim();
  if (ptr === 0 && !ref && /^(const\s+|volatile\s+)*void$/.test(written)) return undefined;
  if (/\b(auto|decltype|typename)\b|::type\b|\b(result_of|invoke_result)\b/.test(written)) return undefined;
  if (templateParams(fd).has(written.replace(/\b(const|volatile)\b|[&*\s]/g, ''))) return undefined;
  if (!cStyle) return { ref: ref || written.endsWith('&') };
  // C: the value is kept in a variable of the declared type, so that type has to be known, a macro's `const` too
  if (!type || ref || text.slice(type.startIndex, type.endIndex) !== type.text) return undefined;
  if (ptr > 0 && (head.unknown || /\b(?:const|volatile)\b/.test(head.macros))) return undefined;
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

/**
 * Can the body use `this`? Methods, constructors and destructors that are not static or friends. `static` is written
 * where a method is declared: of one defined outside its class, that has to be known (`declared`).
 */
function isMember(fd: Node, head: string, declared: () => boolean): boolean {
  if (/\b(static|friend)\b/.test(head) || fd.parent?.type === 'friend_declaration') return false;
  for (let p = fd.parent; p; p = p.parent) {
    if (p.type === 'field_declaration_list') return true;
    if (p.type === 'namespace_definition') break;
  }
  return declared();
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
