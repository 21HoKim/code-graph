/**
 * What compilers made for a run, kept for the next one: a file is made again only when something it was made of has
 * changed. That is the command, the compiler, what compilers read of the environment, and every file that was read, the
 * system's headers too: gcc and clang say which (`-MD`). What another compiler makes is made anew each time.
 *
 * In the folder, for each command:
 *   <what>-<command>.json     what it made, and of what: the files it read, and how each of them was
 *   <what>-<command>-<any>.o  that file, never written again under this name
 *
 * So what is found is right, whoever else uses the folder meanwhile and whenever they end. One change is not noticed: a
 * header that is new, and found before one that was read. Who knows of such headers says so (`Compile.also`). Node-only.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { push } from '../../shared/table';
import { run } from '../exec';

/** A file to be made by one call of a compiler. */
export interface Compile {
  /** What it is made of, in words of our own: the path of a source, say. Its name begins like that. */
  what: string;
  cmd: string;
  /** All but the file that is made. */
  args: readonly string[];
  cwd: string;
  /** How the file's name ends: an object's unless this says otherwise. */
  ending?: string;
  /** What else decides what comes of it: with another value it is another command. */
  also?: string;
}

type Ran = Awaited<ReturnType<typeof run>>;

/** Calls the compiler with the arguments of the command, or with these instead; what it makes is the cache's to name. */
export type Compiler = (args?: readonly string[]) => Promise<Ran>;

export interface Made<T> {
  file: string;
  /** What was said of it when it was made. */
  said: T;
  /** It was there already. */
  kept: boolean;
}

/** What is known of the file a command made. */
interface Known<T> extends Pick<Made<T>, 'said'> {
  /** Its name in the folder. */
  file: string;
  /** The files read for it, and how they were (`stateOf`); null when its compiler did not list them. */
  read: [path: string, state: string | null][] | null;
}

/** Another one when what is known of a file is written down in another way, or means something else. */
const FORMAT = 1;

/** The compilers that list what they read, by what they say of themselves (`--version`). */
const LISTS_WHAT_IT_READ = /\bclang\b|Free Software Foundation/;

/** What gcc, clang and their usual wrappers read of the environment that changes what they make. */
const READ_BY_COMPILERS = /^(CPATH|\w+_INCLUDE_PATH|COMPILER_PATH|GCC_EXEC_PREFIX|CCC_\w+|SDKROOT|DEVELOPER_DIR|\w+_DEPLOYMENT_TARGET|SOURCE_DATE_EPOCH|NIX_(CC|CFLAGS|LDFLAGS)\w*)$/;

/** Of each `what`, this many commands are remembered: programs may build a source each in their own way. */
const COMMANDS = 4;
/** What was not used for a month is cleared away. */
const UNUSED_MS = 30 * 24 * 3_600_000;
/** A file nobody knows of was left by a process that ended, unless one is just making it. */
const LEFT_MS = 24 * 3_600_000;
/** A file as new as this may have been written while it was read: the clocks of some file systems count two seconds. */
const NEW_MS = 2_000;

/** A name in the folder: `<what>-<command>`, and what follows. */
const NAMED = /^((.+-[\da-f]{8})-[\da-f]{16})(.*)$/;

export class BuildCache {
  private readonly folder: string;
  /** How files are, by their paths: looked at once, so that all that is made is said to be made of them as they were then. */
  private readonly states = new Map<string, string | undefined>();
  private readonly versions = new Map<string, Promise<string>>();
  private tidied = false;

  /** Kept in the first of these folders that can be written to. A cache is for one build: the next looks at the files anew. */
  constructor(folders: readonly (string | undefined)[], private readonly o: { timeoutMs: number; signal?: AbortSignal }) {
    const given = folders.flatMap((f) => f ?? []);
    this.folder = path.join(given.find(canHold) ?? given[given.length - 1], 'compiled');
  }

  /** The files are now as compilers will find them: what is made of files that were only just written is kept too. */
  look(files: Iterable<string>): void {
    for (const file of files) this.stateOf(file);
  }

  /** What one call of a compiler makes, or why it makes nothing. */
  async compile(c: Compile): Promise<{ file: string } | { error: string }> {
    let error = '';
    const made = await this.make(c, async (compiler) => {
      const r = await compiler();
      if (r.code === 0) return true;
      error = r.error ?? r.stderr;
      return undefined;
    });
    return made ? { file: made.file } : { error };
  }

  /**
   * What a command makes: the file it made before while that is still what it would make, else a new one. `make` calls
   * the compiler, more than once where it has to; the last call counts. What it returns is said again whenever the file
   * is used; undefined when nothing was made.
   */
  async make<T>(c: Compile, make: (compiler: Compiler) => Promise<T | undefined>): Promise<Made<T> | undefined> {
    const version = await this.version(c.cmd, c.cwd);
    const command = `${stem(c.what)}-${digest(c.what, 8)}-${digest([FORMAT, c.cmd, c.args, c.cwd, c.also, version, environment()], 16)}`;
    const note = this.at(`${command}.json`);
    const last = known<T>(note);
    if (last && this.isAsItWas(last)) {
      touch(note);
      return { file: this.at(last.file), said: last.said, kept: true };
    }

    fs.mkdirSync(this.folder, { recursive: true });
    this.tidy();
    const file = `${command}-${crypto.randomBytes(4).toString('hex')}${c.ending ?? '.o'}`;
    const list = `${this.at(file)}.d`;
    const listing = LISTS_WHAT_IT_READ.test(version) ? ['-MD', '-MT', 'made', '-MF', list] : [];
    let used = c.args;
    let began = 0;
    const said = await make((args = c.args) => {
      used = args;
      began = Date.now();
      return run(c.cmd, [...args, '-o', this.at(file), ...listing], { cwd: c.cwd, timeoutMs: this.o.timeoutMs, signal: this.o.signal });
    });
    const listed = filesRead(textOf(list));
    remove(list);
    if (said === undefined) {
      remove(this.at(file));
      return undefined;
    }
    const read = new Set([...listed, ...filesNamed([...c.args, ...used], c.cwd)].map((f) => path.resolve(c.cwd, f)));
    write(note, { file, said, read: listed.length ? Array.from(read, (f) => [f, this.stateOf(f, began) ?? null]) : null } satisfies Known<T>);
    if (last) remove(this.at(last.file));
    return { file: this.at(file), said, kept: false };
  }

