/**
 * C / C++ conditional compilation (`#if` / `#ifdef` / `#ifndef` / `#elif` / `#else` / `#endif`), read from the text
 * alone; `#if` expressions are parsed and evaluated as the preprocessor does (C11 6.10.1). Two users:
 *
 *   compile check  a file that stops with `#error` unless the build defines a configuration
 *                  (`#if defined(A) … #elif defined(B) … #else #error … #endif`, `#if NODE == 2`, `#ifndef X`) is
 *                  checked again with the fewest defines that get past it, when the build's own defines are
 *                  unknown (`configurationGuard`, used by verify/checkers/cc.ts)
 *   parser         tree-sitter reads every branch at once, so branches that each open the same brace
 *                  (`#ifdef X  if (a) {  #else  if (b) {  #endif`) look like a syntax error; the file is read again
 *                  with one branch of such a chain (`splitChains`, `branchesToRead`; used by extract/newer-syntax.ts)
 *
 * Python has no preprocessor; a configuration check there is ordinary code and runs only when the program does.
 */

export interface PreprocBranch {
  /** Directive: if, ifdef, ifndef, elif, elifdef, elifndef, else. */
  kind: string;
  /** Condition text (empty for #else). */
  cond: string;
  /** Line of the directive and the last line of its body (0-based, inclusive). */
  line: number;
  end: number;
}

export interface PreprocChain {
  branches: PreprocBranch[];
  /** Line of `#endif` (0-based), or the last line when it is missing. */
  endif: number;
  /** Enclosing chain and branch index, for nested conditionals. */
  parent?: { chain: PreprocChain; branch: number };
}

/** A conditional directive on one line split at `\n`: the line may end in the `\r` of a CRLF file. */
const DIRECTIVE = /^\s*#\s*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)\b(.*)\r?$/;
const NAME = /^[A-Za-z_]\w*$/;

/** Logical lines: `\` continuations joined onto the line they start on. Returns per physical line. */
function logicalLines(lines: string[]): { text: string; last: number }[] {
  const out: { text: string; last: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    let text = lines[i];
    let j = i;
    while (/\\\s*$/.test(lines[j]) && j + 1 < lines.length) {
      text = text.replace(/\\\s*$/, ' ') + lines[++j];
    }
    out[i] = { text, last: j };
    for (let k = i + 1; k <= j; k++) out[k] = { text: '', last: k };
    i = j;
  }
  return out;
}

