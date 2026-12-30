/**
 * Counts the steps of the tasks of a bundle (test/host-work.ts): the calls of functions, and the turns of loops after
 * the first. JavaScript has no counter of instructions; V8 counts for coverage how often each function and each block
 * of it ran, exactly, which says the same on every machine and every time.
 *
 *   node --no-opt scripts/lint/steps.mjs <bundle.cjs> <argument for tasks()>      prints { of: { what: thousand steps } }
 *
 * `--no-opt`: a call V8 has built into the caller to make it faster is not counted any more.
 */
import { Session } from 'node:inspector/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';

const [bundle, ...args] = process.argv.slice(2);
const file = path.resolve(bundle);
// the environment is another one on every machine, in a terminal and in CI: only what programs are found and started by is left
const NEEDED = /^(PATH|LD_LIBRARY_PATH|SYSTEMROOT|HOME|USERPROFILE|TMPDIR|TEMP|TMP)$/i;
for (const name of Object.keys(process.env)) if (!NEEDED.test(name)) delete process.env[name];
const session = new Session();
session.connect();
await session.post('Profiler.enable');
// before the bundle is loaded: what is compiled without coverage has no blocks to count
await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
const { tasks } = createRequire(import.meta.url)(file);

/**
 * The steps in a function since the last count. Its first range is the function, the others the blocks in it, each
 * inside those before it that reach further: a block that ran more often than what it is in is the body of a loop, and
 * ran on that many turns. (V8 leaves out a block that ran as often as what it is in: no turn more.)
 */
function stepsIn(ranges) {
  const around = [];
  let steps = 0;
  for (const r of ranges) {
    while (around.length && around[around.length - 1].endOffset <= r.startOffset) around.pop();
    steps += around.length ? Math.max(0, r.count - around[around.length - 1].count) : r.count;
    around.push(r);
  }
  return steps;
}

/** The steps taken since this was last asked. */
async function taken() {
  const { result } = await session.post('Profiler.takePreciseCoverage');
  return result.filter((script) => script.url.endsWith(path.basename(file))).reduce((n, script) => n + script.functions.reduce((m, f) => m + stepsIn(f.ranges), 0), 0);
}

const counts = new Map();
/** (Few are told to the step: rounded, a few more could look like a twentieth more, which fails.) */
const inThousands = (steps) => (steps < 10_000 ? steps / 1000 : Math.round(steps / 100) / 10);
for await (const { of, what, run, held } of tasks(...args)) {
  if (!counts.has(of)) counts.set(of, new Map());
  const counted = counts.get(of);
  await taken();
  const work = await run();
  let steps = await taken();
  if (held) {
    // work in slices: all of it, and the most in one of them
    let most = 0;
    for (let done = false; !done; ) {
      ({ done } = work.next());
      const slice = await taken();
      steps += slice;
      most = Math.max(most, slice);
    }
    counted.set(held, Math.max(counted.get(held) ?? 0, inThousands(most)));
  }
  counted.set(what, inThousands(steps));
}
console.log(JSON.stringify(Object.fromEntries([...counts].map(([of, done]) => [of, Object.fromEntries(done)]))));
