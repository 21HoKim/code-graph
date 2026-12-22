/**
 * Language-server answers for what the syntax alone leaves open.
 *
 * The analysis reads code with tree-sitter: fast, no build needed, the same for C, C++ and Python, but blind to what a
 * name stands for when the file does not say (a member declared in a header, a type from a library, the class of a
 * Python object). It decides those by heuristics and lists them as questions (`CodeGraph.questions`). Where the user
 * has a language server for the language (clangd or Microsoft C/C++, Pylance or Pyright …), the extension asks it —
 * only these questions, after the graph is shown — and links again with the answers (`LinkOptions.answers`).
 *
 * This module is the part that does not depend on VS Code: the questions and answers, how a question is put to a
 * server (`LanguageOracle`, which the extension implements with VS Code's commands and the tests with a fake), and how
 * semantic token types read. Without a server (the CLI, a server not installed or still indexing) nothing changes: the
 * heuristics' result stands.
 *
 * To answer a new kind of question: add it to `Question`, have the linker list it where it guesses, add the reading of
 * its answer to `AnswerBook` and its use to the linker, and ask it in `askAll`.
 */
import type { Lang, Loc } from './model';

/**
 * Something the analysis guessed, by where it is written:
 * - `kind`: is `name` a value or a type? (C++ `T x(a)`: a declaration only if every name is a type)
 * - `target`: which function or class does the call of `name` reach? (asked when the linker guessed among several
 *   or found none of the workspace's by the call alone)
 */
export interface Question {
  ask: 'kind' | 'target';
  lang: Lang;
  file: string;
  /** 1-based line where the name is written. */
  line: number;
  /** The name as written (`cfg_`, `net::Router`, `send`). */
  name: string;
}

/** What a name is to the language: a value (variable, member, function, enumerator, macro) or a type. */
export type NameKind = 'value' | 'type';

/** The answers the linker reads (see link.ts `builtOrDeclared` and the calls' resolution). */
export interface Answers {
  /** What `name` written in `file` is, if a server said. */
  kindAt(file: string, name: string): NameKind | undefined;
  /** Where the call of `name` on that line goes, if a server said: its definition or declaration. */
  targetAt(file: string, line: number, name: string): Loc | undefined;
}

const key = (file: string, line: number, name: string) => `${file}\u0000${line}\u0000${name}`;

/**
 * An answer book as kept between sessions (`AnswerBook.toJSON` / `restore`): plain data, each file with the content
 * hash it had when the server answered (FileFacts.hash).
 */
export interface SavedAnswers {
  v: 1;
  hashes: Record<string, string>;
  /** [file, name, kind] */
  kinds: [string, string, NameKind][];
  /** [file, line, name, where the call goes] */
  targets: [string, number, string, Loc][];
  /** [file, line, name, ask] of the questions answered or left to the linker */
  asked: [string, number, string, Question['ask']][];
}

/**
 * Answers gathered from a language server, kept per file while the file has the content it had when they were given
 * (`read`), so that a changed file is asked again and an unchanged one never is: not after a save that changed
 * nothing, nor in the next session (`toJSON` / `restore`).
 */
export class AnswerBook implements Answers {
  private kinds = new Map<string, Map<string, NameKind>>();
  private targets = new Map<string, Loc>();
  private asked = new Set<string>();
  /** The content hash of each file read, as the answers about it (and the calls going into it) were given. */
  private hashes = new Map<string, string>();

  kindAt(file: string, name: string): NameKind | undefined {
    return this.kinds.get(file)?.get(name);
  }

  targetAt(file: string, line: number, name: string): Loc | undefined {
    return this.targets.get(key(file, line, name));
  }

  setKind(file: string, name: string, kind: NameKind): void {
    (this.kinds.get(file) ?? this.kinds.set(file, new Map()).get(file)!).set(name, kind);
  }

  setTarget(file: string, line: number, name: string, to: Loc): void {
    this.targets.set(key(file, line, name), to);
  }

