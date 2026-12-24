/**
 * The tracer must not change how the user's program builds or behaves (CONTRIBUTING "Layout").
 *
 * C and C++: Run & Trace builds the program with the user's own compiler and flags, and adds the tracer: every source
 * gets `-include cg_trace.h` and a probe in each function (src/core/runtime/instrument.ts). A program that builds
 * without warnings must still build without them, also with the strictest warnings and -Werror. test/hygiene/user.c
 * and user.cpp use every kind of argument and return value the probes summarise. Each is compiled as written and as
 * Run & Trace compiles it, in every C and C++ standard, by every compiler family found here that Run & Trace builds
 * with (GCC and Clang; MinGW is GCC, Apple's compiler is Clang), and the traced build must not add a single warning.
 * The runtime's own sources (runtime/c) build without a warning under strict warnings and -Werror, in every build
 * Run & Trace makes of them.
 *
 * Python: the program runs under the tracer (runtime/python/cg_tracer.py). test/hygiene/user.py runs clean under
 * `-W error -X dev` (every warning an error, the checks of development mode on); traced the same way, by every Python
 * version found here, it must print the same, warn of nothing and have every one of its functions recorded.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { AnalysisSession, sourceFiles, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { instrumentSources } from '../src/core/runtime/instrument';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import { COMPILED_AS } from '../src/core/verify/compiler';
import { LANGS, langsOf, type LangOf } from '../src/shared/langs';
import { sourceName, tc } from './toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const SAMPLES = path.join(ROOT, 'test', 'hygiene');
const HEADER = path.join(ROOT, 'runtime', 'c', 'cg_trace.h');

type Lang = LangOf<'cc'>;
type Compilers = 'gcc' | 'clang';

/** How a language is built here. */
interface Builds {
  /** The drivers of GCC, of Clang, and the machine's own by its plain name. */
  drivers: readonly [gcc: string, clang: string, plain: string];
  /** Every standard, oldest first; a newest one the compiler does not know yet goes by its earlier name. */
  standards: readonly (readonly string[])[];
  /** What strict builds turn on in it: GCC's warnings by name, Clang's all at once. */
  strict: Readonly<Record<Compilers, readonly string[]>>;
  /** The strict warnings the runtime's own sources in it are built with: C99 for the C part, C++11 for the C++ part. */
  gate: readonly string[];
  /** What one compiler's gate leaves out. */
  gateOff?: Readonly<Partial<Record<Compilers, readonly string[]>>>;
}

const GCC = [
  '-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wcast-qual', '-Wcast-align=strict', '-Wconversion', '-Wsign-conversion', '-Wdouble-promotion',
  '-Wformat=2', '-Wundef', '-Wnull-dereference', '-Wredundant-decls', '-Wmissing-declarations', '-Wduplicated-cond', '-Wlogical-op',
];
/** Every warning but the ones about other standards than the one compiled and about layout: not defects. */
const CLANG = ['-Weverything', '-Wno-padded', '-Wno-unsafe-buffer-usage', '-Wno-poison-system-directories'];

const BUILDS: Readonly<Record<Lang, Builds>> = {
  c: {
    drivers: ['gcc', 'clang', 'cc'],
    standards: [['c89'], ['c99'], ['c11'], ['c17'], ['c23', 'c2x']],
    strict: {
      gcc: [...GCC, '-Wmissing-prototypes', '-Wstrict-prototypes', '-Wold-style-definition', '-Wbad-function-cast', '-Wnested-externs', '-Wdeclaration-after-statement', '-Wjump-misses-init'],
      clang: [...CLANG, '-Wno-pre-c23-compat'],
    },
    gate: ['-std=c99', '-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wcast-qual', '-Wstrict-prototypes', '-Wmissing-prototypes', '-Wformat=2'],
    // glibc 2.43 and later define strchr and its kind as C23 macros built on `_Generic`, also in the runtime's C99
    // build (its _GNU_SOURCE asks for every feature), and Clang reports that C11 keyword where the macro is used, in
    // the runtime's own lines. GCC builds the same C99 and still reports any C11 the runtime's code would use.
    gateOff: { clang: ['-Wno-c11-extensions'] },
  },
  cpp: {
    drivers: ['g++', 'clang++', 'c++'],
    standards: [['c++98'], ['c++11'], ['c++17'], ['c++20'], ['c++23', 'c++2b']],
    strict: {
      gcc: [...GCC, '-Wold-style-cast', '-Wuseless-cast', '-Wzero-as-null-pointer-constant', '-Wnon-virtual-dtor', '-Woverloaded-virtual', '-Wextra-semi', '-Wsign-promo', '-Wctor-dtor-privacy', '-Wstrict-null-sentinel'],
      clang: [...CLANG, '-Wno-c++98-compat', '-Wno-c++98-compat-pedantic'],
    },
    gate: ['-std=c++11', '-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wcast-qual', '-Wmissing-declarations', '-Wformat=2'],
  },
};

