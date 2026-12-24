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
import { LANGS } from '../../shared/langs';
import { push } from '../../shared/table';
import type { FileFacts, Lang, Loc, RawCall, RawEntity } from './model';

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

/** The answers the linker reads (link/cc.ts `isCall`, link/index.ts `toldTarget`). */
export interface Answers {
  /** What `name` written in `file` is, if a server said. */
  kindAt(file: string, name: string): NameKind | undefined;
  /** Where the call of `name` on that line goes, if a server said: its definition or declaration. */
  targetAt(file: string, line: number, name: string): Loc | undefined;
  /** The question need not be put (again). An answer that stands since before its files changed is to be confirmed. */
  isDone(q: Question): boolean;
}

/** The name of a call in the question where it goes, and in the answer: as written (`send`, `net::Router`). */
export function callName(c: RawCall, lang: Lang): string {
  return c.form === 'qualified' && c.qualifier?.length ? [...c.qualifier, c.name].join(LANGS[lang].separator) : c.name;
}

/** An answer book as kept between sessions (`AnswerBook.toJSON` / `restore`): plain data, file by file. */
export interface SavedAnswers {
  v: 1;
  files: Record<string, { hash: string; kinds: [name: string, kind: NameKind][]; targets: [at: string, to: Loc][]; answered: string[] }>;
}

/** What was said of the names written in a file. */
interface Said {
  /** Of the file as it was then (FileFacts.hash); '' when that is not known. */
  hash: string;
  kinds: Map<string, NameKind>;
  /** Where the call of a name on a line goes, by `callAt`. */
  targets: Map<string, Loc>;
  /** How many times a question was put, by `questionAt`; `ANSWERED`: not to be put again. */
  put: Map<string, number>;
}

const ANSWERED = Infinity;
const callAt = (line: number, name: string): string => `${line} ${name}`;
const questionAt = (q: Pick<Question, 'ask' | 'line' | 'name'>): string => `${q.ask} ${callAt(q.line, q.name)}`;

/**
 * What language servers said, file by file, and how often each question was put. It holds while a file has the content
 * it had then: an unchanged file is never asked about again, not after a save that changed nothing, nor in the next
 * session (`toJSON` / `restore`).
 *
 * A file that changed is asked about anew, and until a server answers what it said before stands: most of a file is
 * what it was before a save, only on other lines, and the graph of a saved file is not to fall back to guesses.
 */
export class AnswerBook implements Answers {
  private readonly files = new Map<string, Said>();
  /** Goes up whenever it says something else than before, for a graph linked with it to be told from the next one. */
  edition = 0;
  /** When questions were put for the first time, the second … (`performance.now()`), the last of each. */
  private readonly last: number[] = [];

  kindAt(file: string, name: string): NameKind | undefined {
    return this.files.get(file)?.kinds.get(name);
  }

  targetAt(file: string, line: number, name: string): Loc | undefined {
    return this.files.get(file)?.targets.get(callAt(line, name));
  }

  private of(file: string): Said {
    let said = this.files.get(file);
    if (!said) this.files.set(file, (said = { hash: '', kinds: new Map(), targets: new Map(), put: new Map() }));
    return said;
  }

  /** A server said what a name is. Whether that is news. */
  setKind(file: string, name: string, kind: NameKind): boolean {
    const { kinds } = this.of(file);
    if (kinds.get(name) === kind) return false;
    kinds.set(name, kind);
    this.edition++;
    return true;
  }

  /** A server said where a call goes; undefined: to nothing in the workspace. Whether that is news. */
  setTarget(file: string, line: number, name: string, to: Loc | undefined): boolean {
    const { targets } = this.of(file);
    const at = callAt(line, name);
    const before = targets.get(at);
    if (to) targets.set(at, to);
    else targets.delete(at);
    const news = before?.file !== to?.file || before?.line !== to?.line;
    if (news) this.edition++;
    return news;
  }

  /** The question was put and answered, or cannot be put: not asked again while its file is as it is. */
  done(q: Question): void {
    this.of(q.file).put.set(questionAt(q), ANSWERED);
  }

  isDone(q: Question): boolean {
    return this.timesPut(q) === ANSWERED;
  }

