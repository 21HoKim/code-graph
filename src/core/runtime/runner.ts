/**
 * Run & Trace: a program made ready by its family's launcher (runners/: C/C++ built with probes, Python under its
 * tracer), run to its end or a stop, its trace parsed.
 *
 * Build errors (compiler, linker) and runtime failures (uncaught exceptions, crashes) come back as diagnostics, so they
 * show up red on the circuit like compile-check errors. Node-only; used by the extension host and the CLI.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ALL_FAMILIES, type Family } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { Parsers } from '../analysis/extract';
import type { CodeGraph, Diagnostic } from '../analysis/model';
import { inside, realPath } from '../paths';
import type { BuildTarget } from '../verify/buildinfo';
import type { CompileCommand } from '../verify/compiledb';
import type { Toolchain } from '../verify/verify';
import { LiveTail, type LiveUpdate } from './live';
import { heldNote, runningTimer, type PauseSession } from './pauses';
import { ccLauncher } from './runners/cc';
import type { Launcher } from './runners/launcher';
import { pythonLauncher } from './runners/python';
import { parseTrace, traceDiagnostics, type RunTrace } from './trace';

export interface EntryPoint {
  /** The family it is written in: whose launcher starts it. */
  family: Family;
  /** Workspace-relative file (Python script / file that defines main). */
  file: string;
  /** Entity id of its `main` function, or of the module that is the script. */
  entity?: string;
  /** Python package run with -m (a package's __main__.py). */
  module?: string;
  label: string;
}

export interface RunInput {
  root: string;
  graph: CodeGraph;
  files: SourceFile[];
  entry: EntryPoint;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  toolchain: Toolchain;
  includePaths: string[];
  compileCommands?: CompileCommand[];
  buildFlags: string[];
  linkFlags: string[];
  /**
   * The program as the project's build system makes it (make / CMake): exact sources, flags and
   * libraries, and the directory it runs from. Without it the units come from the static graph.
   */
  target?: BuildTarget;
  /**
   * `.codegraph.json` run.build / run.program: a build CodeGraph does not read by itself. The command
   * runs in a traced copy of the workspace with the compilers wrapped; the program then runs there.
   */
  customBuild?: { command: string; program: string };
  /** Directory holding python/cg_tracer.py and c/cg_trace.{h,c} + c/cg_trace_cxx.cpp (+ the files they include). */
  runtimeDir: string;
  /** Scratch directory for the instrumented build and the trace (wiped). */
  workDir: string;
  parsers: () => Promise<Parsers>;
  timeoutMs: number;
  maxEvents: number;
  values: boolean;
  /** Record the files and sockets the program uses (default on; codeGraph.run.captureIo). */
  io?: boolean;
  /** A folder kept between runs, for what the runtime builds once (libcg_io.so); without it, built in workDir. */
  cacheDir?: string;
  signal?: AbortSignal;
  /** Ends the program now and keeps its trace (a Stop button); `signal` cancels the run instead. */
  finish?: AbortSignal;
  /** How a stop (Stop, the time limit) reaches the program; by default as the system allows (see `stopWay`). */
  stopBy?: StopWay;
  /** Follow the program while it runs (the runtimes write what runs right now every 200 ms). */
  live?: (u: LiveUpdate) => void;
  /** Hooks that stop the program (core/runtime/pauses.ts); the time limit waits while it is stopped. */
  pauses?: PauseSession;
  onStage?: (stage: 'build' | 'run' | 'trace', message?: string, done?: number, total?: number) => void;
  log?: (line: string) => void;
}

export interface RunResult {
  /** A trace was produced (the program may still have failed — see trace.exit). */
  ok: boolean;
  stage: 'build' | 'run' | 'done';
  trace?: RunTrace;
  buildDiagnostics: Diagnostic[];
  runtimeDiagnostics: Diagnostic[];
  notes: string[];
  output: string;
  command: string;
}

const OUTPUT_MAX = 64 * 1024;

const LAUNCHERS: Readonly<Record<Family, Launcher>> = { cc: ccLauncher, py: pythonLauncher };

/** The programs of the workspace CodeGraph can start, each once by its label. */
export function findEntries(g: CodeGraph): EntryPoint[] {
  const seen = new Set<string>();
  return ALL_FAMILIES.flatMap((f) => LAUNCHERS[f].entries(g)).filter((x) => (seen.has(x.label) ? false : (seen.add(x.label), true)));
}

