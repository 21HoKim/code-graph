/**
 * What the extension and the workspace ask of each other. All that is worked out of the source files lives in the
 * workspace (workspace.ts), on a thread of its own (thread.ts), so that the editor, whose extensions share one thread,
 * goes on while a large workspace is read, linked or compiled. The extension keeps what only it can do: finding the
 * files, the settings, the language servers, the views. The two talk as in shared/calls.ts.
 *
 * Something new to do with the code is a line in `WorkspaceCalls` and a function of the `Workspace`.
 */
import type { With } from '../../shared/calls';
import type { GraphSent } from '../../shared/graphpatch';
import type { Family } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { ChangeSet } from '../analysis/impact';
import type { Position } from '../analysis/langserver';
import type { PartialInfo } from '../analysis/model';
import type { BuildTarget } from '../verify/buildinfo';
import type { Checked } from '../verify/checks';
import type { Toolchain } from '../verify/verify';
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

export interface Build {
  targets: BuildTarget[];
  from?: BuildTarget['from'];
  error?: string;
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
  /** The files that can be checked and run. */
  sources(): Promise<SourceFile[]>;
  /** Compiles every source file, or `units`, to find the problems in them; those of the others stay. */
  check(ask: { units?: string[]; settings: CheckSettings }, w?: With<Progress>): Promise<Checked>;
  /** The files to check again after these were saved. */
  affectedBy(saved: string[]): Promise<string[]>;
  toolchain(settings: ToolSettings): Promise<Toolchain>;
  /** The programs the project's own build makes, and how. */
  build(): Promise<Build>;
  /** A build file changed: `build` reads them again. */
  buildChanged(): Promise<void>;
  /** What changed since a commit, branch or tag, or since the branch checked out left it (`mergeBase`). */
  changes(ask: { base?: string; mergeBase: boolean }): Promise<ChangeSet>;
  /** Writes the graph to a file, as JSON. */
  exportTo(file: string): Promise<void>;
  /** The session ends: over once all that the next one can use is written. Nothing is asked after it. */
  close(): Promise<void>;
}

/** What the workspace asks the extension. */
export interface EditorCalls {
  /** A language server's word on these places of a file (`LanguageOracle.tokenTypes`). */
  tokenTypes(ask: { file: string; at: readonly Position[] }): Promise<(string | undefined)[] | undefined>;
  /** Where a language server says the name at this place is defined (`LanguageOracle.definition`). */
  definition(ask: { file: string; at: Position }): Promise<{ file: string; line: number } | null | undefined>;
  /** Language servers said more about the workspace after `analyze` was over: there is a newer graph. */
  refined(a: Analysis): Promise<void>;
  /** A line for the log. */
  log(line: string): Promise<void>;
}
