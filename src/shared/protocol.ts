/** Messages between the extension host and the webview. */
import type { ChangeSet } from '../core/analysis/impact';
import type { CodeGraph, Diagnostic, VerifyInfo } from '../core/analysis/model';
import type { Hook } from '../core/runtime/hooks';
import type { LiveUpdate } from '../core/runtime/live';
import type { PauseState } from '../core/runtime/pauses';
import type { Peek } from '../core/source/peek';
import type { RunTrace } from '../core/runtime/trace';
import type { GraphPatch } from './graphpatch';
import type { Lang } from './langs';

export type { VerifyInfo };

export type LevelSetting = 'auto' | 'dir' | 'file' | 'namespace' | 'class' | 'function';

export interface ViewSettings {
  defaultLevel: LevelSetting;
  layout: 'circuit' | 'network';
  flow: 'run' | 'all' | 'focus' | 'off';
  maxParticles: number;
  showGuesses: boolean;
  /** Files view: a C/C++ source goes inside the header it implements. */
  headerWrapsSource?: boolean;
  lang: string;
  /** Running inside VS Code (false = standalone demo page). */
  host: boolean;
  /** Workspace trust: compile checks and Run & Trace execute tools, so they need a trusted workspace. */
  trusted?: boolean;
}

/** The threads stopped by hooks in the run in progress; `local`: it runs on this machine (a debugger can attach). */
export type RunPauses = PauseState & { local: boolean };

/** compile = syntax-only check · editor = language servers · build = real build for Run & Trace · runtime = exceptions/crashes */
export type DiagSet = 'compile' | 'editor' | 'build' | 'runtime';

export interface CodeAsk {
  file: string;
  line: number;
  endLine?: number;
  /** stmt: the statement at `line` · returns: the return statements at `lines` · text: colour `text` as `lang` */
  what: 'stmt' | 'returns' | 'text';
  /** returns: the lines of the function's own return statements (`Entity.rets`). */
  lines?: number[];
  text?: string;
  lang?: Lang;
}

/** A few lines of code, dedented; `html`: the same lines with the editor theme's syntax colours (escaped). */
export interface CodeSnip {
  first: number;
  last: number;
  lines: string[];
  html?: string[];
}

export type HostMessage =
  /** `seq`: the graph's number, which a later 'graphPatch' names as its base (set by the host when it sends one). */
  | { type: 'graph'; graph: CodeGraph; settings: ViewSettings; reason: 'initial' | 'update'; seq?: number }
  /** A graph as what changed since the graph numbered `patch.base` (shared/graphpatch.ts). */
  | { type: 'graphPatch'; patch: GraphPatch; seq: number; settings: ViewSettings; reason: 'initial' | 'update' }
  | { type: 'progress'; done: number; total: number }
  | { type: 'cursor'; file: string; line: number }
  | { type: 'focusFile'; file: string }
  /** Show a folder or file of the workspace (a folder picked to analyze that already is). */
  | { type: 'revealPath'; path: string }
  /** Draw only this workspace folder ('' : the whole workspace again). */
  | { type: 'showFolder'; path: string }
  | { type: 'diagnostics'; set: DiagSet; diagnostics: Diagnostic[]; info?: VerifyInfo }
  | { type: 'task'; task: 'verify' | 'build' | 'run'; state: 'start' | 'progress' | 'done' | 'error'; message?: string; done?: number; total?: number }
  /** `scope`: a view of one process (container) of a trace of several. */
  | { type: 'trace'; trace: RunTrace | null; notes?: string[]; scope?: string }
  | { type: 'showProblems' }
  /** A run in progress: what runs right now ('tick', every 250 ms), until 'end' (its trace follows). */
  | { type: 'live'; state: 'tick' | 'end'; update?: LiveUpdate }
  /** Another view of the same run played, paused, jumped or changed speed: follow it. */
  | { type: 'replay'; t: number; playing: boolean; speed: number }
  /** Answer to a webview 'peek': the source lines for a hover preview (null: file not readable). */
  | { type: 'peek'; req: number; peek: Peek | null; final?: boolean }
  /** Answer to a webview 'code': per asked item, its snippets (null: file not readable). */
  | { type: 'code'; req: number; items: (CodeSnip[] | null)[] }
  /** The colour theme changed: previews shown so far have the old colours. */
  | { type: 'peekReset' }
  /** What changed against a git version (null: change impact turned off); `error`: why there is none. */
  | { type: 'changes'; changes: ChangeSet | null; error?: string }
  /** The workspace's hooks, and the threads they stopped in the run in progress (null: no run; `local`: on this
   *  machine, where a debugger can attach). */
  | { type: 'hooks'; hooks: Hook[]; pauses: RunPauses | null }
  | { type: 'error'; message: string };

