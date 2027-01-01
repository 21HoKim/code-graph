/**
 * What is kept of a workspace for the next session: files in a folder the editor has for that. A file is a row of
 * pieces, each with a digest of what is in it. One is written beside the one before and then takes its place, or a piece
 * is added at its end: a session that ends meanwhile leaves the old one whole, or a last piece that is cut off, and
 * whoever reads it is given the pieces before that.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** The head of each piece is plain data; who reads one checks what it says: another version may have written it. */
export interface Piece {
  head: unknown;
  /** What there is much of (shared/pack.ts). */
  bytes?: Uint8Array<ArrayBuffer>;
}

export type PieceRead = Required<Piece>;

/** A piece: the digest of the rest, how long the head and the bytes are, the head (JSON), the bytes. */
const DIGEST = 'sha256';
const DIGEST_BYTES = 32;
const START = DIGEST_BYTES + 2 * 4;
/** The head and the bytes begin where rows of numbers may (shared/pack.ts reads them where they are). */
const up = (n: number): number => (n + 7) & ~7;

export class Store {
  /** What is written comes one after the other. */
  private last: Promise<void> = Promise.resolve();
  private failed = false;

  /** Without a folder nothing is kept. */
  constructor(private readonly folder: string | undefined) {}

  /** The pieces kept under this name, and whether that is all there was: what follows a damaged one is lost. */
  async read(name: string): Promise<{ pieces: PieceRead[]; whole: boolean }> {
    const pieces: PieceRead[] = [];
    if (!this.folder) return { pieces, whole: true };
    let file: Uint8Array<ArrayBuffer>;
    try {
      file = await fs.promises.readFile(this.file(name));
    } catch {
      return { pieces, whole: true }; // none
    }
    let at = 0;
    for (let next = pieceAt(file, at); next; next = pieceAt(file, at)) {
      pieces.push(next.piece);
      at = next.end;
    }
    return { pieces, whole: at === file.length };
  }

  /** Keeps these pieces, and no others, under this name. They may be made one by one, as they are written. */
  write(name: string, pieces: Iterable<Piece>): Promise<void> {
    return this.inTurn(async () => {
      const file = this.file(name);
      await fs.promises.writeFile(`${file}.new`, partsOf(pieces));
      await fs.promises.rename(`${file}.new`, file);
    });
  }

  /** Keeps one more piece under this name. */
  add(name: string, piece: Piece): Promise<void> {
    return this.inTurn(() => fs.promises.writeFile(this.file(name), partsOf([piece]), { flag: 'a' }));
  }

  /** Over once all that was to be kept is written. That it cannot be is no failure: it is worked out anew. */
  written(): Promise<void> {
    return this.last;
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const { folder } = this;
    if (!folder) return this.last;
    return (this.last = this.last.then(async () => {
      // (what follows a piece that was cut off could not be read)
      if (this.failed) return;
      try {
        await fs.promises.mkdir(folder, { recursive: true });
        await work();
      } catch {
        this.failed = true; // no room, or not allowed to
      }
    }));
  }

  private file(name: string): string {
    return path.join(this.folder!, `${name}.kept`);
  }
}

function* partsOf(pieces: Iterable<Piece>): Generator<Uint8Array> {
  for (const { head, bytes = new Uint8Array() } of pieces) {
    const text = Buffer.from(JSON.stringify(head));
    const start = Buffer.alloc(START - DIGEST_BYTES + up(text.length));
    start.writeUInt32LE(text.length, 0);
    start.writeUInt32LE(bytes.length, 4);
    start.set(text, START - DIGEST_BYTES);
    const rest = new Uint8Array(up(bytes.length) - bytes.length);
    yield Buffer.concat([digestOf([start, bytes, rest]), start]);
    yield bytes;
    yield rest;
  }
}

function digestOf(parts: readonly Uint8Array[]): Buffer {
  const hash = crypto.createHash(DIGEST);
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** The piece that begins there; undefined at the end, and where there is no whole one. */
function pieceAt(file: Uint8Array<ArrayBuffer>, at: number): { piece: PieceRead; end: number } | undefined {
  if (at + START > file.length) return undefined;
  const lengths = Buffer.from(file.buffer, file.byteOffset + at + DIGEST_BYTES, START - DIGEST_BYTES);
  const [head, bytes] = [lengths.readUInt32LE(0), lengths.readUInt32LE(4)];
  const from = at + START;
  const end = from + up(head) + up(bytes);
  if (end > file.length) return undefined;
  if (!digestOf([file.subarray(at + DIGEST_BYTES, end)]).equals(file.subarray(at, at + DIGEST_BYTES))) return undefined;
  const text = Buffer.from(file.buffer, file.byteOffset + from, head).toString();
  const start = from + up(head);
  return { piece: { head: JSON.parse(text) as unknown, bytes: file.subarray(start, start + bytes) }, end };
}
