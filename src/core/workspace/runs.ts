/**
 * The programs of a workspace: which there are, one of them built and run traced (runtime/runner.ts, docker/compose.ts),
 * followed while it goes on, stopped, and the trace of the last run, kept as the bytes the view takes it in. The
 * extension asks for it (`RunCalls` in api.ts); what is run is the workspace as it was read last.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { With } from '../../shared/calls';
import { pack, unpack } from '../../shared/pack';
import type { SourceFile } from '../analysis/analyze';
import { loadParsers } from '../analysis/extract';
import type { CodeGraph, Diagnostic } from '../analysis/model';
import { composeConfig, planServices, runComposeTrace, type ComposeRunInput } from '../docker/compose';
import { inSlices } from '../giveway';
import type { Hook } from '../runtime/hooks';
import { inContainers, mergeTraces, processTrace } from '../runtime/merge';
import { PauseSession } from '../runtime/pauses';
import { findEntries, runAndTrace, type EntryPoint, type RunInput, type RunResult } from '../runtime/runner';
import { callsByThread, readTrace, recordedCalls, savedRun, traceDiagnostics, type RunTrace } from '../runtime/trace';
import { recordedRun, shownRun, type ShownRun } from '../runtime/values';
import { targetsFor, type BuildInfo } from '../verify/buildinfo';
import type { CompileCommand } from '../verify/compiledb';
import type { Toolchain } from '../verify/toolchain';
import type { ComposeAsk, EditorCalls, Program, Recorded, RunAsk, RunCalls, RunEnd, RunNews, ToolSettings } from './api';

/** What programs are made of. */
export interface Code {
  root: string;
  graph: CodeGraph;
  files: SourceFile[];
  includePaths: string[];
}

/** What the runs ask of the workspace (workspace.ts). */
export interface CodeCalls {
  /** As it was read last. */
  code(): Code;
  toolchain(settings: ToolSettings): Promise<Toolchain>;
  /** The programs the project's own build makes, and how. */
  build(): Promise<BuildInfo>;
  /** The commands it wrote down (compile_commands.json). */
  compileCommands(): CompileCommand[] | undefined;
}

export interface RunParts {
  /** The parsers, shipped beside the extension's scripts. */
  wasmDir: string;
  /** What a traced program is linked with or runs under, shipped with them. */
  runtimeDir: string;
  /** Where programs are built and run: a folder for each kind of run, emptied for each, and one with what was built, which stays. */
  scratch: string;
  /** What the runtimes build once is kept here, for every workspace. */
  cache: string;
}

/** What a run on this machine and one in containers have in common: how it is ended, and how it says how it goes. */
type Shared = Pick<RunInput, 'signal' | 'finish' | 'pauses' | 'live' | 'log' | 'onStage' | 'runtimeDir' | 'buildDir' | 'parsers'>;

/** A run in progress. */
interface Going {
  cancel: AbortController;
  finish: AbortController;
  /** The hooks as they are now, and from its start on what follows them. */
  hooks: Hook[];
  pauses?: PauseSession;
  /** The end of it, and of its programs. */
  over?: Promise<unknown>;
}

export class Runs implements RunCalls {
  private now?: Going;
  private last?: ArrayBuffer;

  constructor(
    private readonly workspace: CodeCalls,
    private readonly editor: Pick<EditorCalls, 'confirmRestart'>,
    private readonly parts: RunParts,
    private readonly running?: (pid: number | undefined) => unknown,
  ) {}

  /** Ends the run in progress: over once its programs have ended. */
  async close(): Promise<void> {
    await this.cancel();
    await this.now?.over;
  }

  // ---------------------------------------------------------------- what there is to run

  async entries(): Promise<EntryPoint[]> {
    return findEntries(this.workspace.code().graph);
  }

  async programs(file: string): Promise<Program[]> {
    const { root } = this.workspace.code();
    const { targets } = await this.workspace.build();
    return targetsFor(targets, path.join(root, ...file.split('/'))).map((t) => ({
      name: t.name,
      folder: folderOf(root, t.dir),
      from: t.from,
      options: [...new Set(t.units.flatMap((u) => u.args.filter((a) => a.startsWith('-D')))), ...t.linkFlags.filter((f) => f.startsWith('-l'))],
    }));
  }

  async services({ composeFiles, docker = 'docker' }: Pick<ComposeRunInput, 'composeFiles' | 'docker'>): Promise<string[]> {
    const { root, files } = this.workspace.code();
    const project = await composeConfig(docker, composeFiles);
    const { plans } = planServices(project, root, { sources: files });
    return plans.length ? plans.map((p) => p.name) : Object.keys(project.services);
  }

  // ---------------------------------------------------------------- running

  run({ program, tools, asBuilt, hooks, ...ask }: RunAsk, w: With<RunNews> = {}): Promise<RunEnd | undefined> {
    return this.alone(hooks, w, async (code, shared) => {
      const { root } = code;
      const { targets } = program ? await this.workspace.build() : { targets: [] };
      return runAndTrace({
        ...ask,
        ...code,
        ...shared,
        toolchain: await this.workspace.toolchain(tools),
        compileCommands: asBuilt ? this.workspace.compileCommands() : undefined,
        target: program && targets.find((t) => t.name === program.name && folderOf(root, t.dir) === program.folder),
        workDir: path.join(this.parts.scratch, 'run'),
        cacheDir: this.parts.cache,
        running: (pid) => void this.running?.(pid),
      });
    });
  }

