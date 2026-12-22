/**
 * Build verification with the real toolchain.
 *
 *   C / C++  every translation unit with `cc/c++ -fsyntax-only` — flags from compile_commands.json when the
 *            project has one, otherwise -std defaults + the include paths CodeGraph discovered + the folders the
 *            build files ask for, a header still not found looked up on this machine (buildflags.ts)
 *   Python   compile() of every file in one interpreter (+ pyflakes undefined names, if installed)
 *
 * Diagnostics come back with workspace-relative paths; health.ts turns them into the red overlay.
 * Node-only (child_process).
 */
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { roleOf } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { Diagnostic } from '../analysis/model';
import { commandDefines, configurationGuard, type ConfigurationGuard } from '../analysis/preproc';
import { spelledUnder } from '../paths';
import { buildFileFlags, compileFindingHeaders, isMissingHeaderMessage, packagesIn, readBuildFiles, type BuildFile } from './buildflags';

export interface Toolchain {
  cc?: string;
  cxx?: string;
  python?: string;
  ccKind?: 'gcc' | 'clang';
  cxxKind?: 'gcc' | 'clang';
}

export interface CompileCommand {
  file: string;
  directory: string;
  args: string[];
}

export interface VerifyInput {
  root: string;
  files: SourceFile[];
  includePaths: string[];
  toolchain: Toolchain;
  compileCommands?: CompileCommand[];
  extraFlags?: string[];
  concurrency?: number;
  timeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Absolute path → graph path (multi-root workspaces prefix the folder name). Default: relative to root. */
  relOf?: (abs: string) => string | undefined;
}

export interface VerifyResult {
  diagnostics: Diagnostic[];
  /** Diagnostics per checked unit (translation unit or Python file) — lets callers re-check a few units after a save. */
  units: Map<string, Diagnostic[]>;
  checkedC: number;
  checkedPython: number;
  cChecked: boolean;
  pyChecked: boolean;
  notes: string[];
  ms: number;
}


function probe(cmd: string): string | undefined {
  try {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return r.status === 0 ? `${r.stdout ?? ''}${r.stderr ?? ''}` : undefined;
  } catch {
    return undefined;
  }
}

/** Find a C compiler, a C++ compiler and Python 3 (user settings first). */
export function detectToolchain(pref: { cc?: string; cxx?: string; python?: string } = {}): Toolchain {
  const pick = (cands: (string | undefined)[]) => {
    for (const c of cands) {
      if (!c) continue;
      const out = probe(c);
      if (out) return { cmd: c, kind: (/clang/i.test(out) ? 'clang' : 'gcc') as 'gcc' | 'clang' };
    }
    return undefined;
  };
  const cxx = pick([pref.cxx, 'g++', 'clang++', 'c++']);
  const cc = pick([pref.cc, 'gcc', 'clang', 'cc']);
  let python: string | undefined;
  for (const c of [pref.python, 'python3', 'python']) {
    if (c && /Python 3/.test(probe(c) ?? '')) {
      python = c;
      break;
    }
  }
  return { cc: cc?.cmd, ccKind: cc?.kind, cxx: cxx?.cmd, cxxKind: cxx?.kind, python };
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

/** Turn a real compile command into a syntax-only check. */
export function syntaxOnly(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '-MF' || a === '-MT' || a === '-MQ') {
      i++;
      continue;
    }
    if (a === '-c' || /^-M{1,2}D?$/.test(a) || a === '-MP' || /^-o[./\w]/.test(a) && !/^-o(bjc|penmp)/.test(a)) continue;
    out.push(a);
  }
  out.push('-fsyntax-only');
  return out;
}

/** An `#error` that fires only because of which macros are defined (see configurationGuard), where it is. */
interface GuardHit {
  key: string;
  abs: string;
  line: number;
  guard: ConfigurationGuard;
}

/**
 * The configuration guards among a check's errors (`#else #error "define A or B"`), in workspace headers and
 * outside alike, whose macros the command leaves alone. Other errors are left out: they stay as they are, in
 * whichever configuration is checked. Defines the build files mention go first.
 */
