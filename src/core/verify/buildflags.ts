/**
 * Where a C/C++ compile gets the folders and flags a project's build gives it, when CodeGraph has no exact
 * command for a file (no compile_commands.json, no makefile or CMake build that compiles it).
 *
 *   flag queries     `pkg-config --cflags x`, `mysql_config --cflags`, `python3 -m pybind11 --includes`: commands
 *                    whose output is compiler flags, run as the build would run them (also inside `make -n` output,
 *                    where make leaves `` `…` `` and `$(…)` to the shell)
 *   build files      the flags a project's build files ask for: pkg-config packages (`pkg-config`, CMake
 *                    `pkg_check_modules` / `pkg_search_module`, Meson `dependency()`), `*-config` tools, include
 *                    folders written out (`-I…`, `include_directories(…)`), checked against this machine
 *   missing headers  a header the check cannot find (`fatal error: x.h: No such file or directory`) that is on this
 *                    machine after all — in a folder a pkg-config package names, or one folder below a folder the
 *                    compiler searches (`/usr/include/<lib>/x.h`) — is a folder the real build adds: the check retries
 *                    with it instead of reporting the file broken
 *
 * The same for C and C++; the compile check (checkers/cc.ts) and the builds of Run & Trace (runtime/runners/cc.ts) use it.
 * Node-only (child_process).
 */
// oxlint-disable-next-line eslint/no-restricted-imports -- a few questions, asked while a command line is read
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** Build files CodeGraph reads for flags and defines. */
const BUILD_FILE =
  /^(CMakeLists\.txt|.*\.cmake|GNUmakefile|[Mm]akefile|.*\.mk|meson\.build|SConstruct|SConscript|BUILD(\.bazel)?|configure\.ac|.*Dockerfile.*|(docker-)?compose(\.[\w-]+)?\.ya?ml|.*\.vcxproj|premake\d*\.lua|xmake\.lua|.*\.sh)$/;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.codegraph']);

export interface BuildFile {
  abs: string;
  text: string;
}

/** The build files under `root` (`depth` folders down), each read once. */
export function readBuildFiles(root: string, depth = 3): BuildFile[] {
  const out: BuildFile[] = [];
  const visit = (dir: string, d: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        // a configured CMake build folder holds generated files, not the project's
        if (d > 0 && !SKIP_DIRS.has(e.name) && !fs.existsSync(path.join(abs, 'CMakeCache.txt'))) visit(abs, d - 1);
        continue;
      }
      if (!BUILD_FILE.test(e.name)) continue;
      try {
        if (fs.statSync(abs).size > 1_000_000) continue;
        out.push({ abs, text: fs.readFileSync(abs, 'utf8') });
      } catch {
        /* unreadable */
      }
    }
  };
  visit(root, depth);
  return out;
}

// ---------------------------------------------------------------------------
// flag queries
// ---------------------------------------------------------------------------

/** Options of a query whose output is compile flags. */
const COMPILE_QUERY = /^--(cflags(-only-[IU]|-only-other)?|cxxflags|cppflags|includes?|incdir)$/;
/** Options of a query whose output is link flags. */
const LINK_QUERY = /^--(libs(-only-[lL]|-only-other)?|ldflags|static)$/;
const PLAIN = /^[\w.+@:=<>-]+$/;

/**
 * Whether these words are a command that only prints flags: pkg-config / pkgconf, a `*-config` / `*_config` tool, or
 * any command (`python3 -m pybind11 --includes`) whose options are all flag queries. Nothing else is run.
 */
export function isFlagQuery(words: string[]): boolean {
  if (!words.length || !PLAIN.test(path.basename(words[0]))) return false;
  const opts = words.slice(1).filter((w) => w.startsWith('--'));
  if (!opts.some((o) => COMPILE_QUERY.test(o) || LINK_QUERY.test(o))) return false;
  // every word plain (package names, module names, versions): no redirection, no second command
  return words.slice(1).every((w) => PLAIN.test(w) || w === '-m') && opts.every((o) => COMPILE_QUERY.test(o) || LINK_QUERY.test(o) || /^--(print-errors|silence-errors|short-errors|define-variable=[\w=./-]+|keep-system-cflags)$/.test(o));
}

/** How long what was asked of this machine (flag queries, the pkg-config index) is kept: a package installed meanwhile shows on the next check. */
const KEEP_MS = 60_000;
const queries = new Map<string, { at: number; out: string | undefined }>();

