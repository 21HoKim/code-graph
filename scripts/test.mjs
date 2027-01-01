// Runs the unit and integration tests: node scripts/test.mjs [node --test options]
//
// Tests that measure time (`*.timing.test.ts`: shares of a run's wall-clock time) run after the others, one file at a
// time, so that the other tests' work does not count in what they measure. Every other file runs side by side.
//
// A file that is not done after `LIMIT_MS` fails: a program it started hangs.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const dir = 'out-test';
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => path.join(dir, f));
const timing = files.filter((f) => f.endsWith('.timing.test.js'));
const rest = files.filter((f) => !timing.includes(f));
const LIMIT_MS = 10 * 60_000;
const extra = process.argv.slice(2);
let status = 0;
for (const [group, opts] of [
  [rest, []],
  [timing, ['--test-concurrency=1']],
]) {
  if (!group.length) continue;
  const r = spawnSync(process.execPath, ['--test', `--test-timeout=${LIMIT_MS}`, ...opts, ...extra, ...group], { stdio: 'inherit' });
  status ||= r.status ?? 1;
}
process.exit(status);