function guardsIn(output: string, cwd: string, args: string[], hints: Set<string>, texts: Map<string, string | undefined>): GuardHit[] {
  const given = commandDefines(args);
  const out: GuardHit[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = DIAG.exec(raw.trim());
    if (!m || m[4] === 'warning') continue;
    const abs = path.resolve(cwd, m[1]);
    const line = Number(m[2]);
    const key = `${abs}:${line}`;
    if (out.some((g) => g.key === key)) continue;
    if (!texts.has(abs)) {
      try {
        texts.set(abs, fs.readFileSync(abs, 'utf8'));
      } catch {
        texts.set(abs, undefined);
      }
    }
    const text = texts.get(abs);
    // not a guard, or the build already chose a configuration and its #error is meant
    const guard = text === undefined ? undefined : configurationGuard(text, line - 1, given);
    if (!guard) continue;
    const known = (set: string[]) => set.every((d) => hints.has(d.split('=')[0]));
    guard.sets.sort((a, b) => +known(b) - +known(a));
    out.push({ key, abs, line, guard });
  }
  return out;
}

const CMAKE_WORDS = new Set(['PRIVATE', 'PUBLIC', 'INTERFACE']);

/**
 * Macros the project's build files define somewhere (`-DNODE_A`, `add_compile_definitions(NODE_A)`,
 * `target_compile_definitions(app PRIVATE NODE=2)`, `<PreprocessorDefinitions>`): which configuration to check first
 * when the build's own command is unknown (a CMake project not configured yet, a build inside a Dockerfile).
 */
