/**
 * Syntax newer than the tree-sitter grammars, read as the language reads it.
 *
 * A grammar with no rule for some valid code turns it into ERROR nodes: a syntax error shown where there is none (in
 * Python, everything that depends on the file then shows as affected), and at times a whole function lost to the
 * error recovery. Each entry of NEWER_SYNTAX finds its syntax where the parse failed and rewrites it in place into
 * code of the same structure that the grammar reads, of exactly the same length (spaces for what is left out), so
 * every line and column stays where it was. The file is parsed again, and the new tree is kept when it has fewer
 * errors. What is left out is what the analysis does not use: a type parameter's default, a module declaration,
 * `export`, the `this` of an explicit object parameter, the condition of `if consteval`; a C23 type the grammar does
 * not know is read as `int`, so a parameter of one reads `int a`. Hashes, changes and the code shown are read from
 * the file as written.
 *
 * Code that a grammar reads is never touched, so an entry stops applying by itself once its grammar learns the
 * syntax: remove it with that grammar's upgrade (`upstream` says where the grammar's own support stands).
 *
 * To add one: an entry with the languages it applies to and `edits`, which looks only where the parse failed and
 * returns same-length edits; and a case in test/newer-syntax.test.ts with the syntax, what is read from it, and a
 * real error beside it still reported.
 */
import type { Node, Parser, Tree } from 'web-tree-sitter';
import type { Lang } from '../model';

/** `text[start, end)` becomes `to`: just as long, line breaks where they were. */
export interface Edit {
  start: number;
  end: number;
  to: string;
}

/** A file whose parse failed, as an entry sees it. */
export interface Failed {
  text: string;
  /** How many places failed: ERROR and MISSING nodes, outermost only. */
  count: number;
  /** The ERROR nodes, outermost only. */
  errors: Node[];
  /** Lines (0-based) where the parse failed (ERROR or MISSING), each with the line before it, where a construct may start. */
  rows: number[];
  /** Offset of each line's first character. */
  lineStarts: number[];
  /** Whether `snippet` parses without an error in the file's language. */
  parses(snippet: string): boolean;
}

export interface NewerSyntax {
  /** The syntax, with the language version that brought it. */
  name: string;
  langs: readonly Lang[];
  /** Where the grammar's own support stands. */
  upstream: string;
  edits(f: Failed): Edit[];
}

/** Python 3.13 (PEP 696): `class C[T = int]`, `def f[T: B = B]()`, `type A[*Ts = *tuple[int]] = …`. */
const typeParameterDefaults: NewerSyntax = {
  name: 'type parameter defaults (Python 3.13, PEP 696)',
  langs: ['python'],
  upstream: 'tree-sitter-python 0.25.0 and its main branch: not read (issue #346, pull request #366)',
  edits(f) {
    const out: Edit[] = [];
    const seen = new Set<number>();
    for (const e of f.errors) {
      const list = declaredTypeParameters(e);
      if (!list || seen.has(list.id)) continue;
      seen.add(list.id);
      out.push(...defaultsIn(f, list.startIndex, list.endIndex - 1));
    }
    return out;
  },
};

/** The type parameter list of a class, function or type alias around `n`, if `n` is in one. */
function declaredTypeParameters(n: Node): Node | undefined {
  for (let p: Node | null = n; p; p = p.parent) {
    if (p.type !== 'type_parameter') continue;
    const up = p.parent;
    if (up && (up.type === 'class_definition' || up.type === 'function_definition') && up.childForFieldName('type_parameters')?.id === p.id) return p;
    // type A[T = int] = …: the left side is read as a generic type
    const alias = up?.type === 'generic_type' ? up.parent?.parent : undefined;
    if (alias?.type === 'type_alias_statement' && alias.childForFieldName('left')?.startIndex === up!.startIndex) return p;
  }
  return undefined;
}

/** Blank each `= default` of the type parameter list between `open` (`[`) and `close` (`]`), when the default is an expression. */
function defaultsIn(f: Failed, open: number, close: number): Edit[] {
  const t = f.text;
  if (t[open] !== '[' || t[close] !== ']') return [];
  const out: Edit[] = [];
  let depth = 0;
  let eq = -1;
  const end = (at: number) => {
    if (eq < 0) return;
    const value = t.slice(eq + 1, at);
    if (value.trim() && f.parses(`_(${value})\n`)) out.push({ start: eq, end: at, to: blank(t.slice(eq, at)) });
    eq = -1;
  };
  for (let i = open + 1; i < close; i++) {
    const c = t[i];
    if (c === '#') i = t.indexOf('\n', i) < 0 ? close : t.indexOf('\n', i) - 1;
    else if (c === '"' || c === "'") i = skipPyString(t, i) - 1;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === ',') end(i);
    else if (depth === 0 && c === '=' && !'=!<>:'.includes(t[i - 1]) && t[i + 1] !== '=') eq = i;
  }
  end(close);
  return out;
}

