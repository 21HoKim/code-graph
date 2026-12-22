/**
 * Run & Trace: build (C/C++), run with the runtime tracer, parse the trace.
 *
 *   Python  python cg_tracer.py --root R --out T script.py args…   (no build step)
 *   C/C++   copy + instrument sources → compile every needed translation unit with
 *           -include cg_trace.h → link with the runtime → run with CODE_GRAPH_TRACE=T
 *
 * Build errors (compiler, linker) and runtime failures (uncaught exceptions,
 * crashes) come back as diagnostics, so they show up red on the circuit like
 * compile-check errors. Node-only; used by the extension host and the CLI.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { guessLibraries, libraryDirFlags, libraryDirs, libraryFlags, type BuildTarget, type LibraryGuess } from '../verify/buildinfo';
import { LiveTail, type LiveUpdate } from './live';
import { heldNote, runningTimer, type PauseSession } from './pauses';
import { roleOf } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { Parsers } from '../analysis/extract';
import { instrumentSources } from './instrument';
import { mirrorWorkspace } from './mirror';
import { inside, realPath } from '../paths';
import { dynamicList, ownIoFunctions, writeCodegraphDir } from './shims';
import type { CodeGraph, Diagnostic, Entity } from '../analysis/model';
import { parseTrace, traceDiagnostics, type RunTrace, type TraceFn } from './trace';
import { buildFileFlags, compileFindingHeaders, packagesIn, readBuildFiles } from '../verify/buildflags';
import { run } from '../exec';
import type { CompileCommand } from '../verify/compiledb';
import { diagFlags, parseCompilerOutput, parseLinkerErrors, placeElsewhere } from '../verify/compiler';
import type { Toolchain } from '../verify/verify';

export interface EntryPoint {
  kind: 'python' | 'native';
  /** Workspace-relative file (Python script / file that defines main). */
  file: string;
  /** Entity id of `main` (native) or of the module (Python). */
  entity?: string;
  /** Python package run with -m (a package's __main__.py). */
  module?: string;
  label: string;
}

export interface RunInput {
  root: string;
  graph: CodeGraph;
  files: SourceFile[];
  entry: EntryPoint;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  toolchain: Toolchain;
  includePaths: string[];
  compileCommands?: CompileCommand[];
  buildFlags: string[];
  linkFlags: string[];
  /**
   * The program as the project's build system makes it (make / CMake): exact sources, flags and
   * libraries, and the directory it runs from. Without it the units come from the static graph.
   */
  target?: BuildTarget;
  /**
   * `.codegraph.json` run.build / run.program: a build CodeGraph does not read by itself. The command
   * runs in a traced copy of the workspace with the compilers wrapped; the program then runs there.
   */
  customBuild?: { command: string; program: string };
  /** Directory holding python/cg_tracer.py and c/cg_trace.{h,c} + c/cg_trace_cxx.cpp (+ the files they include). */
  runtimeDir: string;
  /** Scratch directory for the instrumented build and the trace (wiped). */
  workDir: string;
  parsers: () => Promise<Parsers>;
  timeoutMs: number;
  maxEvents: number;
  values: boolean;
  /** Record the files and sockets the program uses (default on; codeGraph.run.captureIo). */
  io?: boolean;
  /** A folder kept between runs, for what the runtime builds once (libcg_io.so); without it, built in workDir. */
  cacheDir?: string;
  signal?: AbortSignal;
  /** Ends the program now and keeps its trace (a Stop button); `signal` cancels the run instead. */
  finish?: AbortSignal;
  /** How a stop (Stop, the time limit) reaches the program; by default as the system allows (see `stopWay`). */
  stopBy?: StopWay;
  /** Follow the program while it runs (the runtimes write what runs right now every 200 ms). */
  live?: (u: LiveUpdate) => void;
  /** Hooks that stop the program (core/runtime/pauses.ts); the time limit waits while it is stopped. */
  pauses?: PauseSession;
  onStage?: (stage: 'build' | 'run' | 'trace', message?: string, done?: number, total?: number) => void;
  log?: (line: string) => void;
}

export interface RunResult {
  /** A trace was produced (the program may still have failed — see trace.exit). */
  ok: boolean;
  stage: 'build' | 'run' | 'done';
  trace?: RunTrace;
  buildDiagnostics: Diagnostic[];
  runtimeDiagnostics: Diagnostic[];
  notes: string[];
  output: string;
  command: string;
}

const OUTPUT_MAX = 64 * 1024;

/** Programs CodeGraph can start: C/C++ `main` functions and Python scripts with a __main__ guard. */
export function findEntries(g: CodeGraph): EntryPoint[] {
  const out: EntryPoint[] = [];
  for (const e of g.entities) {
    if (e.kind === 'function' && e.lang !== 'python' && /^(main|wmain)$/.test(e.name) && e.def && !e.parent) {
      out.push({ kind: 'native', file: e.def.file, entity: e.id, label: `${e.def.file} · main()` });
    }
  }
  for (const e of g.entities) {
    if (e.lang !== 'python' || !e.flags?.includes('entry')) continue;
    const file = (e.def ?? e.decl)?.file;
    if (!file) continue;
    if (/(^|\/)__main__\.py$/.test(file) && file.includes('/')) {
      const pkg = file.split('/').slice(0, -1).join('.');
      out.push({ kind: 'python', file, entity: e.id, module: pkg, label: `python -m ${pkg}` });
    } else out.push({ kind: 'python', file, entity: e.id, label: `python ${file}` });
  }
  const seen = new Set<string>();
  return out.filter((x) => (seen.has(x.label) ? false : (seen.add(x.label), true)));
}

