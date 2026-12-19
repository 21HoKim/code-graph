/**
 * Run & Trace builds the user's program with the user's own compiler and flags, and adds the tracer: every source
 * gets `-include cg_trace.h` and a probe in each function (src/core/runtime/instrument.ts). A program that builds
 * without warnings must still build without them, also with the strictest warnings and -Werror, since the tracer
 * must not change how the program builds or behaves (CONTRIBUTING "Layout").
 *
 * test/hygiene/user.c and user.cpp use every kind of argument and return value the probes summarise. Each is compiled
 * as written and as Run & Trace compiles it, in every C and C++ standard, by every compiler family found here (GCC
 * and Clang; MinGW is GCC, Apple's compiler is Clang), and the traced build must not add a single warning.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import { ParsePool } from '../src/core/analysis/pool';
import { instrumentSources } from '../src/core/runtime/instrument';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const SAMPLES = path.join(ROOT, 'test', 'hygiene');
const HEADER = path.join(ROOT, 'runtime', 'c', 'cg_trace.h');

type Lang = 'c' | 'cpp';
type Family = 'gcc' | 'clang';

/** What strict builds turn on: GCC's warnings by name, Clang's all at once. */
const STRICT: Record<Family, Record<Lang, string[]>> = (() => {
  const gcc = ['-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wcast-qual', '-Wcast-align=strict', '-Wconversion', '-Wsign-conversion', '-Wdouble-promotion'];
  gcc.push('-Wformat=2', '-Wundef', '-Wnull-dereference', '-Wredundant-decls', '-Wmissing-declarations', '-Wduplicated-cond', '-Wlogical-op');
  // every warning but the ones about other standards than the one compiled and about layout: not defects
  const clang = ['-Weverything', '-Wno-padded', '-Wno-unsafe-buffer-usage', '-Wno-poison-system-directories'];
  return {
    gcc: {
      c: [...gcc, '-Wmissing-prototypes', '-Wstrict-prototypes', '-Wold-style-definition', '-Wbad-function-cast', '-Wnested-externs', '-Wdeclaration-after-statement', '-Wjump-misses-init'],
      cpp: [...gcc, '-Wold-style-cast', '-Wuseless-cast', '-Wzero-as-null-pointer-constant', '-Wnon-virtual-dtor', '-Woverloaded-virtual', '-Wextra-semi', '-Wsign-promo', '-Wctor-dtor-privacy', '-Wstrict-null-sentinel'],
    },
    clang: { c: [...clang, '-Wno-pre-c23-compat'], cpp: [...clang, '-Wno-c++98-compat', '-Wno-c++98-compat-pedantic'] },
  };
})();

/** Every standard, oldest first; a newest one the compiler does not know yet goes by its earlier name. */
const STANDARDS: Record<Lang, string[][]> = {
  c: [['c89'], ['c99'], ['c11'], ['c17'], ['c23', 'c2x']],
  cpp: [['c++98'], ['c++11'], ['c++17'], ['c++20'], ['c++23', 'c++2b']],
};

interface Compiler {
  family: Family;
  /** Command per language. */
  cmd: Record<Lang, string>;
}

const versionOf = (cmd: string): string | undefined => {
  const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : undefined;
};

/** One compiler of each family: the GCC and Clang drivers found, `cc`/`c++` when that is the only one. */
function compilers(): Compiler[] {
  const out: Compiler[] = [];
  for (const [c, cxx] of [
    ['gcc', 'g++'],
    ['clang', 'clang++'],
    ['cc', 'c++'],
  ]) {
    const v = versionOf(c);
    if (!v || !versionOf(cxx)) continue;
    const family: Family = /clang/i.test(v) ? 'clang' : 'gcc';
    if (!out.some((x) => x.family === family)) out.push({ family, cmd: { c, cpp: cxx } });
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
    p.stdin.end(input ?? '');
  });
}

/** The flags of `wanted` this compiler knows (an older GCC lacks some), and the standards it builds. */
async function supported(cmd: string, lang: Lang, wanted: string[]): Promise<{ flags: string[]; stds: string[] }> {
  const x = lang === 'c' ? 'c' : 'c++';
  const probe = await compile(cmd, ['-fsyntax-only', '-x', x, ...wanted, '-'], 'int cgt_probe_;\n');
  const unknown = new Set([...probe.stderr.matchAll(/(?:unrecognized|unknown)[^'‘"]*['‘"](-W[^'’"]+)['’"]/g)].map((m) => m[1]));
  const stds: string[] = [];
  for (const names of STANDARDS[lang]) {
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

async function instrument(): Promise<string> {
  const session = new AnalysisSession(SAMPLES, new ParsePool(WASM, undefined, 0));
  const { files } = walk(SAMPLES);
  const graph = await session.analyze(files);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hygiene-'));
  const r = instrumentSources({
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: f.rel.endsWith('.c') ? ('c' as const) : ('cpp' as const) })),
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
    for (const lang of ['c', 'cpp'] as const) {
      it(`${c.family}, ${lang === 'c' ? 'C' : 'C++'}: the tracer adds no warning`, async () => {
        const dir = await instrumented();
        const file = lang === 'c' ? 'user.c' : 'user.cpp';
        const { flags, stds } = await supported(c.cmd[lang], lang, STRICT[c.family][lang]);
        assert.ok(stds.length >= 3, `${c.cmd[lang]} builds ${stds.join(', ')}`);
        const obj = path.join(dir, `${c.family}-${lang}.o`);
        const runs = stds.map(async (std, i) => {
          // the newest standard is built optimised too: some warnings need the optimiser's view of the code
          const mode = i === stds.length - 1 ? ['-O2', '-c', '-o', `${obj}.${i}`] : ['-fsyntax-only'];
          const args = [`-std=${std}`, ...flags, ...mode];
          const [plain, withTracer] = await Promise.all([
            compile(c.cmd[lang], [...args, path.join(SAMPLES, file)]),
            compile(c.cmd[lang], [...args, '-include', HEADER, path.join(dir, file)]),
          ]);
          assert.equal(plain.status, 0, `${file} as written, -std=${std}:\n${plain.stderr}`);
          assert.equal(withTracer.status, 0, `${file} traced, -std=${std}:\n${withTracer.stderr}`);
          const before = new Set(warnings(plain.stderr));
          return { std, added: warnings(withTracer.stderr).filter((w) => !before.has(w)) };
        });
        const added = (await Promise.all(runs)).filter((r) => r.added.length);
        assert.deepEqual(
          added.map((r) => `-std=${r.std}:\n  ${r.added.join('\n  ')}`),
          [],
          `warnings only the traced build has (with -Werror, its build fails): ${c.cmd[lang]} ${flags.join(' ')}`,
        );
      });
    }
  }
});