  /** The question was put, and the server had nothing to say (yet). */
  unanswered(q: Question): void {
    const times = this.timesPut(q) + 1;
    this.of(q.file).put.set(questionAt(q), times);
    this.last[times] = performance.now();
  }

  private timesPut(q: Question): number {
    return this.files.get(q.file)?.put.get(questionAt(q)) ?? 0;
  }

  /**
   * The questions to put next, and in how many milliseconds: of those still open the ones put least often, together,
   * `waitsMs` after the last of them was put (the first number: before a question is put at all). A question put as many
   * times as there are waits is let be until its file changes.
   */
  next(questions: readonly Question[], waitsMs: readonly number[]): { ask: Question[]; inMs: number } | undefined {
    let least = waitsMs.length;
    let ask: Question[] = [];
    for (const q of questions) {
      const times = this.timesPut(q);
      if (times >= waitsMs.length || times > least) continue;
      if (times < least) [least, ask] = [times, []];
      ask.push(q);
    }
    if (!ask.length) return undefined;
    const since = least ? performance.now() - this.last[least] : 0;
    return { ask: ask.slice(0, MAX_QUESTIONS), inMs: Math.max(0, waitsMs[least] - since) };
  }

  /** These files were read (again), `before` being what was read of one the time before, `now` then all it holds now. */
  read(files: readonly ({ now: FileFacts; before?: FileFacts } | { now: Pick<FileFacts, 'path' | 'hash'>; before?: undefined })[]): void {
    const changes = new Map<string, Changes | undefined>();
    for (const { now, before } of files) {
      const said = this.of(now.path);
      if (now.hash && said.hash === now.hash) continue;
      changes.set(now.path, before && before.hash === said.hash ? new Changes(before, now) : undefined);
      said.hash = now.hash;
    }
    this.follow(changes);
  }

  /** Forget the files not in `live` (no longer analyzed), and what goes into them. */
  keepOnly(live: ReadonlySet<string>): void {
    const gone = [...this.files.keys()].filter((file) => !live.has(file));
    this.follow(new Map(gone.map((file) => [file, undefined])));
    for (const file of gone) this.files.delete(file);
  }

  clear(): void {
    this.files.clear();
    this.edition++;
  }

  /** Files changed, or (undefined) are no longer known as they were: what was said is found again where it is now. */
  private follow(changes: ReadonlyMap<string, Changes | undefined>): void {
    if (!changes.size) return;
    this.edition++;
    for (const [file, change] of changes) {
      const said = this.of(file);
      said.put.clear();
      if (!change) said.kinds.clear();
      const targets = new Map<string, Loc>();
      for (const [at, to] of said.targets) {
        const now = change?.call(at);
        if (now) targets.set(now, to);
      }
      said.targets = targets;
    }
    for (const said of this.files.values())
      for (const [at, to] of said.targets) {
        if (!changes.has(to.file)) continue;
        const change = changes.get(to.file);
        const now = change?.place(to);
        if (now) said.targets.set(at, now);
        else said.targets.delete(at);
        // a file that defines something else now may have what the call means instead
        if (!change?.definesTheSame) said.put.delete(`target ${at}`);
      }
  }

  get size(): number {
    let n = 0;
    for (const { kinds, targets } of this.files.values()) n += kinds.size + targets.size;
    return n;
  }

  /** What to keep for the next session: what was said of the files whose content is known. */
  toJSON(): SavedAnswers {
    const files: SavedAnswers['files'] = {};
    for (const [file, { hash, kinds, targets, put }] of this.files) {
      if (!hash) continue;
      const answered = [...put].flatMap(([q, times]) => (times === ANSWERED ? [q] : []));
      if (kinds.size || targets.size || answered.length) files[file] = { hash, kinds: [...kinds], targets: [...targets], answered };
    }
    // a file that calls go into is needed with its hash, to tell whether they still do
    for (const { targets } of Object.values(files)) for (const [, { file }] of targets) files[file] ??= { hash: this.of(file).hash, kinds: [], targets: [], answered: [] };
    return { v: 1, files };
  }

