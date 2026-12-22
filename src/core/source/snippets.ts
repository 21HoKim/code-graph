/**
 * Code snippets for the details panel: the whole statement a call sits in, and every `return` of a function.
 * Lines of source in (`codeLines`), line ranges out. Not a parser: with comments and text literals out of the way,
 * counting brackets is enough to find where a statement starts and ends.
 */
import type { CodeLines } from './lexical';

export interface Snippet {
  /** 1-based first line. */
  first: number;
  /** 1-based last line. */
  last: number;
  lines: string[];
}

const MAX_LINES = 10;

function depthDelta(s: string): number {
  let d = 0;
  for (const ch of s) {
    if (ch === '(' || ch === '[' || ch === '{') d++;
    else if (ch === ')' || ch === ']' || ch === '}') d--;
  }
  return d;
}

// ---------------------------------------------------------------------------
// statements that end with a `;`
// ---------------------------------------------------------------------------

/** The line the statement holding `line` (0-based) starts on. */
function startAfterSemicolon({ code }: CodeLines, line: number): number {
  let s = line;
  for (let k = 0; k < 4 && s > 0; k++) {
    const prev = code[s - 1].trim();
    if (!prev || /[;{}:]$/.test(prev) || prev.startsWith('#')) break;
    s--;
  }
  return s;
}

/** Where a statement starting at `start` (0-based) ends: `;` or an opening `{` at depth 0. */
function endAtSemicolon({ code }: CodeLines, start: number): number {
  // a preprocessor line ends with its line (or its `\` continuations)
  if (code[start].trimStart().startsWith('#')) {
    let i = start;
    while (i < code.length - 1 && i < start + MAX_LINES - 1 && code[i].trimEnd().endsWith('\\')) i++;
    return i;
  }
  let d = 0;
  for (let i = start; i < code.length && i < start + MAX_LINES; i++) {
    for (const ch of code[i]) {
      if (ch === '(' || ch === '[') d++;
      else if (ch === ')' || ch === ']') d--;
      else if (d <= 0 && (ch === ';' || ch === '{')) return i;
    }
  }
  return Math.min(code.length, start + MAX_LINES) - 1;
}

/** Where the `return` at column `col` of line `start` ends: its `;` at depth 0, or the block around it. */
function returnEndAtSemicolon({ code }: CodeLines, start: number, col: number): number {
  let d = 0;
  for (let i = start; i < code.length && i < start + MAX_LINES; i++) {
    for (const ch of i === start ? code[i].slice(col) : code[i]) {
      if (ch === '(' || ch === '[' || ch === '{') d++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (--d < 0) return i; // the block around a one-line `{ return x }` closes
      } else if (d <= 0 && ch === ';') return i;
    }
  }
  return Math.min(code.length, start + MAX_LINES) - 1;
}

// ---------------------------------------------------------------------------
// statements that end with their line, unless a bracket or a text literal is open there, or it says it goes on
// ---------------------------------------------------------------------------

function startOfLine({ code, inText }: CodeLines, line: number, goesOn: string): number {
  let s = line;
  for (let k = 0; k < 6 && s > 0; k++) {
    if (!inText.has(s - 1) && !code[s - 1].trimEnd().endsWith(goesOn)) {
      // open brackets on the previous lines that close on this one
      let d = 0;
      for (let i = s - 1; i >= Math.max(0, s - 6) && d <= 0; i--) d += depthDelta(code[i]);
      if (d <= 0) break;
    }
    s--;
  }
  return s;
}

function endOfLine({ code, inText }: CodeLines, start: number, goesOn: string): number {
  let d = 0;
  for (let i = start; i < code.length && i < start + MAX_LINES; i++) {
    d += depthDelta(code[i]);
    if (d <= 0 && !inText.has(i) && !code[i].trimEnd().endsWith(goesOn)) return i;
  }
  return Math.min(code.length, start + MAX_LINES) - 1;
}

function cut({ lines }: CodeLines, first: number, last: number): Snippet {
  return { first: first + 1, last: last + 1, lines: lines.slice(first, last + 1) };
}

/** The whole statement that `line` (1-based) is part of — e.g. a call spread over several lines. */
export function statementAt(src: CodeLines, line: number): Snippet | null {
  const i = line - 1;
  if (i < 0 || i >= src.lines.length) return null;
  const { statement } = src.lexis;
  if (statement === ';') {
    const s = startAfterSemicolon(src, i);
    return cut(src, s, endAtSemicolon(src, s));
  }
  const s = startOfLine(src, i, statement.goesOn);
  return cut(src, s, endOfLine(src, s, statement.goesOn));
}

/**
 * The `return` statements of a function at `lines` (1-based, from the syntax tree: the function's own returns,
 * not those of lambdas, nested functions or local classes inside it), each as its whole statement.
 */
export function returnStatements(src: CodeLines, lines: readonly number[], max = 20): Snippet[] {
  const { statement, returns } = src.lexis;
  const out: Snippet[] = [];
  for (const line of lines) {
    const i = line - 1;
    if (i < 0 || i >= src.lines.length || out.length >= max) continue;
    if (out.length && out[out.length - 1].last > i) continue; // already part of the previous statement
    const at = Math.max(0, src.code[i].search(returns));
    out.push(cut(src, i, statement === ';' ? returnEndAtSemicolon(src, i, at) : endOfLine(src, i, statement.goesOn)));
  }
  return out;
}
