/** Worker-thread entry: receives batches of files, returns FileFacts. */
import { parentPort, workerData } from 'worker_threads';
import { loadParsers } from './extract';
import type { FileFacts } from './model';
import { parseOne, type ParseJob } from './pool';

const parsers = loadParsers((workerData as { wasmDir: string }).wasmDir);

interface Batch {
  id: number;
  jobs: ParseJob[];
}

async function answer(msg: Batch): Promise<void> {
  try {
    const p = await parsers;
    const facts: FileFacts[] = [];
    for (const j of msg.jobs) facts.push(await parseOne(p, j));
    parentPort!.postMessage({ id: msg.id, facts });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, error: String((e as Error)?.stack ?? e) });
  }
}

// a batch that cannot even be answered with its error fails the worker, which the pool sees
parentPort?.on('message', (msg: Batch) => void answer(msg));
