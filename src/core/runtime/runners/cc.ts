/**
 * C and C++: a program built with its sources instrumented (`-include cg_trace.h`) and linked with the runtime, by the
 * build CodeGraph reads (make, CMake: exact sources, flags and libraries), by the project's own command in a traced
 * copy with the compilers wrapped (run.build), or from the units the static graph follows from `main`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ofFamily, roleOf, type LangOf } from '../../../shared/langs';
import { push } from '../../../shared/table';
import { entitiesOf, relationsFrom } from '../../analysis/lookup';
import type { CodeGraph, Diagnostic, Entity, Relation } from '../../analysis/model';
import { run } from '../../exec';
import { namedByTools, relativeTo } from '../../paths';
import { runOften } from '../../shells';
import { guessLibraries, libraryDirFlags, libraryDirs, libraryFlags, type BuildTarget, type LibraryGuess } from '../../verify/buildinfo';
import { parseCompilerOutput, parseLinkerErrors, placeElsewhere } from '../../verify/compiler';
import type { FunctionTable } from '../functiontable';
import { tracedCopy } from '../mirror';
import type { RunInput } from '../runner';
import { tracerObjects } from '../runtimeparts';
import { dynamicList, ownStandIns, writeCodegraphDir } from '../shims';
import { TracedSources } from '../tracedsources';
import type { Launcher } from './launcher';
import { Units, type Unit } from './units';

const MAIN = /^(main|wmain)$/;

export const ccLauncher: Launcher = {
  entries(g) {
    const mains = ofFamily(g.entities, 'cc').filter((e) => e.kind === 'function' && MAIN.test(e.name) && e.def && !e.parent);
    return mains.map((e) => ({ family: 'cc', file: e.def!.file, entity: e.id, label: `${e.def!.file} · main()` }));
  },

  async prepare(o, { traceFile, env, note }) {
    o.onStage?.('build', 'instrumenting');
    const b = o.customBuild ? await buildCustom(o, o.customBuild) : await buildNative(o);
    b.notes.forEach(note);
    if (!b.exe) return { problems: dedupe(b.diagnostics), output: b.log };
    const added: NodeJS.ProcessEnv = { CODE_GRAPH_TRACE: traceFile, CODE_GRAPH_MAX_EVENTS: String(o.maxEvents), CODE_GRAPH_VALUES: o.values ? '1' : '0' };
    if (b.libDirs?.length && process.platform !== 'win32') {
      // `-Wl,-rpath` is a RUNPATH on most distributions: it finds libboost_json, but not the
      // libboost_container that libboost_json loads in turn — the library path covers both
      const name = process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH';
      added[name] = [...b.libDirs, ...(env[name] ? [env[name]] : [])].join(':');
      o.log?.(`run: ${name} += ${b.libDirs.join(':')}   (the link's library folders)`);
    }
    return { cmd: b.exe, args: o.args, env: added, title: `${o.entry.file} ▸ ./${path.basename(b.exe)}`, functions: b.functions, dir: o.target?.dir, copy: b.copy };
  },
};

/** What a program with a unit of the language is linked with. */
interface Linked {
  /** By the C++ compiler, with the part of the runtime written in C++. */
  cxx: boolean;
  libs: readonly string[];
}

const LINKED: Readonly<Record<LangOf<'cc'>, Linked>> = {
  c: { cxx: false, libs: ['-lm'] },
  cpp: { cxx: true, libs: [] },
};

interface NativeBuild {
  /** The program, unless it could not be built. */
  exe?: string;
  functions?: FunctionTable;
  diagnostics: Diagnostic[];
  notes: string[];
  log: string;
  /** The traced copy of the workspace it was built in, and runs in (custom builds). */
  copy?: string;
  /** Library folders of the link: on the library path when it runs, so their libraries find theirs. */
  libDirs?: string[];
}

