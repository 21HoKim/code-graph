/** Runs a tool (a compiler, an interpreter, a build command) to its end and collects what it prints. Node-only. */
// oxlint-disable-next-line eslint/no-restricted-imports -- what the others call
import { spawn, type ChildProcess } from 'child_process';

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** So much of what it prints is kept, of each output (4 MB); all of it: `Infinity`. */
  most?: number;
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
