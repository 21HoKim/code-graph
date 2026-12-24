/**
 * A program started on this machine, with every process it starts: it runs to its end, to the time limit or to a stop,
 * which reaches all of them. Not over before the program has ended, nothing it started holds its output any more and none
 * of its traced processes runs: one that goes on in the background (a daemon) is part of the run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { run } from '../exec';
import { runningTimer } from './pauses';
import { headerOf } from './processes';

/** How much of what a program prints is kept: its end. */
export const OUTPUT_MAX = 64 * 1024;

/** After a stop is asked: when what still runs is killed, and when it is not waited for any longer (ms). */
const PATIENCE = 2500;
const GIVE_UP = 500;
/** How often it is asked whether a process in the background still runs (ms). */
const LOOK = 250;

/**
 * How a stop reaches a traced program. `signal`: SIGTERM, which the runtimes take as a stop, ending the trace as the
 * program ends. `file`: the runtimes end the run the same way when a file appears (CODE_GRAPH_STOP_FILE); on Windows,
 * where a process cannot be sent a signal and a kill ends it before its runtime writes the trace's end.
 */
export type StopWay = 'signal' | 'file';

export function stopWay(platform: NodeJS.Platform = process.platform): StopWay {
  return platform === 'win32' ? 'file' : 'signal';
}

export interface ProgramOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The time it may run, 0 = no limit; not counted while `paused` says it is stopped (a hook). */
  timeoutMs: number;
  paused?: () => boolean;
  /** Cancels the run. */
  signal?: AbortSignal;
  /** Ends it as the user asked (Stop). */
  finish?: AbortSignal;
  /** A stop is asked by creating this file, not by SIGTERM (see `StopWay`). */
  stopFile?: string;
  /** The trace files its processes have made so far. */
  traces?: () => string[];
  /** Told its number when it has started, and undefined when it has ended. */
  running?: (pid: number | undefined) => void;
}

export interface ProgramEnd {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  stopped?: boolean;
  /** When it was stopped (ms since 1970), at the time limit or by the user. */
  stoppedAt?: number;
  /** What it printed (the end of it). */
  output: string;
  /** It could not be started. */
  error?: string;
}

/** The variable that says a process is this run's: whoever has it was started by the program, or by one it started. */
const MARK = 'CODE_GRAPH_RUN';

/** A program is started in a group of its own, so that a stop reaches what it starts too (Windows has none: taskkill walks its tree). */
const GROUPED = process.platform !== 'win32';

/** Ends a program that `runProgram` started, at once: whoever ran it goes, and it must not go on alone. */
export function abandon(pid: number): void {
  sendTo(GROUPED ? -pid : pid, 'SIGKILL');
}

