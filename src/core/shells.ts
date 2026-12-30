/**
 * Shells that start tools for a large process. On Linux a process starts another one by copying itself (`fork`), as long
 * as Node's libuv is older than 1.53. That copies no memory, only the tables that say where it is, but all threads of the
 * process wait meanwhile: 5 to 12 ms for each compiler of a check or a build in the editor's extension host, with its
 * hundreds of megabytes. A shell is copied in a tenth of a millisecond, so some are kept that start the tools, each one
 * tool at a time, and say when it has ended. They read what to start from this process, and so end with it. Node-only.
 */
// oxlint-disable-next-line eslint/no-restricted-imports -- what the others call
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import type { Socket } from 'net';
import * as path from 'path';
import type { Readable } from 'stream';
import { BEHIND, OUTPUT_MAX, putBehind, run, sendTo, type Ran, type RunOptions } from './exec';

/** Whether this process copies itself for each that it starts. */
export const COPIES_ITSELF = process.platform === 'linux' && isOlder(process.versions.uv, [1, 53]);

function isOlder(version: string, [major, minor]: readonly [number, number]): boolean {
  const [a, b] = version.split('.').map(Number);
  return a < major || (a === major && b < minor);
}

/**
 * As `run`, for a tool that is run many times over, as a compiler is for each file: to start it takes next to nothing, and
 * together they leave the processors to others (`RunOptions.behind`).
 */
export async function runOften(cmd: string, args: readonly string[], o: Omit<RunOptions, 'behind'>): Promise<Ran> {
  const ran = COPIES_ITSELF && !o.signal?.aborted ? await shells.run(cmd, args, o) : undefined;
  // (that also says why it cannot be started)
  return ran ?? run(cmd, args, { ...o, behind: true });
}

export class Shells {
  /** Those that have nothing to do, the one used last at the end, by the environment that they hand on. */
  private idle: { shell: Shell; env: string }[] = [];
  private bored?: NodeJS.Timeout;

  /** When nothing has been run for `idleMs`, all shells but one end; that one is for the next save. */
  constructor(private readonly idleMs = 60_000) {}

  /** Runs a tool to its end; undefined when it cannot be started. */
  async run(cmd: string, args: readonly string[], { env = process.env, ...o }: RunOptions): Promise<Ran | undefined> {
    const odd = unnameable(env);
    const words = [...(odd.length ? ['/usr/bin/env', ...odd] : []), cmd, ...args];
    const isOdd = cmd.startsWith('-') || (odd.length > 0 && cmd.includes('=')) || words.some((word) => word.includes('\0'));
    if (isOdd || !isUsable(`${o.cwd}/.`)) return undefined;
    const kind = JSON.stringify(env);
    const shell = this.resting(kind) ?? Shell.open(env);
    const ran = await shell?.run(`cd -P ${quoted(path.resolve(o.cwd))} && exec ${words.map(quoted).join(' ')}`, o);
    if (shell?.isThere) this.rest(shell, kind);
    // (a shell's codes for a tool that it cannot start may be a tool's own, too)
    const isNone = (ran?.code === 126 || ran?.code === 127) && !isFound(cmd, o.cwd, env.PATH);
    return isNone ? undefined : ran;
  }

  private resting(kind: string): Shell | undefined {
    this.idle = this.idle.filter((one) => one.shell.isThere);
    const at = this.idle.findLastIndex((one) => one.env === kind);
    return at < 0 ? undefined : this.idle.splice(at, 1)[0].shell;
  }

  private rest(shell: Shell, kind: string): void {
    shell.hold(false);
    this.idle.push({ shell, env: kind });
    this.bored ??= setTimeout(() => {
      for (const one of this.idle.splice(0, this.idle.length - 1)) one.shell.close();
    }, this.idleMs).unref();
    this.bored.refresh();
  }
}

class Shell {
  isThere = true;
  /** Whether its session is put behind others, or need not be. */
  private isBehind = false;
  private readonly outputs: readonly Output[];
  /** Called when the command under way has ended, or the shell. */
  private over?: () => void;

  /** Undefined when this process may start no more, or open no more. */
  static open(env: NodeJS.ProcessEnv): Shell | undefined {
    try {
      const started = spawn('/bin/sh', [], { cwd: '/', env, detached: true });
      started.on('error', () => undefined);
      return started.pid === undefined ? undefined : new Shell(started, started.pid);
    } catch {
      return undefined;
    }
  }

