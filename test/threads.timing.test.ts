/**
 * What tracing costs a program with several threads: about what it costs one with a single thread. Python runs one
 * thread at a time, so all threads together get through as much as one alone; a lock the tracer takes for each event
 * breaks that (a thread set aside while it holds one stops the others, and they then hand it round at every call).
 * C and C++ threads keep their events to themselves (runtime/c/cg_trace.c). Timing test: see scripts/test.mjs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { detectToolchain } from '../src/core/verify/toolchain';

const ROOT = path.resolve(__dirname, '..');
const tc = detectToolchain();

/** `threads.py <what> <n>`: n threads do it over and over for a while; prints how often they did in all, per second. */
const PROGRAM = `import sys
import tempfile
import threading
import time


def add(a, b):
    return a + b


def calls(k):
    n = 0
    while not ended.is_set():
        for _ in range(20):
            add(n, 1)
        n += 20
    done[k] = n


def writes(k):
    n = 0
    with tempfile.TemporaryFile("w") as f:
        while not ended.is_set():
            for _ in range(20):
                f.write("x")
            n += 20
    done[k] = n


if __name__ == "__main__":
    what = {"calls": calls, "writes": writes}[sys.argv[1]]
    done = [0] * int(sys.argv[2])
    ended = threading.Event()
    threads = [threading.Thread(target=what, args=(k,)) for k in range(len(done))]
    began = time.monotonic()
    for t in threads:
        t.start()
    time.sleep(0.6)
    ended.set()
    for t in threads:
        t.join()
    print(sum(done) / (time.monotonic() - began))
`;

describe('several threads get through as much as one when they are traced (Python)', () => {
  for (const what of ['calls', 'writes']) {
    it(what, { skip: !tc.python && 'no Python' }, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-threads-'));
      fs.writeFileSync(path.join(dir, 'threads.py'), PROGRAM);
      const tracer = path.join(ROOT, 'runtime', 'python', 'cg_tracer.py');
      const perSecond = (n: number, round: number) => {
        const out = path.join(dir, `${n}-${round}.jsonl`);
        const r = spawnSync(tc.python!, ['-X', 'utf8', tracer, '--root', dir, '--out', out, '--max-events', '100000000', path.join(dir, 'threads.py'), what, String(n)], { encoding: 'utf8', timeout: 60_000 });
        assert.equal(r.status, 0, r.stderr);
        fs.rmSync(out);
        return Number(r.stdout);
      };
      // the best of three each, in turns: what the machine does besides hits both alike
      const best = [0, 0];
      for (let round = 0; round < 3; round++) for (const [i, n] of [1, 4].entries()) best[i] = Math.max(best[i], perSecond(n, round));
      // about 0.9 (0.1 to 0.3 with a lock taken for each)
      assert.ok(best[1] > 0.5 * best[0], `${what} per second with 1 thread and with 4: ${best.map(Math.round).join(', ')}`);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
  }
});
