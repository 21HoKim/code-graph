/**
 * The compile commands a build system wrote down (compile_commands.json): where they are, and how a command splits into
 * arguments. Node-only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spelledUnder } from '../paths';

export interface CompileCommand {
  file: string;
  directory: string;
  args: string[];
}

/**
 * Split a shell command line (compile_commands "command") into arguments: POSIX quoting, and Windows paths, whose
 * backslashes stay (see buildinfo.ts shellCommands).
 */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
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
 * Every compile_commands.json of the workspace, in the order they count: the root, build/, out/, cmake-build-*.
 * The one place that knows where they are and how their commands split into arguments.
 */
export function compileDatabases(root: string): CompileCommand[][] {
  const candidates = ['compile_commands.json', 'build/compile_commands.json', 'out/compile_commands.json'];
  try {
    for (const d of fs.readdirSync(root)) if (d.startsWith('cmake-build-')) candidates.push(`${d}/compile_commands.json`);
  } catch {
    /* ignore */
  }
  const out: CompileCommand[][] = [];
  // the folders as the workspace spells them (CMake may write them resolved, see core/paths.ts)
  const spell = spelledUnder(root);
  for (const c of candidates) {
    const p = path.join(root, c);
    if (!fs.existsSync(p)) continue;
    try {
      const db = JSON.parse(fs.readFileSync(p, 'utf8')) as { directory: string; file: string; command?: string; arguments?: string[] }[];
      out.push(
        db.map((e) => ({
          directory: spell(e.directory),
          file: spell(path.resolve(e.directory, e.file)),
          args: e.arguments ?? splitCommand(e.command ?? ''),
        })),
      );
    } catch {
      /* malformed */
    }
  }
  return out;
}

/** The workspace's compile commands: its first compile_commands.json that reads. */
export function loadCompileCommands(root: string): CompileCommand[] | undefined {
  return compileDatabases(root)[0];
}