export async function runAndTrace(o: RunInput): Promise<RunResult> {
  fs.rmSync(o.workDir, { recursive: true, force: true });
  fs.mkdirSync(o.workDir, { recursive: true });
  const traceFile = path.join(o.workDir, 'trace.jsonl');
  const notes: string[] = [];
  let fns: TraceFn[] | undefined;
  let cmd: string;
  let args: string[];
  let runDir: string | undefined;
  const env: NodeJS.ProcessEnv = { ...process.env, ...o.env };
  env.CODE_GRAPH_IO = o.io === false ? '0' : '1';

  if (o.entry.kind === 'python') {
    if (!o.toolchain.python) return fail('build', 'No Python 3 interpreter found (set codeGraph.verify.python).');
    cmd = o.toolchain.python;
    const tracer = path.join(o.runtimeDir, 'python', 'cg_tracer.py');
    args = ['-X', 'utf8', tracer, '--root', o.root, '--out', traceFile, '--max-events', String(o.maxEvents), '--values', o.values ? '1' : '0'];
    if (o.entry.module) args.push('--module', o.entry.module);
    else args.push(path.join(o.root, ...o.entry.file.split('/')));
    args.push(...o.args);
    env.PYTHONUNBUFFERED = '1';
    const io = o.io === false ? undefined : await ioLibrary(o);
    if (io) env.LD_PRELOAD = [io, ...(env.LD_PRELOAD ? [env.LD_PRELOAD] : [])].join(':');
  } else {
    o.onStage?.('build', 'instrumenting');
    const b = o.customBuild ? await buildCustom(o, o.customBuild) : await buildNative(o);
    notes.push(...b.notes);
    if (!b.exe) return { ok: false, stage: 'build', buildDiagnostics: b.diagnostics, runtimeDiagnostics: [], notes, output: b.log, command: '' };
    fns = b.fns;
    cmd = b.exe;
    runDir = b.runDir;
    args = [...o.args];
    if (b.libDirs?.length && process.platform !== 'win32') {
      // `-Wl,-rpath` is a RUNPATH on most distributions: it finds libboost_json, but not the
      // libboost_container that libboost_json loads in turn — the library path covers both
      const name = process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH';
      env[name] = [...b.libDirs, ...(env[name] ? [env[name]!] : [])].join(':');
      o.log?.(`run: ${name} += ${b.libDirs.join(':')}   (the link's library folders)`);
    }
    env.CODE_GRAPH_TRACE = traceFile;
    env.CODE_GRAPH_MAX_EVENTS = String(o.maxEvents);
    env.CODE_GRAPH_VALUES = o.values ? '1' : '0';
  }
  if (o.pauses) {
    const control = path.join(o.workDir, 'control');
    o.pauses.setFunctions(fns);
    o.pauses.begin(control);
    env.CODE_GRAPH_CONTROL = control;
  }

  const command = [o.entry.kind === 'python' ? (o.entry.module ? `python -m ${o.entry.module}` : `python ${o.entry.file}`) : `${o.entry.file} ▸ ./${path.basename(cmd)}`, ...o.args].join(' ');
  o.onStage?.('run', command);
  o.log?.(`$ ${command}`);
  const started = new Date().toISOString();
  // a custom build runs its program in the traced copy; a make/CMake program where it is linked
  const cwd = runDir ? path.join(runDir, ...(o.cwd ?? '').split('/').filter(Boolean)) : o.cwd ? path.resolve(o.root, o.cwd) : (o.target?.dir ?? o.root);
  let tail: LiveTail | undefined;
  if (o.live) {
    env.CODE_GRAPH_LIVE = '1';
    const liveFns = fns;
    tail = new LiveTail({ graph: o.graph, sources: () => [{ file: traceFile, fns: liveFns }], onUpdate: o.live });
    tail.begin();
  }
  const stopBy = o.stopBy ?? stopWay();
  const stopFile = stopBy === 'file' ? path.join(o.workDir, 'stop') : undefined;
  if (stopFile) {
    fs.rmSync(stopFile, { force: true });
    env.CODE_GRAPH_STOP_FILE = stopFile;
  }
  const r = await runProgram(cmd, args, { cwd, env, timeoutMs: o.timeoutMs, signal: o.signal, finish: o.finish, paused: o.pauses && (() => o.pauses!.isPaused()), stopFile });
  tail?.end();
  if (o.pauses) {
    o.pauses.end();
    const held = heldNote(o.pauses.state());
    if (held) notes.push(held);
  }
  const output = r.output;
  if (r.error) return fail('run', `could not start ${cmd}: ${r.error}`, output);
  if (r.timedOut) notes.push(`stopped after ${Math.round(o.timeoutMs / 1000)} s (codeGraph.run.timeoutSeconds)`);
  if (r.stopped) notes.push('stopped by you');

  o.onStage?.('trace');
  let text = '';
  try {
    text = fs.readFileSync(traceFile, 'utf8');
  } catch {
    const lib = /error while loading shared libraries: (\S+?):/.exec(output)?.[1];
    if (lib) notes.push(`the program cannot load ${lib}: put the folder that has it on LD_LIBRARY_PATH in run.env (.codegraph.json), or in its link flags (-L…)`);
    return fail('run', `the program exited (${r.signal ?? r.code}) without writing a trace`, output);
  }
  // files the program used in the workspace (or in the traced copy it ran in) by their workspace paths; a folder
  // reached through a link (macOS's /var is /private/var) by either of its paths, as the runtimes see it resolved
  const bases = [runDir, o.root].filter((b): b is string => !!b).flatMap((b) => [b, realPath(b)]);
  const mapPath = (abs: string): string => {
    for (const base of bases) {
      const rel = inside(base, abs);
      if (rel) return rel.split(path.sep).join('/');
    }
    return abs;
  };
  const trace = parseTrace(text, o.graph, {
    fns,
    command,
    started,
    output,
    exit: { code: r.code, signal: r.signal ?? undefined, timedOut: r.timedOut, stopped: r.stopped || undefined },
    mapPath,
  });
  const runtimeDiagnostics = traceDiagnostics(trace, o.graph);
  if (trace.truncated) notes.push(`recorded the first ${o.maxEvents.toLocaleString('en')} events in detail; counts cover the whole run`);
  return { ok: true, stage: 'done', trace, buildDiagnostics: [], runtimeDiagnostics, notes, output, command };

  function fail(stage: 'build' | 'run', msg: string, out = ''): RunResult {
    notes.push(msg);
    return { ok: false, stage, buildDiagnostics: [], runtimeDiagnostics: [], notes, output: out, command: '' };
  }
}