  /** The question was put and answered, or the server had nothing to say about it: not asked again. */
  done(q: Question): void {
    this.asked.add(questionKey(q));
  }

  isDone(q: Question): boolean {
    return this.asked.has(questionKey(q));
  }

  /**
   * Forget what was said about a file (it changed): the answers about the names written in it, and the targets in
   * other files that point into it (its lines may have moved), so that those calls are asked again.
   */
  forget(file: string): void {
    this.kinds.delete(file);
    const prefix = file + '\u0000';
    for (const [k, to] of [...this.targets]) {
      if (k.startsWith(prefix)) this.targets.delete(k);
      else if (to.file === file) {
        this.targets.delete(k);
        this.asked.delete(k + '\u0000target');
      }
    }
    for (const k of [...this.asked]) if (k.startsWith(prefix)) this.asked.delete(k);
  }

  /**
   * The file was read (again) with this content hash: what was said about it, and where calls into it go, holds
   * while the hash is the one it had then. An empty hash (content unknown) never matches.
   */
  read(file: string, hash: string): void {
    const was = this.hashes.get(file);
    if (was === undefined || was !== hash || !hash) this.forget(file);
    if (hash) this.hashes.set(file, hash);
    else this.hashes.delete(file);
  }

  /** Forget the files not in `live` (no longer analyzed), as they would be if they had changed. */
  keepOnly(live: ReadonlySet<string>): void {
    for (const f of [...this.hashes.keys()]) {
      if (live.has(f)) continue;
      this.forget(f);
      this.hashes.delete(f);
    }
  }

  get size(): number {
    let n = this.targets.size;
    for (const m of this.kinds.values()) n += m.size;
    return n;
  }

  /** What to keep for the next session: the answers about files read, with the hashes those files had. */
  toJSON(): SavedAnswers {
    const out: SavedAnswers = { v: 1, hashes: {}, kinds: [], targets: [], asked: [] };
    const used = new Set<string>();
    for (const [file, m] of this.kinds) {
      if (!this.hashes.has(file)) continue;
      used.add(file);
      for (const [name, kind] of m) out.kinds.push([file, name, kind]);
    }
    for (const [k, to] of this.targets) {
      const [file, line, name] = k.split('\u0000');
      if (!this.hashes.has(file) || !this.hashes.has(to.file)) continue;
      used.add(file).add(to.file);
      out.targets.push([file, Number(line), name, to]);
    }
    for (const k of this.asked) {
      const [file, line, name, ask] = k.split('\u0000');
      if (!this.hashes.has(file)) continue;
      used.add(file);
      out.asked.push([file, Number(line), name, ask as Question['ask']]);
    }
    for (const f of used) out.hashes[f] = this.hashes.get(f)!;
    return out;
  }

  /**
   * Take back what an earlier session kept (`toJSON`); anything else (another version, damaged data) is ignored.
   * Each file is then `read` as it is analyzed: what was said about a file changed since is forgotten.
   */
  restore(saved: unknown): void {
    const s = saved as Partial<SavedAnswers> | undefined;
    if (!s || s.v !== 1 || typeof s.hashes !== 'object' || !s.hashes || !Array.isArray(s.kinds) || !Array.isArray(s.targets) || !Array.isArray(s.asked)) return;
    const hashes = s.hashes;
    const known = (f: unknown): f is string => typeof f === 'string' && typeof hashes[f] === 'string' && hashes[f] !== '';
    for (const f of Object.keys(hashes)) if (known(f)) this.hashes.set(f, hashes[f]);
    for (const k of s.kinds) if (Array.isArray(k) && known(k[0]) && typeof k[1] === 'string' && (k[2] === 'value' || k[2] === 'type')) this.setKind(k[0], k[1], k[2]);
    for (const t of s.targets) {
      if (!Array.isArray(t) || !known(t[0]) || typeof t[1] !== 'number' || typeof t[2] !== 'string') continue;
      const to = t[3];
      if (!to || !known(to.file) || typeof to.line !== 'number') continue;
      this.setTarget(t[0], t[1], t[2], { file: to.file, line: to.line, endLine: typeof to.endLine === 'number' ? to.endLine : to.line });
    }
    for (const a of s.asked) {
      if (!Array.isArray(a) || !known(a[0]) || typeof a[1] !== 'number' || typeof a[2] !== 'string' || (a[3] !== 'kind' && a[3] !== 'target')) continue;
      this.asked.add(questionKey({ file: a[0], line: a[1], name: a[2], ask: a[3] }));
    }
  }
}

