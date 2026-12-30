#!/usr/bin/env node
/**
 * CodeGraph CLI – run the analyzer without VS Code (CI, debugging, tests).
 *
 *   node dist/cli.js <dir> [-o graph.json] [--verify] [--workers N] [--max-files N] [--only PATH]… [-I include/dir] [--quiet]
 *
 *   --verify   also compile-check with the real toolchain (gcc/clang -fsyntax-only, python compile) and
 *              store the result in graph.compile; exits with code 2 when errors were found (handy in CI).
 *              What it found is kept in the user's cache folder: the next time only the files are checked in
 *              which something may have changed (CODE_GRAPH_CACHE names another folder, empty: nothing is kept)
 *   --only     analyze only this folder or file (repeatable; the last ones win when they exceed --max-files),
 *              with the files it includes or imports; the other files are written by their path. A workspace with
 *              more source files than --max-files (default 5000) is analyzed this way, nothing but paths without
 *              --only (see src/core/analysis/partial.ts)
 *
 *   node dist/cli.js trace <dir> [--entry FILE] [--target NAME] [-o run.json] [--timeout S] [--max-events N] [--no-values] [--no-io] [-- ARGS…]
 *   node dist/cli.js trace <dir> --compose [FILE…] [--profile P]… [--service NAME]… [-o run.json] [--timeout S]
 *
 *              Run & Trace without VS Code: build (C/C++, instrumented) or start (Python) the program,
 *              record calls per thread with argument values, and write the trace model the viewer replays.
 *              Also records the files and sockets it uses (what it talked to; --no-io: not).
 *              --target picks the program when the makefile / CMake builds the entry into several;
 *              --compose runs the directory's Compose project with every service whose code it reaches
 *              traced. <dir>/.codegraph.json is read as in VS Code; options given here win.
 *              The parts of the tracer that a compiler builds are kept for the next run in the user's cache folder, too.
 *
 *   node dist/cli.js impact <dir> [--base REF] [--merge-base] [-o impact.json] [--quiet]
 *
 *              Change impact: what changed in the workspace (a git work tree) since REF (default HEAD: the
 *              uncommitted changes), function by function, and every caller it reaches — cut (no longer fits a
 *              new signature or a removed function), risk (above a cut) or behavior (may behave differently).
 *              --merge-base compares with where the branch left REF (what a pull request into REF changes).
 *              Prints a summary; -o writes the change set and the impact as JSON.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AnalysisSession, LIST_LIMIT, sourceFiles, walk, type FileEntry } from './core/analysis/analyze';
import { ParsePool, defaultWorkerCount } from './core/analysis/pool';
import { loadParsers } from './core/analysis/extract';
import { compileCommandsOf, readBuildTargets, targetsFor } from './core/verify/buildinfo';
import { readChanges } from './core/analysis/changes';
import { graphJson } from './core/analysis/graphfile';
import { findComposeFiles, runComposeTrace } from './core/docker/compose';
import { composeFilesOf, loadProjectConfig } from './core/config';
import { folderAmong } from './core/files';
import { endingOf, type Ending } from './core/runtime/ending';
import { ioSummary } from './core/runtime/runio';
import { recordedCalls } from './core/runtime/trace';
import { HEAT_LEVELS, buildHeat, ranking, waitOf } from './core/runtime/heat';
import { computeImpact, impactChain, impactCounts } from './core/analysis/impact';
import { findEntries, runAndTrace, type RunResult } from './core/runtime/runner';
import { loadCompileCommands } from './core/verify/compiledb';
import { checkedText, CompileChecks } from './core/verify/checks';
import { detectToolchain } from './core/verify/toolchain';
import { Kept, versionOf } from './core/workspace/kept';
import { FAMILIES } from './shared/langs';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'trace') return traceMain(argv.slice(1));
  if (argv[0] === 'impact') return impactMain(argv.slice(1));
  let dir: string | undefined;
  let out: string | undefined;
  let workers: number | undefined;
  let maxFiles = 5000;
  let quiet = false;
  let verify = false;
  const includes: string[] = [];
  const only: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') out = argv[++i];
    else if (a === '--workers') workers = Number(argv[++i]);
    else if (a === '--max-files') maxFiles = Number(argv[++i]);
    else if (a === '--only') only.push(argv[++i]);
    else if (a === '-I') includes.push(argv[++i]);
    else if (a === '--quiet') quiet = true;
    else if (a === '--verify') verify = true;
    else if (a === '-h' || a === '--help') {
      console.log('usage: code-graph <dir> [-o graph.json] [--verify] [--workers N] [--max-files N] [--only PATH]… [-I dir] [--quiet]');
      return;
    } else dir = a;
  }
  if (!dir) throw new Error('missing <dir>');
  const root = path.resolve(dir);
  const wasmDir = path.join(__dirname, 'wasm');
  const parseWorker = path.join(__dirname, 'parseWorker.js');
  const pool = new ParsePool(wasmDir, parseWorker, workers ?? defaultWorkerCount());
  const t0 = Date.now();
  const { files: listed, truncated } = walk(root, { maxFiles: LIST_LIMIT });
  const session = new AnalysisSession(root, pool, includes.length ? includes : undefined);
  const progress = (d: number, t: number) => {
    if (!quiet && process.stderr.isTTY) process.stderr.write(`\rparsing ${d}/${t}`);
  };
  const graph = only.length || listed.length > maxFiles ? await session.analyzePartial(listed, only, maxFiles, progress) : await session.analyze(listed, progress);
  pool.dispose();
  if (!quiet && process.stderr.isTTY) process.stderr.write('\n');
  const s = graph.stats;
  const pct = s.callSites ? Math.round((100 * s.resolvedCalls) / s.callSites) : 0;
  const part = graph.partial;
  // the files the compile check covers: those analyzed
  const outside = new Set(graph.files.filter((x) => x.partial).map((x) => x.path));
  const files = part ? listed.filter((f) => !outside.has(f.rel)) : listed;
  if (!quiet) {
    if (truncated) console.error(`warn: stopped listing at ${LIST_LIMIT} source files`);
    if (part && !part.paths.length) {
      console.error(
        `${part.total} source files, more than --max-files ${part.limit}: only their paths were written. ` +
          `Pick what to analyze with --only DIR (repeatable).`,
      );
    } else if (part) {
      console.error(`analyzed ${part.analyzed} of ${part.total} files (${part.paths.join(', ')}) and ${part.dependencies} they include or import`);
    }
    if (part?.dropped?.length) console.error(`left out (more than --max-files ${part.limit} with the paths after them, or by themselves): ${part.dropped.join(', ')}`);
    console.error(
      `${s.files} files · ${s.classes} classes · ${s.functions} functions · ` +
        `${s.relations} relations · ${s.resolvedCalls}/${s.callSites} call sites resolved (${pct}%) · ` +
        `parse ${s.parseMs}ms (cpu) · link ${s.linkMs}ms · wall ${Date.now() - t0}ms`,
    );
    for (const w of graph.warnings ?? []) console.error('warn:', w);
  }
  let exitCode = 0;
  if (verify) {
    const cacheDir = cacheFolder();
    const kept = new Kept(cacheDir && folderAmong(path.join(cacheDir, 'checks'), root), versionOf({ wasmDir, parseWorker }));
    const checks = new CompileChecks();
    await kept.restoreChecks(checks);
    const { diagnostics, info } = await checks.check({
      root,
      files: sourceFiles(files, graph),
      includePaths: session.includePaths,
      toolchain: detectToolchain({ cc: process.env.CC, cxx: process.env.CXX }),
      // as the extension takes them: compile_commands.json, else what its makefile passes
      compileCommands: async () => loadCompileCommands(root) ?? compileCommandsOf((await readBuildTargets(root, {})).targets),
    });
    await kept.written();
    graph.compile = { diagnostics, info };
    const errors = diagnostics.filter((d) => d.severity === 'error');
    if (!quiet) {
      console.error(`verify: ${checkedText(info.checked, ' · ')} · ${errors.length} errors · ${diagnostics.length - errors.length} warnings · ${info.ms}ms (${info.now} checked this time)`);
      for (const d of diagnostics.slice(0, 50)) console.error(`  ${d.file}:${d.line}${d.col ? ':' + d.col : ''}: ${d.severity}: ${d.message}`);
      for (const n of info.notes) console.error('  note:', n);
    }
    if (errors.length) exitCode = 2;
  }
  const json = graphJson(graph, out ? 0 : 2);
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, json);
  }
  else console.log(json);
  process.exitCode = exitCode;
}

/** How a run ended, in words. */
function endingText(end: Ending): string {
  switch (end.kind) {
    case 'crash':
      return `crashed (${end.detail})`;
    case 'failed':
      return end.bySignal ? `ended by ${end.detail}` : `exit ${end.detail}`;
    case 'stopped':
      return 'stopped';
    case 'timedOut':
      return 'stopped at the time limit';
    case 'ok':
      return 'exit 0';
    case 'unknown':
      return 'ended';
  }
}