export function buildFileMacros(root: string, depth = 3, files: BuildFile[] = readBuildFiles(root, depth)): Set<string> {
  const out = new Set<string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/(?:^|[\s"'=(,;])[-/]D\s*([A-Za-z_]\w*)/g)) out.add(m[1]);
    for (const m of text.matchAll(/(target_)?(?:compile_definitions|add_definitions|PreprocessorDefinitions>|defines\s*[=:(])\s*\(?([^)<\]]*)/gi)) {
      // target_compile_definitions(<target> PRIVATE …): the target is not a macro
      const words = [...m[2].matchAll(/(?:^|[\s;,"'(]|-D)([A-Za-z_]\w*)/g)].map((w) => w[1]).slice(m[1] ? 1 : 0);
      for (const w of words) if (!CMAKE_WORDS.has(w)) out.add(w);
    }
  }
  return out;
}

/** `-D` flags for the defines chosen, a later value of a macro replacing an earlier one. */
function defineFlags(sets: string[][]): string[] {
  const byName = new Map<string, string>();
  for (const d of sets.flat()) byName.set(d.split('=')[0], d);
  return [...byName.values()].map((d) => '-D' + d);
}

const DIAG = /^((?:[A-Za-z]:)?[^:\n]+):(\d+):(?:(\d+):)?\s+(fatal error|error|warning):\s+(\S.*|)$/;

function relTo(root: string): (abs: string) => string | undefined {
  return (abs) => {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel;
  };
}

/** A diagnostic in a file outside the workspace (a library's header), with the workspace line that includes it. */
export interface ElsewhereDiagnostic {
  /** Absolute path of the outside file. */
  file: string;
  line: number;
  severity: Diagnostic['severity'];
  message: string;
  /** The nearest #include in the workspace that leads to it, when the compiler printed the include chain. */
  via?: { file: string; line: number; col?: number };
}

const INCLUDED_FROM = /^(?:In file included from|from)\s+((?:[A-Za-z]:)?[^:\s][^:\n]*):(\d+)(?::(\d+))?[:,]$/;

/**
 * gcc / clang diagnostics → workspace-relative Diagnostics. Diagnostics in files outside the workspace come back
 * apart (`elsewhere`), each with the workspace #include that leads to it, read from the include chain the compiler
 * prints before it: gcc lists it innermost first (`In file included from a.h:3,` then `from b.cpp:5:`), clang
 * outermost first (one `In file included from` line each).
 */
export function parseCompilerOutput(
  text: string,
  cwd: string,
  root: string,
  source: Diagnostic['source'] = 'compiler',
  relOf: (abs: string) => string | undefined = relTo(root),
): { diags: Diagnostic[]; elsewhere: ElsewhereDiagnostic[] } {
  const diags: Diagnostic[] = [];
  const elsewhere: ElsewhereDiagnostic[] = [];
  let chain: { abs: string; line: number; col?: number }[] = [];
  let gccOrder = false;
  let lastWasChain = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const inc = INCLUDED_FROM.exec(line);
    if (inc) {
      if (line.startsWith('from')) gccOrder = true; // gcc's continuation lines
      else if (!lastWasChain || gccOrder) {
        chain = [];
        gccOrder = false;
      }
      chain.push({ abs: path.resolve(cwd, inc[1]), line: Number(inc[2]), col: inc[3] ? Number(inc[3]) : undefined });
      lastWasChain = true;
      continue;
    }
    lastWasChain = false;
    const m = DIAG.exec(line);
    if (!m) continue;
    const abs = path.resolve(cwd, m[1]);
    const rel = relOf(abs);
    const severity: Diagnostic['severity'] = m[4] === 'warning' ? 'warning' : 'error';
    if (!rel) {
      const innermostFirst = gccOrder ? chain : [...chain].reverse();
      let via: ElsewhereDiagnostic['via'];
      for (const c of innermostFirst) {
        const r = relOf(c.abs);
        if (r) {
          via = { file: r, line: c.line, col: c.col };
          break;
        }
      }
      elsewhere.push({ file: abs, line: Number(m[2]), severity, message: m[5].trim(), via });
    } else {
      diags.push({ file: rel, line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined, severity, source, message: m[5].trim() });
    }
    chain = [];
    gccOrder = false;
  }
  return { diags, elsewhere };
}

/**
 * Errors in outside files, put on the workspace line that includes them. A header the outside file includes that is
 * not found is a warning when the command was CodeGraph's own (`exact` false): the real build gives the folder that
 * holds it some way CodeGraph did not read, so it says nothing about the workspace's code; with the build's own command
 * the build fails the same way, and it stays an error.
 */
export function placeElsewhere(list: ElsewhereDiagnostic[], o: { exact: boolean; source?: Diagnostic['source'] }): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const e of list) {
    if (e.severity !== 'error' || !e.via) continue;
    const missing = isMissingHeaderMessage(e.message);
    const where = `${e.file}:${e.line}`;
    const message =
      missing && !o.exact
        ? `${where}: ${e.message} — a header of a library included here needs a header that is not in any folder the compiler searches, a folder below them, or pkg-config on this machine; the build that compiles it gives that folder some way CodeGraph does not read (add it to codeGraph.verify.extraFlags, or give the project a compile_commands.json). The rest of this file was not checked`
        : `${where}: ${e.message} (in a file included here)`;
    out.push({ file: e.via.file, line: e.via.line, col: e.via.col, severity: missing && !o.exact ? 'warning' : 'error', source: o.source ?? 'compiler', message });
  }
  return out;
}

/** GNU ld / lld / ld64 undefined symbols. */
export function parseLinkerErrors(text: string): string[] {
  const syms = new Set<string>();
  for (const m of text.matchAll(/undefined reference to [`'‘]([^'’`]+)['’`]/g)) syms.add(m[1]);
  for (const m of text.matchAll(/undefined symbol: (.+)$/gm)) syms.add(m[1].trim());
  for (const m of text.matchAll(/^[ \t]*"(.+?)", referenced from:/gm)) syms.add(m[1].replace(/^_/, ''));
  return [...syms];
}

export function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; input?: string; env?: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env: opts.env ?? process.env });
    } catch (e) {
      resolve({ code: null, stdout, stderr, timedOut, error: String(e) });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    const abort = () => child.kill('SIGKILL');
    opts.signal?.addEventListener('abort', abort);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 4_000_000) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4_000_000) stderr += d.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, error: String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      resolve({ code, stdout, stderr, timedOut });
    });
    // a program that ends before it has read all of its input (EPIPE) says why by how it ends
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
}