interface Compiler {
  family: Compilers;
  /** Command per language. */
  cmd: ReadonlyMap<Lang, string>;
  /** Why Run & Trace does not build with it here (left out, listed as skipped). */
  not?: string;
}

const versionOf = (cmd: string): string | undefined => {
  const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : undefined;
};

/**
 * One compiler of each family: the GCC and Clang drivers found, `cc`/`c++` when that is the only one. On Windows Run &
 * Trace builds with MinGW-w64 (docs/GUIDE.md "Platforms"): a compiler that targets MSVC, as LLVM's own Clang does
 * there, has neither pthreads nor a C++ library for the runtime, so it is listed and left out.
 */
function compilers(): Compiler[] {
  const out: Compiler[] = [];
  for (const i of [0, 1, 2] as const) {
    const cmd = new Map(langsOf('cc').map((lang) => [lang, BUILDS[lang].drivers[i]]));
    const versions = [...cmd.values()].map(versionOf);
    if (versions.some((v) => !v)) continue;
    const family = /clang/i.test(versions[0]!) ? 'clang' : 'gcc';
    if (out.some((x) => x.family === family)) continue;
    const [first] = cmd.values();
    const target = spawnSync(first, ['-dumpmachine'], { encoding: 'utf8' }).stdout?.trim() ?? '';
    out.push({ family, cmd, not: target.endsWith('-msvc') ? `${first} targets ${target} (MSVC), which Run & Trace does not build with` : undefined });
  }
  return out;
}

interface Built {
  status: number | null;
  stderr: string;
}

function compile(cmd: string, args: string[], input?: string): Promise<Built> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d: string) => (stderr += d));
    p.on('error', (e) => resolve({ status: null, stderr: String(e) }));
    p.on('close', (status) => resolve({ status, stderr }));
    // a compiler that refuses its options ends without reading the source (EPIPE)
    p.stdin.on('error', () => undefined);
    p.stdin.end(input ?? '');
  });
}

