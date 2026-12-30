/**
 * Calls of C and C++ compilers whose outcome is kept: what one made for a run (runtime/buildcache.ts), the problems it
 * found in a unit (checkers/cc.ts). A command comes to the same again as long as the compiler is the same, what compilers
 * read of the environment, and every file that was read, the system's headers too: gcc and clang say which (`-MD`).
 * Node-only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { familyTraits, languageOf, roleOf } from '../../shared/langs';
import { inEnglish, ToolAnswers, type Ran } from '../exec';
import { readText, remove } from '../files';
import { runOften } from '../shells';

export interface Command {
  cmd: string;
  args: readonly string[];
  cwd: string;
}

export interface CompilerRan extends Ran {
  /** The files it read, by their full paths: none when it does not list them, or did not come to its end. */
  read: string[];
}

/** The compilers that list what they read, by what they say of themselves (`--version`). */
const LISTS_WHAT_IT_READ = /\bclang\b|Free Software Foundation/;

/** What gcc, clang and their usual wrappers read of the environment that changes what comes of them. */
const READ_BY_COMPILERS = /^(CPATH|\w+_INCLUDE_PATH|COMPILER_PATH|GCC_EXEC_PREFIX|CCC_\w+|SDKROOT|DEVELOPER_DIR|\w+_DEPLOYMENT_TARGET|SOURCE_DATE_EPOCH|NIX_(CC|CFLAGS|LDFLAGS)\w*)$/;

export class Compilers {
  /** What compilers are given of the environment, and what they read of it. */
  private readonly env = inEnglish(process.env);
  private readonly told = Object.keys(this.env).filter((name) => READ_BY_COMPILERS.test(name)).sort().map((name) => [name, this.env[name]]);

  /** `answers`: what compilers said of themselves before. */
  constructor(
    private readonly o: { timeoutMs: number; signal?: AbortSignal },
    private readonly answers = new ToolAnswers(),
  ) {}

  /** What decides, besides the command and the files, what comes of it: another compiler under the same name, another environment. */
  async others(c: Command): Promise<string> {
    return JSON.stringify([await this.version(c), this.told]);
  }

  /** Why the compiler of a command cannot be started; undefined when it can. */
  async missing(c: Command): Promise<string | undefined> {
    return (await this.introduction(c)).error;
  }

  /** Calls the compiler; what it reads is known when it can list it in the file `list`, which is nobody else's. */
  async call(c: Command, list: string | undefined): Promise<CompilerRan> {
    if (!list || !(await this.lists(c))) return { ...(await this.run(c)), read: [] };
    const r = await this.run(c, ['-MD', '-MT', 'made', '-MF', list]);
    return { ...r, read: filesListed(list, c.cwd) };
  }

  /**
   * The files a command reads, for one that stopped before it had listed any: at a header that it does not find, or
   * at its time limit. Such a header is among them by the name that the code has for it. However many mistakes there
   * are on the way: gcc lists nothing when it stops at too many.
   */
  async wouldRead({ cmd, args, cwd }: Command, list: string): Promise<string[]> {
    const c = { cmd, args: args.filter((a) => a !== '-fsyntax-only'), cwd };
    if (!(await this.lists(c))) return [];
    await this.run(c, ['-fmax-errors=0', '-Wno-fatal-errors', '-M', '-MG', '-MT', 'made', '-MF', list]);
    return filesListed(list, cwd);
  }

  private run({ cmd, args, cwd }: Command, more: readonly string[] = []): Promise<Ran> {
    const { timeoutMs, signal } = this.o;
    return runOften(cmd, [...args, ...more], { cwd, timeoutMs, signal, env: this.env });
  }

  private async lists(c: Command): Promise<boolean> {
    return LISTS_WHAT_IT_READ.test(await this.version(c));
  }

  private async version(c: Command): Promise<string> {
    const r = await this.introduction(c);
    return r.code === 0 ? r.stdout + r.stderr : '';
  }

  /** What the compiler says it is. */
  private introduction({ cmd, args, cwd }: Command): Promise<Ran> {
    // `ccache g++ -c …`: the compiler is the one that it calls
    const end = args.findIndex((a) => /^[-@]/.test(a) || isUnit(a));
    return this.answers.ask(cmd, [...args.slice(0, Math.max(end, 0)), '--version'], { cwd, signal: this.o.signal, env: this.env });
  }
}

const isUnit = (word: string): boolean => {
  const lang = languageOf(word);
  return !!lang && familyTraits(lang).checks === 'units' && roleOf(word) === 'source';
};

function filesListed(list: string, cwd: string): string[] {
  const files = filesRead(readText(list) ?? '').map((file) => path.resolve(cwd, file));
  remove(list);
  return files;
}

/** The files in a list that gcc or clang wrote for make: `made: a.c a.h \⏎ b\ c.h`. */
export function filesRead(list: string): string[] {
  const files = list.slice(list.indexOf(':') + 1).replace(/\\\r?\n/g, ' ');
  return [...files.matchAll(/(?:\\[ #:]|\S)+/g)].map(([word]) => word.replace(/\\([ #:])/g, '$1').replace(/\$\$/g, '$'));
}

/** The files that arguments name: compilers do not list all of them (`@flags`, `-specs=…`, `-fprofile-use=…`). */
export function filesNamed({ args, cwd }: Command): string[] {
  const words = new Set(args.flatMap((a) => [a, a.replace(/^@/, ''), a.slice(a.indexOf('=') + 1)]));
  return Array.from(words, (word) => path.resolve(cwd, word)).filter((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}
