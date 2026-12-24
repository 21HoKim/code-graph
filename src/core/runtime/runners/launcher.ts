/**
 * What Run & Trace (runner.ts) asks of a family of languages: which programs the workspace has, and one of them made
 * ready to run under its tracer. A new family: a launcher in a file of its own here, listed in runner.ts.
 */
import type { CodeGraph, Diagnostic } from '../../analysis/model';
import type { FunctionTable } from '../functiontable';
import type { EntryPoint, RunInput } from '../runner';

/** A program ready to run: what is started, and with what its tracer needs. */
export interface Launch {
  cmd: string;
  args: string[];
  /** Added to the environment it gets. */
  env: NodeJS.ProcessEnv;
  /** What runs, for the log and the run's title; the user's arguments follow it. */
  title: string;
  /** The functions its trace numbers (`FamilyTraits.functions`). */
  functions?: FunctionTable;
  /** Where it runs unless the user says, when that is not the workspace's folder. */
  dir?: string;
  /** The traced copy of the workspace it runs in instead; the user's folder is one of the copy then. */
  copy?: string;
}

/** Why there is nothing to run: the problems of its build and what the build printed (the notes say the rest). */
export interface NoLaunch {
  problems: Diagnostic[];
  output: string;
}

/** The run a program is made ready for. */
export interface Launching {
  /** Where its tracer writes. */
  traceFile: string;
  /** The environment it will get, before what the launcher adds. */
  env: Readonly<NodeJS.ProcessEnv>;
  /** What the user should know of how the run came about. */
  note: (text: string) => void;
}

export interface Launcher {
  /** The programs of the workspace CodeGraph can start. */
  entries(g: CodeGraph): EntryPoint[];
  /** Builds `o.entry` where its languages are built, and says how it is started. */
  prepare(o: RunInput, run: Launching): Promise<Launch | NoLaunch>;
}
