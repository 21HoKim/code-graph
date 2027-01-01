/**
 * Source text read without a parser: where its comments and text literals are, and the code that is left. For what has
 * no syntax tree at hand or needs the text as written: the statements the details panel shows (snippets.ts), code
 * compared with an older version of it (`normalize`), syntax a grammar does not read yet (newer-syntax.ts).
 *
 * What a language writes its comments, literals and statements with is its row in LEXIS.
 */
import type { Lang } from '../../shared/langs';

/** The end of the text literal that starts at `at`; undefined when none starts there. */
type Literal = (text: string, at: number) => number | undefined;

export interface Lexis {
  /** Starts a comment that ends with its line. */
  readonly lineComment: string;
  /** Around a comment that may run over lines. */
  readonly blockComment?: { readonly open: string; readonly close: string };
  /** Text literals, in the order they are tried. Prefixes that change nothing about where one ends are code before it. */
  readonly literals: readonly Literal[];
  /** What is passed over whole, since no comment and no literal starts inside: words, numbers (`1'000`), what is neither. */
  readonly plain: RegExp;
  /** What ends a statement: a `;`, or its line, unless a bracket is open there or the line ends in `goesOn`. */
  readonly statement: ';' | { readonly goesOn: string };
  /** The keywords a function gives something back with. */
  readonly returns: RegExp;
  /** Indentation says what belongs together, and a text literal alone at the top of a body is its documentation. */
  readonly indented: boolean;
}

/** Text between two `mark`s, a `\` taking the next character with it. Left open, it ends with its line, or (`lines`) with the text. */
const quoted =
  (mark: string, lines = false): Literal =>
  (text, at) => {
    if (!text.startsWith(mark, at)) return undefined;
    for (let i = at + mark.length; i < text.length; i++) {
      if (text[i] === '\\') i += text.startsWith('\r\n', i + 1) ? 2 : 1;
      else if (text.startsWith(mark, i)) return i + mark.length;
      else if (!lines && text[i] === '\n') return i;
    }
    return text.length;
  };

const RAW = /(?:u8|[uUL])?R"([^\s()\\]{0,16})\(/y;

/** `R"tag( … )tag"`: nothing is escaped inside. */
const rawString: Literal = (text, at) => {
  RAW.lastIndex = at;
  const tag = RAW.exec(text)?.[1];
  if (tag === undefined) return undefined;
  const end = text.indexOf(`)${tag}"`, RAW.lastIndex);
  return end < 0 ? text.length : end + tag.length + 2;
};

const C: Lexis = {
  lineComment: '//',
  blockComment: { open: '/*', close: '*/' },
  literals: [quoted('"'), quoted("'")],
  plain: /[A-Za-z_$][\w$]*|\.?\d(?:[eEpP][+-]|'(?=\w)|[\w.])*|[^\w$"'/.]+/y,
  statement: ';',
  returns: /\breturn\b/,
  indented: false,
};

