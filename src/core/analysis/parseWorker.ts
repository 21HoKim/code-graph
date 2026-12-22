/** Worker-thread entry: receives batches of files, returns FileFacts. */
import { parentPort, workerData } from 'worker_threads';
import { loadParsers } from './extract';
import { parseOne, type ParseJob } from './pool';

const parsers = loadParsers((workerData as { wasmDir: string }).wasmDir);

interface Batch {
  id: number;
  jobs: ParseJob[];
}

async function answer(msg: Batch): Promise<void> {
  try {
    const p = await parsers;
    parentPort!.postMessage({ id: msg.id, facts: msg.jobs.map((j) => parseOne(p, j)) });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, error: String((e as Error)?.stack ?? e) });
  }
}

// a batch that cannot even be answered with its error fails the worker, which the pool sees
parentPort?.on('message', (msg: Batch) => void answer(msg));