export type WebviewMessage =
  | { type: 'ready' }
  /** A 'graphPatch' for a graph the view does not hold: the whole graph, please. */
  | { type: 'needGraph' }
  | { type: 'open'; file: string; line: number }
  /** A few source lines for the tooltip: a definition (`count` lines, up to `endLine`) or a call site (`count: 1`). */
  | { type: 'peek'; req: number; file: string; line: number; endLine?: number; count?: number }
  /** Code for the details panel: the statement at a line (a call), or the `return`s of a function. */
  | { type: 'code'; req: number; items: CodeAsk[] }
  | { type: 'reanalyze' }
  /** A workspace analyzed in part: analyze this folder or file next (a block with nothing read was double-clicked). */
  | { type: 'analyzePath'; path: string }
  | { type: 'exportGraph' }
  | { type: 'verify' }
  /** `again`: as the run shown was, with Docker Compose or here. */
  | { type: 'runTrace'; again?: boolean }
  | { type: 'loadTrace' }
  | { type: 'clearTrace' }
  /** Open a view per process (container) of the trace, or of the one named. */
  | { type: 'splitTrace'; proc?: string }
  /** Stop the run in progress and show what it recorded. */
  | { type: 'stopRun' }
  /** The replay was played, paused, moved or sped up here: the other views of the run follow. */
  | { type: 'replay'; t: number; playing: boolean; speed: number }
  /** Change impact: compare with a git version (`pick`: let the user choose it), or stop (`off`). */
  | { type: 'changes'; pick?: boolean; off?: boolean; resume?: boolean }
  /** Add a hook (no id) or change one. */
  | { type: 'setHook'; hook: Omit<Hook, 'id'> & { id?: string } }
  /** Remove these hooks (none named: all). */
  | { type: 'removeHooks'; ids?: string[] }
  /** Stopped threads: all go on · one goes on to its next call · a debugger attaches to its process. */
  | { type: 'resume' }
  | { type: 'step'; key: string }
  | { type: 'debugPause'; key: string };

/** What the sidebar's actions do; the host maps each to its command (src/host/home.ts), nothing else runs. */
export type HomeAction = 'open' | 'verify' | 'runTrace' | 'runCompose' | 'settings' | 'guide' | 'trust';

/** The sidebar's state: what the workspace allows and has. */
export interface HomeState {
  lang: string;
  /** Workspace trust: compile checks and runs start tools, so they need a trusted workspace. */
  trusted: boolean;
  /** The workspace has a Compose file (or one set in the settings). */
  compose: boolean;
  /** Folders holding source code; null while they are being listed. */
  folders: { path: string; files: number }[] | null;
}

/** Messages from the extension host to the sidebar (src/webview/home.ts). */
export type HomeHostMessage =
  | ({ type: 'state' } & HomeState)
  /** A folder picked in the system's folder dialog, as a workspace path (undefined: outside the workspace). */
  | { type: 'picked'; path?: string };

/** Messages from the sidebar to the extension host. */
export type HomeMessage =
  | { type: 'ready' }
  | { type: 'action'; action: HomeAction }
  /** Show this folder alone in the circuit view ('' = the whole workspace). */
  | { type: 'showFolder'; path: string }
  /** Pick a folder with the system's folder dialog. */
  | { type: 'browse' };
