/**
 * What a session leaves to the next one (store.ts), so that a workspace opened again is not read again:
 *   - what was read of each file, written as it is read: it holds while the file has the time and size it had;
 *   - what language servers said, written after each round of questions;
 *   - the last graph, written when the session ends: where all it was made of is as it was, it is the graph of the
 *     workspace as it is now, and nothing is read, linked or asked before it is shown;
 *   - what compile checks found in each file, written after each check (verify/checks.ts).
 *
 * What another version of the extension read, linked or found is not used: this one may do so otherwise.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Packed } from '../../shared/pack';
import type { AnalysisSession, FilesRead } from '../analysis/analyze';
import type { Question } from '../analysis/langserver';
import type { CodeGraph } from '../analysis/model';
import type { ChecksFound, CompileChecks } from '../verify/checks';
import type { Analysis } from './api';
import { Store, type Piece, type PieceRead } from './store';

const FACTS = 'files';
const ANSWERS = 'language-servers';
const GRAPH = 'graph';
const CHECKS = 'compile-checks';

/** The head of the first piece of a `Growing`, and part of GRAPH's: the version of the extension that made it. */
interface Made {
  by: string;
}

/** The head of a piece of FACTS, whose bytes say what these files hold. */
interface FilesHead {
  files: [rel: string, mtimeMs: number, size: number, hash: string][];
}

interface AnswersHead {
  /** Another one whenever something else is said. */
  id: string;
  /** `AnswerBook.toJSON` */
  said: unknown;
}

/** A graph, and what there is to know of it without looking at it. */
export interface Linked {
  graph: Packed<CodeGraph>;
  /** What a language server could tell more exactly. */
  questions: Packed<readonly Question[]>;
  about: Pick<Analysis, 'partial' | 'families' | 'guesses'>;
  /** The files read for it. */
  read: readonly string[];
  /** All it was linked from (`AnalysisSession.madeOf`), and the answers (`AnswerBook.edition`). */
  madeOf: string;
  edition: number;
}

interface GraphHead extends Made, Pick<Linked, 'about' | 'read'> {
  /** A digest of all it was linked from, with the id of the answers. */
  of: string;
}

/** The head of a piece of CHECKS, whose bytes are the numbers of the files read. */
type ChecksHead = Omit<ChecksFound, 'read'>;

/** So many things may have been worked out again before what is kept of them is written anew, however few there are. */
const SPARE = 200;

/** What is kept of many things: pieces with some of them each, added as they are worked out. */
class Growing {
  /** How many things are in it, each as often as it was worked out. */
  private things = 0;

  constructor(
    private readonly store: Store,
    private readonly name: string,
    private readonly by: string,
  ) {}

  /** The pieces of the last session, unless they are of another version; `whole`: more can be added to them. */
  async read(thingsIn: (piece: PieceRead) => number): Promise<{ pieces: PieceRead[]; whole: boolean }> {
    const { pieces, whole } = await this.store.read(this.name);
    const [first, ...rest] = pieces;
    if (!isBy(first, this.by)) return { pieces: [], whole: false };
    this.things = rest.reduce((n, piece) => n + thingsIn(piece), 0);
    return { pieces: rest, whole };
  }

  add(piece: Piece, things: number): void {
    this.things += things;
    void this.store.add(this.name, piece);
  }

  /** Whether most of it is of how things were before, now that there are so many. */
  isMostlyOld(things: number): boolean {
    return this.things > 2 * things + SPARE;
  }

  /** Written anew, with all there is. The pieces may be made as they are written. */
  write(pieces: Iterable<Piece>, things: number): void {
    const { by } = this;
    this.things = things;
    void this.store.write(
      this.name,
      (function* (): Generator<Piece> {
        yield { head: { by } satisfies Made };
        yield* pieces;
      })(),
    );
  }
}

export class Kept {
  private readonly store: Store;
  private readonly facts: Growing;
  private readonly checks: Growing;
  /** The answers as they were written last. */
  private answers?: { id: string; edition: number };
  /** What the graph that is kept was linked from (`GraphHead.of`). */
  private of?: string;

  /** Without a folder nothing is kept. `version`: of the extension. */
  constructor(
    folder: string | undefined,
    private readonly version: string,
  ) {
    this.store = new Store(folder);
    this.facts = new Growing(this.store, FACTS, version);
    this.checks = new Growing(this.store, CHECKS, version);
  }

  /** Gives a session what the last one knew, and keeps what it reads. */
  async restore(session: AnalysisSession): Promise<void> {
    const [answers, facts] = await Promise.all([this.store.read(ANSWERS), this.facts.read(({ head }) => (head as FilesHead).files.length)]);
    const told = answers.pieces[0]?.head as AnswersHead | undefined;
    session.restore(facts.pieces.map(readOf), told?.said);
    this.answers = told && { id: told.id, edition: session.answers.edition };
    if (!facts.whole) this.keepFacts(session);
    session.onRead = (some) => this.facts.add(pieceOf(some), some.files.length);
  }