/** The index after the Python string literal opening at `i` (a quote; prefixes come before it). */
function skipPyString(t: string, i: number): number {
  const q = t[i];
  const close = t.startsWith(q + q + q, i) ? q + q + q : q;
  for (let j = i + close.length; j < t.length; j++) {
    if (t[j] === '\\') j++;
    else if (t.startsWith(close, j)) return j + close.length;
    else if (close.length === 1 && t[j] === '\n') return j;
  }
  return t.length;
}

/** C++20 modules: `export module m;`, `module m:part;`, `import x;`, `export import x;`, `export` before declarations. */
const modules: NewerSyntax = {
  name: 'modules (C++20)',
  langs: ['cpp'],
  upstream: 'tree-sitter-cpp 0.23.4: not read; read on its main branch, not released yet',
  edits(f) {
    const out: Edit[] = [];
    for (const row of f.rows) {
      const at = f.lineStarts[row];
      const line = lineOf(f, row);
      // a module or import declaration: nothing the analysis uses yet
      const decl = /^(\s*)((?:export\s+)?(?:module|import)\b[^;{}]*;)/.exec(line);
      if (decl) {
        out.push({ start: at + decl[1].length, end: at + decl[0].length, to: blank(decl[2]) });
        continue;
      }
      const exp = /^(\s*)export\b/.exec(line);
      if (!exp) continue;
      const start = at + exp[1].length;
      out.push({ start, end: start + 6, to: '      ' });
      // export { … }: the braces go too, what they hold is declared as if they were not there
      const brace = /^\s*\{/.exec(f.text.slice(start + 6, start + 6 + 200));
      if (!brace) continue;
      const open = start + 6 + brace[0].length - 1;
      const close = matchingBrace(f.text, open);
      if (close < 0) continue;
      out.push({ start: open, end: open + 1, to: ' ' }, { start: close, end: close + 1, to: ' ' });
    }
    return out;
  },
};

/** C++23: `void f(this S& self)`, the object a member function is called on as its first parameter. */
const explicitObjectParameter: NewerSyntax = {
  name: 'explicit object parameters (C++23)',
  langs: ['cpp'],
  upstream: 'tree-sitter-cpp 0.23.4: not read; read on its main branch, not released yet',
  edits: (f) => onRows(f, /\(\s*(this)\s+(?=[A-Za-z_:])/g, () => '    '),
};

/** C++23: `if consteval { … }`, `if !consteval { … }`: both branches are code that can run, read as `if (true)`. */
const ifConsteval: NewerSyntax = {
  name: 'if consteval (C++23)',
  langs: ['cpp'],
  upstream: 'tree-sitter-cpp 0.23.4: not read; read on its main branch, not released yet',
  edits: (f) => onRows(f, /\bif\s+((?:!\s*|not\s+)?consteval)\b/g, (s) => '(true)'.padEnd(s.length)),
};

/** C23: `_BitInt(N)`, read as `int`. */
const bitPreciseIntegers: NewerSyntax = {
  name: 'bit-precise integers (C23)',
  langs: ['c'],
  upstream: 'tree-sitter-c 0.24.1 and its main branch: not read',
  edits: (f) => onRows(f, /\b(_BitInt\s*\([^()\n]*\))/g, (s) => 'int'.padEnd(s.length)),
};

/** C23: `auto x = f();`, a type inferred from the value, read as `int`. */
const autoType: NewerSyntax = {
  name: 'auto type inference (C23)',
  langs: ['c'],
  upstream: 'tree-sitter-c 0.24.1 and its main branch: not read',
  edits: (f) => onRows(f, /\b(auto)(?=\s+[A-Za-z_]\w*\s*=[^=])/g, () => 'int '),
};

/** C23 and C++26: `#embed "file"`, a file's bytes as an initializer: left out (an empty initializer). */
const embed: NewerSyntax = {
  name: '#embed (C23, C++26)',
  langs: ['c', 'cpp'],
  upstream: 'tree-sitter-c 0.24.1, tree-sitter-cpp 0.23.4 and their main branches: not read',
  edits(f) {
    const out: Edit[] = [];
    for (const row of f.rows) {
      if (!/^\s*#\s*embed\b/.test(lineOf(f, row))) continue;
      // the directive with its continuation lines
      let last = row;
      while (last + 1 < f.lineStarts.length && /\\\s*$/.test(lineOf(f, last))) last++;
      const start = f.lineStarts[row];
      const end = last + 1 < f.lineStarts.length ? f.lineStarts[last + 1] - 1 : f.text.length;
      out.push({ start, end, to: blank(f.text.slice(start, end)) });
    }
    return out;
  },
};

/** Every entry, in the order they are tried. */
export const NEWER_SYNTAX: readonly NewerSyntax[] = [typeParameterDefaults, modules, explicitObjectParameter, ifConsteval, bitPreciseIntegers, autoType, embed];

/**
 * Parse `text`, reading syntax newer than the grammar as the language reads it (see the top of this file): where the
 * parse fails, each entry for `lang` rewrites its syntax, and the rewrite is kept when the file has fewer errors.
 */
export function parseNewer(parser: Parser, lang: Lang, text: string): Tree | null {
  let tree = parser.parse(text);
  if (!tree || !tree.rootNode.hasError) return tree;
  let src = text;
  let seen: Failed | undefined;
  for (const syntax of NEWER_SYNTAX) {
    if (!syntax.langs.includes(lang)) continue;
    const f = (seen ??= failed(parser, src, failedNodes(tree.rootNode)));
    if (!f.count) break;
    const edits = syntax.edits(f);
    if (!edits.length) continue;
    const next = apply(src, edits);
    const again = next === src ? null : parser.parse(next);
    if (!again) continue;
    const left = failedNodes(again.rootNode);
    if (left.length < f.count) {
      tree.delete();
      tree = again;
      src = next;
      seen = failed(parser, src, left);
    } else again.delete();
  }
  return tree;
}

function failed(parser: Parser, text: string, nodes: Node[]): Failed {
  const rows = new Set<number>();
  for (const n of nodes) for (let r = Math.max(0, n.startPosition.row - 1); r <= n.endPosition.row; r++) rows.add(r);
  const lineStarts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  return {
    count: nodes.length,
    text,
    errors: nodes.filter((n) => n.isError),
    rows: [...rows].sort((a, b) => a - b),
    lineStarts,
    parses(snippet) {
      const t = parser.parse(snippet);
      const ok = !!t && !t.rootNode.hasError;
      t?.delete();
      return ok;
    },
  };
}

/** ERROR and MISSING nodes, outermost only. */
function failedNodes(root: Node): Node[] {
  const out: Node[] = [];
  const visit = (n: Node) => {
    if (n.isMissing || n.isError) out.push(n);
    else if (n.hasError) for (const c of n.children) if (c) visit(c);
  };
  visit(root);
  return out;
}

/** Each match of `re` (with a group) on the lines where the parse failed: its group becomes `to(group)`. */
function onRows(f: Failed, re: RegExp, to: (s: string) => string): Edit[] {
  const out: Edit[] = [];
  for (const row of f.rows) {
    const at = f.lineStarts[row];
    for (const m of lineOf(f, row).matchAll(re)) {
      const start = at + m.index! + m[0].indexOf(m[1]);
      out.push({ start, end: start + m[1].length, to: to(m[1]) });
    }
  }
  return out;
}

function lineOf(f: Failed, row: number): string {
  const end = f.text.indexOf('\n', f.lineStarts[row]);
  return f.text.slice(f.lineStarts[row], end < 0 ? undefined : end);
}

/** Spaces for every character but line breaks. */
function blank(s: string): string {
  return s.replace(/[^\n\r]/g, ' ');
}

/** The `}` closing the `{` at `open` (C, C++: strings, characters and comments skipped), or -1. */
function matchingBrace(t: string, open: number): number {
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    const c = t[i];
    if (c === '/' && t[i + 1] === '/') i = t.indexOf('\n', i) < 0 ? t.length : t.indexOf('\n', i);
    else if (c === '/' && t[i + 1] === '*') i = t.indexOf('*/', i + 2) < 0 ? t.length : t.indexOf('*/', i + 2) + 1;
    else if (c === '"' || c === "'") {
      for (i++; i < t.length && t[i] !== c && t[i] !== '\n'; i++) if (t[i] === '\\') i++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/** `text` with `edits` made: those that overlap one before them, or would move a line, are left out. */
function apply(text: string, edits: Edit[]): string {
  let out = '';
  let at = 0;
  for (const e of [...edits].sort((a, b) => a.start - b.start)) {
    if (e.start < at || !keepsLines(text.slice(e.start, e.end), e.to)) continue;
    out += text.slice(at, e.start) + e.to;
    at = e.end;
  }
  return out + text.slice(at);
}

/** Same length, line breaks at the same places. */
function keepsLines(from: string, to: string): boolean {
  if (from.length !== to.length) return false;
  for (let i = 0; i < from.length; i++) if ((from[i] === '\n') !== (to[i] === '\n') || (from[i] === '\r') !== (to[i] === '\r')) return false;
  return true;
}