/** `.codegraph.json` run.build: the project's own build command, in a traced copy, compilers wrapped. */
async function buildCustom(o: RunInput, b: { command: string; program: string }): Promise<NativeBuild> {
  const notes: string[] = [];
  if (process.platform === 'win32') return { diagnostics: [], notes: ['run.build needs a POSIX shell (Linux, macOS)'], log: '' };
  const { folder: mirror, functions, probes } = await tracedCopy(o);
  o.log?.(`build: probes in ${probes}`);
  const cg = path.join(o.workDir, 'codegraph');
  writeCodegraphDir(cg, o.runtimeDir, ['local'], cg, ownStandIns(o.graph));
  o.log?.(`build: ${b.command}   (in a traced copy of the workspace, compilers wrapped)`);
  o.onStage?.('build', b.command);
  const env: NodeJS.ProcessEnv = { ...process.env, CODE_GRAPH_SHIM_HOME: path.join(cg, 'shims'), CODE_GRAPH_SERVICE: 'local' };
  delete env.CODE_GRAPH_TRACE; // tools the build runs are not the program
  const r = await run(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', b.command], { cwd: mirror, timeoutMs: 900_000, signal: o.signal, env });
  const out = (r.stdout + '\n' + r.stderr).trim();
  let log = `$ ${b.command}\n${clip(out, 80)}\n`;
  if (r.code !== 0) {
    const { diags, elsewhere } = parseCompilerOutput(out, mirror, mirror, 'compiler', namedByTools(o.files.map(({ rel }) => ({ abs: path.join(mirror, rel), rel })), relativeTo(mirror)));
    notes.push(`the build command failed (exit ${r.code ?? r.error})`);
    return { diagnostics: [...diags, ...placeElsewhere(elsewhere, { exact: true })], notes, log };
  }
  if (!fs.existsSync(path.join(cg, 'trace', 'local', '.compiled'))) notes.push('the build compiled nothing through CodeGraph (already built, or compilers called by full path?): the program may not be traced');
  const exe = path.join(mirror, ...b.program.split('/').filter(Boolean));
  if (!fs.existsSync(exe)) {
    notes.push(`run.program ${b.program} is not there after the build`);
    log += `(no ${b.program})\n`;
    return { diagnostics: [], notes, log };
  }
  const ioNote = ioCaptureNote(process.platform, false, o.io);
  if (ioNote) notes.push(ioNote);
  return { exe, functions, diagnostics: [], notes, log, copy: mirror };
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
  const main = o.graph.entities.find((e) => e.id === o.entry.entity);
  if (!main) return { diagnostics: [], notes: ['entry point not found — re-analyze the workspace'], log: '' };
  const sources = await TracedSources.open(o);
  try {
    const units = new Units(o, sources);
    // the build system says which sources make the program; otherwise follow the static graph from main
    units.add(o.target ? unitsOf(o, o.target) : selectUnits(o.graph, main, ofFamily(o.files, 'cc')));
    const { diagnostics, notes, log, ...built } = await link(o, main, units);
    o.log?.(`build: ${units.summary()}`);
    return {
      ...built,
      functions: built.exe === undefined ? undefined : sources.functions(),
      diagnostics: [...units.diagnostics, ...diagnostics],
      notes: [...units.notes, ...notes],
      log: units.log + log,
    };
  } finally {
    await sources.close();
  }
}

/** The sources of a program that the project's build makes, in the order it links them. */
function unitsOf(o: RunInput, target: BuildTarget): Unit[] {
  const known = new Set(ofFamily(o.files, 'cc').map((f) => f.rel));
  const relOf = relativeTo(o.root);
  o.log?.(`build: ${target.from} program ${target.name} in ${relOf(target.dir) || '.'} · ${target.units.length} sources${target.linkFlags.length ? ` · ${target.linkFlags.join(' ')}` : ''}`);
  return target.units.map((u) => {
    const rel = relOf(path.resolve(u.directory, u.file));
    return rel && known.has(rel) ? rel : u; // generated or out-of-tree sources: built as they are
  });
}

/** Windows takes no longer command line than 32,767 characters. */
const LONGEST_COMMAND = 30_000;

/**
 * Compiles the units and links them. When symbols are missing, again with the units of the workspace that define them,
 * where no build system says which there are, or with the libraries that usually do (OpenSSL, Boost.JSON, libm, …).
 */
async function link(o: RunInput, main: Entity, units: Units): Promise<Omit<NativeBuild, 'functions' | 'copy'>> {
  const { target, toolchain: tc } = o;
  const notes: string[] = [];
  const diagnostics: Diagnostic[] = [];
  let log = '';
  const stopped = (...why: string[]) => ({ diagnostics, notes: [...notes, ...why], log });

  /** What the program is linked with, by the languages of its units. */
  const linked = () => units.langs().map((l) => LINKED[l]);
  const userLinkFlags = [...(target?.linkFlags ?? []), ...o.linkFlags];
  const isStatic = userLinkFlags.some((f) => f === '-static' || f === '-static-pie');
  const tracers = new Map<boolean, ReturnType<typeof tracerObjects>>();
  const tracerFor = (cxx: boolean) => {
    let tracer = tracers.get(cxx);
    if (!tracer) tracers.set(cxx, (tracer = tracerObjects(o, { cxx, isStatic, staticCxx: userLinkFlags.includes('-static-libstdc++') })));
    return tracer;
  };
  // the runtime beside them: where it has to be built, that takes longer than most of them
  const [compiled] = await Promise.all([units.compile(), tracerFor(linked().some((l) => l.cxx))]);
  if (!compiled) return stopped();

  const stem = (target?.name ?? path.basename(o.entry.file).replace(/\.[^.]+$/, '')).replace(/[^\w.-]/g, '_') || 'program';
  const exe = path.join(o.workDir, process.platform === 'win32' ? `${stem}.exe` : stem);
  // -ldl: dlsym for the runtime's pthread_create (part of libc since glibc 2.34, libdl before); the dynamic list
  // exports the runtime's socket and file functions, so the libraries the program loads call them too
  const rtFlags = process.platform === 'win32' ? [] : ['-pthread'];
  if (process.platform === 'linux' && !isStatic) {
    const list = path.join(o.workDir, 'cgt.dynlist');
    fs.writeFileSync(list, dynamicList(ownStandIns(o.graph)));
    rtFlags.push('-ldl', `-Wl,--dynamic-list=${list}`);
  }
  const ioNote = ioCaptureNote(process.platform, isStatic, o.io);
  if (ioNote) notes.push(ioNote);
  const baseFlags = [...rtFlags, ...userLinkFlags];
  let guessed: string[] = [];
  const guesses: LibraryGuess[] = [];
  const notInstalled = new Set<string>();
  for (let attempt = 0; attempt < 8; attempt++) {
    const cxx = linked().some((l) => l.cxx);
    const tracer = await tracerFor(cxx);
    if ('problem' in tracer) {
      log += tracer.log;
      return stopped(tracer.problem);
    }
    const linker = target?.linker ?? (cxx ? tc.cxx : tc.cc);
    if (!linker) return stopped('no linker');
    const objects = units.objects();
    const rest = [...tracer.objects, '-o', exe, ...baseFlags, ...guessed, ...linked().flatMap((l) => l.libs)];
    const inFile = [linker, ...objects, ...rest].join(' ').length > LONGEST_COMMAND;
    const r = await runOften(linker, [...(inFile ? [`@${listOf(objects, o.workDir)}`] : objects), ...rest], { cwd: o.workDir, timeoutMs: 180_000, signal: o.signal });
    if (r.code === 0) {
      if (guessed.length) {
        const msg = `linked with ${guessed.join(' ')} (${guesses.map((g) => g.label).join(', ')}, guessed from the undefined symbols) — add them to codeGraph.run.linkFlags to skip the guess`;
        notes.push(msg);
        o.log?.('link: ' + msg);
      }
      return { exe, diagnostics, notes, log, libDirs: libraryDirs([...baseFlags, ...guessed], path.dirname(target?.output ?? exe)) };
    }
    log += `$ ${path.basename(linker)} ${[...objects.map((f) => path.basename(f)), ...rest].map((a) => (a.startsWith(o.workDir) ? path.relative(o.workDir, a) : a)).join(' ')}\n${clip(r.stderr)}\n`;
    const missing = parseLinkerErrors(r.stderr + r.stdout);
    if (!target) {
      // each unit added can need more (link.cpp → proto.cpp): repeat while new ones turn up
      const extra = unitsDefining(o, missing).filter((u) => !units.has(u));
      if (extra.length) {
        o.log?.(`link: adding ${extra.join(', ')}`);
        units.add(extra);
        if (await units.compile()) continue;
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
    const external = missing.filter((sym) => !unitsDefining(o, [sym]).length);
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
  return stopped();
}

/** A file with these words, for compilers to read in the place of `@<file>`. */
function listOf(files: readonly string[], folder: string): string {
  const list = path.join(folder, 'objects.txt');
  // (their names have nothing that would have to be told in an encoding, unlike the folders above them)
  fs.writeFileSync(list, files.map((f) => `"${path.relative(folder, f).replace(/[\\"]/g, '\\$&')}"`).join('\n'));
  return list;
}

/** What brings what it names into the program. */
const NEEDS: Readonly<Partial<Record<Relation['kind'], true>>> = { call: true, spawn: true, instantiate: true, inherit: true };
/** The class it names is made: with everything that belongs to each of its objects. */
const MAKES: Readonly<Partial<Record<Relation['kind'], true>>> = { instantiate: true, inherit: true };

/** The units of `main`'s program: its own, and each with something that these use, themselves or by what they include. */
export function selectUnits(g: CodeGraph, main: Entity, files: { rel: string }[]): string[] {
  const units = new Set(files.flatMap((f) => (roleOf(f.rel) === 'source' ? f.rel : [])));
  const entities = entitiesOf(g);
  const relations = relationsFrom(g);
  const written = new Map<string, Entity[]>();
  const methods = new Map<string, Entity[]>();
  const otherMains = new Set<string>();
  for (const e of g.entities) {
    if (!e.def) continue;
    push(written, e.def.file, e);
    if (e.kind !== 'function') continue;
    if (e.parent) push(methods, e.parent, e);
    if (MAIN.test(e.name) && e.id !== main.id) otherMains.add(e.def.file);
  }

  const start = main.def!.file;
  const needed = new Set([start]);
  const stack = [...(written.get(start) ?? [])];
  /** What headers define that is needed: compiled with the units that use it. */
  const inHeaders = new Set<Entity>();
  const need = (e: Entity | undefined) => {
    const file = e?.def?.file;
    if (!file) return;
    if (!units.has(file)) {
      if (!inHeaders.has(e)) stack.push(e);
      inHeaders.add(e);
    } else if (!needed.has(file) && !otherMains.has(file)) {
      needed.add(file);
      stack.push(...written.get(file)!);
    }
  };
  for (let e = stack.pop(); e; e = stack.pop()) {
    for (const r of relations(e.id)) {
      if (r.conf === 'guess' || !NEEDS[r.kind]) continue;
      need(entities.get(r.to));
      // (of what a header defines, compilers leave out the methods that nothing calls)
      if (MAKES[r.kind]) for (const m of methods.get(r.to) ?? []) if (units.has(m.def!.file) || isWithEach(m)) need(m);
    }
  }
  return [...needed];
}

/** A method that is there with each object, called or not. */
const isWithEach = (m: Entity): boolean => m.sub === 'ctor' || m.sub === 'dtor' || !!m.flags?.includes('virtual');

/** "ns::C::f[abi:cxx11](int) const" → "ns::C::f" (what the static graph calls it). */
function symbolName(s: string): string {
  return s
    .replace(/^(non-virtual thunk to|typeinfo for|vtable for|VTT for|construction vtable for)\s+/, '')
    .replace(/\[abi:[^\]]*\]/g, '')
    .replace(/\(.*/s, '')
    .trim();
}

function unitsDefining({ graph, files }: RunInput, symbols: string[]): string[] {
  const sources = new Set(ofFamily(files, 'cc').flatMap((f) => (roleOf(f.rel) === 'source' ? f.rel : [])));
  const out = new Set<string>();
  for (const s of symbols) {
    const q = symbolName(s);
    for (const e of graph.entities) if (e.def && (e.qname === q || e.name === q) && sources.has(e.def.file)) out.add(e.def.file);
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

function dedupe(d: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return d.filter((x) => {
    const k = `${x.file}:${x.line}:${x.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
