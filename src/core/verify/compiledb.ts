/**
 * The compile commands a build system wrote down (compile_commands.json): where they are, and how a command splits into
 * arguments. Node-only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { argumentsUnder, spelledUnder } from '../paths';

export interface CompileCommand {
  file: string;
  directory: string;
  args: string[];
}

/** What stands for itself in a command line, outside of quotes and between either kind: nearly all of it. */
const PLAIN = { '': /[^\s'"\\]+/y, '"': /[^"\\]+/y, "'": /[^']+/y };

/**
 * Split a shell command line (compile_commands "command") into arguments: POSIX quoting, and Windows paths, whose
 * backslashes stay (see buildinfo.ts shellCommands).
 */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: keyof typeof PLAIN = '';
  let has = false;
  for (let i = 0; i < cmd.length; i++) {
    const plain: RegExp = PLAIN[quote];
    plain.lastIndex = i;
    if (plain.test(cmd)) {
      cur += cmd.slice(i, plain.lastIndex);
      i = plain.lastIndex;
      if (i === cmd.length) break;
    }
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1])) cur += cmd[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < cmd.length) {
      // `\x` is x to a POSIX shell; before a letter, digit or `.` it is a Windows path's separator (C:\mingw64\bin)
      if (/[A-Za-z0-9_.+~-]/.test(cmd[i + 1])) cur += ch;
      else cur += cmd[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else cur += ch;
  }
  if (has || cur) out.push(cur);
  return out;
}

/**
 * Every compile_commands.json of the workspace, in the order they count: the root, build/, out/, cmake-build-*. The one
 * place that knows where they are.
 */
export function databaseFiles(root: string): string[] {
  const folders = ['', 'build', 'out'];
  try {
    for (const d of fs.readdirSync(root)) if (d.startsWith('cmake-build-')) folders.push(d);
  } catch {
    /* ignore */
  }
  return folders.map((d) => path.join(root, d, 'compile_commands.json')).filter((f) => fs.existsSync(f));
}

/** What the workspace's compile_commands.json files say, those that read: the one place that splits their commands into arguments. */
export function* compileDatabases(root: string): Generator<CompileCommand[]> {
  // the folders and files as the workspace spells them (CMake may write them resolved, see core/paths.ts)
  const [spell, spellArgs] = [spelledUnder(root), argumentsUnder(root)];
  for (const p of databaseFiles(root)) {
    try {
      const db = JSON.parse(fs.readFileSync(p, 'utf8')) as { directory: string; file: string; command?: string; arguments?: string[] }[];
      yield db.map((e) => ({
        directory: spell(e.directory),
        file: spell(path.resolve(e.directory, e.file)),
        args: spellArgs(e.arguments ?? splitCommand(e.command ?? '')),
      }));
    } catch {
      /* malformed */
    }
  }
}

/** The workspace's compile commands, to be kept while they hold: its first compile_commands.json that reads. */
export function loadCompileCommands(root: string): CompileCommand[] | undefined {
  const first = compileDatabases(root).next();
  if (first.done) return undefined;
  // each word once: the commands have most of theirs in common, and none may hold on to the text it is a part of
  const words = new Map<string, string>();
  const once = (word: string): string => {
    let own = words.get(word);
    if (own === undefined) words.set((own = Buffer.from(word).toString()), own);
    return own;
  };
  return first.value.map((c) => ({ file: c.file, directory: once(c.directory), args: c.args.map(once) }));
}
