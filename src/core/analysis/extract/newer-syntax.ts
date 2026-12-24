/**
 * Syntax the tree-sitter grammars do not read, read as the language reads it: what is newer than a grammar, and in C
 * and C++ what the preprocessor makes of the text first: the macros in declarations (macros.ts) and `#if` in the
 * middle of a statement.
 *
 * A grammar with no rule for some valid code turns it into ERROR nodes: a syntax error shown where there is none (in
 * Python, everything that depends on the file then shows as affected), and at times a whole function lost to the
 * error recovery. Each entry of NEWER_SYNTAX finds its syntax where the parse failed and rewrites it in place into
 * code of the same structure that the grammar reads, of exactly the same length (spaces for what is left out), so
 * every line and column stays where it was. The file is parsed again, and the new tree is kept when less of the file
 * is lost to errors. What is left out is what the analysis does not use: a type parameter's default, a module declaration,
 * `export`, the `this` of an explicit object parameter, the condition of `if consteval`; a C23 type the grammar does
 * not know is read as `int`, so a parameter of one reads `int a`. Hashes, changes and the code shown are read from
 * the file as written.
 *
 * Code that a grammar reads is never touched, so an entry stops applying by itself once its grammar learns the
 * syntax: remove it with that grammar's upgrade (`upstream` says where the grammar's own support stands).
 *
 * To add one: an entry whose `edits` looks only where the parse failed and returns same-length edits, in the list of
 * its language in NEWER_SYNTAX; and a case in test/newer-syntax.test.ts with the syntax, what is read from it, and
 * a real error beside it still reported.
 */
import { Edit as TreeEdit } from 'web-tree-sitter';
import type { Node, Parser, Tree } from 'web-tree-sitter';
import { closing, codeLines, pieces, spaces } from '../../source/lexical';
import type { Lang } from '../model';
import { branchesToRead, conditionalChains, oneBranch, ownDefines, splitChains, type Defines, type PreprocChain } from '../preproc';
import { macrosInC, macrosInCpp } from './macros';

/** `text[start, end)` becomes `to`: just as long, line breaks where they were. */
export interface Edit {
  start: number;
  end: number;
  to: string;
  /** What is taken out is code that then goes unread (another branch of an `#if`), not a way to write what stays. */
  unread?: boolean;
}

/** A stretch of the text that the grammar could not read, or read as what it is not. */
export interface Place {
  start: number;
  end: number;
  /** Its first and last line (0-based). */
  first: number;
  last: number;
}

/** A file whose parse failed, as an entry sees it; what takes a pass over the whole file is made when it is first asked for. */
export class Failed {
  readonly text: string;
  readonly places: readonly Place[];
  /** Offset of each line's first character. */
  readonly lineStarts: readonly number[];
  /** Lines (0-based) where the parse failed, each with the line before it, where a construct may start. */
  readonly rows: readonly number[];
  private readonly tree: Tree;
  private inLines?: ReturnType<typeof codeLines>;

  constructor(
    { text, tree, places }: Reading,
    readonly lang: Lang,
    private readonly parser: Parser,
  ) {
    this.text = text;
    this.tree = tree;
    this.places = places;
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    this.lineStarts = starts;
    const rows = new Set<number>();
    for (const p of places) for (let r = Math.max(0, p.first - 1); r <= p.last; r++) rows.add(r);
    this.rows = [...rows].sort((a, b) => a - b);
  }

  /** The ERROR nodes. */
  errors(): Node[] {
    return this.tree.rootNode.descendantsOfType('ERROR').filter((n): n is Node => !!n);
  }

  /** The text line by line, and the same without comments and text literals. */
  codeLines(): ReturnType<typeof codeLines> {
    return (this.inLines ??= codeLines(this.text, this.lang));
  }

  line(row: number): string {
    const end = this.text.indexOf('\n', this.lineStarts[row]);
    return this.text.slice(this.lineStarts[row], end < 0 ? undefined : end);
  }

  /** Whether `snippet` parses without an error in the file's language. */
  parses(snippet: string): boolean {
    const t = this.parser.parse(snippet);
    const ok = !!t && !t.rootNode.hasError;
    t?.delete();
    return ok;
  }
}