  private constructor(
    private readonly process: ChildProcessWithoutNullStreams,
    private readonly pid: number,
  ) {
    putBehind(pid);
    const { stdin, stdout, stderr } = process;
    // after all that a command prints comes this, and its exit code in three digits
    const mark = randomUUID();
    this.outputs = [stdout, stderr].map((from) => new Output(from, mark, () => this.outputs.every((o) => o.isOver) && this.over?.()));
    process.on('exit', () => {
      this.isThere = false;
      // what a command has started may go on, and hold these
      for (const one of [stdin, stdout, stderr]) one.destroy();
      this.over?.();
    });
    stdin.on('error', () => undefined);
    stdin.write(`over() { printf '${mark}%03d' $1; printf '${mark}%03d' $1 >&2; }\n`);
  }

  /**
   * Linux made for desktops shares out the processors by session, and this one has its own: it has to be put behind others
   * as well as the processes in it. The system takes one such word in a tenth of a second, so it may be the next command's turn.
   */
  private putSessionBehind(): void {
    try {
      fs.writeFileSync(`/proc/${this.pid}/autogroup`, String(BEHIND));
      this.isBehind = true;
    } catch (e) {
      // (it does no such thing)
      this.isBehind = (e as NodeJS.ErrnoException).code !== 'EAGAIN';
    }
  }

  /** What a command came to; undefined when the shell has gone meanwhile, though nobody has ended it. */
  async run(command: string, { timeoutMs, signal, most = OUTPUT_MAX }: Omit<RunOptions, 'cwd' | 'env'>): Promise<Ran | undefined> {
    this.hold(true);
    if (!this.isBehind) this.putSessionBehind();
    for (const o of this.outputs) o.most = most;
    let timedOut = false;
    let isEnded = false;
    // what the command has started is of the shell's group, too
    const end = () => {
      isEnded = true;
      if (this.isThere) sendTo(-this.pid, 'SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      end();
    }, timeoutMs);
    signal?.addEventListener('abort', end);
    await new Promise<void>((resolve) => {
      this.over = resolve;
      this.process.stdin.write(`(${command}) </dev/null; over $?\n`);
    });
    this.over = undefined;
    clearTimeout(timer);
    signal?.removeEventListener('abort', end);
    if (!this.isThere && !isEnded) return undefined;
    const [stdout, stderr] = this.outputs.map((o) => o.take());
    return { code: isEnded ? null : stdout.code, stdout: stdout.text, stderr: stderr.text, timedOut };
  }

  /** Whether this process goes on for as long as the shell does. */
  hold(on: boolean): void {
    const { stdin, stdout, stderr } = this.process;
    for (const one of [this.process, stdin as Socket, stdout as Socket, stderr as Socket]) {
      if (on) one.ref();
      else one.unref();
    }
  }

  close(): void {
    this.process.stdin.end();
  }
}

/** What a command prints to one of a shell's outputs. */
class Output {
  /** So much of it is kept. */
  most = OUTPUT_MAX;
  private parts: Buffer[] = [];
  private size = 0;
  /** The last that came: the mark may come in parts. */
  private last = Buffer.alloc(0);
  /** Where the mark is, and the exit code behind it. */
  private end?: { at: number; code: number };

  constructor(from: Readable, mark: string, over: () => void) {
    const length = mark.length + 3;
    from.on('data', (part: Buffer) => {
      if (this.size < this.most) this.parts.push(part);
      this.size += part.length;
      const last = Buffer.concat([this.last, part]);
      const at = last.indexOf(mark);
      if (at >= 0 && last.length >= at + length) {
        this.end = { at: this.size - last.length + at, code: Number(last.toString('latin1', at + mark.length, at + length)) };
        over();
      }
      this.last = last.subarray(-length);
    });
  }

  get isOver(): boolean {
    return this.end !== undefined;
  }

  /** All of it, for the next command to begin with nothing. */
  take(): { text: string; code: number | null } {
    const { parts, end } = this;
    this.parts = [];
    this.size = 0;
    this.last = Buffer.alloc(0);
    this.end = undefined;
    // (a tool that a signal has ended: 128 and its number)
    const code = end && end.code <= 128 ? end.code : null;
    return { text: Buffer.concat(parts).toString('utf8', 0, end?.at), code };
  }
}

/** The variables that a shell does not hand on, as it can have none of that name (a function that bash exports): `name=value`. */
const unnameable = (env: NodeJS.ProcessEnv): string[] =>
  Object.entries(env).flatMap(([name, value]) => (value === undefined || /^[A-Za-z_]\w*$/.test(name) ? [] : [`${name}=${value}`]));

/** A word that a shell takes as it is. */
const quoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

const isUsable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Whether a program is there: by its path, or by its name in one of the folders of `PATH`. */
function isFound(cmd: string, cwd: string, PATH = ''): boolean {
  const all = cmd.includes('/') ? [cmd] : PATH.split(':').map((folder) => path.join(folder || '.', cmd));
  return all.some((file) => isUsable(path.resolve(cwd, file)));
}

const shells = new Shells();