  private at(name: string): string {
    return path.join(this.folder, name);
  }

  private isAsItWas({ file, read }: Known<unknown>): boolean {
    return !!read?.every(([f, state]) => state !== null && this.stateOf(f) === state) && fs.existsSync(this.at(file));
  }

  /**
   * How a file is: something else once it was written again, or another took its place. Undefined where there is none.
   * One that was first looked at after a compiler `began` to read it may have changed in between: undefined too, unless
   * it is older than that.
   */
  private stateOf(file: string, began = Infinity): string | undefined {
    if (this.states.has(file)) return this.states.get(file);
    let state: string | undefined;
    try {
      const { mtimeMs, size, ino } = fs.statSync(file);
      if (mtimeMs > began - NEW_MS) return undefined;
      state = `${mtimeMs} ${size} ${ino}`;
    } catch {
      /* there is none */
    }
    this.states.set(file, state);
    return state;
  }

  /** What a compiler says it is: another one under the same name makes another command. */
  private version(cmd: string, cwd: string): Promise<string> {
    const key = /[\\/]/.test(cmd) ? path.resolve(cwd, cmd) : cmd;
    let version = this.versions.get(key);
    if (!version) {
      version = run(cmd, ['--version'], { cwd, timeoutMs: 10_000, signal: this.o.signal }).then((r) => (r.code === 0 ? r.stdout + r.stderr : ''));
      this.versions.set(key, version);
    }
    return version;
  }

  /** Clears away what is of no more use, once, before something is added. */
  private tidy(): void {
    if (this.tidied) return;
    this.tidied = true;
    const now = Date.now();
    const notes: { command: string; what: string; used: number }[] = [];
    const files = new Map<string, string[]>();
    for (const name of fs.readdirSync(this.folder)) {
      const [, command, what, rest] = NAMED.exec(name) ?? [];
      if (!command) continue; // not ours
      if (rest === '.json') notes.push({ command, what, used: modified(this.at(name)) ?? now });
      else push(files, command, name);
    }
    const commands = new Map<string, number>();
    for (const { command, what, used } of notes.sort((a, b) => b.used - a.used)) {
      const before = commands.get(what) ?? 0;
      commands.set(what, before + 1);
      if (before < COMMANDS && now - used <= UNUSED_MS) continue;
      for (const name of [`${command}.json`, ...(files.get(command) ?? [])]) remove(this.at(name));
      files.delete(command);
    }
    const noted = new Set(notes.map((n) => n.command));
    for (const [command, made] of files) {
      const its = made.length === 1 && noted.has(command) ? made[0] : known(this.at(`${command}.json`))?.file;
      for (const name of made) if (name !== its && now - (modified(this.at(name)) ?? now) > LEFT_MS) remove(this.at(name));
    }
  }
}

/** What a file's name begins with, for whoever looks into the folder: `shape` for `src/shape.cpp`. */
const stem = (what: string): string => path.parse(what).name.replace(/[^\w.+]/g, '_').slice(0, 40);

const digest = (of: unknown, letters: number): string => crypto.createHash('sha256').update(JSON.stringify(of)).digest('hex').slice(0, letters);

const environment = (): [name: string, value: string | undefined][] =>
  Object.keys(process.env)
    .filter((name) => READ_BY_COMPILERS.test(name))
    .sort()
    .map((name) => [name, process.env[name]]);

/** The files in a list that gcc or clang wrote for make: `made: a.c a.h \⏎ b\ c.h`. */
export function filesRead(list: string): string[] {
  const files = list.slice(list.indexOf(':') + 1).replace(/\\\r?\n/g, ' ');
  return [...files.matchAll(/(?:\\[ #:]|\S)+/g)].map(([word]) => word.replace(/\\([ #:])/g, '$1').replace(/\$\$/g, '$'));
}

/** The files that arguments name: compilers do not list all of them (`@flags`, `-specs=…`, `-fprofile-use=…`). */
function filesNamed(args: readonly string[], cwd: string): string[] {
  const words = new Set(args.flatMap((a) => [a, a.replace(/^@/, ''), a.slice(a.indexOf('=') + 1)]));
  return [...words].filter((word) => {
    try {
      return fs.statSync(path.resolve(cwd, word)).isFile();
    } catch {
      return false;
    }
  });
}

function known<T>(note: string): Known<T> | undefined {
  try {
    return JSON.parse(fs.readFileSync(note, 'utf8')) as Known<T>;
  } catch {
    return undefined; // there is none, or none that is whole
  }
}

/** That a note cannot be written is no failure: the file is made again. */
function write(note: string, what: Known<unknown>): void {
  const next = `${note}.${process.pid}`;
  try {
    fs.writeFileSync(next, JSON.stringify(what));
    fs.renameSync(next, note);
  } catch {
    remove(next);
  }
}

/** Whether files can be written to a folder; it is made where there is none. */
function canHold(folder: string): boolean {
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.accessSync(folder, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function textOf(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function modified(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/** It was used now. */
function touch(file: string): void {
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    /* it is cleared away sooner */
  }
}

function remove(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* somebody uses it: the next time */
  }
}
