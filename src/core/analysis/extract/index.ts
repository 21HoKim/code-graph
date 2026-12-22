/**
 * A source file's text → what the rest of the analysis works with (`FileFacts`): parsed by its language's grammar and
 * read by its extractor. Languages meet here only; what each of them takes is its row in READERS.
 */
import * as path from 'path';
import { Language, Parser } from 'web-tree-sitter';
import type { Node } from 'web-tree-sitter';
import { LANGS, languageOf, type Lang } from '../../../shared/langs';
import type { FileFacts } from '../model';
import { hashText } from './common';
import { extractCpp } from './cpp';
import { scanCppBoundaries } from './net-cpp';
import { scanPyBoundaries } from './net-python';
import { parseNewer } from './newer-syntax';
import { extractPython } from './python';
import { oneBranchText } from '../preproc';

/** How a language's files are read. */
interface Reader {
  /** Its tree-sitter grammar, a file of dist/wasm (put there by scripts/build.mjs). */
  grammar: string;
  /** What a file declares, calls and imports, from its syntax tree. */
  facts: (root: Node) => Partial<FileFacts> & Pick<FileFacts, 'entities'>;
  /** The file's network edge: what opens connections and files (net-cpp.ts, net-python.ts). */
  edge: (root: Node, entities: FileFacts['entities']) => Pick<FileFacts, 'boundaries' | 'objectCalls' | 'constants' | 'passes' | 'returns'>;
}

const READERS: Readonly<Record<Lang, Reader>> = {
  c: { grammar: 'tree-sitter-c.wasm', facts: (root) => ccFacts(root, false), edge: scanCppBoundaries },
  cpp: { grammar: 'tree-sitter-cpp.wasm', facts: (root) => ccFacts(root, true), edge: scanCppBoundaries },
  python: { grammar: 'tree-sitter-python.wasm', facts: pyFacts, edge: scanPyBoundaries },
};

function ccFacts(root: Node, cxx: boolean): ReturnType<Reader['facts']> {
  const { entities, calls, includes, usingNamespaces, ...rest } = extractCpp(root, cxx);
  return { entities, calls, includes, usingNamespaces, ...filled(rest) };
}

function pyFacts(root: Node): ReturnType<Reader['facts']> {
  const { entities, calls, imports, boundNames, wildcardImport, mainGuard, accesses } = extractPython(root);
  return { entities, calls, imports, ...filled({ accesses }), boundNames, wildcardImport: wildcardImport || undefined, mainGuard: mainGuard || undefined };
}

/** The lists that hold something: most files have few of them, and a graph is sent around as JSON. */
function filled<T extends Partial<Record<keyof FileFacts, readonly unknown[] | undefined>>>(lists: T): Partial<T> {
  return Object.fromEntries(Object.entries(lists).filter(([, l]) => l?.length)) as Partial<T>;
}

/** A parser per language, its grammar loaded with the first file of the language: one no file is in costs nothing. */
export class Parsers {
  private readonly loaded = new Map<Lang, Promise<Parser>>();

  constructor(private readonly wasmDir: string) {}

  of(lang: Lang): Promise<Parser> {
    let p = this.loaded.get(lang);
    if (!p) this.loaded.set(lang, (p = this.load(READERS[lang].grammar)));
    return p;
  }

  private async load(grammar: string): Promise<Parser> {
    const parser = new Parser();
    parser.setLanguage(await Language.load(path.join(this.wasmDir, grammar)));
    return parser;
  }
}

let runtime: Promise<void> | undefined;

/** The parsers, with the tree-sitter runtime they need, from `wasmDir`. */
export async function loadParsers(wasmDir: string): Promise<Parsers> {
  runtime ??= Parser.init({ locateFile: (f: string) => path.join(wasmDir, f) });
  await runtime;
  return new Parsers(wasmDir);
}

/** Facts of a source file with nothing read from it: its path, and its language as far as its name (and `text`) tells. */
export function blankFacts(relPath: string, text?: string): FileFacts {
  const lang = languageOf(relPath, text);
  if (!lang) throw new Error(`not a source file: ${relPath}`);
  return { path: relPath, lang, lines: 0, hash: '', entities: [], calls: [], includes: [], imports: [], usingNamespaces: [], parseMs: 0 };
}

const MAX_FILE_BYTES = 2_000_000;

/** The facts of a source file, `error` in them when it cannot be read. Rejects only when its grammar cannot be loaded. */
export async function extractFile(parsers: Parsers, relPath: string, text: string): Promise<FileFacts> {
  const base: FileFacts = { ...blankFacts(relPath, text), lines: countLines(text), hash: hashText(text) };
  if (text.length > MAX_FILE_BYTES) return { ...base, error: `skipped: file larger than ${MAX_FILE_BYTES} bytes` };
  const parser = await parsers.of(base.lang);
  try {
    return readInto(base, parser, text);
  } catch (e) {
    return { ...base, error: String((e as Error)?.stack ?? e) };
  }
}

function readInto(base: FileFacts, parser: Parser, text: string): FileFacts {
  const t0 = Date.now();
  const { lang } = base;
  // syntax newer than the grammar is read as the language reads it (see newer-syntax.ts)
  let tree = parseNewer(parser, lang, text);
  if (!tree) {
    base.error = 'parse failed';
    return base;
  }
  if (tree.rootNode.hasError && LANGS[lang].conditional) {
    // branches of an #if chain that each open the same brace read as an error; one branch of each may not (the
    // first branches, else the last ones: `#else` is often the portable one)
    for (const pick of ['first', 'last'] as const) {
      const one = oneBranchText(text, pick);
      const alt = one === undefined ? null : parseNewer(parser, lang, one);
      if (alt && !alt.rootNode.hasError) {
        tree.delete();
        tree = alt;
        break;
      }
      alt?.delete();
      if (one === undefined) break;
    }
  }
  try {
    if (tree.rootNode.hasError) base.syntaxErrors = syntaxIssues(tree.rootNode);
    const reader = READERS[lang];
    Object.assign(base, reader.facts(tree.rootNode));
    Object.assign(base, filled(reader.edge(tree.rootNode, base.entities)));
  } finally {
    tree.delete(); // free WASM memory
  }
  base.parseMs = Date.now() - t0;
  return base;
}

/** ERROR / MISSING nodes, outermost only. Positions are approximate (error recovery). */
function syntaxIssues(root: Node, max = 8): { line: number; endLine: number; message: string }[] {
  const out: { line: number; endLine: number; message: string }[] = [];
  const visit = (n: Node) => {
    if (out.length >= max) return;
    const line = n.startPosition.row + 1;
    if (n.isMissing) {
      out.push({ line, endLine: line, message: `missing '${n.type}'` });
      return;
    }
    if (n.isError) {
      const first = n.text.split('\n')[0].trim().slice(0, 32);
      out.push({ line, endLine: n.endPosition.row + 1, message: `cannot parse near '${first}'` });
      return;
    }
    if (!n.hasError) return;
    for (const c of n.children) if (c) visit(c);
  };
  visit(root);
  return out;
}

function countLines(s: string): number {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}