export function diagFlags(kind: 'gcc' | 'clang' | undefined): string[] {
  return kind === 'clang' ? ['-fno-color-diagnostics', '-ferror-limit=8'] : ['-fdiagnostics-color=never', '-fmax-errors=8'];
}

const PY_CHECK = String.raw`
import sys, json
paths = sys.stdin.read().split('\0')
try:
    from pyflakes import api as _api, messages as _M
    class _R:
        def __init__(self): self.out = []
        def unexpectedError(self, *a): pass
        def syntaxError(self, *a): pass
        def flake(self, m): self.out.append(m)
    _KINDS = (_M.UndefinedName, _M.UndefinedLocal, _M.UndefinedExport)
except Exception:
    _api = None
for p in paths:
    if not p: continue
    try:
        src = open(p, 'rb').read()
    except OSError:
        continue
    try:
        compile(src, p, 'exec', dont_inherit=True)
    except SyntaxError as e:
        print(json.dumps({'file': p, 'line': e.lineno or 1, 'col': e.offset or 0, 'msg': type(e).__name__ + ': ' + str(e.msg)}))
        continue
    except ValueError as e:
        print(json.dumps({'file': p, 'line': 1, 'col': 0, 'msg': 'ValueError: ' + str(e)}))
        continue
    if _api is not None:
        r = _R()
        try:
            _api.check(src.decode('utf-8', 'replace'), p, r)
        except Exception:
            pass
        for m in r.out:
            if isinstance(m, _KINDS):
                print(json.dumps({'file': p, 'line': m.lineno, 'col': getattr(m, 'col', 0) + 1, 'msg': (m.message % m.message_args) + ' (pyflakes)'}))
`;

