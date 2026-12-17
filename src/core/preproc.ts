/**
 * C / C++ conditional compilation (`#if` / `#ifdef` / `#ifndef` / `#elif` / `#else` / `#endif`), read from the text
 * alone — no macro values are known here. Two users:
 *
 *   compile check  a file that stops with `#error` unless the build defines one of its configuration macros
 *                  (`#if defined(A) … #elif defined(B) … #else #error … #endif`) is checked again with one of them
 *                  defined, when the build's own defines are unknown (`configurationGuard`)
 *   parser         tree-sitter reads every branch at once, so branches that each open the same brace
 *                  (`#ifdef X  if (a) {  #else  if (b) {  #endif`) look like a syntax error; the file is read again
 *                  with only one branch of every chain kept (`oneBranchText`)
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

const DIRECTIVE = /^\s*#\s*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)\b(.*)$/;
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
  return s.replace(/\/\*.*?\*\//g, ' ').replace(/\/\/.*$/, '').trim();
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

/** Macros a condition needs defined to hold: `defined(X)`, `defined X`, a bare `X`, joined with `&&`. */
function wantedMacros(b: PreprocBranch): string[] | undefined {
  if (b.kind === 'ifdef' || b.kind === 'elifdef') return NAME.test(b.cond) ? [b.cond] : undefined;
  if (b.kind === 'ifndef' || b.kind === 'elifndef' || b.kind === 'else') return undefined;
  // the first alternative of `a || b` is enough
  const alt = b.cond.split('||')[0];
  const out: string[] = [];
  for (const part of alt.split('&&')) {
    const p = part.trim().replace(/^\(+|\)+$/g, '').trim();
    const d = /^defined\s*\(?\s*([A-Za-z_]\w*)\s*\)?$/.exec(p);
    if (d) out.push(d[1]);
    else if (NAME.test(p) && p !== 'defined') out.push(p);
    else return undefined; // `X > 2`, `!defined(X)`, … : not a plain configuration switch
  }
  return out.length ? out : undefined;
}

/** Macros whose absence makes this branch hold: `#ifndef X`, `#if !defined(X)`. */
function missingMacro(b: PreprocBranch): string | undefined {
  if (b.kind === 'ifndef' || b.kind === 'elifndef') return NAME.test(b.cond) ? b.cond : undefined;
  if (b.kind !== 'if' && b.kind !== 'elif') return undefined;
  const m = /^!\s*defined\s*\(?\s*([A-Za-z_]\w*)\s*\)?$/.exec(b.cond.replace(/^\((.*)\)$/, '$1').trim());
  return m?.[1];
}

/**
 * When `line` (0-based) is an `#error` that only fires because no configuration macro is defined, the sets of
 * macros that each pick another branch, in source order (`[['A'], ['B']]` for the chain above). Undefined for
 * an `#error` that is not such a guard (unconditional, or under a condition on values).
 */
export function configurationGuard(text: string, line: number): string[][] | undefined {
  const lines = text.split('\n');
  if (!/^\s*#\s*error\b/.test(lines[line] ?? '')) return undefined;
  const at = branchAt(conditionalChains(text), line);
  if (!at) return undefined;
  const branch = at.chain.branches[at.branch];
  const out: string[][] = [];
  const add = (set: string[]) => {
    if (!out.some((s) => s.join() === set.join())) out.push(set);
  };
  // `#ifndef X  #error` / `#if !defined(X)  #error`
  const missing = missingMacro(branch);
  if (missing) add([missing]);
  // `#if defined(A) … #elif defined(B) … #else #error` : every earlier branch is a configuration
  if (branch.kind === 'else' || at.branch > 0) {
    for (const b of at.chain.branches.slice(0, at.branch)) {
      const want = wantedMacros(b);
      if (want) add(want);
    }
  }
  return out.length ? out : undefined;
}

/** The macros a compile command already sets or unsets (`-DX`, `-D X=1`, `-UX`). */
export function commandMacros(args: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = a === '-D' || a === '-U' ? args[++i] : /^-[DU]/.test(a) ? a.slice(2) : undefined;
    const name = v ? /^([A-Za-z_]\w*)/.exec(v)?.[1] : undefined;
    if (name) out.add(name);
  }
  return out;
}

/** A condition that is plainly false: `#if 0`. */
function plainlyFalse(b: PreprocBranch): boolean {
  return (b.kind === 'if' || b.kind === 'elif') && /^\(?\s*0\s*\)?$/.test(b.cond);
}

/**
 * The text with one branch of every conditional chain kept (the first one, or the next one after an `#if 0`), and
 * the chain's directives and the bodies of its other branches blanked: same length, same lines and columns, so
 * positions stay valid. Undefined when the file has no chain with more than one branch.
 */
export function oneBranchText(text: string): string | undefined {
  const chains = conditionalChains(text).filter((c) => c.branches.length > 1 || plainlyFalse(c.branches[0]));
  if (!chains.length) return undefined;
  const lines = text.split('\n');
  const blank = new Array<boolean>(lines.length).fill(false);
  for (const c of chains) {
    let keep = c.branches.findIndex((b) => !plainlyFalse(b));
    if (keep < 0) keep = -1; // every branch is `#if 0`: blank them all
    // the directives go too: tree-sitter reads a chain as one node, so a brace opened inside it must close inside it
    const directive = (l: number) => {
      for (; l < lines.length; l++) {
        blank[l] = true;
        if (!/\\\s*$/.test(lines[l])) break;
      }
    };
    c.branches.forEach((b, i) => {
      directive(b.line);
      if (i !== keep) for (let l = b.line + 1; l <= b.end; l++) blank[l] = true;
    });
    if (c.endif < lines.length && DIRECTIVE.exec(lines[c.endif])?.[1] === 'endif') directive(c.endif);
  }
  return lines.map((l, i) => (blank[i] ? l.replace(/[^\r]/g, ' ') : l)).join('\n');
}
