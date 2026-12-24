/** A parse worker (pool.ts): reads the files it is given, a batch at a time. */
import { parentPort, workerData } from 'worker_threads';
import { talk } from '../../shared/calls';
import { pack } from '../../shared/pack';
import { loadParsers } from './extract';
import type { FileFacts } from './model';
import { parseOne, type ParseCalls } from './pool';

const loading = loadParsers((workerData as { wasmDir: string }).wasmDir);

talk<object, ParseCalls>(parentPort!, () => ({
  async parse(jobs) {
    const parsers = await loading;
    const facts: FileFacts[] = [];
    for (const job of jobs) facts.push(await parseOne(parsers, job));
    return pack(facts);
  },
}));