export async function verifyWorkspace(o: VerifyInput): Promise<VerifyResult> {
  const t0 = Date.now();
  const diags: Diagnostic[] = [];
  const units = new Map<string, Diagnostic[]>();
  const relOf = o.relOf ?? relTo(o.root);
  const notes: string[] = [];
  const tus = o.files.filter((f) => f.lang !== 'python' && roleOf(f.abs) === 'source');
  const pys = o.files.filter((f) => f.lang === 'python');
  const total = tus.length + (pys.length ? 1 : 0);
  let done = 0;
  const tick = () => o.onProgress?.(++done, total);
  const timeoutMs = o.timeoutMs ?? 60_000;
  const tc = o.toolchain;
  const ccdb = new Map((o.compileCommands ?? []).map((c) => [path.normalize(c.file), c]));
  let cChecked = false;
  let checkedC = 0;

  // --- C / C++ ---------------------------------------------------------
  const needsC = tus.some((f) => f.lang === 'c');
  const needsCxx = tus.some((f) => f.lang === 'cpp');
  if (tus.length && ((needsC && !tc.cc) || (needsCxx && !tc.cxx)) && !ccdb.size) {
    notes.push(`no ${needsCxx && !tc.cxx ? 'C++' : 'C'} compiler found (set codeGraph.verify.cc / cxx)`);
  }
  // build defines CodeGraph cannot read from a command: which configuration to check first (see guardsIn)
  const buildFiles = tus.length ? readBuildFiles(o.root) : [];
  const hints = tus.length ? buildFileMacros(o.root, undefined, buildFiles) : new Set<string>();
  // for files the build's commands do not cover: the flags its build files ask for, and the packages they name
  const unexact = tus.some((f) => !ccdb.get(path.normalize(f.abs))?.args.length);
  const derived = unexact ? buildFileFlags(o.root, { files: buildFiles }) : { flags: [], from: [] };
  const named = unexact ? buildFiles.flatMap((b) => packagesIn(b.text)) : [];
  const foundHeaders = new Set<string>();
  const texts = new Map<string, string | undefined>();
  const queue = [...tus];
  const workers = Math.max(1, Math.min(o.concurrency ?? Math.max(1, os.cpus().length), 8));
  let outsideTotal = 0;
  const one = async (f: (typeof tus)[number]) => {
    const entry = ccdb.get(path.normalize(f.abs));
    let cmd: string | undefined;
    let args: string[];
    let cwd = o.root;
    if (entry && entry.args.length) {
      cmd = entry.args[0];
      args = [...syntaxOnly(entry.args), ...(o.extraFlags ?? [])];
      cwd = entry.directory;
    } else {
      const cpp = f.lang === 'cpp';
      cmd = cpp ? tc.cxx : tc.cc;
      args = [
        '-fsyntax-only',
        cpp ? '-std=c++17' : '-std=gnu11',
        ...diagFlags(cpp ? tc.cxxKind : tc.ccKind),
        ...(o.extraFlags ?? []),
        ...o.includePaths.map((d) => '-I' + path.join(o.root, d)),
        ...derived.flags,
        '-I' + path.dirname(f.abs),
        f.abs,
      ];
    }
    if (!cmd) return;
    const exact = !!entry?.args.length;
    let r = await run(cmd, args, { cwd, timeoutMs, signal: o.signal });
    if (r.error) {
      notes.push(`${path.basename(cmd)}: ${r.error}`);
      return;
    }
    if (!exact && r.code !== 0 && !r.timedOut) {
      // a header not found with CodeGraph's own command may be in a folder the real build adds: find it and check again
      const compiler = cmd;
      const rec = await compileFindingHeaders(
        async (extra) => {
          const again = await run(compiler, [...args, ...extra], { cwd, timeoutMs, signal: o.signal });
          return again.error || again.timedOut ? undefined : { result: again, output: again.stderr + '\n' + again.stdout };
        },
        { compiler, lang: f.lang === 'cpp' ? 'c++' : 'c', args, cwd, prefer: named },
        { result: r, output: r.stderr + '\n' + r.stdout },
      );
      if (rec?.flags.length) {
        r = rec.result;
        args = [...args, ...rec.flags];
        for (const h of rec.found) foundHeaders.add(h);
      }
    }
    cChecked = true;
    checkedC++;
    const mine: Diagnostic[] = [];
    units.set(f.rel, mine);
    if (r.timedOut) {
      mine.push({ file: f.rel, line: 1, severity: 'warning', source: 'compiler', message: `compile check timed out after ${Math.round(timeoutMs / 1000)} s` });
      diags.push(...mine);
      return;
    }
    let parsed = parseCompilerOutput(r.stderr + '\n' + r.stdout, cwd, o.root, 'compiler', relOf);
    let guards = guardsIn(r.stderr + '\n' + r.stdout, cwd, args, hints, texts);
    if (guards.length) {
      // the file stops with #error unless the build defines a configuration, and the build's defines are unknown
      // here: check it as the first configuration that gets past every guard. Each round tries the next set of a
      // guard still firing, and the first of a guard that only shows once another is past (nested, or in a header)
      const chosen = new Map<string, { hit: GuardHit; at: number }>();
      const first = guards;
      let picked: string[] | undefined;
      for (let round = 0; round < 8 && guards.length; round++) {
        let stuck = false;
        for (const g of guards) {
          const c = chosen.get(g.key);
          const at = c ? c.at + 1 : 0;
          if (at >= g.guard.sets.length) stuck = true;
          chosen.set(g.key, { hit: g, at });
        }
        if (stuck) break;
        const flags = defineFlags([...chosen.values()].map((c) => c.hit.guard.sets[c.at]));
        const again = await run(cmd, [...flags, ...args], { cwd, timeoutMs, signal: o.signal });
        if (again.error || again.timedOut) break;
        guards = guardsIn(again.stderr + '\n' + again.stdout, cwd, args, hints, texts);
        if (!guards.length) {
          r = again;
          parsed = parseCompilerOutput(again.stderr + '\n' + again.stdout, cwd, o.root, 'compiler', relOf);
          picked = flags;
        }
      }
      const where = (g: GuardHit) => `${relOf(g.abs) ?? path.basename(g.abs)}:${g.line}`;
      const options = (g: GuardHit) => g.guard.sets.slice(0, 4).map((s) => s.map((d) => '-D' + d).join(' ')).join(' or ');
      if (picked) {
        notes.push(`${f.rel}: checked with ${picked.join(' ')} — the #error at ${first.map(where).join(', ')} picks a configuration by defines, and the build's are unknown (set codeGraph.verify.extraFlags to check another)`);
      } else {
        for (const g of first) {
          const d = parsed.diags.find((x) => x.severity === 'error' && x.line === g.line && x.file === relOf(g.abs));
          if (d) d.message += ` (a configuration chosen by defines, e.g. ${options(g)}: add it to codeGraph.verify.extraFlags, or give the project a compile_commands.json)`;
        }
      }
    }
    // errors in a library's headers, on the line that includes them
    const placed = placeElsewhere(parsed.elsewhere, { exact });
    mine.push(...parsed.diags, ...placed);
    outsideTotal += parsed.elsewhere.length - placed.length;
    if (r.code !== 0 && !parsed.diags.some((d) => d.severity === 'error') && !placed.length) {
      // failed only because of headers outside the workspace (or an unknown flag)
      const first = (r.stderr.split('\n').find((l) => /error/.test(l)) ?? r.stderr.split('\n')[0] ?? '').trim();
      mine.push({ file: f.rel, line: 1, severity: 'error', source: 'compiler', message: first.slice(0, 300) || `${path.basename(cmd)} exited with ${r.code}` });
    }
    diags.push(...mine);
  };
  await Promise.all(
    Array.from({ length: Math.min(workers, queue.length) }, async () => {
      while (queue.length && !o.signal?.aborted) {
        await one(queue.shift()!);
        tick();
      }
    }),
  );
  if (outsideTotal) notes.push(`${outsideTotal} diagnostics in files outside the workspace were ignored`);
  if (derived.from.length) notes.push(`flags from the build files for files without a build command: ${derived.from.join(', ')}`);
  if (foundHeaders.size) notes.push(`headers found in folders the build adds: ${[...foundHeaders].join(', ')}`);

  // --- Python ----------------------------------------------------------
  let pyChecked = false;
  if (pys.length && tc.python && !o.signal?.aborted) {
    const byAbs = new Map(pys.map((f) => [f.abs, f.rel]));
    const r = await run(tc.python, ['-I', '-c', PY_CHECK], { cwd: o.root, timeoutMs: Math.max(timeoutMs, 120_000), signal: o.signal, input: pys.map((f) => f.abs).join('\0') });
    if (r.error) notes.push(`python: ${r.error}`);
    else {
      pyChecked = r.code === 0;
      if (pyChecked) for (const f of pys) units.set(f.rel, []);
      for (const line of r.stdout.split('\n')) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line) as { file: string; line: number; col: number; msg: string };
          const file = byAbs.get(j.file) ?? relOf(j.file) ?? j.file;
          const d: Diagnostic = { file, line: j.line, col: j.col || undefined, severity: 'error', source: 'python', message: j.msg };
          diags.push(d);
          (units.get(file) ?? units.set(file, []).get(file)!).push(d);
        } catch {
          /* ignore noise */
        }
      }
      if (r.code !== 0) notes.push(`python check failed: ${r.stderr.split('\n').slice(-3).join(' ').trim()}`);
    }
    tick();
  } else if (pys.length && !tc.python) notes.push('no Python 3 interpreter found (set codeGraph.verify.python)');

  // the same header error reported by several translation units
  const seen = new Set<string>();
  const unique = diags.filter((d) => {
    const k = `${d.file}:${d.line}:${d.col ?? 0}:${d.severity}:${d.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { diagnostics: unique, units, checkedC, checkedPython: pyChecked ? pys.length : 0, cChecked, pyChecked, notes, ms: Date.now() - t0 };
}
