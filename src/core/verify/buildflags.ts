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
 * Node-only.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { inEnglish, ToolAnswers } from '../exec';
import { stateOf } from '../files';
import { PROCESSES, several } from '../several';
import { runOften } from '../shells';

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
export function isFlagQuery(words: readonly string[]): boolean {
  if (!words.length || !PLAIN.test(path.basename(words[0]))) return false;
  const opts = words.slice(1).filter((w) => w.startsWith('--'));
  if (!opts.some((o) => COMPILE_QUERY.test(o) || LINK_QUERY.test(o))) return false;
  // every word plain (package names, module names, versions): no redirection, no second command
  return words.slice(1).every((w) => PLAIN.test(w) || w === '-m') && opts.every((o) => COMPILE_QUERY.test(o) || LINK_QUERY.test(o) || /^--(print-errors|silence-errors|short-errors|define-variable=[\w=./-]+|keep-system-cflags)$/.test(o));
}

/** Where pkg-config is run when no folder of the project asks. */
const ROOT = path.parse(process.execPath).root;

/** How long what flag queries said is kept: a package installed meanwhile shows on the next check. */
const KEEP_MS = 60_000;
const answers = new Map<string, { at: number; said: Promise<string | undefined> }>();
let compilers = new ToolAnswers();

/** Whatever was asked of this machine is asked again. */
export function askMachineAnew(): void {
  answers.clear();
  derived.clear();
  compilers = new ToolAnswers();
  packages = undefined;
}

/** What a flag query's output depends on besides its words: where pkg-config looks. */
function envKey(env: NodeJS.ProcessEnv): string {
  return `${env.PKG_CONFIG ?? ''}\0${env.PKG_CONFIG_PATH ?? ''}\0${env.PKG_CONFIG_LIBDIR ?? ''}\0${env.PKG_CONFIG_SYSROOT_DIR ?? ''}`;
}

/** What a command says when it is run in `cwd`; undefined when it fails. The same one is run again after `KEEP_MS`. */
function ask(words: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const key = [cwd, envKey(env), ...words].join('\0');
  let answer = answers.get(key);
  if (!answer || Date.now() - answer.at >= KEEP_MS) {
    const said = runOften(words[0], words.slice(1), { cwd, env, timeoutMs: 10_000 }).then((r) => (r.code === 0 ? r.stdout : undefined));
    answers.set(key, (answer = { at: Date.now(), said }));
  }
  return answer.said;
}

/** A flag query (see isFlagQuery) and the folder it is run in. */
export interface FlagQuery {
  words: readonly string[];
  cwd: string;
}

/** What flag queries say, each on one line; undefined for one that fails, and for what is no flag query, which is not run. */
export type FlagsSaid = (words: readonly string[], cwd: string) => string | undefined;

/** Runs flag queries, as many at a time as there are processors. */
export async function askFlags(queries: Iterable<FlagQuery>, env: NodeJS.ProcessEnv = process.env): Promise<FlagsSaid> {
  const said = new Map<string, string | undefined>();
  const keyOf = (words: readonly string[], cwd: string) => [cwd, ...words].join('\0');
  const distinct = new Map(Array.from(queries, (q) => [keyOf(q.words, q.cwd), q]));
  await several(distinct, PROCESSES, async ([key, { words, cwd }]) => {
    if (isFlagQuery(words)) said.set(key, (await ask(words, cwd, env))?.replace(/\s+/g, ' ').trim());
  });
  return (words, cwd) => said.get(keyOf(words, cwd));
}

/** The pkg-config program: $PKG_CONFIG as autoconf and CMake take it, else pkg-config. */
function pkgConfig(env: NodeJS.ProcessEnv = process.env): string {
  return env.PKG_CONFIG || 'pkg-config';
}

/**
 * A shell line with its command substitutions (`` `…` ``, `$(…)`) replaced by what they say (`askFlags`), as the shell
 * would replace them when the build runs. A substitution that is not a flag query, or fails, becomes empty: its output
 * is unknown here, and leaving its words in would hand the compiler words it never sees.
 */
