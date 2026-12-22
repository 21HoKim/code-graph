/**
 * Hooks: stop a running program at a function, or at one caller → callee call (a wire), when a condition on the
 * call's arguments holds, and look at it there.
 *
 * The viewer and the running programs share a folder (CODE_GRAPH_CONTROL). The viewer writes `control` in it
 * (`controlText`: the hooks, which stopped threads may go on); every traced process reads it every 50 ms and writes
 * what its threads do to `ev-<process>.jsonl` beside it (core/runtime/pauses.ts reads those). The runtimes that read
 * it: runtime/c/cg_hook.c (C, C++) and runtime/python/cg_tracer.py (`Control`), with the same rules.
 *
 * A condition is written as an expression over the function's arguments, in the spelling of either language:
 *
 *   n > 100            name has "admin"      "admin" in name      len(buf) >= 1024 && !done
 *   x == None          s != NULL             a < 0 or b < 0        not (mode == 2)
 *
 * and sent to the runtimes in postfix (`parseCondition`). It is decided on the arguments as the trace records them
 * (`evalCondition` is the reference): numbers and booleans by value, strings by their bytes (C and C++: the first
 * 255), `len` of a string or a container, `has` / `in` a substring; nil (None, NULL, nullptr) equals only nil.
 *
 * Pure: used by the extension host, the CLI and the webview.
 */
import type { CodeGraph, Entity } from '../analysis/model';
import { numbersFunctions, type ArgVal, type TraceFn } from './trace';
import { sameFamily } from '../../shared/langs';
import { lookup, table } from '../../shared/table';

export interface Hook {
  /** Letters, digits, `-` and `_` (it travels in the control file). */
  id: string;
  /** The function the hook stops at (entity id). */
  fn: string;
  /** A hook on a call (a wire): only calls from this function (entity id). */
  from?: string;
  /** A condition on the arguments, as written (see the module comment). */
  when?: string;
  /** Kept, but does not stop. */
  off?: boolean;
}

// ---------------------------------------------------------------------------
// conditions
// ---------------------------------------------------------------------------

export type ConditionError = 'empty' | 'unexpected' | 'unclosed' | 'string' | 'number';

export type ParsedCondition = { rpn: string[]; names: string[] } | { error: ConditionError; at: number };

type Tok = { k: 'num' | 'str' | 'id' | 'op' | '(' | ')' | 'end'; v: string; at: number };

// tables of the condition's own words: what the user writes may be any name (`constructor` is a variable too)
const WORD_OPS = table({ and: '&&', or: '||', not: '!', has: 'has', contains: 'has', in: 'in' });
const LITERALS = table({
  true: 'b:1', True: 'b:1', false: 'b:0', False: 'b:0',
  null: 'nil', NULL: 'nil', nullptr: 'nil', nil: 'nil', None: 'nil',
});
const LEN_NAMES = new Set(['len', 'size', 'strlen', 'length']);
const COMPARE = new Set(['==', '!=', '<', '<=', '>', '>=', 'has', 'in']);

function lex(src: string): Tok[] | { error: ConditionError; at: number } {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const at = i;
    if (c === '"' || c === "'") {
      let v = '';
      i++;
      for (;;) {
        if (i >= src.length) return { error: 'string', at };
        const d = src[i++];
        if (d === c) break;
        if (d === '\\' && i < src.length) {
          const e = src[i++];
          v += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e === '0' ? '\0' : e;
        } else v += d;
      }
      out.push({ k: 'str', v, at });
      continue;
    }
    const num = /^(0[xX][0-9a-fA-F]+|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)/.exec(src.slice(i));
    if (num && /[\d.]/.test(c)) {
      const n = Number(num[0]);
      if (!Number.isFinite(n)) return { error: 'number', at };
      i += num[0].length;
      if (/^[A-Za-z_]/.test(src.slice(i))) {
        // 10u, 1.5f, 3LL: the C suffixes say nothing about the value
        const suffix = /^[uUlLfF]+(?![A-Za-z0-9_])/.exec(src.slice(i));
        if (!suffix) return { error: 'number', at };
        i += suffix[0].length;
      }
      out.push({ k: 'num', v: String(n), at });
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      i += id[0].length;
      const op = lookup(WORD_OPS, id[0]);
      out.push(op ? { k: 'op', v: op, at } : { k: 'id', v: id[0], at });
      continue;
    }
    const op = /^(==|!=|<=|>=|&&|\|\||[<>!-])/.exec(src.slice(i));
    if (op) {
      i += op[0].length;
      out.push({ k: 'op', v: op[0], at });
      continue;
    }
    if (c === '(' || c === ')') {
      i++;
      out.push({ k: c, v: c, at });
      continue;
    }
    return { error: 'unexpected', at };
  }
  out.push({ k: 'end', v: '', at: src.length });
  return out;
}