  /**
   * Take back what an earlier session kept (`toJSON`); anything else (another version, damaged data) is ignored.
   * Each file is then `read` as it is analyzed: what was said of one that changed since is forgotten.
   */
  restore(saved: unknown): void {
    if (!isSaved(saved)) return;
    this.edition++;
    for (const [file, { hash, kinds, targets, answered }] of Object.entries(saved.files))
      this.files.set(file, { hash, kinds: new Map(kinds), targets: new Map(targets), put: new Map(answered.map((q) => [q, ANSWERED])) });
  }
}

/** Whether these are answers as `toJSON` writes them: they come from a file, to which anything may have happened. */
function isSaved(x: unknown): x is SavedAnswers {
  try {
    const { v, files } = x as SavedAnswers;
    return (
      v === 1 &&
      Object.values(files).every(
        ({ hash, kinds, targets, answered }) =>
          typeof hash === 'string' &&
          kinds.every(([name, kind]) => typeof name === 'string' && (kind === 'value' || kind === 'type')) &&
          targets.every(([at, to]) => typeof at === 'string' && typeof to.file === 'string' && typeof to.line === 'number' && typeof to.endLine === 'number') &&
          answered.every((q) => typeof q === 'string'),
      )
    );
  } catch {
    return false; // something in it has not even the parts asked for
  }
}

/**
 * Where the calls and definitions of a file are now that it was read again. They are known by what does not change as
 * lines are written above them: a definition by its name, a call by its name, the function it is in and which one of
 * that name it is there.
 */
class Changes {
  /** Which call was where, and where which is. */
  private readonly was: ReadonlyMap<string, string>;
  private readonly is: ReadonlyMap<string, string>;
  private readonly now: ReadonlyMap<string, RawEntity>;
  /** The file defines what it did: what is called there from other files is the same. */
  readonly definesTheSame: boolean;

  constructor(
    private readonly before: FileFacts,
    now: FileFacts,
  ) {
    this.was = new Map(callsOf(before).map(([call, at]) => [at, call]));
    this.is = new Map(callsOf(now));
    this.now = new Map(now.entities.map((e) => [e.key, e]));
    this.definesTheSame = now.entities.length === before.entities.length && before.entities.every((e) => this.now.has(e.key));
  }

  /** Where a call is now (`callAt`). */
  call(at: string): string | undefined {
    return this.is.get(this.was.get(at) ?? '');
  }

  /** Where the innermost function or class around a place is now. */
  place({ file, line }: Loc): Loc | undefined {
    let around: RawEntity | undefined;
    for (const e of this.before.entities) if (e.line <= line && line <= e.endLine && !(around && around.line > e.line)) around = e;
    const now = around && this.now.get(around.key);
    if (!now) return undefined;
    const at = Math.min(now.endLine, now.line + line - around!.line);
    return { file, line: at, endLine: at };
  }
}