export function expandFlagQueries(line: string, split: (s: string) => string[][], said: (words: string[]) => string | undefined): string {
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
    out += cmds.length === 1 ? (said(cmds[0]) ?? '') : '';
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

/** The flags in what a query said that tell where headers are and which macros are set. */
function compileFlagsOf(said = ''): string[] {
  const words = said.split(/\s+/);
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
export async function buildFileFlags(root: string, o: { files?: BuildFile[]; env?: NodeJS.ProcessEnv } = {}): Promise<DerivedFlags> {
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
  const asking = files.map((file) => ({
    file,
    cwd: path.dirname(file.abs),
    queries: [...packagesIn(file.text).map((p) => ({ name: `pkg-config ${p}`, words: [pkg, '--cflags', p] })), ...configToolsIn(file.text).map((q) => ({ name: q.join(' '), words: q }))],
  }));
  const said = await askFlags(asking.flatMap(({ cwd, queries }) => queries.map(({ words }) => ({ words, cwd }))), env);
  for (const { file, cwd, queries } of asking) {
    const name = path.relative(root, file.abs).split(path.sep).join('/');
    for (const q of queries) {
      const f = compileFlagsOf(said(q.words, cwd));
      push(f);
      if (f.length) from.push(`${q.name} (${name})`);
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

/** The language of a compile, as `-x` calls it. */
type X = 'c' | 'c++';

/** The folders that a compiler searches for `#include <…>` by itself (`-E -v`), for one language. */
async function compilerSearchDirs({ compiler, lang, cwd }: Looking): Promise<string[]> {
  const { stderr } = await compilers.ask(compiler, ['-E', '-v', '-x', lang, '-'], { cwd, env: inEnglish(process.env) });
  const start = stderr.indexOf('#include <...> search starts here:');
  const end = stderr.indexOf('End of search list.');
  if (start < 0 || end < start) return [];
  const lines = stderr.slice(start, end).split(/\r?\n/).slice(1);
  return lines.map((l) => l.trim().replace(/(?<!\s)\s+\(framework directory\)$/, '')).filter(Boolean).map((d) => path.normalize(d));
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

/** What a command looks for headers with. */
interface Looking {
  compiler: string;
  lang: X;
  args: readonly string[];
  cwd: string;
}

/** The folders a command looks for headers in, but the one of the file that includes them. */
const foldersOf = async (o: Looking): Promise<string[]> => [...includeFlagsOf(o.args).map((dir) => path.resolve(o.cwd, dir)), ...(await compilerSearchDirs(o))];

/** Where a command looked for headers that it did not find. */
export async function placesOf(missing: readonly MissingHeader[], o: Looking): Promise<string[]> {
  if (!missing.length) return [];
  const folders = await foldersOf(o);
  return missing.flatMap(({ header, file }) => (path.isAbsolute(header) ? header : [path.dirname(file), ...folders].map((dir) => path.join(dir, header))));
}

interface Package {
  name: string;
  dirs: string[];
}

/** The packages of pkg-config, and how the folders it looks in were then: each package has a file in one of them. */
let packages: { key: string; all: Promise<Package[]> } | undefined;

/** Where pkg-config looks. */
async function packageFolders(env: NodeJS.ProcessEnv): Promise<string[]> {
  const own = env.PKG_CONFIG_LIBDIR ?? (await ask([pkgConfig(env), '--variable=pc_path', 'pkg-config'], ROOT, env))?.trim() ?? '';
  return [env.PKG_CONFIG_PATH ?? '', own].flatMap((folders) => folders.split(path.delimiter)).filter(Boolean);
}

/** Every pkg-config package with its include folders: asked when a header is missing, and again once a package came or went. */
function packagesHere(folders: readonly string[], env: NodeJS.ProcessEnv): Promise<Package[]> {
  const key = [envKey(env), ...folders.map((folder) => stateOf(folder))].join('\0');
  if (packages?.key !== key) {
    // (what was said of them until now)
    if (packages) answers.clear();
    packages = { key, all: listPackages(env) };
  }
  return packages.all;
}

async function listPackages(env: NodeJS.ProcessEnv): Promise<Package[]> {
  const lines = (await ask([pkgConfig(env), '--list-all'], ROOT, env)) ?? '';
  const names = lines.split(/\r?\n/).map((line) => line.split(/\s/)[0]).filter((name) => PKG_NAME.test(name));
  const query = (name: string) => [pkgConfig(env), '--cflags-only-I', name];
  const said = await askFlags(names.map((name) => ({ words: query(name), cwd: ROOT })), env);
  const all = names.map((name) => ({ name, dirs: compileFlagsOf(said(query(name), ROOT)).filter((f) => f !== '-I').map((f) => f.replace(/^-I/, '')) }));
  return all.filter((p) => p.dirs.length > 0);
}

interface FoundHeader {
  /** Flags that make it found: a package's whole --cflags, or `-isystem <folder>`. */
  flags: string[];
  /** For notes: `pkg-config dbclient`, `folder /usr/include/dbclient`. */
  via: string;
}

/** What came of looking for a header. */
interface Search {
  /** Where it is; undefined when it is nowhere: then the header is missing here, not a folder of the build. */
  found?: FoundHeader;
  /** The folders in which something has to change before it can be found, or found in another place. */
  searched: string[];
}

/** What the units of a check or of a build look for alike is looked for once, by the first of them for all. */
export type Searches = Map<string, Promise<Search>>;

/** Besides what the command says, where a header is looked for that it did not find. */
interface Beyond {
  /** The packages that the build files name, looked through first. */
  prefer?: readonly string[];
  env?: NodeJS.ProcessEnv;
  searches?: Searches;
}

/** Where on this machine a header is that the compile could not find, as the flags that make it found. */
async function locateHeader(header: string, o: Looking & Beyond): Promise<Search> {
  if (path.isAbsolute(header) || header.split('/').includes('..')) return { searched: [] };
  const roots = [...new Set((await foldersOf(o)).map((d) => path.normalize(d)))];
  const key = [header, o.cwd, ...roots].join('\0');
  let search = o.searches?.get(key);
  if (!search) {
    search = searchBeyond(header, roots, o);
    o.searches?.set(key, search);
  }
  return search;
}

/**
 * First a pkg-config package whose include folders hold it (its whole --cflags, the way a build adds it), then a folder
 * one level below a folder the compiler searches (`/usr/include/<lib>/<header>`).
 */
async function searchBeyond(header: string, roots: readonly string[], { cwd, prefer, env = process.env }: Looking & Beyond): Promise<Search> {
  const folders = await packageFolders(env);
  const packages = await packagesHere(folders, env);
  const searched = new Set([...folders, ...roots]);
  const known = new Set(roots);
  const has = (dir: string) => {
    try {
      if (fs.statSync(path.join(dir, header)).isFile()) return true;
    } catch {
      /* not there */
    }
    searched.add(deepest(dir, header));
    return false;
  };
  const named = new Set(prefer);
  const holding = packages.filter((p) => p.dirs.some((d) => !known.has(path.normalize(d)) && has(d))).sort((a, b) => +named.has(b.name) - +named.has(a.name));
  for (const { name } of holding) {
    const words = [pkgConfig(env), '--cflags', name];
    const flags = compileFlagsOf((await askFlags([{ words, cwd }], env))(words, cwd));
    if (flags.length) return { found: { flags, via: `pkg-config ${name}` }, searched: [...searched] };
  }
  for (const root of roots) {
    let subs: fs.Dirent[];
    try {
      subs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of subs) {
      // (hidden ones hold no headers for others: `.git`)
      if ((!s.isDirectory() && !s.isSymbolicLink()) || s.name.startsWith('.')) continue;
      const dir = path.join(root, s.name);
      if (!known.has(dir) && has(dir)) return { found: { flags: ['-isystem', dir], via: `folder ${dir}` }, searched: [...searched] };
    }
  }
  return { searched: [...searched] };
}

/** The folder to which something has to come before there can be a file under `dir`: the last there is on the way to it. */
function deepest(dir: string, file: string): string {
  let at = path.dirname(path.join(dir, file));
  while (at.length > dir.length && !fs.existsSync(at)) at = path.dirname(at);
  return at;
}

export interface Recovered<R> {
  result: R;
  /** Flags added for headers found (append them to the command). */
  flags: string[];
  /** `mysql.h → pkg-config dbclient` for every header found. */
  found: string[];
  /** Every header that was missing at some time, those found then too. */
  missing: MissingHeader[];
  /** The folders searched for them: once one of them has changed, they may be found, or found in another place. */
  searched: string[];
}

/**
 * Compiles, and while the output names a header that is missing but on this machine (locateHeader), compiles again
 * with the flags that find it. Each round gets one header further: a compile stops at its first missing header.
 * `attempt(extra)` compiles with `extra` appended and returns its result and output.
 */
export async function compileFindingHeaders<R>(
  attempt: (extra: string[]) => Promise<{ result: R; output: string } | undefined>,
  o: Looking & Beyond & { rounds?: number },
  first?: { result: R; output: string },
): Promise<Recovered<R> | undefined> {
  let cur = first ?? (await attempt([]));
  if (!cur) return undefined;
  const flags: string[] = [];
  const found: string[] = [];
  const tried = new Map<string, MissingHeader>();
  const searched = new Set<string>();
  for (let round = 0; round < (o.rounds ?? 8); round++) {
    const missing = missingHeaders(cur.output, o.cwd).filter((m) => !tried.has(m.header));
    if (!missing.length) break;
    let added = false;
    for (const m of missing) {
      tried.set(m.header, m);
      const search = await locateHeader(m.header, { ...o, args: [...o.args, ...flags] });
      for (const folder of search.searched) searched.add(folder);
      if (!search.found) continue;
      flags.push(...search.found.flags);
      found.push(`${m.header} → ${search.found.via}`);
      added = true;
    }
    if (!added) break;
    const next = await attempt(flags);
    if (!next) break;
    cur = next;
  }
  return { result: cur.result, flags, found, missing: [...tried.values(), ...missingHeaders(cur.output, o.cwd)], searched: [...searched] };
}