export interface NewerSyntax {
  /** The syntax, with the language version that brought it. */
  name: string;
  /** Where the grammar's own support stands. */
  upstream: string;
  /** What the grammar reads without an error, though not as the language does: failed as well. */
  misread?(root: Node, text: string): Node[];
  edits(f: Failed): Edit[];
  /** Another way to rewrite it, for when something fails where the first was made: the one that loses less is kept. */
  otherwise?(f: Failed): Edit[];
}

/** Python 3.13 (PEP 696): `class C[T = int]`, `def f[T: B = B]()`, `type A[*Ts = *tuple[int]] = …`. */
const typeParameterDefaults: NewerSyntax = {
  name: 'type parameter defaults (Python 3.13, PEP 696)',
  upstream: 'tree-sitter-python 0.25.0 and its main branch: not read (issue #346, pull request #366)',
  edits(f) {
    const out: Edit[] = [];
    const seen = new Set<number>();
    for (const e of f.errors()) {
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
    if (value.trim() && f.parses(`_(${value})\n`)) out.push({ start: eq, end: at, to: spaces(t.slice(eq, at)) });
    eq = -1;
  };
  for (const p of pieces(t, f.lang, open + 1)) {
    if (p.from >= close) break;
    for (let i = p.from; p.kind === 'code' && i < Math.min(p.to, close); i++) {
      const c = t[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (depth === 0 && c === ',') end(i);
      else if (depth === 0 && c === '=' && !'=!<>:'.includes(t[i - 1]) && t[i + 1] !== '=') eq = i;
    }
  }
  end(close);
  return out;
}

/** C++20 modules: `export module m;`, `module m:part;`, `import x;`, `export import x;`, `export` before declarations. */
const modules: NewerSyntax = {
  name: 'modules (C++20)',
  upstream: 'tree-sitter-cpp 0.23.4: not read; read on its main branch, not released yet',
  edits(f) {
    const out: Edit[] = [];
    for (const row of f.rows) {
      const at = f.lineStarts[row];
      const line = f.line(row);
      // a module or import declaration: nothing the analysis uses yet
      const decl = /^(\s*)((?:export\s+)?(?:module|import)\b[^;{}]*;)/.exec(line);
      if (decl) {
        out.push({ start: at + decl[1].length, end: at + decl[0].length, to: spaces(decl[2]) });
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
      const close = closing(f.text, open, f.lang, '{', '}');
      if (close < 0) continue;
      out.push({ start: open, end: open + 1, to: ' ' }, { start: close, end: close + 1, to: ' ' });
    }
    return out;
  },
};

/** C++23: `void f(this S& self)`, the object a member function is called on as its first parameter. */
const explicitObjectParameter: NewerSyntax = {
  name: 'explicit object parameters (C++23)',
  upstream: 'tree-sitter-cpp 0.23.4: not read; read on its main branch, not released yet',
  edits: (f) => onRows(f, /\(\s*(this)\s+(?=[A-Za-z_:])/g, () => '    '),
};

/** C++23: `if consteval { … }`, `if !consteval { … }`: both branches are code that can run, read as `if (true)`. */
const ifConsteval: NewerSyntax = {
  name: 'if consteval (C++23)',
  upstream: 'tree-sitter-cpp 0.23.4: not read; read on its main branch, not released yet',
  edits: (f) => onRows(f, /\bif\s+((?:!\s*|not\s+)?consteval)\b/g, (s) => '(true)'.padEnd(s.length)),
};

/** `void (Shape::*draw)(int);` among the members of a class: read as a pointer to a function. */
const memberPointers: NewerSyntax = {
  name: 'pointers to members, as members of a class',
  upstream: 'tree-sitter-cpp 0.23.4: read everywhere else',
  edits: (f) => onRows(f, /\(\s*((?:[A-Za-z_]\w*(?:<[^<>()]*>)?\s*::\s*)+)(?=\*)/g, spaces).filter((e) => f.places.some((p) => p.start < e.end && e.start < p.end)),
};

/** C23: `_BitInt(N)`, read as `int`. */
const bitPreciseIntegers: NewerSyntax = {
  name: 'bit-precise integers (C23)',
  upstream: 'tree-sitter-c 0.24.1 and its main branch: not read',
  edits: (f) => onRows(f, /\b(_BitInt\s*\([^()\n]*\))/g, (s) => 'int'.padEnd(s.length)),
};

/** C23: `auto x = f();`, a type inferred from the value, read as `int`. */
const autoType: NewerSyntax = {
  name: 'auto type inference (C23)',
  upstream: 'tree-sitter-c 0.24.1 and its main branch: not read',
  edits: (f) => onRows(f, /\b(auto)(?=\s+[A-Za-z_]\w*\s*=[^=])/g, () => 'int '),
};

/**
 * A preprocessor line in the middle of a statement: `#include "table.inc"` or `#embed "logo.png"` (C23, C++26) as the
 * values of an array, `#define` and `#undef` around one of them. Left out, with the lines a `\` adds to it.
 */
const linesInStatements: NewerSyntax = {
  name: 'preprocessor lines in the middle of a statement',
  upstream: 'tree-sitter-c 0.24.1, tree-sitter-cpp 0.23.4 and their main branches: read between statements only',
  edits(f) {
    const out: Edit[] = [];
    for (const row of f.rows) {
      if (!/^\s*#\s*(?!if|el|endif)[a-z]/.test(f.line(row)) || !withinStatement(f.codeLines().code, row)) continue;
      let last = row;
      while (last + 1 < f.lineStarts.length && /\\\s*$/.test(f.line(last))) last++;
      for (let l = row; l <= last; l++) out.push(lineEdit(f, l));
    }
    return out;
  },
};

/** Whether what stands before line `row` goes on after it: an open list, an operator, `{` as the start of values. */
function withinStatement(code: readonly string[], row: number): boolean {
  let before = '';
  for (let l = row - 1; l >= 0 && before.length < 2; l--) if (!/^\s*#/.test(code[l]) && !/\\\s*$/.test(code[l - 1] ?? '')) before = code[l].trim() + before;
  return /(?:[,(=+\-*/%&|?<!~^[]|[=,({\])]\s*\{)$/.test(before);
}

/**
 * An `#if` in the middle of a statement: branches that each open the same brace (`#ifdef X  if (a) {  #else  if (b) {
 * #endif`), or one within an expression or a list. A grammar reads a chain as a piece of code of its own, so nothing
 * can go on after it that began before it. Read with one branch and without the directives; the other branches of
 * such a chain go unread, those of every other chain in the file stay.
 */
const splitStatements = (compiler: Defines): NewerSyntax => ({
  name: '#if in the middle of a statement',
  upstream: 'no grammar can read it: which branch counts is known to the preprocessor alone',
  edits: (f) => readOneBranch(f, 'likely', compiler),
  otherwise: (f) => readOneBranch(f, 'last', compiler),
});

/** `compiler`: the macros that every compiler of the language defines. */
function readOneBranch(f: Failed, pick: 'likely' | 'last', compiler: Defines): Edit[] {
  const chains = conditionalChains(f.text);
  if (!chains.length) return [];
  const { lines, code } = f.codeLines();
  const split = splitChains(chains, code);
  // those next to a place that failed only when none is around one: what failed may be the line's own
  let cut = chains.filter((c) => split.has(c) || failsIn(f, c));
  if (!cut.length) cut = chains.filter((c) => failsIn(f, c, 1));
  const defined = new Map([...compiler, ...ownDefines(f.text)]);
  const out = new Map<number, Edit>();
  for (const [c, keep] of branchesToRead(cut, code, pick, defined)) {
    const left = oneBranch(c, lines, keep);
    for (const l of left.directives) out.set(l, lineEdit(f, l));
    for (const l of left.code) if (!out.has(l) && code[l].trim()) out.set(l, { ...lineEdit(f, l), unread: true });
  }
  return [...out.values()];
}

/** Whether the parse failed in `c` or up to `beside` lines from it, on the line of a directive or the one before or after it. */
function failsIn(f: Failed, c: PreprocChain, beside = 0): boolean {
  const at = (row: number) =>
    row >= c.branches[0].line - beside && row <= c.endif + beside && (c.endif - row < 2 || c.branches.some((b) => Math.abs(b.line - row) < 2));
  return f.places.some((p) => at(p.first) || at(p.last));
}

function lineEdit(f: Failed, row: number): Edit {
  const start = f.lineStarts[row];
  const text = f.line(row);
  return { start, end: start + text.length, to: spaces(text) };
}

/** Each language's entries, in the order they are tried. */
export const NEWER_SYNTAX: Readonly<Record<Lang, readonly NewerSyntax[]>> = {
  c: [bitPreciseIntegers, autoType, linesInStatements, macrosInC, splitStatements(new Map())],
  cpp: [modules, explicitObjectParameter, ifConsteval, memberPointers, linesInStatements, macrosInCpp, splitStatements(new Map([['__cplusplus', 1]]))],
  python: [typeParameterDefaults],
};

/** How many rewrites of a file are tried; none of a file so large (in characters) that parsing it again takes seconds. */
const TRIES = 12;
const LARGE = 2_000_000;
/** What a place that failed counts for, whatever its length, in characters: a `;` read where there is none loses no text. */
const FAILED = 20;

/** A text, the file's own or with rewrites in it, as the grammar reads it. */
interface Reading {
  text: string;
  tree: Tree;
  places: Place[];
  /** Characters of code left out by the rewrites. */
  unread: number;
  /** How much of the file is lost: what is left out, and the places that failed. */
  lost: number;
}

/** `before`: the tree of the text before a rewrite, marked where it changed; what did not change is taken from it. */
function reading(parser: Parser, lang: Lang, text: string, unread: number, before?: Tree): Reading | undefined {
  const tree = parser.parse(text, before);
  if (!tree) return undefined;
  const places = failedPlaces(tree.rootNode, lang, text);
  return { text, tree, places, unread, lost: places.reduce((sum, p) => sum + FAILED + p.end - p.start, unread) };
}

/**
 * Parse `text`, reading what the grammar has no rule for as the language reads it (see the top of this file): where
 * the parse fails, each entry of `lang` rewrites its syntax, and the rewrite is kept when less of the file is lost.
 * Undefined when the parser gives up. The caller deletes the tree.
 */
export function parseNewer(parser: Parser, lang: Lang, text: string): Pick<Reading, 'text' | 'tree'> | undefined {
  let best = reading(parser, lang, text, 0);
  if (!best) return undefined;
  /** What each entry was last asked about: it has no other answer for the same text. */
  const asked = new Map<NewerSyntax, string>();
  const entries = text.length > LARGE ? [] : NEWER_SYNTAX[lang];
  /** `from` with `edits` made, when that is something new. */
  const rewritten = (from: Reading, edits: Edit[], { lineStarts }: Failed): Reading | undefined => {
    const { text: next, made, unread } = apply(from.text, edits);
    if (next === from.text) return undefined;
    const before = from.tree.copy();
    let row = 0;
    const point = (index: number) => {
      while (row + 1 < lineStarts.length && lineStarts[row + 1] <= index) row++;
      return { row, column: index - lineStarts[row] };
    };
    for (const e of made) {
      const [startPosition, endPosition] = [point(e.start), point(e.end)];
      before.edit(new TreeEdit({ startIndex: e.start, oldEndIndex: e.end, newEndIndex: e.end, startPosition, oldEndPosition: endPosition, newEndPosition: endPosition }));
    }
    const out = reading(parser, lang, next, from.unread + unread, before);
    before.delete();
    return out;
  };
  /** The one of two readings that loses less, `a` when they lose the same; the other one's tree is freed. */
  const better = (a: Reading, b: Reading | undefined): Reading => {
    if (!b) return a;
    const [keep, drop] = b.lost < a.lost ? [b, a] : [a, b];
    drop.tree.delete();
    return keep;
  };
  let seen: Failed | undefined;
  let tries = 0;
  for (let i = 0; best.places.length && i < entries.length && tries < TRIES; i++) {
    const entry = entries[i];
    if (asked.get(entry) === best.text) continue;
    asked.set(entry, best.text);
    const f = (seen ??= new Failed(best, lang, parser));
    const edits = entry.edits(f);
    let next = rewritten(best, edits, f);
    if (!next) continue;
    tries++;
    if (entry.otherwise && failsAt(next, edits)) {
      next = better(next, rewritten(best, entry.otherwise(f), f));
      tries++;
    }
    const kept = better(best, next);
    if (kept === best) continue;
    best = kept;
    seen = undefined;
    i = -1; // from the first entry on: what was cleared up may show it what to do
  }
  return best;
}

/** Whether something fails where one of `edits` was made. */
function failsAt({ places }: Reading, edits: readonly Edit[]): boolean {
  return places.some((p) => edits.some((e) => e.start <= p.end && p.start <= e.end));
}

/** What a parser reads as a whole after an error, inside the ERROR node: read like any other declaration. */
const WHOLE = /(?:_definition|_declaration|^declaration|_specification|^preproc_\w+|^comment)$/;

/** Where the parse failed: ERROR and MISSING nodes, and what the grammar misread. */
function failedPlaces(root: Node, lang: Lang, text: string): Place[] {
  const out: Place[] = [];
  const add = ({ startIndex: start, endIndex: end, startPosition, endPosition }: Node) => out.push({ start, end, first: startPosition.row, last: endPosition.row });
  /** What stands between two offsets, the first on line `row`, without the space around it. */
  const between = (from: number, to: number, row: number) => {
    const s = text.slice(from, to);
    const start = s.search(/\S/);
    if (start < 0) return;
    const end = s.trimEnd().length;
    const first = row + breaks(s.slice(0, start));
    out.push({ start: from + start, end: from + end, first, last: first + breaks(s.slice(start, end)) });
  };
  const visit = (n: Node) => {
    if (n.isMissing) add(n);
    else if (n.isError) {
      const before = out.length;
      let from = n.startIndex;
      let row = n.startPosition.row;
      for (const c of n.children) {
        if (!c || !WHOLE.test(c.type)) continue;
        between(from, c.startIndex, row);
        visit(c);
        from = c.endIndex;
        row = c.endPosition.row;
      }
      between(from, n.endIndex, row);
      if (out.length === before) add(n);
    } else if (n.hasError) {
      for (const c of n.children) {
        if (!c) continue;
        // a function among the statements of another: a brace did not close, so the file goes on inside that function
        if (c.type === 'function_definition' && n.type === 'compound_statement') add(c);
        else visit(c);
      }
    }
  };
  visit(root);
  for (const syntax of NEWER_SYNTAX[lang]) for (const n of syntax.misread?.(root, text) ?? []) add(n);
  return out;
}

const breaks = (s: string) => s.split('\n').length - 1;

/** Each match of `re` (with a group) on the lines where the parse failed: its group becomes `to(group)`. */
function onRows(f: Failed, re: RegExp, to: (s: string) => string): Edit[] {
  const out: Edit[] = [];
  for (const row of f.rows) {
    const at = f.lineStarts[row];
    for (const m of f.line(row).matchAll(re)) {
      const start = at + m.index! + m[0].indexOf(m[1]);
      out.push({ start, end: start + m[1].length, to: to(m[1]) });
    }
  }
  return out;
}

/** `text` with `edits` made, the edits that were, and how much code that leaves unread. Edits that overlap one before them, or would move a line, are not made. */
function apply(text: string, edits: Edit[]): { text: string; made: Edit[]; unread: number } {
  let out = '';
  let at = 0;
  let unread = 0;
  const made: Edit[] = [];
  for (const e of [...edits].sort((a, b) => a.start - b.start)) {
    const from = text.slice(e.start, e.end);
    if (e.start < at || !keepsLines(from, e.to)) continue;
    out += text.slice(at, e.start) + e.to;
    at = e.end;
    made.push(e);
    if (e.unread) unread += from.trim().length;
  }
  return { text: out + text.slice(at), made, unread };
}

/** Same length, line breaks at the same places. */
function keepsLines(from: string, to: string): boolean {
  if (from.length !== to.length) return false;
  for (let i = 0; i < from.length; i++) if ((from[i] === '\n') !== (to[i] === '\n') || (from[i] === '\r') !== (to[i] === '\r')) return false;
  return true;
}