/**
 * A condition as the runtimes take it: postfix tokens (`a:name` an argument, `n:1.5` a number, `s:…` a string,
 * percent-encoded, `b:1` / `b:0`, `nil`, then `len ! && || == != < <= > >= has`), and the argument names it reads.
 */
export function parseCondition(src: string): ParsedCondition {
  if (!src.trim()) return { error: 'empty', at: 0 };
  const toks = lex(src);
  if (!Array.isArray(toks)) return toks;
  let p = 0;
  const rpn: string[] = [];
  const names = new Set<string>();
  class Fail extends Error {
    constructor(
      readonly error: ConditionError,
      readonly at: number,
    ) {
      super(error);
    }
  }
  const peek = () => toks[p];
  const take = () => toks[p++];
  const expect = (k: Tok['k']) => {
    const t = take();
    if (t.k !== k) throw new Fail(k === ')' && t.k === 'end' ? 'unclosed' : 'unexpected', t.at);
  };
  const or = (): void => {
    and();
    while (peek().k === 'op' && peek().v === '||') {
      take();
      and();
      rpn.push('||');
    }
  };
  const and = (): void => {
    not();
    while (peek().k === 'op' && peek().v === '&&') {
      take();
      not();
      rpn.push('&&');
    }
  };
  const not = (): void => {
    if (peek().k === 'op' && peek().v === '!') {
      take();
      not();
      rpn.push('!');
      return;
    }
    compare();
  };
  const compare = (): void => {
    primary();
    const t = peek();
    if (t.k === 'op' && COMPARE.has(t.v)) {
      take();
      primary();
      // `x in s` is `s has x`
      if (t.v === 'in') rpn.push('swap', 'has');
      else rpn.push(t.v);
    }
  };
  const primary = (): void => {
    const t = take();
    if (t.k === 'num') rpn.push('n:' + t.v);
    else if (t.k === 'str') rpn.push('s:' + pct(t.v));
    else if (t.k === 'op' && t.v === '-' && peek().k === 'num') rpn.push('n:' + String(-Number(take().v)));
    else if (t.k === '(') {
      or();
      expect(')');
    } else if (t.k === 'id' && LEN_NAMES.has(t.v) && peek().k === '(') {
      take();
      or();
      expect(')');
      rpn.push('len');
    } else if (t.k === 'id') {
      const literal = lookup(LITERALS, t.v);
      if (literal) rpn.push(literal);
      else {
        rpn.push('a:' + t.v);
        names.add(t.v);
      }
    } else throw new Fail(t.k === 'end' ? 'unclosed' : 'unexpected', t.at);
  };
  try {
    or();
    if (peek().k !== 'end') throw new Fail('unexpected', peek().at);
  } catch (e) {
    if (e instanceof Fail) return { error: e.error, at: e.at };
    throw e;
  }
  return { rpn: resolveSwaps(rpn), names: [...names] };
}

/** `swap has` (from `x in s`): the two operands' token runs exchanged, so the runtimes need no swap. */
function resolveSwaps(rpn: string[]): string[] {
  // operands as token runs: rebuild the expression tree, then write it out again
  type Node = { tok: string; kids: Node[] };
  const arity = (t: string) => (t === '!' || t === 'len' ? 1 : t === 'swap' ? 0 : isOp(t) ? 2 : 0);
  const st: Node[] = [];
  for (const t of rpn) {
    if (t === 'swap') {
      const b = st.pop()!;
      const a = st.pop()!;
      st.push(b, a);
      continue;
    }
    const n = arity(t);
    const kids = st.splice(st.length - n, n);
    st.push({ tok: t, kids });
  }
  const out: string[] = [];
  const emit = (n: Node) => {
    n.kids.forEach(emit);
    out.push(n.tok);
  };
  st.forEach(emit);
  return out;
}

function isOp(t: string): boolean {
  return t === '&&' || t === '||' || t === 'has' || COMPARE.has(t);
}