/** The flags of `wanted` this compiler knows (an older GCC lacks some), and the standards it builds. */
async function supported(cmd: string, lang: Lang, wanted: readonly string[]): Promise<{ flags: string[]; stds: string[] }> {
  const { x } = COMPILED_AS[lang];
  const probe = await compile(cmd, ['-fsyntax-only', '-x', x, ...wanted, '-'], 'int cgt_probe_;\n');
  const unknown = new Set([...probe.stderr.matchAll(/(?:unrecognized|unknown)[^'‘"]*['‘"](-W[^'’"]+)['’"]/g)].map((m) => m[1]));
  const stds: string[] = [];
  for (const names of BUILDS[lang].standards) {
    for (const std of names) {
      if ((await compile(cmd, ['-fsyntax-only', '-x', x, `-std=${std}`, '-'], 'int cgt_probe_;\n')).status === 0) {
        stds.push(std);
        break;
      }
    }
  }
  return { flags: wanted.filter((f) => !unknown.has(f)), stds };
}

/** Warnings as `file:line: message`: columns move where probes are inserted, lines stay. */
function warnings(stderr: string): string[] {
  const out: string[] = [];
  for (const m of stderr.matchAll(/^(.+?):(\d+):\d+: warning: (.+)$/gm)) out.push(`${path.basename(m[1])}:${m[2]}: ${m[3]}`);
  return [...new Set(out)];
}

/** The samples as Run & Trace builds them: instrumented copies in a folder of their own (made once). */
let traced: Promise<string> | undefined;
const instrumented = () => (traced ??= instrument());

/** The samples analysed as Run & Trace analyses a workspace (made once). */
let analysed: Promise<{ graph: CodeGraph; files: ReturnType<typeof walk>['files'] }> | undefined;
const analysis = () =>
  (analysed ??= (async () => {
    const session = new AnalysisSession(SAMPLES, new ParsePool(WASM, undefined, 0));
    const { files } = walk(SAMPLES);
    return { graph: await session.analyze(files), files };
  })());

async function instrument(): Promise<string> {
  const { graph, files } = await analysis();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hygiene-'));
  const r = await instrumentSources({
    files: sourceFiles(files, graph),
    outDir: out,
    graph,
    parsers: await loadParsers(WASM),
  });
  assert.ok(r.instrumented >= 2 && r.fns.length > 20, `probes in both samples (${r.fns.length} functions)`);
  return out;
}

const found = compilers();

describe('Run & Trace keeps a strict build clean (every C and C++ standard)', { skip: !found.length && 'no C/C++ compiler' }, () => {
  after(async () => {
    if (traced) fs.rmSync(await traced, { recursive: true, force: true });
  });
  for (const c of found) {
    for (const [lang, cmd] of c.cmd) {
      it(`${c.family}, ${LANGS[lang].name}: the tracer adds no warning`, { skip: c.not }, async () => {
        const dir = await instrumented();
        const file = sourceName('user', lang);
        const { flags, stds } = await supported(cmd, lang, BUILDS[lang].strict[c.family]);
        assert.ok(stds.length >= 3, `${cmd} builds ${stds.join(', ')}`);
        const obj = path.join(dir, `${c.family}-${lang}.o`);
        // every build ends before the first check fails: none is left writing into the folder `after` removes
        const builds = await Promise.all(
          stds.map(async (std, i) => {
            // the newest standard is built optimised too: some warnings need the optimiser's view of the code
            const mode = i === stds.length - 1 ? ['-O2', '-c', '-o', `${obj}.${i}`] : ['-fsyntax-only'];
            const args = [`-std=${std}`, ...flags, ...mode];
            const [plain, withTracer] = await Promise.all([
              compile(cmd, [...args, path.join(SAMPLES, file)]),
              compile(cmd, [...args, '-include', HEADER, path.join(dir, file)]),
            ]);
            return { std, plain, withTracer };
          }),
        );
        const added: string[] = [];
        for (const { std, plain, withTracer } of builds) {
          assert.equal(plain.status, 0, `${file} as written, -std=${std}:\n${plain.stderr}`);
          assert.equal(withTracer.status, 0, `${file} traced, -std=${std}:\n${withTracer.stderr}`);
          const before = new Set(warnings(plain.stderr));
          const more = warnings(withTracer.stderr).filter((w) => !before.has(w));
          if (more.length) added.push(`-std=${std}:\n  ${more.join('\n  ')}`);
        }
        assert.deepEqual(added, [], `warnings only the traced build has (with -Werror, its build fails): ${cmd} ${flags.join(' ')}`);
      });
    }
  }
});

/** Every build Run & Trace makes of the runtime (src/core/runtime/runner.ts), with the options that build adds. */
const RUNTIME_BUILDS: { name: string; lang: Lang; file: string; flags: string[]; only?: NodeJS.Platform }[] = [
  { name: 'the C part', lang: 'c', file: 'cg_trace.c', flags: [] },
  { name: 'the C part, for a C++ program', lang: 'c', file: 'cg_trace.c', flags: ['-DCGT_LANG_CPP'] },
  { name: 'the C part, for a static program', lang: 'c', file: 'cg_trace.c', flags: ['-DCGT_NO_INTERPOSE'] },
  { name: 'the C++ part', lang: 'cpp', file: 'cg_trace_cxx.cpp', flags: [] },
  { name: 'the C++ part, for a static program', lang: 'cpp', file: 'cg_trace_cxx.cpp', flags: ['-DCGT_NO_INTERPOSE'] },
  { name: 'libcg_io.so, for Python', lang: 'c', file: 'cg_io.c', flags: ['-DCGT_IO_STANDALONE', '-fPIC'], only: 'linux' },
];

describe('the tracer runtime builds clean under strict warnings, in every build Run & Trace makes', { skip: !found.length && 'no C/C++ compiler' }, () => {
  for (const c of found) {
    it(`${c.family}: no warning with -Werror`, { skip: c.not }, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-runtime-'));
      try {
        const gates = [...c.cmd].map(async ([lang, cmd]) => [lang, [...(await supported(cmd, lang, BUILDS[lang].gate)).flags, ...(BUILDS[lang].gateOff?.[c.family] ?? [])]] as const);
        const flags = new Map(await Promise.all(gates));
        const builds = RUNTIME_BUILDS.filter((b) => !b.only || b.only === process.platform);
        const failed = await Promise.all(
          builds.map(async (b, i) => {
            const src = path.join(ROOT, 'runtime', 'c', b.file);
            const r = await compile(c.cmd.get(b.lang)!, [...flags.get(b.lang)!, '-Werror', '-O2', ...b.flags, '-c', src, '-o', path.join(dir, `${i}.o`)]);
            return r.status === 0 ? [] : [`${b.name} (${b.file} ${b.flags.join(' ')}):\n${r.stderr}`];
          }),
        );
        assert.deepEqual(failed.flat(), [], [...c.cmd].map(([lang, cmd]) => `${cmd} ${flags.get(lang)!.join(' ')}`).join('\n'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

/** One interpreter per Python version found: the one Run & Trace picks, then any other `python3.N` here. */
function pythons(): { cmd: string; version: string }[] {
  const out: { cmd: string; version: string }[] = [];
  for (const cmd of [tc.python, ...Array.from({ length: 8 }, (_, i) => `python3.${8 + i}`)]) {
    if (!cmd) continue;
    const r = spawnSync(cmd, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8' });
    const version = r.status === 0 ? r.stdout.trim() : '';
    if (version && !out.some((p) => p.version === version)) out.push({ cmd, version });
  }
  return out;
}

const interpreters = pythons();
const lines = (text: string) => text.replace(/\r\n/g, '\n');

describe('Run & Trace keeps a Python program clean (-W error -X dev)', { skip: !interpreters.length && 'no Python 3' }, () => {
  for (const py of interpreters) {
    it(`Python ${py.version}: the tracer prints nothing, warns of nothing and records every function`, async () => {
      const sample = path.join(SAMPLES, 'user.py');
      const plain = spawnSync(py.cmd, ['-W', 'error', '-X', 'dev', sample], { cwd: SAMPLES, encoding: 'utf8' });
      assert.equal(plain.status, 0, `user.py as written:\n${plain.stderr}`);
      assert.equal(plain.stderr, '', 'user.py runs clean by itself');
      const { graph, files } = await analysis();
      const entry = findEntries(graph).find((e) => e.file === 'user.py');
      assert.ok(entry, 'user.py is a program');
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hygiene-py-'));
      try {
        const r = await runAndTrace({
          root: SAMPLES,
          graph,
          files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: graph.files.find((x) => x.path === f.rel)!.lang })),
          entry,
          args: [],
          // -W error -X dev, as the interpreter reads them from the environment
          env: { PYTHONWARNINGS: 'error', PYTHONDEVMODE: '1' },
          toolchain: { ...tc, python: py.cmd },
          includePaths: [],
          buildFlags: [],
          linkFlags: [],
          runtimeDir: path.join(ROOT, 'runtime'),
          workDir,
          cacheDir: CACHE,
          parsers: () => loadParsers(WASM),
          timeoutMs: 60_000,
          maxEvents: 200_000,
          values: true,
        });
        assert.ok(r.ok && r.trace, `traced run: ${r.notes.join('; ')}\n${r.output}`);
        assert.equal(r.trace.exit.code, 0, r.output);
        assert.equal(lines(r.output), lines(plain.stdout), 'the traced run prints what the program prints, nothing more');
        // a warning turned error inside the tracer would stop it recording
        const tr = r.trace;
        const ran = new Set(tr.spans.fn.map((f) => tr.fns[f]?.id));
        const missing = graph.entities.filter((e) => e.kind === 'function' && e.def?.file === 'user.py' && !ran.has(e.id)).map((e) => e.qname);
        assert.deepEqual(missing, [], 'functions of user.py that ran but are not in the trace');
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  }
});