  private keepFacts(session: AnalysisSession): void {
    const pieces = function* () {
      for (const some of session.everythingRead()) yield pieceOf(some);
    };
    this.facts.write(pieces(), session.size);
  }

  /** Files were read again: once most of what is kept is of how files were before, it is written anew. */
  tidy(session: AnalysisSession): void {
    if (this.facts.isMostlyOld(session.size)) this.keepFacts(session);
  }

  /** Gives the compile checks what the last session found, and keeps what they find. */
  async restoreChecks(checks: CompileChecks): Promise<void> {
    const { pieces, whole } = await this.checks.read(({ head }) => (head as ChecksHead).units.length);
    checks.restore(pieces.map(foundOf));
    const all = () => this.checks.write([pieceOfChecks(checks.everything())], checks.size);
    if (!whole) all();
    checks.onChecked = (found) => {
      if (found) this.checks.add(pieceOfChecks(found), found.units.length);
      if (!found || this.checks.isMostlyOld(checks.size)) all();
    };
  }

  /** Language servers were asked. */
  keepAnswers({ answers }: AnalysisSession): void {
    const { edition } = answers;
    if (this.answers?.edition !== edition) this.answers = { id: crypto.randomUUID(), edition };
    // (as they are now, whatever is said until it is written)
    void this.store.write(ANSWERS, [{ head: { id: this.answers.id, said: answers.toJSON() } satisfies AnswersHead }]);
  }

  /** The graph kept, by what it was linked from: looked at only when that is what there is now (`isOf`). */
  async graph(): Promise<{ read: readonly string[]; isOf: (session: AnalysisSession) => Linked | undefined } | undefined> {
    const [first, questions] = (await this.store.read(GRAPH)).pieces;
    if (!questions || !isBy(first, this.version)) return undefined;
    const { of, read, about } = first.head as GraphHead;
    this.of = of;
    return {
      read,
      isOf: (session) => {
        const linked = { graph: Packed.from<CodeGraph>(first.bytes), questions: Packed.from<Question[]>(questions.bytes), about, read, madeOf: session.madeOf(), edition: session.answers.edition };
        return this.digestOf(session, linked) === of ? linked : undefined;
      },
    };
  }

  /** The session ends with this graph. */
  keepGraph(session: AnalysisSession, linked: Linked): void {
    // more was said since it was linked: it is not the graph of what is known now
    if (linked.edition !== session.answers.edition) return;
    if (session.answers.size && this.answers?.edition !== linked.edition) this.keepAnswers(session);
    const of = this.digestOf(session, linked);
    if (of === this.of) return;
    this.of = of;
    const { graph, questions, about, read } = linked;
    void this.store.write(GRAPH, [{ head: { by: this.version, of, read, about } satisfies GraphHead, bytes: graph.bytes }, { head: null, bytes: questions.bytes }]);
  }

  /** Over once all of it is written. */
  written(): Promise<void> {
    return this.store.written();
  }

  private digestOf({ answers }: AnalysisSession, { madeOf }: Linked): string {
    return crypto.createHash('sha256').update(JSON.stringify([madeOf, answers.size ? this.answers?.id : null])).digest('hex');
  }
}

const isBy = (piece: PieceRead | undefined, version: string): boolean => (piece?.head as Made | undefined)?.by === version;

/** The version of the extension, or of the command line tool: the script this is in and those it is given, as they were built or installed. */
export function versionOf({ wasmDir, parseWorker }: { wasmDir: string; parseWorker: string }): string {
  const parsers = fs.readdirSync(wasmDir).map((name) => path.join(wasmDir, name));
  return JSON.stringify(
    [__filename, parseWorker, ...parsers].map((file) => {
      const { mtimeMs, size } = fs.statSync(file);
      return [file, mtimeMs, size];
    }),
  );
}

const pieceOf = ({ files, bytes }: FilesRead): Piece => ({
  head: { files: files.map(({ rel, mtimeMs, size, hash }) => [rel, mtimeMs, size, hash]) } satisfies FilesHead,
  bytes,
});

const readOf = ({ head, bytes }: PieceRead): FilesRead => ({
  files: (head as FilesHead).files.map(([rel, mtimeMs, size, hash]) => ({ rel, mtimeMs, size, hash })),
  bytes,
});

const pieceOfChecks = ({ read, ...head }: ChecksFound): Piece => ({ head: head satisfies ChecksHead, bytes: new Uint8Array(read.buffer as ArrayBuffer) });

const foundOf = ({ head, bytes }: PieceRead): ChecksFound => ({ ...(head as ChecksHead), read: new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Uint32Array.BYTES_PER_ELEMENT) });
