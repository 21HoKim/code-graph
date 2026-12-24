// How quick the work outside the view is, in every language, compared with the base branch: reading and linking a
// workspace, and a program that runs while it is traced. Both sides do the same with the same files, taking turns on
// one machine (compare.mjs).
//
//   node test/host-perf.mjs <base repository> <repository> <report-dir> [--allow] [--runs N]
//
// Both repositories are built (`npm run build`). Writes report-dir/host.md and host.json, and exits 1 when something
// got slower than on the base by more than the tolerance (unless --allow, which CI passes when the pull request has the
// `perf-change` label) or passed its limit, which no label lifts: far above what it takes, as machines differ.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { judge, LEAST, report as write } from './compare.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULES = 400;
/** The calls a traced program times at once. */
const CALLS = 10_000;
/** What a call may cost at most (ns), written to the trace or only counted: about three times what it does, as machines differ. */
const MOST = { built: { written: 2_500, counted: 600 }, interpreted: { written: 33_000, counted: 11_000 } };
/** The threads that make them at once. */
const THREADS = 4;
/** The messages it times at once, and what sending and receiving one may cost at most (ns), the system's part included. */
const MESSAGES = 5_000;
const MOST_MESSAGE = 50_000;

const args = process.argv.slice(2);
const allow = args.includes('--allow');
const ri = args.indexOf('--runs');
const runs = ri >= 0 ? Number(args[ri + 1]) : 3;
const [base, here, out] = args.filter((a, i) => !a.startsWith('--') && (ri < 0 || i !== ri + 1));
if (!base || !here || !out) {
  console.error('usage: node test/host-perf.mjs <base repository> <repository> <report-dir> [--allow] [--runs N]');
  process.exit(2);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-host-perf-'));
const results = [];

function cli(repo, ...argv) {
  const r = spawnSync(process.execPath, [path.join(repo, 'dist', 'cli.js'), ...argv], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cli.js ${argv.join(' ')}: ${r.stderr || r.stdout}`);
}

/** Measures one thing on both sides, `runs` times in turns, and judges it. */
function compare(name, measure, judged) {
  const got = { before: [], after: [] };
  const errors = [];
  for (let r = 0; r < runs; r++)
    for (const [side, repo] of [
      ['before', base],
      ['after', here],
    ]) {
      try {
        got[side].push(measure(repo));
      } catch (err) {
        errors.push(String(err).split('\n').slice(0, 3).join(' '));
      }
    }
  results.push(judge({ name, ...got, says: LEAST, errors, ...judged }));
}

try {
  // the made-up programs of the counts (programs.ts), larger
  const programs = path.join(work, 'programs.mjs');
  await esbuild.build({ absWorkingDir: ROOT, entryPoints: ['test/programs.ts'], outfile: programs, bundle: true, platform: 'node', format: 'esm', logLevel: 'warning' });
  const { ALL_LANGS, crowdIn, isBuilt, loopIn, messagesIn, programIn } = await import(programs);
  for (const lang of ALL_LANGS) {
    const dir = path.join(work, `program-${lang}`);
    const files = programIn(lang, MODULES);
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dir, f.rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.rel), f.text);
    }
    const analysis = (repo) => {
      const t0 = performance.now();
      cli(repo, dir, '-o', path.join(work, 'graph.json'), '--quiet');
      return performance.now() - t0;
    };
    compare(`${lang}: ${files.length} files read and linked`, analysis, { unit: ' ms', ratio: 1.15, slack: 150, most: 15_000 });

    /** What each of `n` costs a program that says how long all of them took. */
    const traced = (name, program, n) => {
      const alone = path.join(work, `${name}-${lang}`);
      fs.mkdirSync(alone);
      fs.writeFileSync(path.join(alone, program.rel), program.text);
      return (maxEvents) => (repo) => {
        const run = path.join(work, 'run.json');
        cli(repo, 'trace', alone, '-o', run, '--max-events', String(maxEvents));
        const took = /took (\d+)/.exec(JSON.parse(fs.readFileSync(run, 'utf8')).output ?? '');
        if (!took) throw new Error(`the program of ${lang} did not say how long it took`);
        return Number(took[1]) / n;
      };
    };
    const calls = traced('loop', loopIn(lang, CALLS), CALLS);
    const most = isBuilt(lang) ? MOST.built : MOST.interpreted;
    const perCall = { unit: ' ns', ratio: 1.1, slack: 25 };
    compare(`${lang}: a call traced`, calls(CALLS * 100), { ...perCall, most: most.written });
    compare(`${lang}: a call counted, past the events kept`, calls(1000), { ...perCall, most: most.counted });
    // (an interpreter that runs one thread at a time: as long as all of them one after another)
    const together = traced('crowd', crowdIn(lang, CALLS, THREADS), CALLS);
    compare(`${lang}: a call counted, ${THREADS} threads at once`, together(1000), { ...perCall, most: isBuilt(lang) ? most.counted : THREADS * most.counted });
    compare(`${lang}: a message sent and received, traced`, traced('messages', messagesIn(lang, MESSAGES), MESSAGES)(1000), { unit: ' ns', ratio: 1.1, slack: 300, most: MOST_MESSAGE });
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
const how = `Starting the command-line tool, reading ${MODULES} modules and linking them, and what a call, or a message sent and received, costs a program that is traced; the best of ${runs} runs each, taking turns. Slower: past the base × 1.15 + 150 ms, × 1.1 + 25 ns a call, × 1.1 + 300 ns a message.`;
process.exit(write(out, 'host', { title: 'Speed of the analysis and of the tracers', how, results, allow }));