/** Bytes outside letters, digits and `._~/-` as %XX (UTF-8): one word in the control file whatever it holds. */
export function pct(s: string): string {
  return Array.from(new TextEncoder().encode(s))
    .map((b) => (/[A-Za-z0-9._~/-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '%' + b.toString(16).toUpperCase().padStart(2, '0')))
    .join('');
}

export function unpct(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(...new TextEncoder().encode(s[i]));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

type V = { t: 'n' | 'x' | 'b' | 's' | 'c' | 'p' | 'o'; x: number; s: string };

const truthy = (v: V): boolean => (v.t === 'n' ? false : v.t === 'x' || v.t === 'b' ? v.x !== 0 : v.t === 's' ? v.s !== '' : v.t === 'c' ? v.x > 0 : true);

/** A recorded argument as a condition sees it (the runtimes keep the same, runtime/c/cg_hook.c `cgt_val_of`). */
function valOf(a: ArgVal | undefined): V {
  if (!a) return { t: 'n', x: 0, s: '' };
  const [, kind, text, , size] = a;
  switch (kind) {
    case 'i':
    case 'd':
      return { t: 'x', x: Number(text), s: '' };
    case 'b':
      return { t: 'b', x: text === 'true' || text === 'True' ? 1 : 0, s: '' };
    case 's':
      return { t: 's', x: 0, s: unquote(text) };
    case 'c':
      return { t: 'c', x: size ?? 0, s: '' };
    case 'n':
      return { t: 'n', x: 0, s: '' };
    case 'o':
    default: // a kind a newer runtime writes reads as an object
      return text.startsWith('0x') ? { t: 'p', x: parseInt(text, 16), s: '' } : { t: 'o', x: 0, s: '' };
  }
}

/** A string argument as recorded (`"te\"xt"` from C, `'text'` from Python) → its text. */
function unquote(text: string): string {
  const t = text.replace(/…$/, '');
  if (t.startsWith('"')) {
    try {
      return JSON.parse(t.endsWith('"') && t.length > 1 ? t : t + '"') as string;
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") || t.startsWith("b'")) return t.replace(/^b?'/, '').replace(/'$/, '');
  return t;
}

function compare(a: V, b: V, op: string): boolean {
  const num = (a.t === 'x' || a.t === 'b') && (b.t === 'x' || b.t === 'b');
  if (num || (a.t === 'p' && b.t === 'p')) {
    return op === '==' ? a.x === b.x : op === '!=' ? a.x !== b.x : op === '<' ? a.x < b.x : op === '<=' ? a.x <= b.x : op === '>' ? a.x > b.x : a.x >= b.x;
  }
  if (a.t === 's' && b.t === 's') {
    const c = a.s < b.s ? -1 : a.s > b.s ? 1 : 0;
    return op === '==' ? c === 0 : op === '!=' ? c !== 0 : op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
  }
  if (a.t === 'n' || b.t === 'n') return op === '==' ? a.t === b.t : op === '!=' ? a.t !== b.t : false;
  return op === '!=';
}

/**
 * Whether a condition (postfix, from `parseCondition`) holds for a call's recorded arguments: the reference the
 * runtimes follow. An argument the call does not have is nil; a malformed condition never holds.
 */
export function evalCondition(rpn: readonly string[], args: readonly ArgVal[]): boolean {
  if (!rpn.length) return true;
  const st: V[] = [];
  for (const k of rpn) {
    if (/^[anbs]:/.test(k)) {
      const v = k.slice(2);
      if (k[0] === 'a') st.push(valOf([...args].reverse().find((a) => a[0] === v)));
      else if (k[0] === 'n') st.push({ t: 'x', x: Number(v), s: '' });
      else if (k[0] === 'b') st.push({ t: 'b', x: v === '1' ? 1 : 0, s: '' });
      else st.push({ t: 's', x: 0, s: unpct(v) });
      continue;
    }
    if (k === 'nil') {
      st.push({ t: 'n', x: 0, s: '' });
      continue;
    }
    if (k === 'len' || k === '!') {
      const v = st.pop();
      if (!v) return false;
      if (k === '!') st.push({ t: 'b', x: truthy(v) ? 0 : 1, s: '' });
      else st.push(v.t === 's' ? { t: 'x', x: new TextEncoder().encode(v.s).length, s: '' } : v.t === 'c' ? { t: 'x', x: v.x, s: '' } : { t: 'n', x: 0, s: '' });
      continue;
    }
    const b = st.pop();
    const a = st.pop();
    if (!a || !b) return false;
    let r: boolean;
    if (k === '&&') r = truthy(a) && truthy(b);
    else if (k === '||') r = truthy(a) || truthy(b);
    else if (k === 'has') r = a.t === 's' && b.t === 's' && a.s.includes(b.s);
    else if (COMPARE.has(k)) r = compare(a, b, k);
    else return false;
    st.push({ t: 'b', x: r ? 1 : 0, s: '' });
  }
  return st.length === 1 && truthy(st[0]);
}

// ---------------------------------------------------------------------------
// the control file
// ---------------------------------------------------------------------------

/** Where a function is, as a runtime that names its functions tells: file (as the workspace names it), def line, name, `Class.name`. */
export interface FnPlace {
  file: string;
  line: number;
  name: string;
  qual: string;
}

/** A hook as a runtime finds its function (`FamilyTraits.functions`): by the instrumenter's number, or by where it is. */
export type ControlHook = { id: string; rpn: string[] } & (
  | { by: 'number'; callee: number; caller: number }
  | { by: 'place'; callee: FnPlace; caller?: FnPlace }
);

export interface ControlState {
  seq: number;
  /** Every process stops at its next probe (one of them is stopped). */
  hold: boolean;
  /** Resumes so far: a new one ends every "one step" still going. */
  runs: number;
  /** Pauses that may go on: process token, pause number, one step. */
  go: { tok: string; id: number; step: boolean }[];
  hooks: ControlHook[];
}

const placeWords = (k: FnPlace | undefined): string => (k ? `${pct(k.file)} ${k.line} ${pct(k.name)} ${pct(k.qual) || '-'}` : '- 0 - -');

/** The control file's text (runtime/c/cg_hook.c documents the format; a hook's `c`: by number, `py`: by place). */
export function controlText(s: ControlState): string {
  const lines = [`cgc 1 ${s.seq}`, `hold ${s.hold ? 1 : 0}`, `run ${s.runs}`];
  for (const g of s.go) lines.push(`go ${g.tok} ${g.id} ${g.step ? 1 : 0}`);
  for (const h of s.hooks) {
    const cond = h.rpn.length ? ' ' + h.rpn.join(' ') : '';
    if (h.by === 'number') lines.push(`hook ${h.id} c ${h.callee} ${h.caller}${cond}`);
    else lines.push(`hook ${h.id} py ${placeWords(h.callee)} ${placeWords(h.caller)}${cond}`);
  }
  return lines.join('\n') + '\nend\n';
}

/** `Class.method` / `module.function` as the Python runtime's `co_qualname` ends (trace.ts EntityLocator's key). */
export function qualTail(e: Entity): string {
  return e.qname.split(/::|\./).slice(-2).join('.');
}

/**
 * The hooks as the runtimes of one run find them: by the instrumenter's numbers (`fns`), or by where the function is.
 * `unplaced`: hooks no runtime of this run can stop at (the function is not part of the build, or its condition does
 * not parse).
 */
export function placeHooks(hooks: readonly Hook[], g: CodeGraph, fns: readonly TraceFn[] | undefined): { hooks: ControlHook[]; unplaced: string[] } {
  const byId = new Map(g.entities.map((e) => [e.id, e]));
  const fids = new Map<string, number[]>();
  fns?.forEach((f, i) => f.id && (fids.get(f.id) ?? fids.set(f.id, []).get(f.id)!).push(i));
  const out: ControlHook[] = [];
  const unplaced: string[] = [];
  const placeOf = (e: Entity | undefined): FnPlace | undefined => {
    const loc = e?.def ?? e?.decl;
    return e && loc ? { file: loc.file, line: loc.line, name: e.name, qual: qualTail(e) } : undefined;
  };
  for (const h of hooks) {
    if (h.off) continue;
    const e = byId.get(h.fn);
    const cond = h.when?.trim() ? parseCondition(h.when) : { rpn: [] as string[], names: [] };
    if (!e || e.kind !== 'function' || 'error' in cond || !/^[A-Za-z0-9_-]+$/.test(h.id)) {
      unplaced.push(h.id);
      continue;
    }
    const from = h.from ? byId.get(h.from) : undefined;
    if (h.from && !from) {
      unplaced.push(h.id);
      continue;
    }
    if (!numbersFunctions(e.lang)) {
      const callee = placeOf(e);
      const caller = placeOf(from);
      // (a caller of another family runs in another program)
      if (!callee || (from && (!caller || !sameFamily(from.lang, e.lang)))) {
        unplaced.push(h.id);
        continue;
      }
      out.push({ id: h.id, by: 'place', callee, caller, rpn: cond.rpn });
      continue;
    }
    const callees = fids.get(e.id) ?? [];
    const callers = from ? (fids.get(from.id) ?? []) : [-1];
    if (!callees.length || !callers.length) {
      unplaced.push(h.id);
      continue;
    }
    for (const callee of callees) for (const caller of callers) out.push({ id: h.id, by: 'number', callee, caller, rpn: cond.rpn });
  }
  return { hooks: out, unplaced };
}

/** A hook id not yet taken: h1, h2 … */
export function newHookId(hooks: readonly Hook[]): string {
  const used = new Set(hooks.map((h) => h.id));
  for (let i = 1; ; i++) if (!used.has('h' + i)) return 'h' + i;
}