/** Source files `trace` and `impact` analyze: the first 5,000 found, said so when there are more. */
function listForRun(root: string): FileEntry[] {
  const { files, truncated } = walk(root, { maxFiles: 5000 });
  if (truncated) console.error(`warn: more than ${files.length} source files: only the first ${files.length} found are analyzed`);
  return files;
}

/**
 * Where what is built or checked stays for the next time: CODE_GRAPH_CACHE, or the folder this system has for what
 * programs can make again. With an empty CODE_GRAPH_CACHE it does not stay.
 */
function cacheFolder(): string | undefined {
  const { CODE_GRAPH_CACHE: given, LOCALAPPDATA: local, XDG_CACHE_HOME: xdg } = process.env;
  if (given !== undefined) return given ? path.resolve(given) : undefined;
  try {
    const home = os.homedir();
    if (process.platform === 'win32') return path.join(local ?? path.join(home, 'AppData', 'Local'), 'code-graph', 'Cache');
    if (process.platform === 'darwin') return path.join(home, 'Library', 'Caches', 'code-graph');
    return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.cache'), 'code-graph');
  } catch {
    return undefined; // a user without a home
  }
}

async function traceMain(argv: string[]): Promise<void> {
  let dir: string | undefined;
  let out: string | undefined;
  let entryArg: string | undefined;
  let timeoutArg: number | undefined;
  let maxEvents = 200000;
  let values = true;
  let io = true;
  let progArgs: string[] | undefined;
  let targetArg: string | undefined;
  let compose = false;
  const composeArgs: string[] = [];
  const profiles: string[] = [];
  const services: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      progArgs = argv.slice(i + 1);
      break;
    } else if (a === '-o' || a === '--out') out = argv[++i];
    else if (a === '--entry') entryArg = argv[++i];
    else if (a === '--target') targetArg = argv[++i];
    else if (a === '--compose') {
      compose = true;
      while (argv[i + 1] && /\.ya?ml$/.test(argv[i + 1])) composeArgs.push(argv[++i]);
    } else if (a === '--profile') profiles.push(argv[++i]);
    else if (a === '--service') services.push(argv[++i]);
    else if (a === '--timeout') timeoutArg = Number(argv[++i]);
    else if (a === '--max-events') maxEvents = Number(argv[++i]);
    else if (a === '--no-values') values = false;
    else if (a === '--no-io') io = false;
    else dir = a;
  }
  if (!dir) throw new Error('usage: code-graph trace <dir> [--entry FILE] [-o run.json] [-- ARGS…]');
  const root = path.resolve(dir);
  const { config, error: configError } = loadProjectConfig(root);
  if (configError) console.error(`warn: ${configError} — ignored`);
  const run = config.run ?? {};
  const cc = config.compose ?? {};
  const secs = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : undefined);
  const pool = new ParsePool(path.join(__dirname, 'wasm'), path.join(__dirname, 'parseWorker.js'), defaultWorkerCount());
  const files = listForRun(root);
  const session = new AnalysisSession(root, pool);
  const graph = await session.analyze(files);
  const fileList = sourceFiles(files, graph);
  const t0 = Date.now();
  const workDir = path.join(os.tmpdir(), `code-graph-run-${process.pid}`);
  const cacheDir = cacheFolder();
  const buildDir = cacheDir && folderAmong(path.join(cacheDir, 'build'), root);
  let r: Omit<RunResult, 'stage'>;
  let label: string;
  // Ctrl+C stops what runs, as Stop does in the editor, and its trace is kept; a second one ends this too
  const finish = new AbortController();
  const stop = () => (finish.signal.aborted ? process.exit(130) : finish.abort());
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, stop);
  if (compose) {
    const composeFiles = findComposeFiles(root, composeArgs.length ? composeArgs.map((f) => path.resolve(f)) : composeFilesOf(config));
    if (!composeFiles.length) {
      pool.dispose();
      throw new Error(`no compose file in ${root}${composeArgs.length || cc.files ? ` (looked for ${(composeArgs.length ? composeArgs : composeFilesOf(config)!).join(', ')})` : ''}`);
    }
    label = composeFiles.map((f) => path.relative(root, f) || f).join(' + ');
    r = await runComposeTrace({
      root,
      graph,
      files: fileList,
      composeFiles,
      profiles: profiles.length ? profiles : cc.profiles,
      services: services.length ? services : cc.services,
      config: cc,
      runtimeDir: path.join(__dirname, 'runtime'),
      workDir,
      buildDir,
      parsers: () => loadParsers(path.join(__dirname, 'wasm')),
      timeoutMs: (timeoutArg ?? secs(cc.timeoutSeconds) ?? secs(run.timeoutSeconds) ?? 20) * 1000,
      startTimeoutMs: (secs(cc.startTimeoutSeconds) ?? 600) * 1000,
      maxEvents,
      values,
      io,
      finish: finish.signal,
      log: (l) => console.error(l),
    });
  } else {
    const entries = findEntries(graph);
    const want = entryArg ?? run.entry;
    const entry = want
      ? (entries.find((e) => e.file === want || e.label === want || e.module === want || e.file.endsWith('/' + want)) ?? entries.find((e) => e.label.includes(want)))
      : entries[0];
    if (!entry) {
      pool.dispose();
      throw new Error(`no entry point${want ? ` matching ${want}` : ''}; found: ${entries.map((e) => e.label).join(', ') || 'none'}`);
    }
    const isBuilt = FAMILIES[entry.family].built;
    const customBuild = run.build && run.program ? { command: run.build, program: run.program } : undefined;
    const compileCommands = loadCompileCommands(root);
    const built =
      isBuilt && !customBuild ? targetsFor((await readBuildTargets(root, { compileCommands })).targets, path.join(root, ...entry.file.split('/'))) : [];
    const wantTarget = targetArg ?? run.target;
    const target = wantTarget ? built.find((t) => t.name === wantTarget) : built[0];
    if (wantTarget && built.length && !target) {
      pool.dispose();
      throw new Error(`no program "${wantTarget}" is built from ${entry.file}; found: ${built.map((t) => t.name).join(', ')}`);
    }
    if (!wantTarget && built.length > 1) console.error(`note: ${entry.file} goes into ${built.map((t) => t.name).join(', ')} — running ${target!.name} (--target to choose)`);
    label = customBuild && isBuilt ? `${entry.label} · ${customBuild.program}` : target ? `${entry.label} · ${target.name}` : entry.label;
    r = await runAndTrace({
      root,
      graph,
      files: fileList,
      entry,
      args: progArgs ?? run.args ?? [],
      cwd: run.cwd,
      env: run.env,
      toolchain: detectToolchain({ cc: process.env.CC, cxx: process.env.CXX }),
      includePaths: session.includePaths,
      compileCommands,
      buildFlags: run.buildFlags ?? [],
      linkFlags: run.linkFlags ?? [],
      target,
      customBuild,
      runtimeDir: path.join(__dirname, 'runtime'),
      workDir,
      cacheDir,
      buildDir,
      parsers: () => loadParsers(path.join(__dirname, 'wasm')),
      timeoutMs: (timeoutArg ?? secs(run.timeoutSeconds) ?? 20) * 1000,
      maxEvents,
      values,
      io,
      finish: finish.signal,
      log: (l) => console.error(l),
    });
  }
  pool.dispose();
  fs.rmSync(workDir, { recursive: true, force: true });
  for (const n of r.notes) console.error('note:', n);
  for (const d of [...r.buildDiagnostics, ...r.runtimeDiagnostics]) console.error(`  ${d.file}:${d.line}: ${d.source} ${d.severity}: ${d.message}`);
  if (r.trace) {
    const tr = r.trace;
    console.error(
      `${label}: ${endingText(endingOf(tr.exit))}${tr.procs ? ` · ${tr.procs.length} processes` : ''} · ${tr.threads.length} threads · ${recordedCalls(tr.spans)} calls · ` +
        `${tr.objects.length} shared objects · ${(tr.durationNs / 1e6).toFixed(1)} ms traced · ${Date.now() - t0} ms total`,
    );
    // where the time went: the functions taking 1% of the run or more, by self time
    const heat = buildHeat(tr);
    const hot = heat ? ranking(heat, 'self', 5).filter((h) => h.self / heat.span >= HEAT_LEVELS[0]) : [];
    if (heat && hot.length)
      console.error(
        'hot (self time, share of the run): ' +
          hot
            .map((h) => {
              const wait = waitOf(h);
              const how = wait === undefined ? '' : wait > h.self / 2 ? ', mostly waiting' : ', mostly CPU';
              return `${tr.fns[h.fn]?.name ?? '?'} ${((100 * h.self) / heat.span).toFixed(1)}%${how}`;
            })
            .join(' · '),
      );
    // what it talked to outside itself
    const talked = ioSummary(tr);
    if (talked) console.error('talked to: ' + talked);
    const json = JSON.stringify({ ...tr, diagnostics: [...r.buildDiagnostics, ...r.runtimeDiagnostics], notes: r.notes });
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, json);
    } else console.log(json);
  } else {
    process.exitCode = 2;
    if (r.output) console.error(r.output.slice(-4000));
  }
}