export async function runAndTrace(o: RunInput): Promise<RunResult> {
  fs.rmSync(o.workDir, { recursive: true, force: true });
  fs.mkdirSync(o.workDir, { recursive: true });
  const traceFile = path.join(o.workDir, 'trace.jsonl');
  const notes: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, ...o.env, CODE_GRAPH_IO: o.io === false ? '0' : '1' };
  const made = await LAUNCHERS[o.entry.family].prepare(o, { traceFile, env, note: (text) => notes.push(text) });
  if ('problems' in made) return { ok: false, stage: 'build', buildDiagnostics: made.problems, runtimeDiagnostics: [], notes, output: made.output, command: '' };
  const { cmd, args, fns, copy } = made;
  Object.assign(env, made.env);
  if (o.pauses) {
    const control = path.join(o.workDir, 'control');
    o.pauses.setFunctions(fns);
    o.pauses.begin(control);
    env.CODE_GRAPH_CONTROL = control;
  }

  const command = [made.title, ...o.args].join(' ');
  o.onStage?.('run', command);
  o.log?.(`$ ${command}`);
  const started = new Date().toISOString();
  const cwd = copy ? path.join(copy, ...(o.cwd ?? '').split('/').filter(Boolean)) : o.cwd ? path.resolve(o.root, o.cwd) : (made.dir ?? o.root);
  let tail: LiveTail | undefined;
  if (o.live) {
    env.CODE_GRAPH_LIVE = '1';
    tail = new LiveTail({ graph: o.graph, sources: () => [{ file: traceFile, fns }], onUpdate: o.live });
    tail.begin();
  }
  const stopBy = o.stopBy ?? stopWay();
  const stopFile = stopBy === 'file' ? path.join(o.workDir, 'stop') : undefined;
  if (stopFile) {
    fs.rmSync(stopFile, { force: true });
    env.CODE_GRAPH_STOP_FILE = stopFile;
  }
  const r = await runProgram(cmd, args, { cwd, env, timeoutMs: o.timeoutMs, signal: o.signal, finish: o.finish, paused: o.pauses && (() => o.pauses!.isPaused()), stopFile });
  tail?.end();
  if (o.pauses) {
    o.pauses.end();
    const held = heldNote(o.pauses.state());
    if (held) notes.push(held);
  }
  const output = r.output;
  if (r.error) return fail(`could not start ${cmd}: ${r.error}`);
  if (r.timedOut) notes.push(`stopped after ${Math.round(o.timeoutMs / 1000)} s (codeGraph.run.timeoutSeconds)`);
  if (r.stopped) notes.push('stopped by you');

  o.onStage?.('trace');
  let text = '';
  try {
    text = fs.readFileSync(traceFile, 'utf8');
  } catch {
    const lib = /error while loading shared libraries: (\S+?):/.exec(output)?.[1];
    if (lib) notes.push(`the program cannot load ${lib}: put the folder that has it on LD_LIBRARY_PATH in run.env (.codegraph.json), or in its link flags (-L…)`);
    return fail(`the program exited (${r.signal ?? r.code}) without writing a trace`);
  }
  // files the program used in the workspace (or in the traced copy it ran in) by their workspace paths; a folder
  // reached through a link (macOS's /var is /private/var) by either of its paths, as the runtimes see it resolved
  const bases = [copy, o.root].filter((b): b is string => !!b).flatMap((b) => [b, realPath(b)]);
  const mapPath = (abs: string): string => {
    for (const base of bases) {
      const rel = inside(base, abs);
      if (rel) return rel.split(path.sep).join('/');
    }
    return abs;
  };
  const trace = parseTrace(text, o.graph, {
    fns,
    command,
    started,
    output,
    exit: { code: r.code, signal: r.signal ?? undefined, timedOut: r.timedOut, stopped: r.stopped || undefined },
    mapPath,
  });
  const runtimeDiagnostics = traceDiagnostics(trace, o.graph);
  if (trace.truncated) notes.push(`recorded the first ${o.maxEvents.toLocaleString('en')} events in detail; counts cover the whole run`);
  return { ok: true, stage: 'done', trace, buildDiagnostics: [], runtimeDiagnostics, notes, output, command };

  function fail(msg: string): RunResult {
    notes.push(msg);
    return { ok: false, stage: 'run', buildDiagnostics: [], runtimeDiagnostics: [], notes, output, command: '' };
  }
}

/**
 * How a stop reaches a traced program. `signal`: SIGTERM, which the runtimes take as a stop, ending the trace as the
 * program ends. `file`: the runtimes end the run the same way when a file appears (CODE_GRAPH_STOP_FILE); on Windows,
 * where a process cannot be sent a signal and a kill ends it before its runtime writes the trace's end.
 */
export type StopWay = 'signal' | 'file';

export function stopWay(platform: NodeJS.Platform = process.platform): StopWay {
  return platform === 'win32' ? 'file' : 'signal';
}

/**
 * Runs a program to its end, the time limit (0 = none) or a stop (`signal` cancels, `finish` ends it as asked): the
 * stop asked (SIGTERM, or `stopFile` created, see `StopWay`), then a kill 2.5 s later. No stdin, output captured (its
 * tail). The time limit counts the time the program runs: not while `paused` says it is stopped (a hook).
 */
export function runProgram(
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; finish?: AbortSignal; paused?: () => boolean; stopFile?: string },
): Promise<{ code: number | null; signal: string | null; timedOut: boolean; stopped?: boolean; output: string; error?: string }> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let stopped = false;
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: null, signal: null, timedOut, output, error: String(e) });
      return;
    }
    const take = (d: Buffer) => {
      output += d.toString();
      if (output.length > OUTPUT_MAX * 2) output = output.slice(-OUTPUT_MAX);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    let killer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (killer) return;
      let asked = false;
      if (o.stopFile) {
        try {
          fs.writeFileSync(o.stopFile, '');
          asked = true;
        } catch {
          asked = false;
        }
      }
      if (!asked) child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), 2500);
    };
    const timer = o.timeoutMs > 0 ? runningTimer(o.timeoutMs, o.paused, () => {
      timedOut = true;
      stop();
    }) : undefined;
    // Stop (`finish`) and a cancel (`signal`) both end it on the user's word: a stop, not a failure (core/runtime/ending.ts)
    const finish = () => {
      stopped = true;
      stop();
    };
    o.signal?.addEventListener('abort', finish);
    o.finish?.addEventListener('abort', finish);
    if (o.finish?.aborted) finish();
    if (o.signal?.aborted) finish();
    child.on('error', (e) => {
      timer?.clear();
      resolve({ code: null, signal: null, timedOut, output, error: String(e) });
    });
    child.on('close', (code, sig) => {
      timer?.clear();
      if (killer) clearTimeout(killer);
      o.signal?.removeEventListener('abort', finish);
      o.finish?.removeEventListener('abort', finish);
      resolve({ code, signal: sig, timedOut, stopped, output: output.length > OUTPUT_MAX ? '…' + output.slice(-OUTPUT_MAX) : output });
    });
  });
}