/** The calls of a file, by what each is known by, and where it is (`callAt`). */
function callsOf(f: FileFacts): [call: string, at: string][] {
  const counts = new Map<string, number>();
  return f.calls.map((c) => {
    const name = callName(c, f.lang);
    const inIt = `${c.caller}\u0000${name}`;
    const n = (counts.get(inIt) ?? 0) + 1;
    counts.set(inIt, n);
    return [`${inIt}\u0000${n}`, callAt(c.line, name)];
  });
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

/** The most questions put to a server in one round: the others follow in the next. */
export const MAX_QUESTIONS = 2000;
/**
 * How many places a server is asked about at the same time: some, not to wait for each answer to come all its way; few,
 * as it answers them one after the other, and what the user has to ask it (a completion) comes after them.
 */
const AT_ONCE = 4;

/**
 * Puts the questions to the server and records the answers in `book`. `lineText` gives the text of a line (1-based) of a
 * workspace file, to find the name's column. Returns how many answers say something new.
 */
export async function askAll(
  questions: readonly Question[],
  oracle: LanguageOracle,
  book: AnswerBook,
  lineText: (file: string, line: number) => string | undefined,
  signal?: AbortSignal,
): Promise<number> {
  let news = 0;
  const placesOf = (q: Question): Position[] => {
    const text = lineText(q.file, q.line);
    return text === undefined ? [] : columnsOf(text, q.name).map((col) => ({ line: q.line - 1, col }));
  };

  // (what is said once the files were read again is of how they were: not recorded)
  const askKinds = async (file: string, qs: readonly Question[]) => {
    const places = qs.flatMap((q) => placesOf(q).map((at) => ({ q, at })));
    const types = places.length ? await oracle.tokenTypes(file, places.map((p) => p.at)) : [];
    if (signal?.aborted) return;
    const said = new Map<string, NameKind>();
    types?.forEach((type, i) => {
      const kind = tokenKind(type);
      const { q } = places[i];
      if (!kind) return;
      book.done(q);
      if (!said.has(q.name)) said.set(q.name, kind);
    });
    for (const [name, kind] of said) if (book.setKind(file, name, kind)) news++;
    for (const q of qs) if (!book.isDone(q)) book.unanswered(q);
  };
  const askTarget = async (q: Question) => {
    const [at] = placesOf(q);
    if (!at) return book.done(q);
    const def = await oracle.definition(q.file, at);
    if (signal?.aborted) return;
    if (def === undefined) return book.unanswered(q);
    book.done(q);
    // (a library's: the linker's reading stands)
    if (book.setTarget(q.file, q.line, q.name, def ? { ...def, endLine: def.line } : undefined)) news++;
  };

  // what names are: one request for all of a file
  const kinds = new Map<string, Question[]>();
  for (const q of questions) if (q.ask === 'kind') push(kinds, q.file, q);
  const targets = questions.filter((q) => q.ask === 'target');
  const requests = [...[...kinds].map(([file, qs]) => () => askKinds(file, qs)), ...targets.map((q) => () => askTarget(q))].values();
  const some = async () => {
    for (const request of requests) {
      if (signal?.aborted) return;
      await request();
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, some));
  return news;
}

/** How `askInRounds` asks, and what it does with the answers. */
export interface Rounds<G> {
  signal?: AbortSignal;
  /** The wait before a question is put, the first time (usually none), the second …: a server may still be indexing. */
  waitsMs: readonly number[];
  /** How long the caller waits for the first round's answers. */
  firstMs: number;
  /** A round is over: what `book` holds has changed. */
  asked?(): void;
  /** Link again with the answers so far. */
  relink(): G;
  /** Answers that came after the caller stopped waiting, linked in. */
  refined(g: G): void;
  log?(line: string): void;
}

/**
 * Put the questions to a server in rounds (`AnswerBook.next`), until all are answered or were put often enough.
 * Resolves as soon as the first round is over, or `firstMs` has passed: with the graph linked again with the first
 * round's answers when some came in time (the caller shows it, so the view opens on the picture it keeps), else
 * undefined. Every later answer that says something new is linked in and handed to `refined`. When `signal` aborts, the
 * rounds stop and the caller waits no longer; asked again with the same book, they go on where they were.
 */
export function askInRounds<G>(
  questions: readonly Question[],
  oracle: LanguageOracle,
  book: AnswerBook,
  lineText: (file: string, line: number) => string | undefined,
  o: Rounds<G>,
): Promise<G | undefined> {
  const { signal } = o;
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
    signal?.addEventListener('abort', () => stopWaiting(undefined), { once: true });
    const rounds = async () => {
      for (let round = book.next(questions, o.waitsMs); round; round = book.next(questions, o.waitsMs)) {
        const { ask, inMs } = round;
        if (inMs) {
          stopWaiting(undefined);
          await new Promise((r) => setTimeout(r, inMs));
        }
        if (signal?.aborted) return;
        const news = await askAll(ask, oracle, book, lineText, signal);
        if (signal?.aborted) return;
        o.asked?.();
        o.log?.(`${ask.length} guesses put, ${news} answers new`);
        const g = news ? o.relink() : undefined;
        // the first round's graph goes to the caller still waiting for it, not as a refinement
        if (!stopWaiting(g) && g !== undefined) o.refined(g);
      }
    };
    rounds()
      .catch((e: unknown) => o.log?.(String(e)))
      .finally(() => stopWaiting(undefined));
  });
}