async function impactMain(argv: string[]): Promise<void> {
  let dir: string | undefined;
  let out: string | undefined;
  let base: string | undefined;
  let mergeBase = false;
  let quiet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') out = argv[++i];
    else if (a === '--base') base = argv[++i];
    else if (a === '--merge-base') mergeBase = true;
    else if (a === '--quiet') quiet = true;
    else if (a === '-h' || a === '--help') {
      console.log('usage: code-graph impact <dir> [--base REF] [--merge-base] [-o impact.json] [--quiet]');
      return;
    } else dir = a;
  }
  if (!dir) throw new Error('missing <dir>');
  const root = path.resolve(dir);
  const pool = new ParsePool(path.join(__dirname, 'wasm'), path.join(__dirname, 'parseWorker.js'), defaultWorkerCount());
  try {
    const session = new AnalysisSession(root, pool);
    const graph = await session.analyze(listForRun(root));
    const cs = await readChanges({ root, session, pool, graph, base, mergeBase });
    const imp = computeImpact(graph, cs);
    const name = (id: string) => graph.entities.find((e) => e.id === id)?.qname ?? cs.changes.find((c) => c.id === id)?.qname ?? id.replace(/^f:/, '');
    if (!quiet) {
      const n = impactCounts(imp);
      console.log(`against ${cs.label}: ${cs.files.length} source files · ${n.changed} changed · ${n.cut} cut · ${n.risk} at risk · ${n.behavior} may behave differently`);
      for (const c of cs.changes) {
        const more = c.kind === 'signature' ? `: ${c.before} → ${c.after}` : c.kind === 'removed' && c.callers?.length ? ` (used by ${c.callers.map(name).join(', ')})` : '';
        console.log(`  ${c.kind.padEnd(9)} ${c.qname}  ${c.file}:${c.line}${more}`);
      }
      const order = { cut: 0, risk: 1, behavior: 2 };
      const reached = [...imp.reached].filter(([id]) => !id.startsWith('f:')).sort((a, b) => order[a[1].level] - order[b[1].level] || a[1].dist - b[1].dist);
      for (const [id, r] of reached.slice(0, 200)) {
        const chain = impactChain(imp, id).slice(1).map((s) => name(s.node));
        console.log(`  ${r.level.padEnd(9)} +${r.dist} ${name(id)}  ← ${chain.join(' ← ')}`);
      }
      if (imp.entries.length) console.log(`entry points reached: ${imp.entries.map(name).join(', ')}`);
    }
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({ changes: cs, reached: Object.fromEntries(imp.reached), cut: [...imp.cut], entries: imp.entries }, null, 2));
    }
  } finally {
    pool.dispose();
  }
}

main().catch((e: unknown) => {
  console.error(e); // an Error prints with its stack
  process.exit(1);
});