/**
 * libcg_io.so (runtime/c/cg_io.c built alone) for Python runs on Linux: preloaded, it lets the tracer see the sockets
 * of C extensions too (database drivers, gRPC). Built once per runtime version when there is a cache folder; without
 * a C compiler the tracer still sees Python's own sockets.
 */
async function ioLibrary(o: RunInput): Promise<string | undefined> {
  const cc = o.toolchain.cc ?? o.toolchain.cxx;
  if (process.platform !== 'linux' || !cc) return undefined;
  const src = path.join(o.runtimeDir, 'c', 'cg_io.c');
  let tag: string;
  try {
    tag = crypto.createHash('sha1').update(fs.readFileSync(src)).digest('hex').slice(0, 10);
  } catch {
    return undefined;
  }
  const dir = o.cacheDir ? path.join(o.cacheDir, `io-${tag}`) : o.workDir;
  const lib = path.join(dir, 'libcg_io.so');
  if (fs.existsSync(lib)) return lib;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${lib}.${process.pid}`;
  const asC = cc === o.toolchain.cxx && !o.toolchain.cc ? ['-x', 'c'] : [];
  const r = await run(cc, [...asC, '-O2', '-shared', '-fPIC', '-DCGT_IO_STANDALONE', src, '-o', tmp, '-ldl'], { cwd: dir, timeoutMs: 120_000, signal: o.signal });
  if (r.code !== 0) {
    fs.rmSync(tmp, { force: true });
    o.log?.(`run: libcg_io.so did not build (${r.stderr.trim().split('\n')[0] ?? ''}): the sockets of C extensions are not recorded`);
    return undefined;
  }
  fs.renameSync(tmp, lib);
  return lib;
}

// ---------------------------------------------------------------------------
// native build
// ---------------------------------------------------------------------------

interface NativeBuild {
  exe?: string;
  fns: TraceFn[];
  diagnostics: Diagnostic[];
  notes: string[];
  log: string;
  /** Where the program should run (custom builds: the traced copy). */
  runDir?: string;
  /** Library folders of the link: on the library path when it runs, so their libraries find theirs. */
  libDirs?: string[];
}

/** `.codegraph.json` run.build: the project's own build command, in a traced copy, compilers wrapped. */
async function buildCustom(o: RunInput, b: { command: string; program: string }): Promise<NativeBuild> {
  const notes: string[] = [];
  if (process.platform === 'win32') return { fns: [], diagnostics: [], notes: ['run.build needs a POSIX shell (Linux, macOS)'], log: '' };
  const mirror = path.join(o.workDir, 'src');
  const cg = path.join(o.workDir, 'codegraph');
  mirrorWorkspace(o.root, mirror, [o.workDir]);
  const native = o.files.filter((f): f is { abs: string; rel: string; lang: 'c' | 'cpp' } => f.lang !== 'python');
  const inst = await instrumentSources({ files: native, outDir: mirror, graph: o.graph, parsers: await o.parsers() });
  o.log?.(`instrumented ${inst.fns.length} functions in ${inst.instrumented} files`);
  writeCodegraphDir(cg, o.runtimeDir, inst.fns.length, ['local'], cg, ownIoFunctions(o.graph));
  o.log?.(`build: ${b.command}   (in a traced copy of the workspace, compilers wrapped)`);
  o.onStage?.('build', b.command);
  const env: NodeJS.ProcessEnv = { ...process.env, CODE_GRAPH_SHIM_HOME: path.join(cg, 'shims'), CODE_GRAPH_SERVICE: 'local' };
  delete env.CODE_GRAPH_TRACE; // tools the build runs are not the program
  const r = await run(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', b.command], { cwd: mirror, timeoutMs: 900_000, signal: o.signal, env });
  const out = (r.stdout + '\n' + r.stderr).trim();
  let log = `$ ${b.command}\n${clip(out, 80)}\n`;
  const inMirror = (abs: string) => {
    const rel = path.relative(mirror, abs);
    return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join('/');
  };
  if (r.code !== 0) {
    const parsed = parseCompilerOutput(out, mirror, mirror, 'compiler', inMirror);
    notes.push(`the build command failed (exit ${r.code ?? r.error})`);
    return { fns: inst.fns, diagnostics: dedupe([...parsed.diags, ...placeElsewhere(parsed.elsewhere, { exact: true })]), notes, log };
  }
  if (!fs.existsSync(path.join(cg, 'trace', 'local', '.compiled'))) notes.push('the build compiled nothing through CodeGraph (already built, or compilers called by full path?): the program may not be traced');
  const exe = path.join(mirror, ...b.program.split('/').filter(Boolean));
  if (!fs.existsSync(exe)) {
    notes.push(`run.program ${b.program} is not there after the build`);
    log += `(no ${b.program})\n`;
    return { fns: inst.fns, diagnostics: [], notes, log };
  }
  const ioNote = ioCaptureNote(process.platform, false, o.io);
  if (ioNote) notes.push(ioNote);
  return { exe, fns: inst.fns, diagnostics: [], notes, log, runDir: mirror };
}

/**
 * Why a C/C++ run records none of the files and sockets its program uses, for the run's notes: the runtime stands in
 * for the C library's functions on Linux only (runtime/c/cg_io.c), and not in a static program. Undefined when they
 * are recorded, or when the run was told not to (codeGraph.run.captureIo).
 */
export function ioCaptureNote(platform: NodeJS.Platform, isStatic: boolean, io: boolean | undefined): string | undefined {
  if (io === false) return undefined;
  if (platform !== 'linux') return 'the files and sockets it uses are recorded on Linux only (also in Linux containers, with Run & Trace with Docker Compose)';
  if (isStatic) return 'a static program: the files and sockets it uses are not recorded (no dynamic loader to stand in for the C library)';
  return undefined;
}

async function buildNative(o: RunInput): Promise<NativeBuild> {
  const tc = o.toolchain;
  const notes: string[] = [];
  const diagnostics: Diagnostic[] = [];
  let log = '';
  const srcDir = path.join(o.workDir, 'src');
  const objDir = path.join(o.workDir, 'obj');
  fs.mkdirSync(objDir, { recursive: true });
  const main = o.graph.entities.find((e) => e.id === o.entry.entity);
  if (!main) return { fns: [], diagnostics, notes: ['entry point not found — re-analyze the workspace'], log };

  const native = o.files.filter((f): f is { abs: string; rel: string; lang: 'c' | 'cpp' } => f.lang !== 'python');
  const parsers = await o.parsers();
  const inst = await instrumentSources({ files: native, outDir: srcDir, graph: o.graph, parsers });
  o.log?.(`instrumented ${inst.fns.length} functions in ${inst.instrumented} files${inst.skipped.length ? ` (${inst.skipped.length} skipped)` : ''}`);

  const byRel = new Map(native.map((f) => [f.rel, f]));
  const target = o.target;
  const rootRel = (abs: string): string | undefined => {
    const rel = path.relative(o.root, abs).split(path.sep).join('/');
    return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel;
  };
  // the build system says which sources make the program; otherwise follow the static graph from main
  const outside: CompileCommand[] = [];
  let units: string[] = [];
  if (target) {
    for (const u of target.units) {
      const rel = rootRel(path.resolve(u.directory, u.file));
      if (rel && byRel.has(rel)) units.push(rel);
      else outside.push(u); // generated or out-of-tree sources: built as they are
    }
    o.log?.(`build: ${target.from} program ${target.name} in ${rootRel(target.dir) || '.'} · ${units.length + outside.length} sources${target.linkFlags.length ? ` · ${target.linkFlags.join(' ')}` : ''}`);
  } else units = selectUnits(o.graph, main, native);
  const ccdb = new Map([...(o.compileCommands ?? []), ...(target?.units ?? [])].map((c) => [path.normalize(path.resolve(c.directory, c.file)), c]));
  const rt = path.join(o.runtimeDir, 'c');
  const hdr = path.join(rt, 'cg_trace.h');
  const relOf = (abs: string): string | undefined => {
    for (const base of [srcDir, o.root]) {
      const rel = path.relative(base, abs).split(path.sep).join('/');
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    }
    return undefined;
  };
  const objects = new Map<string, string>();
  // for sources without the build's own command: the flags the build files ask for (buildflags.ts)
  const unexact = (rel: string) => !ccdb.get(path.normalize(byRel.get(rel)!.abs))?.args.length;
  const buildFiles = units.some(unexact) ? readBuildFiles(o.root) : [];
  const derived = buildFiles.length ? buildFileFlags(o.root, { files: buildFiles }) : { flags: [], from: [] };
  const named = buildFiles.flatMap((b) => packagesIn(b.text));
  if (derived.from.length) o.log?.(`build: flags from the build files: ${derived.from.join(', ')}`);

  const compile = async (rel: string, instrumented = true): Promise<boolean> => {
    const f = byRel.get(rel)!;
    const cpp = f.lang === 'cpp';
    const obj = path.join(objDir, `${objects.size}-${path.basename(rel).replace(/\W/g, '_')}.o`);
    const src = instrumented ? path.join(srcDir, ...rel.split('/')) : f.abs;
    const entry = ccdb.get(path.normalize(f.abs));
    let cmd = cpp ? tc.cxx : tc.cc;
    let args: string[];
    let cwd = o.root;
    if (entry && entry.args.length) {
      cmd = entry.args[0];
      cwd = entry.directory;
      args = fromCompileCommand(entry, src, obj, o.root, instrumented ? srcDir : undefined);
    } else {
      args = [
        '-c',
        src,
        '-o',
        obj,
        cpp ? '-std=c++17' : '-std=gnu11',
        '-g',
        '-O0',
        ...diagFlags(cpp ? tc.cxxKind : tc.ccKind),
        ...o.includePaths.flatMap((d) => [...(instrumented ? ['-I' + path.join(srcDir, d)] : []), '-I' + path.join(o.root, d)]),
        ...derived.flags,
        '-iquote',
        path.dirname(f.abs),
      ];
    }
    if (!cmd) {
      notes.push(`no ${cpp ? 'C++' : 'C'} compiler found (set codeGraph.verify.${cpp ? 'cxx' : 'cc'})`);
      return false;
    }
    if (instrumented) args.push('-include', hdr);
    args.push(...o.buildFlags);
    let r = await run(cmd, args, { cwd, timeoutMs: 180_000, signal: o.signal });
    if (r.error) {
      notes.push(`${path.basename(cmd)}: ${r.error}`);
      return false;
    }
    if (r.code !== 0 && !entry?.args.length) {
      // a header not found with CodeGraph's own command may be in a folder the real build adds: find it and build again
      const compiler = cmd;
      const rec = await compileFindingHeaders(
        async (extra) => {
          const again = await run(compiler, [...args, ...extra], { cwd, timeoutMs: 180_000, signal: o.signal });
          return again.error ? undefined : { result: again, output: again.stderr + '\n' + again.stdout };
        },
        { compiler, lang: cpp ? 'c++' : 'c', args, cwd, prefer: named },
        { result: r, output: r.stderr + '\n' + r.stdout },
      );
      if (rec?.flags.length) {
        r = rec.result;
        args.push(...rec.flags);
        o.log?.(`build: ${rel}: ${rec.found.join(', ')}`);
      }
    }
    if (r.code !== 0) {
      log += `$ ${cmd} ${args.join(' ')}\n${r.stderr}\n`;
      if (instrumented) {
        // never let a probe break the build: retry this unit untouched (it just won't be traced)
        const ok = await compile(rel, false);
        if (ok) {
          notes.push(`${rel}: built without probes (the instrumented copy did not compile)`);
          return true;
        }
      }
      const parsed = parseCompilerOutput(r.stderr + '\n' + r.stdout, cwd, o.root, 'compiler', relOf);
      // a library header's error on the line that includes it; a build that stops is an error either way
      const placed = placeElsewhere(parsed.elsewhere, { exact: true });
      diagnostics.push(...parsed.diags, ...placed);
      if (!parsed.diags.length && !placed.length) diagnostics.push({ file: rel, line: 1, severity: 'error', source: 'compiler', message: (r.stderr.trim().split('\n')[0] ?? 'compile failed').slice(0, 300) });
      return false;
    }
    objects.set(rel, obj);
    return true;
  };

  const compileAll = async (list: string[]): Promise<boolean> => {
    const queue = list.filter((u) => !objects.has(u));
    let done = 0;
    let ok = true;
    const workers = Math.max(1, Math.min(os.cpus().length, 8));
    await Promise.all(
      Array.from({ length: Math.min(workers, queue.length) }, async () => {
        while (queue.length && !o.signal?.aborted) {
          const u = queue.shift()!;
          if (!(await compile(u))) ok = false;
          o.onStage?.('build', u, ++done, list.length);
        }
      }),
    );
    return ok && !o.signal?.aborted;
  };

  if (!(await compileAll(units))) return { fns: inst.fns, diagnostics: dedupe(diagnostics), notes, log };
  for (const u of outside) {
    const obj = path.join(objDir, `x${objects.size}-${path.basename(u.file).replace(/\W/g, '_')}.o`);
    const r0 = await run(u.args[0], fromCompileCommand(u, path.resolve(u.directory, u.file), obj, o.root), { cwd: u.directory, timeoutMs: 180_000, signal: o.signal });
    if (r0.code !== 0) {
      log += `$ ${u.args[0]} … ${u.file}\n${clip(r0.stderr)}\n`;
      notes.push(`${path.basename(u.file)} (outside the workspace) did not compile: ${r0.stderr.trim().split('\n')[0] ?? ''}`);
      return { fns: inst.fns, diagnostics: dedupe(diagnostics), notes, log };
    }
    objects.set('\0' + u.file, obj);
  }

  // runtime
  const anyCpp = [...objects.keys()].some((u) => byRel.get(u)?.lang === 'cpp');
  const rtObjs: string[] = [];
  const cc = tc.cc ?? tc.cxx;
  if (!cc) return { fns: inst.fns, diagnostics, notes: [...notes, 'no C compiler found for the tracer runtime'], log };
  const rtC = path.join(objDir, 'cg_trace.o');
  const userLinkFlags = [...(target?.linkFlags ?? []), ...o.linkFlags];
  // a static program has no dynamic loader to find the real pthread_create with: no thread-start trampoline
  const isStatic = userLinkFlags.some((f) => f === '-static' || f === '-static-pie');
  let r = await run(
    cc,
    [
      ...(cc === tc.cxx && !tc.cc ? ['-x', 'c'] : []),
      '-O2',
      '-c',
      path.join(rt, 'cg_trace.c'),
      '-o',
      rtC,
      `-DCGT_NFN=${Math.max(1, inst.fns.length)}`,
      ...(anyCpp ? ['-DCGT_LANG_CPP'] : []),
      ...(isStatic ? ['-DCGT_NO_INTERPOSE'] : []),
    ],
    { cwd: o.workDir, timeoutMs: 120_000, signal: o.signal },
  );
  if (r.code !== 0) return { fns: inst.fns, diagnostics, notes: [...notes, `tracer runtime did not compile: ${r.stderr.split('\n')[0]}`], log: log + r.stderr };
  rtObjs.push(rtC);
  if (anyCpp && tc.cxx) {
    const rtX = path.join(objDir, 'cg_trace_cxx.o');
    // the stand-ins for the stream calls (cg_io_cxx.cpp) find the C++ standard library's own through the dynamic
    // loader: not when it is linked into the program
    const staticCxx = isStatic || userLinkFlags.includes('-static-libstdc++');
    const args = ['-O2', '-std=c++11', ...(staticCxx ? ['-DCGT_NO_INTERPOSE'] : []), '-c', path.join(rt, 'cg_trace_cxx.cpp'), '-o', rtX];
    r = await run(tc.cxx, args, { cwd: o.workDir, timeoutMs: 120_000, signal: o.signal });
    if (r.code === 0) rtObjs.push(rtX);
  }

  // link; when symbols are missing, retry with the workspace units that define them (no build
  // system info) or with the libraries that usually do (OpenSSL, Boost.JSON, libm, …)
  const linker = target?.linker ?? (anyCpp ? tc.cxx : tc.cc);
  if (!linker) return { fns: inst.fns, diagnostics, notes: [...notes, 'no linker'], log };
  const stem = (target?.name ?? path.basename(o.entry.file).replace(/\.[^.]+$/, '')).replace(/[^\w.-]/g, '_') || 'program';
  const exe = path.join(o.workDir, process.platform === 'win32' ? `${stem}.exe` : stem);
  // -ldl: dlsym for the runtime's pthread_create (part of libc since glibc 2.34, libdl before); the dynamic list
  // exports the runtime's socket and file functions, so the libraries the program loads call them too
  const rtFlags = process.platform === 'win32' ? [] : ['-pthread'];
  if (process.platform === 'linux' && !isStatic) {
    const list = path.join(objDir, 'cgt.dynlist');
    fs.writeFileSync(list, dynamicList(ownIoFunctions(o.graph)));
    rtFlags.push('-ldl', `-Wl,--dynamic-list=${list}`);
  }
  const ioNote = ioCaptureNote(process.platform, isStatic, o.io);
  if (ioNote) notes.push(ioNote);
  const baseFlags = [...rtFlags, ...userLinkFlags];
  let guessed: string[] = [];
  const guesses: LibraryGuess[] = [];
  const notInstalled = new Set<string>();
  for (let attempt = 0; attempt < 8; attempt++) {
    const linkArgs = [...objects.values(), ...rtObjs, '-o', exe, ...baseFlags, ...guessed];
    if ([...objects.keys()].some((u) => byRel.get(u)?.lang === 'c')) linkArgs.push('-lm');
    r = await run(linker, linkArgs, { cwd: o.workDir, timeoutMs: 180_000, signal: o.signal });
    if (r.code === 0) {
      if (guessed.length) {
        const msg = `linked with ${guessed.join(' ')} (${guesses.map((g) => g.label).join(', ')}, guessed from the undefined symbols) — add them to codeGraph.run.linkFlags to skip the guess`;
        notes.push(msg);
        o.log?.('link: ' + msg);
      }
      return { exe, fns: inst.fns, diagnostics, notes, log, libDirs: libraryDirs([...baseFlags, ...guessed], path.dirname(target?.output ?? exe)) };
    }
    log += `$ ${path.basename(linker)} ${linkArgs.map((a) => (a.startsWith(o.workDir) ? path.relative(o.workDir, a) : a)).join(' ')}\n${clip(r.stderr)}\n`;
    const missing = parseLinkerErrors(r.stderr + r.stdout);
    if (!target) {
      // each unit added can need more (link.cpp → proto.cpp): repeat while new ones turn up
      const extra = unitsDefining(o.graph, missing, byRel).filter((u) => !objects.has(u));
      if (extra.length) {
        o.log?.(`link: adding ${extra.join(', ')}`);
        units = [...units, ...extra];
        if (await compileAll(extra)) continue;
        break;
      }
    }
    const notFound = [...(r.stderr + r.stdout).matchAll(/cannot find -l(\S+?)[:\s]/g)].map((m) => m[1]);
    for (const l of notFound) notInstalled.add(l);
    if (notFound.length && guessed.some((f) => notFound.includes(f.slice(2)))) {
      // a guessed library that is not installed: drop it, report it below
      guessed = guessed.filter((f) => !notFound.includes(f.slice(2)));
      continue;
    }
    const external = missing.filter((sym) => !unitsDefining(o.graph, [sym], byRel).length);
    const fresh = guessLibraries(external).filter((g) => !guesses.some((x) => x.label === g.label));
    const more = libraryFlags(fresh, [...baseFlags, ...guessed]);
    if (more.length && attempt < 7) {
      guesses.push(...fresh);
      const dirs = libraryDirFlags(more.filter((f) => f.startsWith('-l')).map((f) => f.slice(2)), [...baseFlags, ...guessed]);
      guessed.push(...dirs, ...more);
      o.log?.(`link: ${missing.length} undefined symbols look like ${fresh.map((g) => g.label).join(', ')} — retrying with ${[...dirs, ...more].join(' ')}`);
      continue;
    }
    diagnostics.push(...linkerDiagnostics(o.graph, missing, r.stderr));
    const libDiag = libraryDiagnostic(main, external, [...notInstalled], [...baseFlags, ...guessed]);
    if (libDiag) {
      diagnostics.push(libDiag);
      notes.push(libDiag.message);
    }
    break;
  }
  return { fns: inst.fns, diagnostics: dedupe(diagnostics), notes, log };
}

/** Translation units needed by `main`: its own file plus every unit defining something it (transitively) uses. */
export function selectUnits(g: CodeGraph, main: Entity, files: { rel: string }[]): string[] {
  const tus = new Set(files.map((f) => f.rel).filter((r) => roleOf(r) === 'source'));
  const defFile = new Map<string, string>();
  const methodsOf = new Map<string, string[]>();
  const otherMains = new Set<string>();
  for (const e of g.entities) {
    if (e.def && tus.has(e.def.file)) defFile.set(e.id, e.def.file);
    if (e.parent && e.kind === 'function' && e.def) (methodsOf.get(e.parent) ?? methodsOf.set(e.parent, []).get(e.parent)!).push(e.def.file);
    if (e.kind === 'function' && /^(main|wmain)$/.test(e.name) && e.def && e.id !== main.id) otherMains.add(e.def.file);
  }
  const fileOf = (id: string) => g.entities.find((e) => e.id === id)?.def?.file;
  const deps = new Map<string, Set<string>>();
  const add = (a: string | undefined, b: string | undefined) => {
    if (!a || !b || a === b || !tus.has(b)) return;
    (deps.get(a) ?? deps.set(a, new Set()).get(a)!).add(b);
  };
  const fromFile = new Map<string, string | undefined>();
  for (const r of g.relations) {
    if (r.conf === 'guess' || (r.kind !== 'call' && r.kind !== 'spawn' && r.kind !== 'instantiate' && r.kind !== 'inherit')) continue;
    let a = fromFile.get(r.from);
    if (a === undefined && !fromFile.has(r.from)) fromFile.set(r.from, (a = fileOf(r.from)));
    add(a, defFile.get(r.to));
    // using a class needs the units that implement its methods
    if (r.kind === 'instantiate' || r.kind === 'inherit') for (const f of methodsOf.get(r.to) ?? []) add(a, f);
  }
  const start = main.def!.file;
  const seen = new Set<string>([start]);
  const stack = [start];
  while (stack.length) {
    const f = stack.pop()!;
    for (const d of deps.get(f) ?? []) {
      if (seen.has(d) || otherMains.has(d)) continue;
      seen.add(d);
      stack.push(d);
    }
  }
  return [...seen].filter((f) => tus.has(f));
}

/** "ns::C::f[abi:cxx11](int) const" → "ns::C::f" (what the static graph calls it). */
function symbolName(s: string): string {
  return s
    .replace(/^(non-virtual thunk to|typeinfo for|vtable for|VTT for|construction vtable for)\s+/, '')
    .replace(/\[abi:[^\]]*\]/g, '')
    .replace(/\(.*/s, '')
    .trim();
}

function unitsDefining(g: CodeGraph, symbols: string[], byRel: Map<string, unknown>): string[] {
  const out = new Set<string>();
  for (const s of symbols) {
    const q = symbolName(s);
    for (const e of g.entities) if (e.def && (e.qname === q || e.name === q) && byRel.has(e.def.file) && roleOf(e.def.file) === 'source') out.add(e.def.file);
  }
  return [...out];
}

/** A failed link with library symbols, reported on main(): which libraries, and what to add. */
function libraryDiagnostic(main: Entity, external: string[], notFound: string[], flags: string[]): Diagnostic | undefined {
  if (!external.length && !notFound.length) return undefined;
  const loc = main.def ?? main.decl;
  if (!loc) return undefined;
  const guesses = guessLibraries(external);
  const parts: string[] = [];
  if (external.length) {
    const what = guesses.length
      ? guesses.map((g) => `${g.label} (${g.symbols.slice(0, 2).join(', ')}${g.count > 2 ? ', …' : ''})`).join('; ')
      : external.slice(0, 3).join(', ') + (external.length > 3 ? ', …' : '');
    parts.push(`link failed: ${external.length} undefined symbol${external.length === 1 ? '' : 's'} from ${what}`);
  }
  if (notFound.length) parts.push(`the linker cannot find ${notFound.map((l) => '-l' + l).join(' ')} (not installed, or its directory needs -L in codeGraph.run.linkFlags)`);
  const want = libraryFlags(guesses, flags).filter((f) => !notFound.includes(f.slice(2)));
  if (want.length) parts.push(`add ${want.join(' ')} to codeGraph.run.linkFlags`);
  return { file: loc.file, line: loc.line, severity: 'error', source: 'linker', message: parts.join(' — '), target: main.id };
}

/** First lines of a long compiler/linker message, with a count of the rest. */
function clip(text: string, lines = 30): string {
  const all = text.trimEnd().split('\n');
  return all.length <= lines ? all.join('\n') : [...all.slice(0, lines), `… ${all.length - lines} more lines`].join('\n');
}

function linkerDiagnostics(g: CodeGraph, symbols: string[], stderr: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const s of symbols) {
    const q = symbolName(s);
    const e = g.entities.find((x) => x.kind === 'function' && (x.qname === q || (x.name === q && !x.qname.includes('::'))));
    const loc = e?.decl ?? e?.def;
    if (loc) out.push({ file: loc.file, line: loc.line, severity: 'error', source: 'linker', message: `undefined reference to '${s}'`, target: e!.id });
  }
  if (!out.length) {
    const first = stderr.split('\n').find((l) => /error|undefined/i.test(l));
    if (first) out.push({ file: '', line: 1, severity: 'error', source: 'linker', message: first.trim().slice(0, 300) });
  }
  return out.filter((d) => d.file);
}

/** Reuse a compile_commands.json entry for the instrumented copy: same flags, our source, our object. */
function fromCompileCommand(entry: CompileCommand, src: string, obj: string, root: string, copyRoot?: string): string[] {
  const out: string[] = [];
  const a = entry.args;
  const inRoot = (d: string) => {
    const rel = path.relative(root, d);
    return !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : undefined;
  };
  const pushInclude = (flag: string, dir: string) => {
    const abs = path.resolve(entry.directory, dir);
    const rel = copyRoot ? inRoot(abs) : undefined;
    if (rel !== undefined) out.push(flag + path.join(copyRoot!, rel));
    out.push(flag + abs);
  };
  for (let i = 1; i < a.length; i++) {
    const x = a[i];
    if (x === '-o' || x === '-MF' || x === '-MT' || x === '-MQ') {
      i++;
      continue;
    }
    if (x === '-c' || /^-M{1,2}D?$/.test(x) || x === '-MP' || (/^-o[./\w]/.test(x) && !/^-o(bjc|penmp)/.test(x))) continue;
    if (path.resolve(entry.directory, x) === entry.file) continue;
    if (x === '-I' || x === '-iquote') {
      pushInclude(x === '-I' ? '-I' : '-iquote', a[++i] ?? '');
      continue;
    }
    if (x.startsWith('-I') && x.length > 2) {
      pushInclude('-I', x.slice(2));
      continue;
    }
    out.push(x);
  }
  out.push('-c', src, '-o', obj, '-iquote', path.dirname(entry.file));
  return out;
}

function dedupe(d: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return d.filter((x) => {
    const k = `${x.file}:${x.line}:${x.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * How a stop reaches a traced program. `signal`: SIGTERM, which the runtimes take as a stop, ending the trace as the
 * program ends. `file`: the runtimes end the run the same way when a file appears (CODE_GRAPH_STOP_FILE); on Windows,
 * where a process cannot be sent a signal and a kill ends it before its runtime writes the trace's end.
 */
export type StopWay = 'signal' | 'file';

export function stopWay(platform: NodeJS.Platform = process.platform): StopWay {
  return platform === 'win32' ? 'file' : 'signal';
}

/**
 * Runs a program to its end, the time limit (0 = none) or a stop (`signal` cancels, `finish` ends it as asked): the
 * stop asked (SIGTERM, or `stopFile` created, see `StopWay`), then a kill 2.5 s later. No stdin, output captured (its
 * tail). The time limit counts the time the program runs: not while `paused` says it is stopped (a hook).
 */
export function runProgram(
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; finish?: AbortSignal; paused?: () => boolean; stopFile?: string },
): Promise<{ code: number | null; signal: string | null; timedOut: boolean; stopped?: boolean; output: string; error?: string }> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let stopped = false;
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: null, signal: null, timedOut, output, error: String(e) });
      return;
    }
    const take = (d: Buffer) => {
      output += d.toString();
      if (output.length > OUTPUT_MAX * 2) output = output.slice(-OUTPUT_MAX);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    let killer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (killer) return;
      let asked = false;
      if (o.stopFile) {
        try {
          fs.writeFileSync(o.stopFile, '');
          asked = true;
        } catch {
          asked = false;
        }
      }
      if (!asked) child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), 2500);
    };
    const timer = o.timeoutMs > 0 ? runningTimer(o.timeoutMs, o.paused, () => {
      timedOut = true;
      stop();
    }) : undefined;
    // Stop (`finish`) and a cancel (`signal`) both end it on the user's word: a stop, not a failure (core/runtime/ending.ts)
    const finish = () => {
      stopped = true;
      stop();
    };
    o.signal?.addEventListener('abort', finish);
    o.finish?.addEventListener('abort', finish);
    if (o.finish?.aborted) finish();
    if (o.signal?.aborted) finish();
    child.on('error', (e) => {
      timer?.clear();
      resolve({ code: null, signal: null, timedOut, output, error: String(e) });
    });
    child.on('close', (code, sig) => {
      timer?.clear();
      if (killer) clearTimeout(killer);
      o.signal?.removeEventListener('abort', finish);
      o.finish?.removeEventListener('abort', finish);
      resolve({ code, signal: sig, timedOut, stopped, output: output.length > OUTPUT_MAX ? '…' + output.slice(-OUTPUT_MAX) : output });
    });
  });
}
