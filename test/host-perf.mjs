// How quick the work outside the view is, in every language, compared with the base branch: reading and linking a
// workspace, compile-checking it, making a program ready to be traced, and running one that is. Both sides do the same
// with the same files, taking turns on one machine (compare.mjs).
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
import { judge, LEAST, ROUNDS, settled, report as write } from './compare.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULES = 400;
/** The calls a traced program times at once. */
const CALLS = 10_000;
/** What a call may cost at most (ns), written to the trace or only counted: about three times what it does, as machines differ. */
const MOST = { built: { written: 2_500, counted: 600 }, interpreted: { written: 10_000, counted: 3_200 } };
/** How long a program may take at most (ms), from the command to its trace: a small one, and one of this many modules. */
const MOST_START = 2_000;
const PARTS = 40;
const MOST_AGAIN = 5_000;
/** The same for a compile check of that one, with nothing known and after a change. */
const MOST_CHECK = 15_000;
const MOST_CHECK_AGAIN = 4_000;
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
/** What the first run of a side builds is there for its next ones. */
const KEPT = path.join(work, 'cache');
const results = [];

function cli(repo, argv, kept = KEPT) {
  const r = spawnSync(process.execPath, [path.join(repo, 'dist', 'cli.js'), ...argv], { encoding: 'utf8', env: { ...process.env, CODE_GRAPH_CACHE: kept } });
  if (r.status !== 0) throw new Error(`cli.js ${argv.join(' ')}: ${r.stderr || r.stdout}`);
}

/** Measures one thing on both sides, `runs` times in turns (or as often as `times` says), and judges it. */
async function compare(name, measure, { times = 1, ...judged }) {
  const got = { before: [], after: [] };
  const errors = [];
  const round = () => {
    for (let r = 0; r < runs * times; r++)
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
  };
  results.push(...(await settled(round, () => [judge({ name, ...got, says: LEAST, errors, ...judged })])));
}

try {
  // the made-up programs of the counts (programs.ts), larger
  const programs = path.join(work, 'programs.mjs');
  await esbuild.build({ absWorkingDir: ROOT, entryPoints: ['test/programs.ts'], outfile: programs, bundle: true, platform: 'node', format: 'esm', logLevel: 'warning' });
  const { ALL_LANGS, crowdIn, isBuilt, loopIn, messagesIn, programIn, startedIn } = await import(programs);
  /** A folder with these files alone. */
  const folderOf = (name, files) => {
    const folder = path.join(work, name);
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(folder, f.rel)), { recursive: true });
      fs.writeFileSync(path.join(folder, f.rel), f.text);
    }
    return folder;
  };
  for (const lang of ALL_LANGS) {
    const files = programIn(lang, MODULES);
    const dir = folderOf(`program-${lang}`, files);
    const graph = path.join(work, 'graph.json');
    const timed = (...argv) => (repo, kept) => {
      const t0 = performance.now();
      cli(repo, argv, kept);
      return performance.now() - t0;
    };
    await compare(`${lang}: ${files.length} files read and linked`, timed(dir, '-o', graph, '--quiet'), { unit: ' ms', ratio: 1.15, slack: 150, most: 15_000 });

    const small = folderOf(`small-${lang}`, [loopIn(lang, 1)]);
    await compare(`${lang}: a small program run, from the command to its trace`, timed('trace', small, '-o', path.join(work, 'run.json')), { times: 2, unit: ' ms', ratio: 1.1, slack: 40, most: MOST_START });

    const parts = startedIn(lang, PARTS);
    const large = folderOf(`large-${lang}`, parts);
    const changed = parts[parts.length - 2];
    let changes = 0;
    const afterOne = (again) => (repo) => {
      fs.writeFileSync(path.join(large, changed.rel), changed.text + '\n'.repeat(++changes));
      return again(repo);
    };
    const program = `${lang}: a program of ${PARTS} modules`;
    await compare(`${program} run again after one has changed`, afterOne(timed('trace', large, '-o', path.join(work, 'run.json'))), { unit: ' ms', ratio: 1.15, slack: 150, most: MOST_AGAIN });
    const check = timed(large, '-o', graph, '--quiet', '--verify');
    await compare(`${program} compile-checked`, (repo) => check(repo, fs.mkdtempSync(path.join(work, 'nothing-'))), { unit: ' ms', ratio: 1.15, slack: 150, most: MOST_CHECK });
    await compare(`${program} compile-checked again after one has changed`, afterOne(check), { unit: ' ms', ratio: 1.15, slack: 150, most: MOST_CHECK_AGAIN });

    /** What each of `n` costs a program that says how long all of them took. */
    const traced = (name, program, n) => {
      const folder = folderOf(`${name}-${lang}`, [program]);
      return (maxEvents) => (repo) => {
        const run = path.join(work, 'run.json');
        cli(repo, ['trace', folder, '-o', run, '--max-events', String(maxEvents)]);
        const took = /took (\d+)/.exec(JSON.parse(fs.readFileSync(run, 'utf8')).output ?? '');
        if (!took) throw new Error(`the program of ${lang} did not say how long it took`);
        return Number(took[1]) / n;
      };
    };
    const calls = traced('loop', loopIn(lang, CALLS), CALLS);
    const most = isBuilt(lang) ? MOST.built : MOST.interpreted;
    const perCall = { unit: ' ns', ratio: 1.1, slack: 25 };
    await compare(`${lang}: a call traced`, calls(CALLS * 100), { ...perCall, most: most.written });
    await compare(`${lang}: a call counted, past the events kept`, calls(1000), { ...perCall, most: most.counted });
    // (an interpreter that runs one thread at a time: as long as all of them one after another)
    const together = traced('crowd', crowdIn(lang, CALLS, THREADS), CALLS);
    await compare(`${lang}: a call counted, ${THREADS} threads at once`, together(1000), { ...perCall, most: isBuilt(lang) ? most.counted : THREADS * most.counted });
    await compare(`${lang}: a message sent and received, traced`, traced('messages', messagesIn(lang, MESSAGES), MESSAGES)(1000), { unit: ' ns', ratio: 1.1, slack: 300, most: MOST_MESSAGE });
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
const how = `Starting the command-line tool, reading ${MODULES} modules and linking them; a program compile-checked; a program built, run and its trace written; what a call, or a message sent and received, costs a program that is traced; the best of ${runs} runs each (of a small program run, ${2 * runs}), taking turns, and of up to ${ROUNDS} times as many where it looks slower. Slower: past the base × 1.15 + 150 ms, × 1.1 + 40 ms a small program, + 25 ns a call, + 300 ns a message.`;
process.exit(write(out, 'host', { title: 'Speed of the analysis and of the tracers', how, results, allow }));
