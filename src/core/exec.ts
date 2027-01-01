/** Runs a tool (a compiler, an interpreter, a build command) to its end and collects what it prints. Node-only. */
// oxlint-disable-next-line eslint/no-restricted-imports -- what the others call
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** So much of what it prints is kept, of each output (4 MB); all of it: `Infinity`. */
  most?: number;
  /** It keeps processors busy: the editor, and whatever else somebody is looking at, gets them first (`putBehind`). */
  behind?: boolean;
}

/** What a tool came to. */
export interface Ran {
  /** Null when it could not be started, or was ended. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Why it could not be started. */
  error?: string;
}

/** What is kept of a tool's output where nothing else is said: a compiler may find mistakes without end. */
export const OUTPUT_MAX = 4_000_000;

/** How far behind others a tool is put that keeps processors busy, as `nice` counts it. */
export const BEHIND = os.constants.priority.PRIORITY_BELOW_NORMAL;

/** A process, with all that it starts from now on, gets the processors when others leave them. */
export function putBehind(pid: number): void {
  try {
    os.setPriority(pid, BEHIND);
  } catch {
    // it has ended
  }
}

export function run(cmd: string, args: readonly string[], opts: RunOptions & { input?: string }): Promise<Ran> {
  return new Promise((resolve) => {
    const { most = OUTPUT_MAX } = opts;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout, stderr, timedOut });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env: opts.env ?? process.env });
    } catch (e) {
      resolve({ code: null, stdout, stderr, timedOut, error: String(e) });
      return;
    }
    if (opts.behind && child.pid) putBehind(child.pid);
    const abort = () => {
      child.kill('SIGKILL');
      // what it has started may go on, and hold these
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', abort);
    const end = (r: Pick<Ran, 'code' | 'error'>) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      resolve({ stdout, stderr, timedOut, ...r });
    };
    child.on('error', (e) => end({ code: null, error: String(e) }));
    child.on('close', (code) => end({ code }));
    // (none of them when this process may open no more)
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      if (stdout.length < most) stdout += text;
    });
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      if (stderr.length < most) stderr += text;
    });
    // a program that ends before it has read all of its input (EPIPE) says why by how it ends
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.input ?? '');
  });
}

/** Sends a signal to a process, or to a group of them (`-pid`). */
export function sendTo(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // it has ended, or is another user's
  }
}

/**
 * The environment for a tool whose words are read here: it says them in English, whatever language the system speaks.
 * The letters it can print stay those of the system: told `LC_ALL=C`, gcc writes a name in Hangul as `\U0000ac00`.
 */
export function inEnglish({ LC_ALL, ...env }: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, ...(LC_ALL && { LANG: LC_ALL, LC_CTYPE: LC_ALL }), LC_MESSAGES: 'C' };
}

/** What tools say of themselves (`gcc --version`): each is asked once, and that is its answer from then on. */
export class ToolAnswers {
  private readonly known = new Map<string, Promise<Ran>>();
  private readonly failed = new Set<string>();

  ask(cmd: string, args: readonly string[], { cwd, signal, env }: { cwd: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<Ran> {
    // (a name is looked up in PATH, wherever it is called from)
    const tool = /[\\/]/.test(cmd) ? path.resolve(cwd, cmd) : cmd;
    const key = JSON.stringify([tool, ...args]);
    let answer = this.known.get(key);
    if (!answer) {
      const there = fs.existsSync(cwd) ? cwd : path.parse(path.resolve(cwd)).root;
      this.known.set(key, (answer = run(tool, args, { cwd: there, signal, env, timeoutMs: 10_000 })));
      void answer.then((r) => r.code === 0 || this.failed.add(key));
    }
    return answer;
  }

  /** Those that could not answer are asked again from now on. */
  retry(): void {
    for (const key of this.failed) this.known.delete(key);
    this.failed.clear();
  }
}