  compose({ hooks, ...ask }: ComposeAsk, w: With<RunNews> = {}): Promise<RunEnd | undefined> {
    return this.alone(hooks, w, (code, shared) =>
      runComposeTrace({
        ...ask,
        ...code,
        ...shared,
        workDir: path.join(this.parts.scratch, 'compose'),
        confirmRecreate: (services) => this.editor.confirmRestart(services),
      }),
    );
  }

  /** A run by itself: the one before is cancelled, and its folders are not touched until its programs have ended. */
  private alone(
    hooks: Hook[],
    { news = () => undefined }: With<RunNews>,
    start: (code: Code, shared: Shared) => Promise<Omit<RunResult, 'stage'> & { needsConfig?: boolean }>,
  ): Promise<RunEnd | undefined> {
    const before = this.now;
    before?.cancel.abort();
    const going: Going = (this.now = { cancel: new AbortController(), finish: new AbortController(), hooks });
    const { signal } = going.cancel;
    const run = async (): Promise<RunEnd | undefined> => {
      try {
        await before?.over;
        if (signal.aborted) return undefined;
        const code = this.workspace.code();
        const pauses = (going.pauses = new PauseSession({ graph: code.graph, hooks: going.hooks, onChange: (state) => news({ is: 'pauses', state }) }));
        news({ is: 'pauses', state: pauses.state() });
        const { trace, needsConfig, notes, output, buildDiagnostics, runtimeDiagnostics } = await start(code, {
          signal,
          finish: going.finish.signal,
          pauses,
          live: (update) => news({ is: 'live', update }),
          log: (line) => news({ is: 'log', line }),
          onStage: (stage, message, done, total) => news({ is: 'stage', stage, message, done, total }),
          runtimeDir: this.parts.runtimeDir,
          buildDir: path.join(this.parts.scratch, 'built'),
          parsers: () => loadParsers(this.parts.wasmDir),
        });
        if (signal.aborted) return undefined;
        return { recorded: trace && this.keep(trace), needsConfig, notes, output, buildDiagnostics, runtimeDiagnostics };
      } finally {
        going.pauses?.end();
        if (this.now === going) this.now = undefined;
      }
    };
    const end = run();
    going.over = end.catch(() => undefined);
    return end;
  }

  async finish(): Promise<void> {
    this.now?.finish.abort();
  }

  async cancel(): Promise<void> {
    this.now?.cancel.abort();
  }

  // ---------------------------------------------------------------- the trace

  async open(files: string[]): Promise<RunEnd> {
    const { graph } = this.workspace.code();
    const read: { name: string; trace: RunTrace & { diagnostics?: Diagnostic[] } }[] = [];
    for (const file of files) {
      const command = path.basename(file);
      try {
        const text = await fs.promises.readFile(file, 'utf8');
        const trace = isSaved(text) ? savedRun(JSON.parse(text) as RunTrace) : await inSlices(readTrace(text, graph, { command }));
        // (whatever is no record of a tracer was passed over)
        if (!trace.lang && !trace.spans.t.length) throw new Error('no tracer wrote it');
        read.push({ name: command.replace(/\.(jsonl|json)$/, ''), trace });
      } catch (e) {
        throw new Error(`${command}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    }
    const [one] = read;
    const trace = read.length === 1 ? one.trace : mergeTraces(read, graph, { command: read.map((p) => p.name).join(' + ') });
    const known = read.length === 1 ? one.trace.diagnostics : undefined;
    return { recorded: this.keep(trace), notes: [], output: '', buildDiagnostics: [], runtimeDiagnostics: known ?? traceDiagnostics(trace, graph) };
  }

  private keep(trace: RunTrace): Recorded {
    this.last = pack(shownRun(trace));
    return whatIsIn(trace);
  }

  async trace(process: string | undefined): Promise<ArrayBuffer | undefined> {
    const { last } = this;
    // (a copy, to hand over)
    if (!last || process === undefined) return last?.slice(0);
    const part = processTrace(recordedRun(unpack<ShownRun>(last)), process, this.workspace.code().graph);
    return part && pack(shownRun(part));
  }

  async clear(): Promise<void> {
    this.last = undefined;
  }

  // ---------------------------------------------------------------- hooks

  async setHooks(hooks: Hook[]): Promise<void> {
    const { now } = this;
    if (!now) return;
    now.hooks = hooks;
    now.pauses?.setHooks(hooks);
  }

  async resume(): Promise<void> {
    this.now?.pauses?.resume();
  }

  async step(pause: string): Promise<void> {
    this.now?.pauses?.step(pause);
  }
}

const folderOf = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join('/') || '.';

/** Whether a file holds a run as `code-graph trace` saves it, not the lines a tracer writes. */
function isSaved(text: string): boolean {
  const first = text.trimStart();
  return first.startsWith('{"schema":1') || (first.startsWith('{') && !first.includes('\n') && first.includes('"spans"'));
}

function whatIsIn({ threads, spans, exit, procs = [], ...rest }: RunTrace): Recorded {
  const callsOf = callsByThread(spans);
  return {
    threads: threads.length,
    calls: recordedCalls(spans),
    exit,
    processes: procs.length > 1 ? procs.map((p) => ({ name: p.name, threads: p.threads.length, calls: p.threads.reduce((n, th) => n + (callsOf.get(th) ?? 0), 0), exit: p.exit })) : [],
    inContainers: inContainers({ ...rest, threads, spans, exit, procs }),
  };
}