/** Runs a program: no stdin, its output captured. */
export function runProgram(cmd: string, args: string[], o: ProgramOptions): Promise<ProgramEnd> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let stopped = false;
    let stoppedAt: number | undefined;
    let child: ChildProcess;
    const mark = `${process.pid}-${Date.now()}`;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: { ...o.env, [MARK]: mark }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: GROUPED });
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
    if (child.pid !== undefined) o.running?.(child.pid);

    const inBackground = new Background(o.traces ?? (() => []), mark);
    /** Sends a signal to the program's group and to the traced processes that left it. */
    const reach = async (signal: 'SIGTERM' | 'SIGKILL') => {
      if (!GROUPED) {
        if (child.pid) await run('taskkill', ['/PID', String(child.pid), '/T', '/F'], { cwd: o.cwd, timeoutMs: PATIENCE });
        return;
      }
      sendTo(-child.pid!, signal);
      for (const p of await inBackground.running()) if (p.group !== child.pid) sendTo(p.pid, signal);
    };

    let given = false;
    const waiting: NodeJS.Timeout[] = [];
    const stop = () => {
      if (stoppedAt !== undefined) return;
      stoppedAt = Date.now();
      if (!ask(o.stopFile)) void reach('SIGTERM');
      waiting.push(
        setTimeout(() => {
          void reach('SIGKILL').then(() => {
            waiting.push(
              setTimeout(() => {
                // what is left is not to be ended from here (another user's), and holds the output
                given = true;
                child.stdout?.destroy();
                child.stderr?.destroy();
              }, GIVE_UP),
            );
          });
        }, PATIENCE),
      );
    };
    const timer =
      o.timeoutMs > 0
        ? runningTimer(o.timeoutMs, o.paused, () => {
            timedOut = true;
            stop();
          })
        : undefined;
    // Stop (`finish`) and a cancel (`signal`) both end it on the user's word: a stop, not a failure (core/runtime/ending.ts)
    const finish = () => {
      stopped = true;
      stop();
    };
    for (const s of [o.signal, o.finish]) {
      s?.addEventListener('abort', finish);
      if (s?.aborted) finish();
    }
    const gone = () => child.pid !== undefined && abandon(child.pid);
    process.once('exit', gone); // it does not outlive this process

    const end = (r: Pick<ProgramEnd, 'code' | 'signal' | 'error'>) => {
      timer?.clear();
      for (const t of waiting) clearTimeout(t);
      process.removeListener('exit', gone);
      o.running?.(undefined);
      o.signal?.removeEventListener('abort', finish);
      o.finish?.removeEventListener('abort', finish);
      resolve({ ...r, timedOut, stopped, stoppedAt, output: output.length > OUTPUT_MAX ? '…' + output.slice(-OUTPUT_MAX) : output });
    };
    child.on('error', (e) => end({ code: null, signal: null, error: String(e) }));
    // the program has ended and its output is closed
    child.on('close', (code, signal) => {
      const over = async () => {
        if (GROUPED && !given && (await inBackground.running()).length) waiting.push(setTimeout(() => void over(), LOOK));
        else end({ code, signal });
      };
      void over();
    });
  });
}

/** Asks the traced processes to end by a file; false when there is none to make. */
function ask(file: string | undefined): boolean {
  if (!file) return false;
  try {
    fs.writeFileSync(file, '');
    return true;
  } catch {
    return false;
  }
}

function sendTo(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // it has ended, or is another user's
  }
}

/** The traced processes of a run as the system has them: known by their traces, which have no end while they run. */
class Background {
  private readonly over = new Set<string>();

  constructor(
    private readonly traces: () => string[],
    private readonly mark: string,
  ) {}

  /** Those that run now, with the group each is in. */
  async running(): Promise<{ pid: number; group: number }[]> {
    const out: { pid: number; group: number }[] = [];
    for (const file of this.traces()) {
      if (this.over.has(file)) continue;
      const pid = headerOf(file)?.pid;
      if (typeof pid !== 'number') continue; // it is being made
      const group = hasEnded(file) ? undefined : await groupOf(pid, this.mark);
      if (group === undefined) this.over.add(file);
      else out.push({ pid, group });
    }
    return out;
  }
}

/** Whether a trace has its last record. */
function hasEnded(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const from = Math.max(0, fs.fstatSync(fd).size - buf.length);
      return /^\{"k": ?"end".*\n$/m.test(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, from)));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true; // no such file
  }
}

/** The group a process is in; undefined when it has ended, or its number is another program's by now. */
async function groupOf(pid: number, mark: string): Promise<number | undefined> {
  const own = `${MARK}=${mark}`;
  if (process.platform === 'linux') {
    try {
      if (!fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(own)) return undefined;
      // "pid (name) state parent group …": the name may hold anything
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return state === 'Z' ? undefined : Number(group);
    } catch {
      return undefined;
    }
  }
  const r = await run('ps', ['-Eww', '-o', 'pgid=,command=', '-p', String(pid)], { cwd: '/', timeoutMs: PATIENCE });
  return r.code === 0 && r.stdout.split(/\s+/).includes(own) ? Number.parseInt(r.stdout, 10) : undefined;
}
