/**
 * What the extension and the workspace ask of each other. All that is worked out of the source files lives in the
 * workspace (workspace.ts), on a thread of its own (thread.ts), so that the editor, whose extensions share one thread,
 * goes on while a large workspace is read, linked, compiled or run. The extension keeps what only it can do: finding
 * the files, the settings, the language servers, the views. The two talk as in shared/calls.ts.
 *
 * Something new to do with the code is a line in `WorkspaceCalls` and a function of the `Workspace`; something new to do
 * with its programs, one in `RunCalls` and in the `Runs` (runs.ts).
 */
import type { With } from '../../shared/calls';
import type { GraphSent } from '../../shared/graphpatch';
import type { Family } from '../../shared/langs';
import type { ChangeSet } from '../analysis/impact';
import type { Position } from '../analysis/langserver';
import type { PartialInfo } from '../analysis/model';
import type { ComposeRunInput } from '../docker/compose';
import type { ExitInfo } from '../runtime/ending';
import type { Hook } from '../runtime/hooks';
import type { LiveUpdate } from '../runtime/live';
import type { PauseState } from '../runtime/pauses';
import type { EntryPoint, RunInput, RunResult, RunStage } from '../runtime/runner';
import type { BuildTarget } from '../verify/buildinfo';
import type { Checked } from '../verify/checks';
import type { Folder } from './folders';

export interface Progress {
  done: number;
  total: number;
}

/** The workspace as the editor has it, to be read. */
export interface Reading {
  folders: Folder[];
  /** Every source file by its path in the graph; left out while they are the ones given before. */
  files?: string[];
  /** C and C++ include folders, besides those the build files name. */
  includePaths: string[];
  /** With more files than this, only those under `paths` are read (analysis/partial.ts) … */
  maxFiles: number;
  /** … the newest last; and `also`, with its folder where that fits. */
  paths: string[];
  also?: string;
  /** Read every file again, also those that have not changed. */
  anew?: boolean;
  /** The families whose languages have a language server to be asked; left out: none is asked, nor what one said used. */
  servers?: Family[];
}

/** What there is to say of a workspace that was read. Its graph is asked for by itself (`WorkspaceCalls.graph`). */
export interface Analysis {
  /** The number of its graph. */
  seq: number;
  /** Not all of it was read. */
  partial?: PartialInfo;
  /** What its files are written in. */
  families: Family[];
  /** How many of its links are guesses, which a language server could tell exactly. */
  guesses: number;
  includePaths: string[];
  /** The build left a compile_commands.json. */
  compileCommands: boolean;
}

export interface ToolSettings {
  cc?: string;
  cxx?: string;
  python?: string;
}

export interface CheckSettings {
  tools: ToolSettings;
  /** Compile as the project's build does, as far as it can be told. */
  asBuilt: boolean;
  extraFlags: string[];
  timeoutMs: number;
}

/** What the workspace does when it is asked. Whatever needs its code fails until it was read once (`analyze`). */
export interface WorkspaceCalls {
  /**
   * Reads the files that changed and links the workspace. The newest reading asked for counts: one asked for while
   * another is under way is taken next, and both get what it gave. Language servers that say at once what was guessed
   * are waited for (a short while); what they say later is told (`EditorCalls.refined`).
   */
  analyze(ask: Reading, w?: With<Progress>): Promise<Analysis>;
  /** The newest graph, for who holds the one with this number (or none). */
  graph(held: number | undefined): Promise<GraphSent>;
  /** Whether a file's code was read, not its path alone. */
  isRead(file: string): Promise<boolean>;
  /**
   * Compiles the source files that are due, to find the problems in them: those in which something may have changed since
   * they were compiled last, in this session or an earlier one. What was found in the others then holds. `again`: also
   * those that have problems, with the tools that are there now. A check that is stopped fails; what it found holds.
   */
  check(ask: { settings: CheckSettings; again?: boolean }, w?: With<Progress>): Promise<Checked>;
  /** A build file changed: what the project's own build makes, and how, is read again when it is next needed. */
  buildChanged(): Promise<void>;
  /** What changed since a commit, branch or tag, or since the branch checked out left it (`mergeBase`). */
  changes(ask: { base?: string; mergeBase: boolean }): Promise<ChangeSet>;
  /** Writes the graph to a file, as JSON. */
  exportTo(file: string): Promise<void>;
  /** Its programs. */
  runs: RunCalls;
  /** The session ends: over once a program that runs has ended, and all that the next session can use is written. */
  close(): Promise<void>;
}

/** A program the project's own build makes. Its name and folder say which: one name may be made in several folders. */
export interface Program {
  name: string;
  /** Where it is made, as a path in the workspace. */
  folder: string;
  from: BuildTarget['from'];
  /** What it is built with that others made of the same file may not be: defines and libraries. */
  options: string[];
}

