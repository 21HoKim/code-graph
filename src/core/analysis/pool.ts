/**
 * Parses files on worker threads, several at once. A few files are parsed here, when no worker is running yet, and so is
 * whatever the workers cannot do. What is to be kept beyond this session comes from a worker as bytes (shared/pack.ts).
 */
import * as fs from 'fs';
import * as os from 'os';
import { Worker } from 'worker_threads';
import { talk, type Line } from '../../shared/calls';
import { Packed } from '../../shared/pack';
import { blankFacts, extractFile, loadParsers, type Parsers } from './extract';
import type { FileFacts } from './model';

export interface ParseJob {
  abs: string;
  rel: string;
  /** The file's text when it is not the one on disk (an older version from git). */
  text?: string;
}

/** Files read together, and what each of them holds, in the same order. */
export interface Batch<File = ParseJob> {
  files: readonly File[];
  facts: Packed<FileFacts[]>;
}

/** What a parse worker does (parseWorker.ts): says what each file holds, in the same order. */
export interface ParseCalls {
  parse(jobs: readonly ParseJob[]): Promise<FileFacts[]>;
  /** The same as bytes. */
  packed(jobs: readonly ParseJob[]): Promise<ArrayBuffer>;
}

export type Progress = (done: number, total: number) => void;

/** What there is to say of files while they are read. */
export interface Reading<File> {
  onProgress?: Progress;
  /**
   * Hears of each batch as soon as it was read, to keep its bytes: then the workers make them. Whoever only wants to know
   * what the files hold gets that as it is: the way over bytes is a tenth of the time a small program takes.
   */
  keep?: (batch: Batch<File>) => void;
}

interface Reader {
  worker: Worker;
  line: Line<ParseCalls>;
  /** Batches it has not answered yet. */
  batches: number;
}

/** Files a worker is given at once, and so the size of a batch. */
export const BATCH = 24;
/** Fewer files than this do not wait for a worker to start. */
const FEW = 12;
/** After this long with nothing to parse, one worker is kept for the next save and the others give their memory back. */
const REST_MS = 20_000;

export function defaultWorkerCount(requested?: number): number {
  if (requested && requested > 0) return Math.min(requested, 16);
  const cpus = os.cpus()?.length ?? 2;
  return Math.max(1, Math.min(4, cpus - 1));
}

export class ParsePool {
  private readers: Reader[] = [];
  private parsers?: Promise<Parsers>;
  private broken = false;
  private rest?: NodeJS.Timeout;

  constructor(
    private wasmDir: string,
    private workerScript: string | undefined,
    private size: number,
  ) {}

  /** What each file holds. */
  async parse(jobs: readonly ParseJob[], onProgress?: Progress): Promise<FileFacts[]> {
    return (await this.read(jobs, { onProgress })).flatMap((b) => b.facts.value);
  }

  /** The same, batch by batch. */
  async read<File extends ParseJob>(files: readonly File[], { onProgress, keep }: Reading<File> = {}): Promise<Batch<File>[]> {
    const batches = inBatches(files);
    const readers = files.length < FEW && !this.readers.length ? [] : this.readersFor(batches.length);
    const read = new Array<Batch<File>>(batches.length);
    let next = 0;
    let done = 0;
    const work = async (parse: (jobs: readonly ParseJob[]) => Promise<Packed<FileFacts[]>>) => {
      while (next < batches.length) {
        const i = next++;
        read[i] = { files: batches[i], facts: await parse(batches[i]) };
        done += batches[i].length;
        keep?.(read[i]);
        onProgress?.(done, files.length);
      }
    };
    const here = (jobs: readonly ParseJob[]) => this.parseHere(jobs);
    if (readers.length) {
      await Promise.all(readers.map((reader) => work((jobs) => this.ask(reader, jobs, !!keep).catch(() => here(jobs)))));
      this.restLater();
    } else await work(here);
    return read;
  }

  /** Has a worker ready for the next file, which else starts with the parsers being loaded. */
  getReady(): void {
    if (!this.readers.length) this.readersFor(1);
  }

  /** The workers there are, and as many more as there is work for; none where there can be none. */
  private readersFor(batches: number): readonly Reader[] {
    if (this.broken || !this.workerScript) return [];
    try {
      while (this.readers.length < Math.min(this.size, batches)) this.readers.push(this.start(this.workerScript));
    } catch {
      this.broken = true;
      return [];
    }
    return this.readers;
  }

  private async parseHere(jobs: readonly ParseJob[]): Promise<Packed<FileFacts[]>> {
    this.parsers ??= loadParsers(this.wasmDir);
    const parsers = await this.parsers;
    const facts: FileFacts[] = [];
    for (const job of jobs) facts.push(await parseOne(parsers, job));
    await new Promise((goOn) => setImmediate(goOn)); // whatever else is due here comes between two batches
    return Packed.of(facts);
  }

  dispose(): void {
    clearTimeout(this.rest);
    this.end(this.readers);
  }

  private start(script: string): Reader {
    const worker = new Worker(script, { workerData: { wasmDir: this.wasmDir } });
    const reader: Reader = { worker, line: talk<ParseCalls>(worker, () => ({})), batches: 0 };
    const gone = (why: Error) => {
      this.readers = this.readers.filter((r) => r !== reader);
      reader.line.hangUp(why);
    };
    worker.on('error', gone);
    worker.on('exit', () => gone(new Error('the parse worker ended')));
    worker.unref(); // idle workers must not keep the process alive…
    return reader;
  }

  private async ask(reader: Reader, jobs: readonly ParseJob[], asBytes: boolean): Promise<Packed<FileFacts[]>> {
    if (!reader.batches++) reader.worker.ref(); // …but busy ones must
    const { theirs } = reader.line;
    try {
      return asBytes ? Packed.from(new Uint8Array(await theirs.packed(jobs))) : Packed.of(await theirs.parse(jobs));
    } finally {
      if (!--reader.batches) reader.worker.unref();
    }
  }

  private restLater(): void {
    clearTimeout(this.rest);
    this.rest = setTimeout(() => {
      if (this.readers.every((r) => !r.batches)) this.end(this.readers.slice(1));
    }, REST_MS).unref();
  }

  private end(readers: readonly Reader[]): void {
    this.readers = this.readers.filter((r) => !readers.includes(r));
    for (const r of readers) void r.worker.terminate();
  }
}

/** Files as they are read together. */
export function inBatches<T>(files: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < files.length; i += BATCH) out.push(files.slice(i, i + BATCH));
  return out;
}

export async function parseOne(parsers: Parsers, job: ParseJob): Promise<FileFacts> {
  let text: string;
  try {
    text = job.text ?? fs.readFileSync(job.abs, 'utf8');
  } catch (e) {
    return { ...blankFacts(job.rel), error: String((e as Error)?.message ?? e) };
  }
  return extractFile(parsers, job.rel, text);
}
