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
import { digestOf } from '../digest';
import { FileStates, leave, readLeft, remove, touch, UNUSED_MS } from '../files';
import { alike } from '../paths';
import { Compilers, filesNamed, type Command, type CompilerRan } from '../verify/compilercalls';

/** A file to be made by a compiler: the command, but for that file. */
export interface Compile extends Command {
  /** What it is made of, in words of our own: the path of a source, say. Its name begins like that. */
  what: string;
  /** How the file's name ends: an object's unless this says otherwise. */
  ending?: string;
  /** What else decides what comes of it, now that these files were read: once it is something else, the file is made again. */
  also?: (read: readonly string[]) => string;
}

/** Calls the compiler with the arguments of the command, or with these instead; what it makes is the cache's to name. */
export type Compiler = (args?: readonly string[]) => Promise<CompilerRan>;

export interface Made<T> {
  file: string;
  /** What compilers read for it, by the full paths. */
  read: readonly string[];
  /** What was said of it when it was made. */
  said: T;
  /** It was there already. */
  kept: boolean;
}

/** What is known of the file a command made. */
interface Known<T> extends Pick<Made<T>, 'said'> {
  /** Its name in the folder. */
  file: string;
  /** The files read for it, and how they were (`stateOf`); null when it is not to be used again. */
  read: [path: string, state: string | null][] | null;
  also?: string;
}

/** Another one when what is known of a file is written down in another way, or means something else. */
const FORMAT = 2;

/** Of each `what`, this many commands are remembered: programs may build a source each in their own way. */
const COMMANDS = 4;
/** A file nobody knows of was left by a process that ended, unless one is just making it. */
const LEFT_MS = 24 * 3_600_000;

/** A name in the folder: `<what>-<command>`, and what follows. */
const NAMED = /^((.+-[\da-f]{8})-[\da-f]{16})(.*)$/;

export class BuildCache {
  private readonly folder: string;
  private readonly compilers: Compilers;
  private readonly states = new FileStates();
  private tidied = false;

  /**
   * Kept in the first of these folders that can be written to. A cache is for one build: the next looks at the files anew.
   * `settled`: a folder whose files do not change in this build any more once a compiler is told to read them.
   */
  constructor(folders: readonly (string | undefined)[], private readonly o: { timeoutMs: number; signal?: AbortSignal; settled?: string }) {
    const given = folders.flatMap((f) => f ?? []);
    this.folder = path.join(given.find(canHold) ?? given[given.length - 1], 'compiled');
    this.compilers = new Compilers(o);
  }

  /** The files are now as compilers will find them: what is made of files that were only just written is kept too. */
  look(files: Iterable<string>): void {
    this.states.look(files);
  }

  /** What one call of a compiler makes, or why it makes nothing. */
  async compile(c: Compile): Promise<{ file: string; kept: boolean } | { error: string }> {
    let error = '';
    const made = await this.make(c, async (compiler) => {
      const r = await compiler();
      if (r.code === 0) return { said: null };
      error = r.error ?? r.stderr;
      return undefined;
    });
    return made ?? { error };
  }

  /**
   * What a command makes: the file it made before while that is still what it would make, else a new one. `make` calls
   * the compiler, more than once where it has to: the last call counts, and every file that one of them read (of those
   * with the same arguments, the last). What it says is said again whenever the file is used (`keep`: false for a file
   * that is for this time alone); undefined when nothing was made.
   */
  async make<T>(c: Compile, make: (compiler: Compiler) => Promise<{ said: T; keep?: boolean } | undefined>): Promise<Made<T> | undefined> {
    const command = `${stem(c.what)}-${digestOf(c.what, 8)}-${digestOf([FORMAT, c.cmd, c.args, c.cwd, await this.compilers.others(c)])}`;
    const note = this.at(`${command}.json`);
    const last = readLeft<Known<T>>(note);
    const same = last && this.asItWas(last, c);
    if (same) {
      touch(note);
      return { file: this.at(last.file), read: same, said: last.said, kept: true };
    }

    fs.mkdirSync(this.folder, { recursive: true });
    this.tidy();
    const file = `${command}-${crypto.randomBytes(4).toString('hex')}${c.ending ?? '.o'}`;
    const began = Date.now();
    const read = new Map<string, readonly string[]>();
    let listed = false;
    const came = await make(async (args = c.args) => {
      const r = await this.compilers.call({ ...c, args: [...args, '-o', this.at(file)] }, `${this.at(file)}.d`);
      listed = r.read.length > 0;
      read.set(args.join('\0'), [...r.read, ...filesNamed({ ...c, args })]);
      return r;
    });
    if (!came) {
      remove(this.at(file));
      return undefined;
    }
    const { said, keep = true } = came;
    const files = [...new Set([...read.values()].flat())];
    leave(note, { file, said, read: listed && keep ? files.map((f) => [f, this.stateOf(f, began) ?? null]) : null, also: c.also?.(files) } satisfies Known<T>);
    if (last) remove(this.at(last.file));
    return { file: this.at(file), read: files, said, kept: false };
  }

  private at(name: string): string {
    return path.join(this.folder, name);
  }

  /** The files that were read for what a command made, if it would make the same again. */
  private asItWas({ file, read, also }: Known<unknown>, c: Compile): string[] | undefined {
    if (!read?.every(([f, state]) => state !== null && this.stateOf(f) === state) || !fs.existsSync(this.at(file))) return undefined;
    const files = read.map(([f]) => f);
    return also === c.also?.(files) ? files : undefined;
  }

  /** How a file is. In the `settled` folder one is as it was when a compiler `began` to read it. */
  private stateOf(file: string, began?: number): string | undefined {
    const { settled } = this.o;
    const sure = began === undefined || (settled !== undefined && alike(file).startsWith(alike(settled + path.sep)));
    return this.states.of(file, sure ? undefined : began);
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
      // (a compiler may put more beside the file: what debuggers read, `-gsplit-dwarf`)
      const its = made.length === 1 && noted.has(command) ? made[0] : readLeft<Known<unknown>>(this.at(`${command}.json`))?.file;
      const stays = its && path.parse(its).name;
      for (const name of made) if (!(stays && name.startsWith(stays)) && now - (modified(this.at(name)) ?? now) > LEFT_MS) remove(this.at(name));
    }
  }
}

/** What a file's name begins with, for whoever looks into the folder: `shape` for `src/shape.cpp`. */
const stem = (what: string): string => path.parse(what).name.replace(/[^\w.+]/g, '_').slice(0, 40);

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

function modified(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}