function questionKey(q: Pick<Question, 'file' | 'line' | 'name' | 'ask'>): string {
  return `${q.file}\u0000${q.line}\u0000${q.name}\u0000${q.ask}`;
}

/** A position in a file: 0-based line and column (UTF-16, as editors count). */
export interface Position {
  line: number;
  col: number;
}

/**
 * A language server, as the analysis asks it. The extension implements it with VS Code's commands, so any installed
 * server for the language answers; `undefined` and empty answers mean "nothing to say (yet)".
 */
export interface LanguageOracle {
  /** The semantic token types at these positions of a file (`variable`, `class`, `macro` …). */
  tokenTypes(file: string, at: readonly Position[]): Promise<(string | undefined)[] | undefined>;
  /**
   * Where the name at this position is defined (or declared): workspace-relative file and 1-based line; null when it
   * is outside the workspace (a library), undefined when the server has nothing to say (yet).
   */
  definition(file: string, at: Position): Promise<{ file: string; line: number } | null | undefined>;
}

/** Semantic token types (LSP's and the servers' own) that name values, and those that name types. */
const VALUE_TOKENS = new Set(['variable', 'parameter', 'property', 'enumMember', 'function', 'method', 'macro', 'event', 'field', 'member', 'enumConstant', 'selfParameter', 'clsParameter']);
const TYPE_TOKENS = new Set(['class', 'struct', 'type', 'enum', 'interface', 'typeParameter', 'namespace', 'concept', 'typeAlias', 'union']);

/** What a semantic token type says a name is. */
export function tokenKind(type: string | undefined): NameKind | undefined {
  if (!type) return undefined;
  if (VALUE_TOKENS.has(type)) return 'value';
  if (TYPE_TOKENS.has(type)) return 'type';
  return undefined;
}

/**
 * LSP semantic tokens (5 numbers each: line delta, start delta, length, type index, modifiers) as positions with
 * their type's name from the legend.
 */
export function decodeTokens(data: ArrayLike<number>, types: readonly string[]): { line: number; col: number; len: number; type: string }[] {
  const out: { line: number; col: number; len: number; type: string }[] = [];
  let line = 0;
  let col = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    const dl = data[i];
    line += dl;
    col = dl ? data[i + 1] : col + data[i + 1];
    out.push({ line, col, len: data[i + 2], type: types[data[i + 3]] ?? '' });
  }
  return out;
}

/** The token type at a position, from decoded tokens. */
export function typeAt(tokens: readonly { line: number; col: number; len: number; type: string }[], at: Position): string | undefined {
  return tokens.find((t) => t.line === at.line && at.col >= t.col && at.col < t.col + t.len)?.type;
}