/** What a flag query's output depends on besides its words: where pkg-config looks. */
function envKey(env: NodeJS.ProcessEnv): string {
  return `${env.PKG_CONFIG ?? ''}\0${env.PKG_CONFIG_PATH ?? ''}\0${env.PKG_CONFIG_LIBDIR ?? ''}\0${env.PKG_CONFIG_SYSROOT_DIR ?? ''}`;
}

/** Runs a flag query (see isFlagQuery) in `cwd` and returns its output on one line; undefined when it fails. Cached. */
function runFlagQuery(words: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isFlagQuery(words)) return undefined;
  const key = `${cwd}\0${envKey(env)}\0${words.join('\0')}`;
  const hit = queries.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.out;
  let out: string | undefined;
  try {
    const r = spawnSync(words[0], words.slice(1), { cwd, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
    out = r.status === 0 ? (r.stdout ?? '').replace(/\s+/g, ' ').trim() : undefined;
  } catch {
    out = undefined;
  }
  queries.set(key, { at: Date.now(), out });
  return out;
}

/** The pkg-config program: $PKG_CONFIG as autoconf and CMake take it, else pkg-config. */
function pkgConfig(env: NodeJS.ProcessEnv = process.env): string {
  return env.PKG_CONFIG || 'pkg-config';
}

/**
 * A shell line with its command substitutions (`` `…` ``, `$(…)`) that are flag queries replaced by their output, as
 * the shell would replace them when the build runs. A substitution that is not a flag query, or fails, becomes empty:
 * its output is unknown here, and leaving its words in would hand the compiler words it never sees.
 */
export function expandFlagQueries(line: string, cwd: string, split: (s: string) => string[][], env: NodeJS.ProcessEnv = process.env): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      // single quotes: no substitution inside
      const end = line.indexOf("'", i + 1);
      const stop = end < 0 ? line.length : end + 1;
      out += line.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (c === '\\' && i + 1 < line.length) {
      out += c + line[++i];
      continue;
    }
    let inner: string | undefined;
    if (c === '`') {
      const end = line.indexOf('`', i + 1);
      if (end < 0) {
        out += line.slice(i);
        break;
      }
      inner = line.slice(i + 1, end);
      i = end;
    } else if (c === '$' && line[i + 1] === '(' && line[i + 2] !== '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < line.length; j++) {
        if (line[j] === '(') depth++;
        else if (line[j] === ')' && --depth === 0) break;
      }
      if (j >= line.length) {
        out += line.slice(i);
        break;
      }
      inner = line.slice(i + 2, j);
      i = j;
    }
    if (inner === undefined) {
      out += c;
      continue;
    }
    const cmds = split(inner);
    out += cmds.length === 1 ? (runFlagQuery(cmds[0], cwd, env) ?? '') : '';
  }
  return out;
}

// ---------------------------------------------------------------------------
// flags the build files ask for
// ---------------------------------------------------------------------------

export interface DerivedFlags {
  /** Compile flags: -I / -isystem folders that exist here, and -D / -U / -pthread from flag queries. */
  flags: string[];
  /** Where they came from, for notes: `pkg-config dbclient (CMakeLists.txt)`. */
  from: string[];
}

const PKG_WORDS = new Set(['REQUIRED', 'QUIET', 'IMPORTED_TARGET', 'GLOBAL', 'NO_CMAKE_PATH', 'NO_CMAKE_ENVIRONMENT_PATH']);
const PKG_NAME = /^[A-Za-z0-9_.+-]+$/;

