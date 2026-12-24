/**
 * Parses files on worker threads, several at once. A few files are parsed here, when no worker is running yet, and so is
 * whatever the workers cannot do.
 */
import * as fs from 'fs';
import * as os from 'os';
import { Worker } from 'worker_threads';
import { talk, type Line } from '../../shared/calls';
import { blankFacts, extractFile, loadParsers, type Parsers } from './extract';
import type { FileFacts } from './model';

export interface ParseJob {
  abs: string;
  rel: string;
  /** The file's text when it is not the one on disk (an older version from git). */
  text?: string;
}

/** What a parse worker does (parseWorker.ts). */
export interface ParseCalls {
  parse(jobs: ParseJob[]): Promise<FileFacts[]>;
}

export type Progress = (done: number, total: number) => void;

interface Reader {
  worker: Worker;
  line: Line<ParseCalls>;
  /** Batches it has not answered yet. */
  batches: number;
}

/** Files a worker is given at once. */
const BATCH = 24;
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

  async parse(jobs: ParseJob[], onProgress?: Progress): Promise<FileFacts[]> {
    if (!jobs.length) return [];
    if (this.broken || !this.workerScript || this.size <= 0 || (jobs.length < FEW && !this.readers.length)) return this.parseHere(jobs, onProgress);
    const batches: ParseJob[][] = [];
    for (let i = 0; i < jobs.length; i += BATCH) batches.push(jobs.slice(i, i + BATCH));
    try {
      while (this.readers.length < Math.min(this.size, batches.length)) this.readers.push(this.start(this.workerScript));
    } catch {
      this.broken = true;
      return this.parseHere(jobs, onProgress);
    }
    const results = new Array<FileFacts[]>(batches.length);
    let next = 0;
    let done = 0;
    const work = async (reader: Reader): Promise<void> => {
      while (next < batches.length) {
        const i = next++;
        results[i] = await this.ask(reader, batches[i]).catch(() => this.parseHere(batches[i]));
        done += batches[i].length;
        onProgress?.(done, jobs.length);
      }
    };
    await Promise.all(this.readers.map(work));
    this.restLater();
    return results.flat();
  }

  private async parseHere(jobs: ParseJob[], onProgress?: Progress): Promise<FileFacts[]> {
    this.parsers ??= loadParsers(this.wasmDir);
    const parsers = await this.parsers;
    const out: FileFacts[] = [];
    for (let i = 0; i < jobs.length; i++) {
      out.push(await parseOne(parsers, jobs[i]));
      if (i % 16 === 15) {
        onProgress?.(i + 1, jobs.length);
        await new Promise((r) => setImmediate(r)); // stay responsive
      }
    }
    onProgress?.(jobs.length, jobs.length);
    return out;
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

  private async ask(reader: Reader, jobs: ParseJob[]): Promise<FileFacts[]> {
    if (!reader.batches++) reader.worker.ref(); // …but busy ones must
    try {
      return await reader.line.theirs.parse(jobs);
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

export async function parseOne(parsers: Parsers, job: ParseJob): Promise<FileFacts> {
  let text: string;
  try {
    text = job.text ?? fs.readFileSync(job.abs, 'utf8');
  } catch (e) {
    return { ...blankFacts(job.rel), error: String((e as Error)?.message ?? e) };
  }
  return extractFile(parsers, job.rel, text);
}