/** Columns where `name`'s last part is written on a line as a whole word (UTF-16 columns). */
export function columnsOf(text: string, name: string): number[] {
  const last = name.split(/::|\./).pop() ?? name;
  if (!last) return [];
  const out: number[] = [];
  const re = new RegExp(`(?<![\\w$])${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m.index);
  return out;
}

/** The most questions put to a server in one round: the rest wait for the next analysis. */
export const MAX_QUESTIONS = 2000;

/**
 * Puts the questions not yet answered to the server and records the answers in `book`. `lineText` gives the text of a
 * line (1-based) of a workspace file, to find the name's column. Returns how many answers were added; a question the
 * server had nothing to say about is put again next round (a server still indexing says nothing yet).
 */
export async function askAll(
  questions: readonly Question[],
  oracle: LanguageOracle,
  book: AnswerBook,
  lineText: (file: string, line: number) => string | undefined,
  o: { signal?: AbortSignal; max?: number } = {},
): Promise<number> {
  let added = 0;
  const todo = questions.filter((q) => !book.isDone(q)).slice(0, o.max ?? MAX_QUESTIONS);
  // kinds: one semantic tokens request per file
  const kinds = new Map<string, Question[]>();
  for (const q of todo) if (q.ask === 'kind') (kinds.get(q.file) ?? kinds.set(q.file, []).get(q.file)!).push(q);
  for (const [file, qs] of kinds) {
    if (o.signal?.aborted) return added;
    const at: Position[] = [];
    const owner: Question[] = [];
    for (const q of qs) {
      const text = lineText(file, q.line);
      for (const col of text === undefined ? [] : columnsOf(text, q.name)) {
        at.push({ line: q.line - 1, col });
        owner.push(q);
      }
    }
    if (!at.length) continue;
    const types = await oracle.tokenTypes(file, at);
    if (!types) continue;
    types.forEach((t, i) => {
      const k = tokenKind(t);
      const q = owner[i];
      if (!k || book.kindAt(file, q.name)) return;
      book.setKind(file, q.name, k);
      book.done(q);
      added++;
    });
  }
  // targets: one definition request per call
  for (const q of todo) {
    if (q.ask !== 'target') continue;
    if (o.signal?.aborted) return added;
    const text = lineText(q.file, q.line);
    const col = text === undefined ? undefined : columnsOf(text, q.name)[0];
    if (col === undefined) {
      book.done(q);
      continue;
    }
    const def = await oracle.definition(q.file, { line: q.line - 1, col });
    if (def === undefined) continue;
    book.done(q);
    if (def === null) continue; // a library's: the linker's reading stands
    book.setTarget(q.file, q.line, q.name, { file: def.file, line: def.line, endLine: def.line });
    added++;
  }
  return added;
}

/** How `askInRounds` asks, and what it does with the answers. */
export interface Rounds<G> {
  signal?: AbortSignal;
  /** The wait before each round (the first is usually 0): a server may still be indexing. */
  waitsMs: readonly number[];
  /** How long the caller waits for the first round's answers. */
  firstMs: number;
  /** Link again with the answers so far (undefined: not now). */
  relink(): G | undefined;
  /** Answers that came after the caller stopped waiting, linked in. */
  refined(g: G): void;
  log?(line: string): void;
}

/**
 * Put the questions to a server in rounds, further apart each time, until all are answered or the rounds are over.
 * Resolves as soon as the first round is over, or `firstMs` has passed: with the graph linked again with the first
 * round's answers when some came in time (the caller shows it, so the view opens on the picture it keeps), else
 * undefined. Every later answer is linked in and handed to `refined`. Rounds stop when `signal` aborts.
 */
export function askInRounds<G>(
  questions: readonly Question[],
  oracle: LanguageOracle,
  book: AnswerBook,
  lineText: (file: string, line: number) => string | undefined,
  o: Rounds<G>,
): Promise<G | undefined> {
  return new Promise((resolve) => {
    let waiting = true;
    const timer = setTimeout(() => stopWaiting(undefined), o.firstMs);
    function stopWaiting(g: G | undefined): boolean {
      if (!waiting) return false;
      waiting = false;
      clearTimeout(timer);
      resolve(g);
      return true;
    }
    const rounds = async () => {
      for (const [round, wait] of o.waitsMs.entries()) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        if (o.signal?.aborted) return;
        const open = questions.filter((q) => !book.isDone(q));
        if (!open.length) return;
        const added = await askAll(open, oracle, book, lineText, { signal: o.signal });
        if (o.signal?.aborted) return;
        o.log?.(`${added} of ${open.length} guesses answered`);
        const g = added ? o.relink() : undefined;
        // the first round's graph goes to the caller still waiting for it, not as a refinement
        if (round === 0 && stopWaiting(g)) continue;
        if (g !== undefined) o.refined(g);
      }
    };
    rounds()
      .catch((e) => o.log?.(String(e)))
      .finally(() => stopWaiting(undefined));
  });
}