/** pkg-config packages a build file names: `pkg-config … --cflags a b`, `pkg_check_modules(P REQUIRED a>=1 b)`, `dependency('a')`. */
export function packagesIn(text: string): string[] {
  const out = new Set<string>();
  const add = (w: string) => {
    const name = w.replace(/^["']|["']$/g, '').replace(/[<>=!].*/s, '');
    if (name && PKG_NAME.test(name) && !name.startsWith('-') && !name.startsWith('$')) out.add(name);
  };
  for (const m of text.matchAll(/\bpkg-?conf(?:ig)?\b([^\n`)"';|&]*)/g)) {
    const words = m[1].trim().split(/\s+/);
    if (!words.some((w) => COMPILE_QUERY.test(w) || LINK_QUERY.test(w))) continue;
    for (const w of words) if (!w.startsWith('-') && !w.includes('$')) add(w);
  }
  for (const m of text.matchAll(/\bpkg_(?:check_modules|search_module)\s*\(([^)]*)\)/gi)) {
    const words = m[1].trim().split(/\s+/).slice(1); // the first word is the variable prefix
    for (const w of words) if (!PKG_WORDS.has(w)) add(w);
  }
  for (const m of text.matchAll(/\bdependency\s*\(\s*['"]([^'"]+)['"]/g)) add(m[1]);
  return [...out];
}

/** `*-config` / `*_config` tools a build file asks for compile flags: `mysql_config --cflags`. */
export function configToolsIn(text: string): string[][] {
  const out: string[][] = [];
  for (const m of text.matchAll(/(?:^|[\s`(=$])([\w.+-]+[-_]config)((?:\s+--[\w-]+)+)/gm)) {
    const opts = m[2].trim().split(/\s+/).filter((o) => COMPILE_QUERY.test(o));
    if (!opts.length || /^pkg-?config$/.test(m[1])) continue;
    const q = [m[1], ...opts];
    if (!out.some((x) => x.join(' ') === q.join(' '))) out.push(q);
  }
  return out;
}

/** Include folders a build file writes out, resolved from the file's own folder: `-Iinc`, `include_directories(${CMAKE_CURRENT_SOURCE_DIR}/inc)`. */
export function includeDirsIn(file: BuildFile, root: string): string[] {
  const here = path.dirname(file.abs);
  const out: string[] = [];
  const add = (raw: string) => {
    let d = raw.replace(/^["']|["']$/g, '');
    d = d.replace(/\$\{(CMAKE_CURRENT_SOURCE_DIR|CMAKE_CURRENT_LIST_DIR)\}/g, here).replace(/\$\{(CMAKE_SOURCE_DIR|PROJECT_SOURCE_DIR)\}/g, root);
    if (!d || /[$`*?]/.test(d)) return; // a variable or a pattern: unknown here
    const abs = path.resolve(here, d);
    try {
      if (fs.statSync(abs).isDirectory() && !out.includes(abs)) out.push(abs);
    } catch {
      /* not on this machine (a path inside a container image, a build folder not made yet) */
    }
  };
  for (const m of file.text.matchAll(/(?:^|[\s"'=(,;])-(?:I|isystem\s*|iquote\s*|idirafter\s*)([^\s"'),;]+)/g)) add(m[1]);
  for (const m of file.text.matchAll(/\b(?:target_)?include_directories\s*\(([^)]*)\)/gi)) {
    const words = m[1].trim().split(/\s+/);
    for (const w of /^target_/i.test(m[0]) ? words.slice(1) : words) if (!/^(PRIVATE|PUBLIC|INTERFACE|SYSTEM|BEFORE|AFTER)$/.test(w)) add(w);
  }
  return out;
}

/** Keeps the compile flags of a query's output that say where headers are and which macros are set. */
function compileFlagsOf(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if ((w === '-I' || w === '-isystem' || w === '-iquote' || w === '-idirafter' || w === '-D' || w === '-U') && words[i + 1] !== undefined) out.push(w, words[++i]);
    else if (/^-(I|D|U|isystem|iquote|idirafter)./.test(w) || w === '-pthread') out.push(w);
  }
  return out;
}

const derived = new Map<string, { stamp: string; at: number; value: DerivedFlags }>();

/**
 * Compile flags the project's build files ask for, as they come out on this machine: pkg-config packages and
 * `*-config` tools run, include folders written out kept where they exist. For files without an exact command.
 */
export function buildFileFlags(root: string, o: { files?: BuildFile[]; env?: NodeJS.ProcessEnv } = {}): DerivedFlags {
  const env = o.env ?? process.env;
  const files = o.files ?? readBuildFiles(root);
  const hash = createHash('sha1');
  for (const f of files) hash.update(f.abs).update('\0').update(f.text).update('\0');
  const stamp = hash.digest('hex') + '\0' + envKey(env);
  const hit = derived.get(root);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < KEEP_MS) return hit.value;
  const flags: string[] = [];
  const from: string[] = [];
  const push = (list: string[]) => {
    for (let i = 0; i < list.length; i++) {
      const pair = /^-(I|isystem|iquote|idirafter|D|U)$/.test(list[i]);
      const f = pair ? [list[i], list[++i]] : [list[i]];
      let have = false;
      for (let j = 0; j < flags.length && !have; j++) have = flags[j] === f[0] && (f.length === 1 || flags[j + 1] === f[1]);
      if (!have) flags.push(...f);
    }
  };
  const pkg = pkgConfig(env);
  for (const file of files) {
    const name = path.relative(root, file.abs).split(path.sep).join('/');
    for (const p of packagesIn(file.text)) {
      const r = runFlagQuery([pkg, '--cflags', p], path.dirname(file.abs), env);
      if (r === undefined) continue;
      const f = compileFlagsOf(r.split(/\s+/).filter(Boolean));
      push(f);
      if (f.length) from.push(`pkg-config ${p} (${name})`);
    }
    for (const q of configToolsIn(file.text)) {
      const r = runFlagQuery(q, path.dirname(file.abs), env);
      if (r === undefined) continue;
      const f = compileFlagsOf(r.split(/\s+/).filter(Boolean));
      push(f);
      if (f.length) from.push(`${q.join(' ')} (${name})`);
    }
    const dirs = includeDirsIn(file, root);
    push(dirs.flatMap((d) => ['-I', d]));
    if (dirs.length) from.push(`include folders in ${name}`);
  }
  const value = { flags, from };
  derived.set(root, { stamp, at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------------------
// headers the check cannot find
// ---------------------------------------------------------------------------

export interface MissingHeader {
  /** As written in the #include. */
  header: string;
  /** The file whose #include failed (absolute). */
  file: string;
  line: number;
}

const GCC_MISSING = /^((?:[A-Za-z]:)?[^:\n]+):(\d+):(?:\d+:)?\s+fatal error:\s+(\S.*?): No such file or directory$/;
const CLANG_MISSING = /^((?:[A-Za-z]:)?[^:\n]+):(\d+):(?:\d+:)?\s+fatal error:\s+'(.+?)' file not found$/;

/** The headers a compile's output says it could not find (gcc and clang wording). */
export function missingHeaders(output: string, cwd: string): MissingHeader[] {
  const out: MissingHeader[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const m = GCC_MISSING.exec(line) ?? CLANG_MISSING.exec(line);
    if (m) out.push({ file: path.resolve(cwd, m[1]), line: Number(m[2]), header: m[3] });
  }
  return out;
}

/** Whether a diagnostic message is a header that was not found. */
export function isMissingHeaderMessage(message: string): boolean {
  return message.endsWith(': No such file or directory') || /^'.+' file not found$/.test(message);
}

const searchDirs = new Map<string, string[]>();

/** The folders `compiler` searches for `#include <…>` by itself (`-E -v`), for one language. Cached. */
function compilerSearchDirs(compiler: string, lang: 'c' | 'c++'): string[] {
  const key = `${compiler}\0${lang}`;
  const hit = searchDirs.get(key);
  if (hit) return hit;
  const dirs: string[] = [];
  try {
    const r = spawnSync(compiler, ['-E', '-v', '-x', lang, '-'], { input: '', encoding: 'utf8', timeout: 10_000, windowsHide: true });
    const text = `${r.stderr ?? ''}`;
    const start = text.indexOf('#include <...> search starts here:');
    const end = text.indexOf('End of search list.');
    if (start >= 0 && end > start)
      for (const l of text.slice(start, end).split(/\r?\n/).slice(1)) {
        const d = l.trim().replace(/(?<!\s)\s+\(framework directory\)$/, '');
        if (d) dirs.push(path.normalize(d));
      }
  } catch {
    /* no such compiler */
  }
  searchDirs.set(key, dirs);
  return dirs;
}

/** Include folders in compile arguments (-I, -isystem, -iquote, -idirafter), as they are written there. */
export function includeFlagsOf(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^-(I|isystem|iquote|idirafter)(.*)$/.exec(args[i]);
    if (!m) continue;
    const dir = m[2] || args[++i];
    if (dir) out.push(dir);
  }
  return out;
}

let pkgIndex: { key: string; at: number; list: { name: string; dirs: string[] }[] } | undefined;

/** Every pkg-config package with its include folders. Built once per PKG_CONFIG_PATH, only when a header is missing. */
function pkgIncludeIndex(env: NodeJS.ProcessEnv): { name: string; dirs: string[] }[] {
  const key = envKey(env);
  if (pkgIndex?.key === key && Date.now() - pkgIndex.at < KEEP_MS) return pkgIndex.list;
  const list: { name: string; dirs: string[] }[] = [];
  try {
    const r = spawnSync(pkgConfig(env), ['--list-all'], { env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
    const names = r.status === 0 ? (r.stdout ?? '').split(/\r?\n/).map((l) => l.split(/\s/)[0]).filter((n) => n && PKG_NAME.test(n)) : [];
    for (const name of names) {
      const out = runFlagQuery([pkgConfig(env), '--cflags-only-I', name], process.cwd(), env);
      if (!out) continue;
      const dirs = compileFlagsOf(out.split(/\s+/)).filter((f) => f !== '-I').map((f) => f.replace(/^-I/, ''));
      if (dirs.length) list.push({ name, dirs });
    }
  } catch {
    /* no pkg-config */
  }
  pkgIndex = { key, at: Date.now(), list };
  return list;
}

interface FoundHeader {
  /** Flags that make it found: a package's whole --cflags, or `-isystem <folder>`. */
  flags: string[];
  /** For notes: `pkg-config dbclient`, `folder /usr/include/dbclient`. */
  via: string;
}

/**
 * Where on this machine a header the compile could not find is, as the flags that make it found: first a pkg-config
 * package whose include folders hold it (its whole --cflags, the way a build adds it; packages the build files name
 * first), then a folder one level below a folder the compiler searches (`/usr/include/<lib>/<header>`).
 * Undefined when it is nowhere: then the header is missing here, not a folder of the build.
 */
function locateHeader(
  header: string,
  o: { compiler: string; lang: 'c' | 'c++'; args: string[]; cwd: string; prefer?: string[]; env?: NodeJS.ProcessEnv },
): FoundHeader | undefined {
  if (path.isAbsolute(header) || header.split('/').includes('..')) return undefined;
  const env = o.env ?? process.env;
  const roots = [...new Set([...includeFlagsOf(o.args).map((dir) => path.resolve(o.cwd, dir)), ...compilerSearchDirs(o.compiler, o.lang)])];
  const searched = new Set(roots.map((d) => path.normalize(d)));
  const has = (dir: string) => {
    try {
      return fs.statSync(path.join(dir, header)).isFile();
    } catch {
      return false;
    }
  };
  const pkgs = pkgIncludeIndex(env).filter((p) => p.dirs.some((d) => !searched.has(path.normalize(d)) && has(d)));
  const prefer = new Set(o.prefer ?? []);
  pkgs.sort((a, b) => +prefer.has(b.name) - +prefer.has(a.name));
  for (const p of pkgs) {
    const out = runFlagQuery([pkgConfig(env), '--cflags', p.name], o.cwd, env);
    if (out) return { flags: compileFlagsOf(out.split(/\s+/).filter(Boolean)), via: `pkg-config ${p.name}` };
  }
  for (const root of roots) {
    let subs: fs.Dirent[];
    try {
      subs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of subs) {
      if (!s.isDirectory() && !s.isSymbolicLink()) continue;
      const dir = path.join(root, s.name);
      if (!searched.has(dir) && has(dir)) return { flags: ['-isystem', dir], via: `folder ${dir}` };
    }
  }
  return undefined;
}

export interface Recovered<R> {
  result: R;
  /** Flags added for headers found (append them to the command). */
  flags: string[];
  /** `mysql.h → pkg-config dbclient` for every header found. */
  found: string[];
  /** Headers still missing after the last attempt. */
  missing: MissingHeader[];
}

/**
 * Compiles, and while the output names a header that is missing but on this machine (locateHeader), compiles again
 * with the flags that find it. Each round gets one header further: a compile stops at its first missing header.
 * `attempt(extra)` compiles with `extra` appended and returns its result and output.
 */
export async function compileFindingHeaders<R>(
  attempt: (extra: string[]) => Promise<{ result: R; output: string } | undefined>,
  o: { compiler: string; lang: 'c' | 'c++'; args: string[]; cwd: string; prefer?: string[]; env?: NodeJS.ProcessEnv; rounds?: number },
  first?: { result: R; output: string },
): Promise<Recovered<R> | undefined> {
  let cur = first ?? (await attempt([]));
  if (!cur) return undefined;
  const flags: string[] = [];
  const found: string[] = [];
  const tried = new Set<string>();
  for (let round = 0; round < (o.rounds ?? 8); round++) {
    const missing = missingHeaders(cur.output, o.cwd).filter((m) => !tried.has(m.header));
    if (!missing.length) break;
    let added = false;
    for (const m of missing) {
      tried.add(m.header);
      const hit = locateHeader(m.header, { ...o, args: [...o.args, ...flags] });
      if (!hit) continue;
      flags.push(...hit.flags);
      found.push(`${m.header} → ${hit.via}`);
      added = true;
    }
    if (!added) break;
    const next = await attempt(flags);
    if (!next) break;
    cur = next;
  }
  return { result: cur.result, flags, found, missing: missingHeaders(cur.output, o.cwd) };
}
