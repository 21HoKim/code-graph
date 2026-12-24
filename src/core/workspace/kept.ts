/**
 * What a session leaves to the next one (store.ts), so that a workspace opened again is not read again:
 *   - what was read of each file, written as it is read: it holds while the file has the time and size it had;
 *   - what language servers said, written after each round of questions;
 *   - the last graph, written when the session ends: where all it was made of is as it was, it is the graph of the
 *     workspace as it is now, and nothing is read, linked or asked before it is shown.
 *
 * What another version of the extension read or linked is not used: this one may do so otherwise.
 */
import * as crypto from 'crypto';
import { Packed } from '../../shared/pack';
import type { AnalysisSession, FilesRead } from '../analysis/analyze';
import type { Question } from '../analysis/langserver';
import type { CodeGraph } from '../analysis/model';
import type { Analysis } from './api';
import { Store, type Piece, type PieceRead } from './store';

const FACTS = 'files';
const ANSWERS = 'language-servers';
const GRAPH = 'graph';

/** The head of the first piece of FACTS, and part of GRAPH's: the version of the extension that made it. */
interface Made {
  by: string;
}

/** The head of each other piece of FACTS, whose bytes say what these files hold. */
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

/** So many files may have been read again before those kept are written anew, however few files there are. */
const SPARE = 200;

export class Kept {
  private readonly store: Store;
  /** How many files the pieces of FACTS are of, each as often as it was read. */
  private files = 0;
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
  }

  /** Gives a session what the last one knew, and keeps what it reads. */
  async restore(session: AnalysisSession): Promise<void> {
    const [answers, facts] = await Promise.all([this.store.read(ANSWERS), this.store.read(FACTS)]);
    const [first, ...pieces] = facts.pieces;
    const read = this.isOurs(first) ? pieces.map(readOf) : [];
    this.files = read.reduce((n, { files }) => n + files.length, 0);
    const told = answers.pieces[0]?.head as AnswersHead | undefined;
    session.restore(read, told?.said);
    this.answers = told && { id: told.id, edition: session.answers.edition };
    if (!this.isOurs(first) || !facts.whole) this.keepFacts(session);
    session.onRead = (some) => {
      this.files += some.files.length;
      void this.store.add(FACTS, pieceOf(some));
    };
  }

  private isOurs(piece: PieceRead | undefined): boolean {
    return (piece?.head as Made | undefined)?.by === this.version;
  }

  private keepFacts(session: AnalysisSession): void {
    const { version } = this;
    this.files = session.size;
    void this.store.write(
      FACTS,
      (function* (): Generator<Piece> {
        yield { head: { by: version } satisfies Made };
        for (const some of session.everythingRead()) yield pieceOf(some);
      })(),
    );
  }

  /** Files were read again: once most of what is kept is of how files were before, it is written anew. */
  tidy(session: AnalysisSession): void {
    if (this.files > 2 * session.size + SPARE) this.keepFacts(session);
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
    if (!questions || !this.isOurs(first)) return undefined;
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

const pieceOf = ({ files, bytes }: FilesRead): Piece => ({
  head: { files: files.map(({ rel, mtimeMs, size, hash }) => [rel, mtimeMs, size, hash]) } satisfies FilesHead,
  bytes,
});

const readOf = ({ head, bytes }: PieceRead): FilesRead => ({
  files: (head as FilesHead).files.map(([rel, mtimeMs, size, hash]) => ({ rel, mtimeMs, size, hash })),
  bytes,
});