/** A run of a program on this machine, as in runtime/runner.ts. */
export interface RunAsk extends Pick<RunInput, 'entry' | 'args' | 'cwd' | 'env' | 'buildFlags' | 'linkFlags' | 'customBuild' | 'timeoutMs' | 'maxEvents' | 'values' | 'io'> {
  tools: ToolSettings;
  /** Compile as the project's build does, as far as it can be told. */
  asBuilt: boolean;
  /** Which program to build of the entry point; left out: one of the sources the graph follows from it. */
  program?: Pick<Program, 'name' | 'folder'>;
  hooks: Hook[];
}

/** A run of a Docker Compose project, as in docker/compose.ts. */
export interface ComposeAsk
  extends Pick<ComposeRunInput, 'composeFiles' | 'profiles' | 'services' | 'config' | 'docker' | 'timeoutMs' | 'startTimeoutMs' | 'maxEvents' | 'values' | 'io'> {
  hooks: Hook[];
}

/** How a run goes: a line for its log, what it is doing, what runs right now, which threads the hooks stopped. */
export type RunNews =
  | { is: 'log'; line: string }
  | ({ is: 'stage' } & RunStage)
  | { is: 'live'; update: LiveUpdate }
  | { is: 'pauses'; state: PauseState };

/** What came of a run, but for its trace, which is asked for by itself (`RunCalls.trace`). */
export interface RunEnd extends Pick<RunResult, 'notes' | 'output' | 'buildDiagnostics' | 'runtimeDiagnostics'> {
  /** Undefined when nothing was recorded. */
  recorded?: Recorded;
  /** CodeGraph has to be told about some of its services (`.codegraph.json`) to trace them. */
  needsConfig?: boolean;
}

/** What there is to say of a trace in a line or two. */
export interface Recorded {
  threads: number;
  calls: number;
  exit: ExitInfo;
  /** Each of its processes, when it has several. */
  processes: { name: string; threads: number; calls: number; exit: ExitInfo }[];
  inContainers: boolean;
}

/** The runs of the workspace's programs, and the trace of the last one. One at a time: a new one ends the one before. */
export interface RunCalls {
  /** The programs CodeGraph can start by itself. */
  entries(): Promise<EntryPoint[]>;
  /** Those the project's own build makes of an entry point's file. */
  programs(file: string): Promise<Program[]>;
  /** The services of a Docker Compose project that run the workspace's code; all of them when none seems to. */
  services(ask: Pick<ComposeRunInput, 'composeFiles' | 'docker'>): Promise<string[]>;
  /** Builds a program, runs it to its end and reads what it recorded. Undefined when it was cancelled. */
  run(ask: RunAsk, w?: With<RunNews>): Promise<RunEnd | undefined>;
  /** The same with the containers of a Docker Compose project. */
  compose(ask: ComposeAsk, w?: With<RunNews>): Promise<RunEnd | undefined>;
  /** Ends the run in progress, whose trace is read (Stop). */
  finish(): Promise<void>;
  /** Ends the run in progress, and nothing comes of it. */
  cancel(): Promise<void>;
  /** Reads a trace from files, one process each when there are several. */
  open(files: string[]): Promise<RunEnd>;
  /** The trace there is, or the part of one of its processes: a `ShownRun` (runtime/values.ts) as bytes (shared/pack.ts). */
  trace(process: string | undefined): Promise<ArrayBuffer | undefined>;
  /** Lets go of the trace. */
  clear(): Promise<void>;
  /** The hooks are these from now on, for the run in progress. */
  setHooks(hooks: Hook[]): Promise<void>;
  /** Every thread the hooks stopped goes on; or the one of this pause, to its next call. */
  resume(): Promise<void>;
  step(pause: string): Promise<void>;
}

/** What the workspace asks the extension. */
export interface EditorCalls {
  /** A language server's word on these places of a file (`LanguageOracle.tokenTypes`). */
  tokenTypes(ask: { file: string; at: readonly Position[] }): Promise<(string | undefined)[] | undefined>;
  /** Where a language server says the name at this place is defined (`LanguageOracle.definition`). */
  definition(ask: { file: string; at: Position }): Promise<{ file: string; line: number } | null | undefined>;
  /** Language servers said more about the workspace after `analyze` was over: there is a newer graph. */
  refined(a: Analysis): Promise<void>;
  /** These services of a Docker Compose project run already: may they be started again, traced, and put back afterwards? */
  confirmRestart(services: string[]): Promise<boolean>;
  /** A line for the log. */
  log(line: string): Promise<void>;
}

/** What the workspace's thread asks the one that started it. */
export interface HostCalls {
  editor: EditorCalls;
  /** The number of the program a run has just started, undefined when it has ended: who hears of it ends it, should the thread end before. */
  running(pid: number | undefined): Promise<void>;
}