export const LEXIS: Readonly<Record<Lang, Lexis>> = {
  c: C,
  cpp: { ...C, literals: [rawString, ...C.literals], returns: /\b(co_return|co_yield|return)\b/ },
  python: {
    lineComment: '#',
    literals: [quoted('"""', true), quoted("'''", true), quoted('"'), quoted("'")],
    plain: /[^"'#]+/y,
    statement: { goesOn: '\\' },
    returns: /\b(return|yield)\b/,
    indented: true,
  },
};

export interface Piece {
  kind: 'code' | 'text' | 'comment';
  from: number;
  to: number;
}

/** `text` from `at` on as its comments, its text literals and the code between them, in order and without a gap. */
export function* pieces(text: string, lang: Lang, at = 0): Generator<Piece> {
  const { lineComment, blockComment, literals, plain } = LEXIS[lang];
  let from = at; // the code not given out yet
  for (let i = at; i < text.length; ) {
    let to: number | undefined;
    let kind: Piece['kind'] = 'comment';
    if (text.startsWith(lineComment, i)) to = endOr(text, text.indexOf('\n', i));
    else if (blockComment && text.startsWith(blockComment.open, i)) {
      const close = text.indexOf(blockComment.close, i + blockComment.open.length);
      to = close < 0 ? text.length : close + blockComment.close.length;
    } else {
      kind = 'text';
      for (const literal of literals) if ((to = literal(text, i)) !== undefined) break;
    }
    if (to === undefined) {
      plain.lastIndex = i;
      i = plain.test(text) ? plain.lastIndex : i + 1;
      continue;
    }
    if (from < i) yield { kind: 'code', from, to: i };
    yield { kind, from: i, to };
    from = i = to;
  }
  if (from < text.length) yield { kind: 'code', from, to: text.length };
}

const endOr = (text: string, at: number): number => (at < 0 ? text.length : at);

/** As many spaces as `s` is long, its line breaks kept: what stands around it stays on its line and in its column. */
export const spaces = (s: string): string => s.replace(/[^\n\r]/g, ' ');

/** The `close` that ends the `open` at `at`, those in comments and text literals left out; -1 when none does. */
export function closing(text: string, at: number, lang: Lang, open: string, close: string): number {
  let depth = 0;
  for (const p of pieces(text, lang, at)) {
    if (p.kind !== 'code') continue;
    for (let i = p.from; i < p.to; i++) {
      if (text[i] === open) depth++;
      else if (text[i] === close && --depth === 0) return i;
    }
  }
  return -1;
}

export interface CodeLines {
  /** The text as written. */
  lines: string[];
  /**
   * The same lines with spaces for comments and quotes for text literals, so that brackets, `;` and keywords are the
   * code's and stand where they were.
   */
  code: string[];
  /** Lines (0-based) that end inside a text literal: the next one goes on with it. */
  inText: ReadonlySet<number>;
  lexis: Lexis;
}

export function codeLines(text: string, lang: Lang): CodeLines {
  const src = text.replace(/\r\n/g, '\n');
  const inText = new Set<number>();
  let code = '';
  let line = 0;
  for (const p of pieces(src, lang)) {
    const s = src.slice(p.from, p.to);
    code += p.kind === 'code' ? s : s.replace(/[^\n]/g, p.kind === 'text' ? '"' : ' ');
    for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) {
      if (p.kind === 'text') inText.add(line);
      line++;
    }
  }
  return { lines: src.split('\n'), code: code.split('\n'), inText, lexis: LEXIS[lang] };
}

// \u0000 and \u0001 mark where `normalize` took a text literal out: characters no source text holds
// oxlint-disable-next-line eslint/no-control-regex -- the marks around a literal taken out
const TAKEN = /\u0000(\d+)\u0001/g;

/**
 * Code as the compiler reads it: comments gone, text literals exactly as written, whitespace squeezed (none around
 * punctuation, one space between words; where indentation counts it is kept, and blank lines are gone). The text that
 * documents a function or class (`doc: 'def'`, first below the header) or a module (`doc: 'module'`, its first
 * statement) goes too.
 */
export function normalize(text: string, lang: Lang, doc: 'def' | 'module' | 'none' = 'none'): string {
  const taken: string[] = [];
  let out = '';
  for (const p of pieces(text, lang)) {
    const s = text.slice(p.from, p.to);
    if (p.kind === 'code') out += s;
    else if (p.kind === 'text') out += `\u0000${taken.push(s) - 1}\u0001`;
    else out += s.includes('\n') ? '\n' : ' ';
  }
  const back = (s: string) => s.replace(TAKEN, (_, k: string) => taken[Number(k)]);
  // oxlint-disable-next-line eslint/no-control-regex -- the marks around a literal taken out (TAKEN)
  if (!LEXIS[lang].indented) return back(out.replace(/\s+/g, ' ').replace(/ ?([^\w\s\u0000\u0001]) ?/g, '$1').trim());
  const rows = out
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .map((l) => {
      const code = l.trimStart();
      return l.slice(0, l.length - code.length) + code.replace(/[ \t]+/g, ' ');
    });
  // the documentation: where the header ends (a line ending in ":" outside brackets), or the module's first statement
  let at = doc === 'module' ? 0 : -1;
  if (doc === 'def') {
    let depth = 0;
    for (let k = 0; k < rows.length; k++) {
      depth += (rows[k].match(/[([{]/g)?.length ?? 0) - (rows[k].match(/[)\]}]/g)?.length ?? 0);
      if (depth <= 0 && rows[k].endsWith(':')) {
        at = k + 1;
        break;
      }
    }
  }
  // oxlint-disable-next-line eslint/no-control-regex -- the marks around a literal taken out (TAKEN)
  if (at >= 0 && at < rows.length && /^\s*[rRuUbBfF]{0,2}\u0000\d+\u0001$/.test(rows[at])) rows.splice(at, 1);
  return back(rows.join('\n'));
}