/** Strip comments from a directive's condition. */
function cleanCond(s: string): string {
  return s.replace(/\/\*.*?\*\//g, ' ').replace(/\/\/.*/s, '').trim();
}

/** Every conditional chain of the file, outermost first in source order. */
export function conditionalChains(text: string): PreprocChain[] {
  const lines = text.split('\n');
  const logical = logicalLines(lines);
  const chains: PreprocChain[] = [];
  const stack: PreprocChain[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = DIRECTIVE.exec(logical[i].text);
    if (!m) continue;
    const kind = m[1];
    const cond = cleanCond(m[2]);
    const top = stack[stack.length - 1];
    const close = () => {
      const b = top.branches[top.branches.length - 1];
      b.end = i - 1;
    };
    if (kind === 'if' || kind === 'ifdef' || kind === 'ifndef') {
      const chain: PreprocChain = { branches: [{ kind, cond, line: i, end: lines.length - 1 }], endif: lines.length - 1 };
      if (top) chain.parent = { chain: top, branch: top.branches.length - 1 };
      chains.push(chain);
      stack.push(chain);
    } else if (!top) {
      continue; // stray #elif / #else / #endif
    } else if (kind === 'endif') {
      close();
      top.endif = i;
      stack.pop();
    } else {
      close();
      top.branches.push({ kind, cond, line: i, end: lines.length - 1 });
    }
    i = logical[i].last;
  }
  return chains;
}

/** The innermost branch whose body holds `line` (0-based). */
function branchAt(chains: PreprocChain[], line: number): { chain: PreprocChain; branch: number } | undefined {
  let best: { chain: PreprocChain; branch: number } | undefined;
  for (const chain of chains) {
    chain.branches.forEach((b, i) => {
      if (line > b.line && line <= b.end && (!best || b.line >= best.chain.branches[best.branch].line)) best = { chain, branch: i };
    });
  }
  return best;
}

// ---------------------------------------------------------------------------
// #if expressions: parsed, evaluated, and solved for the macros that make one true or false
// ---------------------------------------------------------------------------

type Expr =
  | { k: 'num'; v: number }
  | { k: 'name'; n: string }
  | { k: 'defined'; n: string }
  | { k: 'un'; op: string; a: Expr }
  | { k: 'bin'; op: string; a: Expr; b: Expr }
  | { k: 'cond'; c: Expr; a: Expr; b: Expr };

/** Binary operators by precedence, lowest first (C11 6.5). */
const LEVELS = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
const TOKEN = /\s*(0[xX][0-9a-fA-F]+|\d+|[A-Za-z_]\w*|\|\||&&|==|!=|<=|>=|<<|>>|[()!~+\-*/%<>&|^?:])/y;

/** Parse an `#if` condition. Undefined for what this reader does not follow: a function-like macro, `__has_include`, a character literal. */
export function parseCondition(src: string): Expr | undefined {
  const toks: string[] = [];
  TOKEN.lastIndex = 0;
  let at = 0;
  while (at < src.length) {
    if (/^\s*$/.test(src.slice(at))) break;
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(src);
    if (!m) return undefined;
    // integer suffixes: 1u, 2UL
    toks.push(m[1].replace(/^(0[xX][0-9a-fA-F]+|\d+)[uUlL]*$/, '$1'));
    at = TOKEN.lastIndex;
    if (/^[0-9]/.test(m[1])) while (/[uUlL]/.test(src[at] ?? '')) at++;
  }
  let i = 0;
  const peek = () => toks[i];
  const eat = (t: string) => (toks[i] === t ? (i++, true) : false);
  const primary = (): Expr | undefined => {
    const t = toks[i++];
    if (t === undefined) return undefined;
    if (t === '(') {
      const e = ternary();
      return e && eat(')') ? e : undefined;
    }
    if (t === '!' || t === '~' || t === '-' || t === '+') {
      const a = primary();
      return a && { k: 'un', op: t, a };
    }
    if (t === 'defined') {
      const paren = eat('(');
      const n = toks[i++];
      if (!n || !NAME.test(n) || (paren && !eat(')'))) return undefined;
      return { k: 'defined', n };
    }
    if (/^[0-9]/.test(t)) return { k: 'num', v: Number(t.startsWith('0') && t.length > 1 && !/^0[xX]/.test(t) ? parseInt(t, 8) : t) };
    if (NAME.test(t)) {
      if (peek() === '(') return undefined; // function-like macro, __has_include(…)
      if (t === 'true') return { k: 'num', v: 1 };
      if (t === 'false') return { k: 'num', v: 0 };
      return { k: 'name', n: t };
    }
    return undefined;
  };
  const binary = (level: number): Expr | undefined => {
    if (level === LEVELS.length) return primary();
    let a = binary(level + 1);
    while (a && LEVELS[level].includes(peek())) {
      const op = toks[i++];
      const b = binary(level + 1);
      if (!b) return undefined;
      a = { k: 'bin', op, a, b };
    }
    return a;
  };
  const ternary = (): Expr | undefined => {
    const c = binary(0);
    if (!c || !eat('?')) return c;
    const a = ternary();
    if (!a || !eat(':')) return undefined;
    const b = ternary();
    return b && { k: 'cond', c, a, b };
  };
  const e = ternary();
  return e && i === toks.length ? e : undefined;
}

/** Macro values: a name missing from the map is not defined (and reads 0, as the preprocessor reads it). */
export type Defines = Map<string, number>;

function evaluate(e: Expr, d: Defines): number {
  switch (e.k) {
    case 'num':
      return e.v;
    case 'name':
      return d.get(e.n) ?? 0;
    case 'defined':
      return d.has(e.n) ? 1 : 0;
    case 'un': {
      const a = evaluate(e.a, d);
      return e.op === '!' ? +!a : e.op === '~' ? ~a : e.op === '-' ? -a : a;
    }
    case 'cond':
      return evaluate(e.c, d) ? evaluate(e.a, d) : evaluate(e.b, d);
    case 'bin': {
      if (e.op === '&&') return evaluate(e.a, d) && evaluate(e.b, d) ? 1 : 0;
      if (e.op === '||') return evaluate(e.a, d) || evaluate(e.b, d) ? 1 : 0;
      const a = evaluate(e.a, d);
      const b = evaluate(e.b, d);
      switch (e.op) {
        case '==': return +(a === b);
        case '!=': return +(a !== b);
        case '<': return +(a < b);
        case '>': return +(a > b);
        case '<=': return +(a <= b);
        case '>=': return +(a >= b);
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': return b ? Math.trunc(a / b) : 0;
        case '%': return b ? a % b : 0;
        case '<<': return a << b;
        case '>>': return a >> b;
        case '&': return a & b;
        case '|': return a | b;
        case '^': return a ^ b;
      }
      return 0;
    }
  }
}

function namesIn(e: Expr, out = new Set<string>()): Set<string> {
  if (e.k === 'name' || e.k === 'defined') out.add(e.n);
  else if (e.k === 'un') namesIn(e.a, out);
  else if (e.k === 'bin') {
    namesIn(e.a, out);
    namesIn(e.b, out);
  } else if (e.k === 'cond') {
    namesIn(e.c, out);
    namesIn(e.a, out);
    namesIn(e.b, out);
  }
  return out;
}

/** Values worth trying for each name: 1, and every number it is compared with, one either side. */
function valuesFor(e: Expr, out: Map<string, Set<number>>): void {
  if (e.k === 'bin') {
    for (const [x, y] of [[e.a, e.b], [e.b, e.a]] as const) {
      if (x.k === 'name' && y.k === 'num') for (const v of [y.v, y.v + 1, y.v - 1]) out.get(x.n)?.add(v);
    }
    valuesFor(e.a, out);
    valuesFor(e.b, out);
  } else if (e.k === 'un') valuesFor(e.a, out);
  else if (e.k === 'cond') {
    valuesFor(e.c, out);
    valuesFor(e.a, out);
    valuesFor(e.b, out);
  }
}

/** The branch's condition as an expression (`#ifdef X` is `defined(X)`); `#else` has none. */
function conditionOf(b: PreprocBranch): Expr | undefined | null {
  if (b.kind === 'else') return null;
  if (b.kind === 'ifdef' || b.kind === 'elifdef') return NAME.test(b.cond) ? { k: 'defined', n: b.cond } : undefined;
  if (b.kind === 'ifndef' || b.kind === 'elifndef') return NAME.test(b.cond) ? { k: 'un', op: '!', a: { k: 'defined', n: b.cond } } : undefined;
  return parseCondition(b.cond);
}

const MAX_NAMES = 8;
const MAX_TRIES = 50_000;

/**
 * The smallest sets of macros (with values) that make `e` come out `want`, as compiler defines (`A`, `N=2`), in the
 * order the condition names them: `!defined(A) && !defined(B)` false gives `[['A'], ['B']]`. Empty when it already
 * does with nothing defined, or when no small assignment does.
 */
function solve(e: Expr, want: boolean, fixed: Given, max = 4): string[][] {
  const names = [...namesIn(e)].filter((n) => !fixed.has(n));
  if (names.length > MAX_NAMES) return [];
  const values = new Map(names.map((n) => [n, new Set([1])]));
  valuesFor(e, values);
  // defined before undefined, so solutions come in the order the names appear
  const domains = names.map((n) => [...[...values.get(n)!].filter((v) => v >= 0), undefined]);
  // what the command defines stays as it is
  const base: Defines = new Map([...fixed].filter((x): x is [string, number] => x[1] !== undefined));
  let best = Infinity;
  let found: Defines[] = [];
  let tries = 0;
  const walk = (k: number, mine: Defines) => {
    if (++tries > MAX_TRIES || mine.size > best) return;
    if (k === names.length) {
      if (!!evaluate(e, new Map([...base, ...mine])) !== want) return;
      if (mine.size < best) {
        best = mine.size;
        found = [];
      }
      // one solution per set of names: the first value that works
      const key = [...mine.keys()].join();
      if (found.length < max && !found.some((f) => [...f.keys()].join() === key)) found.push(new Map(mine));
      return;
    }
    for (const v of domains[k]) {
      if (v === undefined) walk(k + 1, mine);
      else {
        mine.set(names[k], v);
        walk(k + 1, mine);
        mine.delete(names[k]);
      }
    }
  };
  walk(0, new Map());
  return found.filter((d) => d.size).map((d) => [...d].map(([n, v]) => (v === 1 ? n : `${n}=${v}`)));
}

export interface ConfigurationGuard {
  /** Every macro the conditions around the `#error` read: when the build sets one, it has chosen. */
  names: string[];
  /**
   * Defines that each take the code past the `#error` (`['NODE_A']`, `['NODE=2']`), best first: another branch of
   * its own chain, then of the chains around it.
   */
  sets: string[][];
}

/**
 * When `line` (0-based) is an `#error` that fires only because of which macros are defined, what reads them and the
 * defines that each avoid it. Any condition the preprocessor allows, as long as it is about macros:
 * `#if defined(A) … #elif defined(B) … #else #error`, `#ifndef X  #error`, `#if !defined(A) && !defined(B)`,
 * `#if NODE == 1 … #elif NODE == 2 … #else`, `#if !defined(N) || N < 2`, nested chains. Undefined for an `#error`
 * no macro can avoid (unconditional, `#if 1`) and for conditions this reader does not follow (`__has_include`).
 * `given` is what the compile command defines (`commandDefines`): it stays as it is, and when it sets a macro of
 * the `#error`'s own chain the build has chosen, so the `#error` is meant.
 */
export function configurationGuard(text: string, line: number, given: Given = new Map()): ConfigurationGuard | undefined {
  const lines = text.split('\n');
  if (!/^\s*#\s*error\b/.test(lines[line] ?? '')) return undefined;
  const chains = conditionalChains(text);
  const sets: string[][] = [];
  const names = new Set<string>();
  const add = (found: string[][]) => {
    for (const set of found) if (!sets.some((s) => s.join() === set.join())) sets.push(set);
  };
  // innermost first: the branch holding the #error, then the branches holding that chain
  const innermost = branchAt(chains, line)?.chain;
  for (let at = branchAt(chains, line); at; at = at.chain.parent) {
    const branch = at.chain.branches[at.branch];
    const own = conditionOf(branch);
    if (own === undefined) return undefined;
    const earlier = at.chain.branches.slice(0, at.branch).map(conditionOf);
    if (earlier.some((c) => c === undefined)) return undefined;
    const read = new Set<string>();
    for (const c of [own, ...earlier]) if (c) namesIn(c, read);
    // the command sets a macro of the #error's own chain: it chose that configuration, the #error is meant
    if (at.chain === innermost && [...read].some((n) => given.has(n))) return undefined;
    for (const n of read) names.add(n);
    // an earlier branch taken instead
    for (const c of earlier) add(solve(c!, true, given));
    // or this branch's own condition false
    if (own) add(solve(own, false, given));
  }
  return sets.length ? { names: [...names], sets } : undefined;
}

/** Macros a compile command sets: a value (`-DX` is 1, `-DX=2`, 1 for a value that is not a number), or `undefined` for `-UX`. */
export type Given = Map<string, number | undefined>;

/** The macros a compile command defines or undefines (`-DX`, `-D X=1`, `-UX`, MSVC `/DX`), the last one counting. */
export function commandDefines(args: readonly string[]): Given {
  const out: Given = new Map();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const flag = /^[-/][DU]/.test(a) ? a[1] : undefined;
    if (!flag) continue;
    const v = a.length === 2 ? args[++i] : a.slice(2);
    const m = v ? /^([A-Za-z_]\w*)(?:=(.*))?$/.exec(v) : undefined;
    if (!m) continue;
    const n = m[2] === undefined ? 1 : Number(m[2]);
    out.set(m[1], flag === 'U' ? undefined : Number.isFinite(n) ? n : 1);
  }
  return out;
}

/** A condition that is plainly false: `#if 0`. */
function plainlyFalse(b: PreprocBranch): boolean {
  return (b.kind === 'if' || b.kind === 'elif') && /^\(?\s*0\s*\)?$/.test(b.cond);
}

/** Brackets a piece of code opens without closing them, and closes without having opened them. */
interface Brackets {
  open: string[];
  closed: string[];
}

const CLOSED_BY: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/**
 * The chains whose branches do not stand on their own: one opens a bracket that is closed after the chain, or closes
 * one opened before it (`#ifdef X  if (a) {  #else  if (b) {  #endif`). `code`: the lines without comments and text
 * literals (`codeLines`).
 */
export function splitChains(chains: readonly PreprocChain[], code: readonly string[]): Set<PreprocChain> {
  /** The chains directly in a branch, by the line they start on. */
  const inside = new Map<PreprocBranch, Map<number, PreprocChain>>();
  for (const c of chains) {
    const b = c.parent?.chain.branches[c.parent.branch];
    if (b) (inside.get(b) ?? inside.set(b, new Map()).get(b)!).set(c.branches[0].line, c);
  }
  const done = new Map<PreprocBranch, Brackets>();
  const read = (b: PreprocBranch): Brackets => {
    const out: Brackets = { open: [], closed: [] };
    done.set(b, out);
    const close = (s: string) => {
      if (out.open.at(-1) === s) out.open.pop();
      else out.closed.push(s);
    };
    for (let l = b.line + 1; l <= b.end; l++) {
      const chain = inside.get(b)?.get(l);
      if (chain) {
        // what goes on after a chain goes on after any of its branches
        const first = chain.branches.find((x) => !plainlyFalse(x));
        const { open, closed } = (first && (done.get(first) ?? read(first))) ?? { open: [], closed: [] };
        closed.forEach(close);
        out.open.push(...open);
        l = chain.endif;
      } else if (/^\s*#/.test(code[l] ?? '')) while (/\\\s*$/.test(code[l] ?? '')) l++; // `#define BEGIN {`
      else for (const [s] of (code[l] ?? '').matchAll(/[()[\]{}]/g)) if (s in CLOSED_BY) out.open.push(CLOSED_BY[s]); else close(s);
    }
    return out;
  };
  const split = (b: PreprocBranch) => {
    const { open, closed } = done.get(b) ?? read(b);
    return open.length > 0 || closed.length > 0;
  };
  return new Set(chains.filter((c) => c.branches.some((b) => !plainlyFalse(b) && split(b))));
}

/** Of branches that differ by no more characters of code than this, the one a build takes is read, not the longest. */
const ABOUT_AS_LONG = 200;

/**
 * The branch to read of each chain, for a parser that can only read one; never an `#if 0`. `likely`: the one with the
 * most code, and of two about as long the one a build takes where `defined` is all it knows (`#ifdef _UNICODE  int
 * wmain(…)  #else  int main(…)  #endif`). `last`: the `#else`, nothing where there is none. Chains that begin with the
 * same condition count as one, so that an `#ifdef A  if (a) {  #endif` and the `#ifdef A  }  #endif` that closes it
 * are both read or both left out.
 */
export function branchesToRead(
  chains: readonly PreprocChain[],
  code: readonly string[],
  pick: 'likely' | 'last',
  defined: Defines,
): Map<PreprocChain, PreprocBranch | undefined> {
  const length = (b: PreprocBranch | undefined) => {
    let n = 0;
    if (b) for (let l = b.line + 1; l <= b.end; l++) n += (code[l] ?? '').trim().length;
    return n;
  };
  const longest = (list: readonly PreprocBranch[]) => list.reduce<PreprocBranch | undefined>((a, b) => (a && length(a) >= length(b) ? a : b), undefined);
  const live = (c: PreprocChain) => c.branches.filter((b) => !plainlyFalse(b));
  /** Whether a build takes `b`; undefined when its condition cannot be told. */
  const taken = (b: PreprocBranch) => {
    const e = conditionOf(b);
    return e === null ? true : e && evaluate(e, defined) !== 0;
  };
  /** By the condition of their first branch: how much more code these have than the longest others, and whether there are others. */
  const first = new Map<string, { gain: number; others: boolean }>();
  const condition = ({ branches: [b] }: PreprocChain) => `${b.kind} ${b.cond}`;
  for (const c of chains) {
    const sum = first.get(condition(c)) ?? { gain: 0, others: false };
    const other = length(longest(live(c).filter((b) => b !== c.branches[0])));
    first.set(condition(c), { gain: sum.gain + length(c.branches[0]) - other, others: sum.others || other > 0 });
  }
  const likely = (c: PreprocChain) => {
    const { gain, others } = first.get(condition(c))!;
    const near = others && Math.abs(gain) <= ABOUT_AS_LONG;
    const rest = live(c).filter((b) => b !== c.branches[0]);
    const readFirst = !plainlyFalse(c.branches[0]) && ((near ? taken(c.branches[0]) : undefined) ?? gain >= 0);
    return readFirst ? c.branches[0] : ((near ? rest.find(taken) : undefined) ?? longest(rest));
  };
  return new Map(chains.map((c) => [c, pick === 'last' ? live(c).find((b) => b.kind === 'else') : likely(c)]));
}

/** The macros a file gives a value itself, with that; 1 for one that is no number. */
export function ownDefines(text: string): Defines {
  const out: Defines = new Map();
  for (const [, name, value] of text.matchAll(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(?:[ \t]+(\w+))?/gm)) out.set(name, value && /^(?:0[xX][\dA-Fa-f]+|\d+)$/.test(value) ? Number(value) : 1);
  return out;
}

/**
 * The lines (0-based) left out of the text to read one branch of `chain`, `keep`. `directives` are the chain's own: a
 * parser reads a chain as one piece of code, so a brace opened inside it would have to close inside it. `code` are
 * the other branches.
 */
export function oneBranch(chain: PreprocChain, lines: readonly string[], keep: PreprocBranch | undefined): { directives: number[]; code: number[] } {
  const directives: number[] = [];
  const code: number[] = [];
  const directive = (l: number) => {
    do directives.push(l);
    while (/\\\s*$/.test(lines[l]) && ++l < lines.length);
    return l;
  };
  for (const b of chain.branches) {
    const from = directive(b.line) + 1;
    if (b !== keep) for (let l = from; l <= b.end; l++) code.push(l);
  }
  if (DIRECTIVE.exec(lines[chain.endif] ?? '')?.[1] === 'endif') directive(chain.endif);
  return { directives, code };
}
