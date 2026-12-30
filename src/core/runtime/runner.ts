/**
 * Run & Trace: a program made ready by its family's launcher (runners/: C/C++ built with probes, Python under its
 * tracer), run to its end or a stop, its trace parsed.
 *
 * Build errors (compiler, linker) and runtime failures (uncaught exceptions, crashes) come back as diagnostics, so they
 * show up red on the circuit like compile-check errors. Node-only; used by the extension host and the CLI.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ALL_FAMILIES, type Family } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { Parsers } from '../analysis/extract';
import type { CodeGraph, Diagnostic } from '../analysis/model';
import { inSlices } from '../giveway';
import { inside, realPath } from '../paths';
import type { BuildTarget } from '../verify/buildinfo';
import type { CompileCommand } from '../verify/compiledb';
import type { Toolchain } from '../verify/toolchain';
import { LiveTail, type LiveUpdate } from './live';
import { mergeTraces } from './merge';
import { heldNote, type PauseSession } from './pauses';
import { findProcesses, MAX_TRACES, processNames, readProcesses, traceFiles } from './processes';
import { runProgram, stopWay, type StopWay } from './program';
import { ccLauncher } from './runners/cc';
import type { Launcher } from './runners/launcher';
import { pythonLauncher } from './runners/python';
import { traceDiagnostics, type RunTrace } from './trace';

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

/** What a run is at, and how far that is. */
export interface RunStage {
  stage: 'build' | 'run' | 'trace';
  message?: string;
  done?: number;
  total?: number;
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
  /** A folder kept between runs, for what every program gets alike: the runtime's own parts. Without it they are built in workDir. */
  cacheDir?: string;
  /** Another one, for what is built of this workspace's own sources: a program is then built again only as far as they changed. */
  buildDir?: string;
  signal?: AbortSignal;
  /** Ends the program now and keeps its trace (a Stop button); `signal` cancels the run instead. */
  finish?: AbortSignal;
  /** How a stop (Stop, the time limit) reaches the program; by default as the system allows (see `stopWay`). */
  stopBy?: StopWay;
  /** Follow the program while it runs (the runtimes write what runs right now every 200 ms). */
  live?: (u: LiveUpdate) => void;
  /** Hooks that stop the program (core/runtime/pauses.ts); the time limit waits while it is stopped. */
  pauses?: PauseSession;
  /** As in `ProgramOptions`. */
  running?: (pid: number | undefined) => void;
  onStage?: (stage: RunStage['stage'], message?: string, done?: number, total?: number) => void;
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

const LAUNCHERS: Readonly<Record<Family, Launcher>> = { cc: ccLauncher, py: pythonLauncher };

/** The programs of the workspace CodeGraph can start, each once by its label. */
export function findEntries(g: CodeGraph): EntryPoint[] {
  const seen = new Set<string>();
  return ALL_FAMILIES.flatMap((f) => LAUNCHERS[f].entries(g)).filter((x) => (seen.has(x.label) ? false : (seen.add(x.label), true)));
}

export async function runAndTrace(o: RunInput): Promise<RunResult> {
  fs.rmSync(o.workDir, { recursive: true, force: true });
  fs.mkdirSync(o.workDir, { recursive: true });
  // the program's trace, and beside it one of every process it starts (processes.ts)
  const traceFile = path.join(o.workDir, 'trace.jsonl');
  const traces = () => traceFiles(o.workDir);
  const notes: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, ...o.env, CODE_GRAPH_IO: o.io === false ? '0' : '1' };
  const made = await LAUNCHERS[o.entry.family].prepare(o, { traceFile, env, note: (text) => notes.push(text) });
  if ('problems' in made) return { ok: false, stage: 'build', buildDiagnostics: made.problems, runtimeDiagnostics: [], notes, output: made.output, command: '' };
  const { cmd, args, functions, copy } = made;
  Object.assign(env, made.env);
  if (o.pauses) {
    const control = path.join(o.workDir, 'control');
    o.pauses.setFunctions(functions);
    o.pauses.begin(control, { several: () => traces().length > 1 });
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
    tail = new LiveTail({ graph: o.graph, sources: () => traces().map((file) => ({ file, functions })), onUpdate: o.live });
    tail.begin();
  }
  const stopBy = o.stopBy ?? stopWay();
  const stopFile = stopBy === 'file' ? path.join(o.workDir, 'stop') : undefined;
  if (stopFile) {
    fs.rmSync(stopFile, { force: true });
    env.CODE_GRAPH_STOP_FILE = stopFile;
  }
  const r = await runProgram(cmd, args, { cwd, env, timeoutMs: o.timeoutMs, signal: o.signal, finish: o.finish, paused: o.pauses && (() => o.pauses!.isPaused()), stopFile, traces, running: o.running });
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
  const files = traces();
  if (!files.includes(traceFile)) {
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
  const found = findProcesses(files);
  // the program is the process started here, and what it became if it called exec: the last trace of its number
  const { header } = found.find((p) => p.file === traceFile)!;
  const program = found.findLast((p) => p.header?.pid === header?.pid)!;
  const stops = { timedOut: r.timedOut, stopped: r.stopped || undefined };
  const own = { code: r.code, signal: r.signal ?? undefined };
  const read = readProcesses(found, o.graph, (p) => ({
    functions,
    command,
    started,
    output,
    exit: { ...(p === program ? own : { code: null }), ...(r.endedBefore.has(p.file) ? undefined : stops) },
    mapPath,
  }));
  const processes = (await inSlices(read)).filter((p) => p.file === program.file || p.trace.spans.t.length > 0);
  const names = processNames(undefined, processes.map((p) => p.header));
  const trace =
    processes.length === 1
      ? processes[0].trace
      : mergeTraces(
          processes.map((p, i) => ({ name: names[i], trace: p.trace, started: p.file !== program.file, machine: '' })),
          o.graph,
          { command, output, started },
        );
  if (files.length >= MAX_TRACES) notes.push(`recorded the first ${MAX_TRACES.toLocaleString('en')} processes; the program started more`);
  const runtimeDiagnostics = traceDiagnostics(trace, o.graph);
  if (trace.truncated) notes.push(`recorded the first ${o.maxEvents.toLocaleString('en')} events in detail; counts cover the whole run`);
  return { ok: true, stage: 'done', trace, buildDiagnostics: [], runtimeDiagnostics, notes, output, command };

  function fail(msg: string): RunResult {
    notes.push(msg);
    return { ok: false, stage: 'run', buildDiagnostics: [], runtimeDiagnostics: [], notes, output, command: '' };
  }
}
