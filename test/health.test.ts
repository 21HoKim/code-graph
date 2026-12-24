import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { attachDiagnostics, computeHealth, impactPath } from '../src/core/verify/health';
import type { CodeGraph, Diagnostic } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { splitCommand } from '../src/core/verify/compiledb';
import { parseCompilerOutput, parseLinkerErrors, syntaxOnly } from '../src/core/verify/compiler';
import { detectToolchain, verifyWorkspace } from '../src/core/verify/verify';

const ROOT = path.resolve(__dirname, '..');
const tc = detectToolchain();

async function analyze(name: string): Promise<{ g: CodeGraph; dir: string; session: AnalysisSession }> {
  const dir = path.join(ROOT, 'examples', name);
  const session = new AnalysisSession(dir, new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0));
  const g = await session.analyze(walk(dir).files);
  return { g, dir, session };
}

async function verify(g: CodeGraph, dir: string, session: AnalysisSession) {
  return verifyWorkspace({
    root: dir,
    files: walk(dir).files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
    includePaths: session.includePaths,
    toolchain: tc,
  });
}

describe('compiler output parsing', () => {
  it('reads gcc/clang diagnostics and linker errors', () => {
    const out = [
      '/w/src/a.cpp:12:5: error: ‘ofset_’ was not declared in this scope',
      'src/b.c:3:10: fatal error: missing.h: No such file or directory',
      '/usr/include/x.h:1:1: error: outside',
      'src/a.cpp:20:1: warning: unused variable',
      'In file included from src/a.cpp:3:',
    ].join('\n');
    const { diags, elsewhere } = parseCompilerOutput(out, '/w', '/w');
    assert.equal(diags.length, 3);
    assert.deepEqual(diags.map((d) => [d.file, d.line, d.severity]), [
      ['src/a.cpp', 12, 'error'],
      ['src/b.c', 3, 'error'],
      ['src/a.cpp', 20, 'warning'],
    ]);
    assert.equal(elsewhere.length, 1);
    assert.deepEqual(parseLinkerErrors("main.cpp:(.text+0x1c): undefined reference to `telemetry::flush()'\nld: error: undefined symbol: foo"), [
      'telemetry::flush()',
      'foo',
    ]);
  });

  it('turns compile_commands entries into syntax-only checks', () => {
    const args = splitCommand('/usr/bin/c++ -DX=1 -I"inc dir" -o CMakeFiles/a.o -c /w/src/a.cpp -MD -MF a.d');
    assert.deepEqual(syntaxOnly(args), ['-DX=1', '-Iinc dir', '/w/src/a.cpp', '-fsyntax-only']);
  });

  it('splits a command as a shell does, but for the backslashes of Windows paths, which stay', () => {
    const command = String.raw`cc -DA="x y"z -D'B="1"' -DC=\"s\ t\"  "a\"b\\c\d" '' C:\dir\x.c${'\t'}-o a\ b tail` + '\\';
    assert.deepEqual(splitCommand(command), ['cc', '-DA=x yz', '-DB="1"', '-DC="s t"', String.raw`a"b\c\d`, '', String.raw`C:\dir\x.c`, '-o', 'a b', 'tail\\']);
  });
});

describe('broken C++ sample', () => {
  let g: CodeGraph;
  let diags: Diagnostic[];
  before(async () => {
    const a = await analyze('cpp/features/problems');
    g = a.g;
    const v = tc.cxx ? await verify(g, a.dir, a.session) : undefined;
    diags = attachDiagnostics(g, [...(g.diagnostics ?? []), ...(v?.diagnostics ?? [])]);
  });

  it('finds the missing implementation statically', () => {
    const d = diags.find((x) => x.source === 'incomplete');
    assert.equal(d?.target, 'cc:telemetry::flush');
  });

  it('pins the compile error on Sensor::calibrate', { skip: !tc.cxx && 'no C++ compiler' }, () => {
    const d = diags.find((x) => x.source === 'compiler' && x.severity === 'error');
    assert.ok(d, 'compiler error found');
    assert.equal(d.file, 'src/sensor.cpp');
    assert.equal(d.target, 'cc:telemetry::Sensor::calibrate');
  });

  it('computes cut wires, impact and unpowered blocks', { skip: !tc.cxx && 'no C++ compiler' }, () => {
    const h = computeHealth(g, diags);
    assert.ok(h.broken.has('cc:telemetry::Sensor::calibrate'));
    assert.ok(h.broken.has('cc:telemetry::flush'));
    assert.equal(h.affected.get('cc:telemetry::Sensor::read')?.dist, 1);
    assert.ok(h.affected.has('cc:main'));
    assert.ok(h.unpowered.has('cc:telemetry::clampRange'), 'only reachable through the broken calibrate()');
    assert.ok(!h.unpowered.has('cc:telemetry::movingAverage'));
    const cut = g.relations.filter((r) => h.cut.has(r)).map((r) => `${r.from}>${r.to}`);
    assert.ok(cut.includes('cc:telemetry::Sensor::read>cc:telemetry::Sensor::calibrate'));
    const p = impactPath(h, 'cc:main');
    assert.ok(h.broken.has(p[p.length - 1].node));
  });
});

describe('broken C sample', () => {
  let g: CodeGraph;
  let diags: Diagnostic[];
  before(async () => {
    const a = await analyze('c/features/problems');
    g = a.g;
    const v = tc.cc ? await verify(g, a.dir, a.session) : undefined;
    diags = attachDiagnostics(g, [...(g.diagnostics ?? []), ...(v?.diagnostics ?? [])]);
  });

  it('finds the missing implementation statically', () => {
    assert.equal(diags.find((x) => x.source === 'incomplete')?.target, 'cc:log_flush');
  });

  it('what is broken, what depends on it, and what only it reaches', { skip: !tc.cc && 'no C compiler' }, () => {
    const names = (ids: Iterable<string>) => [...ids].map((id) => g.entities.find((e) => e.id === id)!.name).sort();
    const h = computeHealth(g, diags);
    assert.deepEqual(names(h.broken.keys()), ['calibrate', 'log_flush']);
    assert.deepEqual(names(h.affected.keys()), ['main', 'sensor_read']);
    assert.deepEqual(names(h.unpowered.keys()), ['clamp']);
  });
});

describe('a checker that cannot run', () => {
  it('Python ending before it has read which files to check: said in the notes, the other languages checked', { skip: (process.platform === 'win32' || !tc.cc) && 'needs a shell script as the interpreter and a C compiler' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-health-'));
    try {
      const python = path.join(dir, 'python3');
      fs.writeFileSync(python, '#!/bin/sh\necho "no Python here" >&2\nexit 9\n', { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'a.c'), 'int f(void) { return 1; }\n');
      // more names than a pipe holds: they cannot all be written before it ends
      const py = Array.from({ length: 4000 }, (_, i) => ({ abs: path.join(dir, `package_with_a_long_name/module_${i}.py`), rel: `m${i}.py`, lang: 'python' as const }));
      const r = await verifyWorkspace({ root: dir, files: [{ abs: path.join(dir, 'a.c'), rel: 'a.c', lang: 'c' }, ...py], includePaths: [], toolchain: { ...tc, python } });
      assert.deepEqual([r.checked, r.diagnostics], [{ cc: 1 }, []]);
      assert.deepEqual(r.notes, ['python check failed: no Python here']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('broken Python sample', () => {
  let g: CodeGraph;
  let diags: Diagnostic[];
  before(async () => {
    const a = await analyze('python/features/problems');
    g = a.g;
    const v = tc.python ? await verify(g, a.dir, a.session) : undefined;
    // the interpreter's verdict replaces tree-sitter's coarse one
    const stat = (g.diagnostics ?? []).filter((d) => !(v?.checked.py && d.source === 'syntax'));
    diags = attachDiagnostics(g, [...stat, ...(v?.diagnostics ?? [])]);
  });

  it('reports the syntax error for the whole module', { skip: !tc.python && 'no python' }, () => {
    const d = diags.find((x) => x.file === 'report.py' && x.severity === 'error');
    assert.match(d!.message, /SyntaxError/);
    assert.equal(d!.target, 'f:report.py');
  });

  it('flags undefined names and called NotImplementedError stubs', () => {
    assert.equal(diags.find((d) => /name 'total'/.test(d.message))?.target, 'py:metrics.py:summarize');
    assert.equal(diags.find((d) => d.source === 'incomplete')?.target, 'py:exporters.py:Exporter.write');
  });

  it('spreads the damage to importers and callers', { skip: !tc.python && 'no python' }, () => {
    const h = computeHealth(g, diags);
    assert.ok(h.broken.has('f:report.py'));
    assert.ok(h.affected.has('f:app.py'), 'app.py imports the broken module');
    assert.ok(h.affected.has('py:app.py:main'), 'main calls broken functions');
    assert.ok(g.relations.some((r) => h.cut.has(r) && r.to === 'py:report.py:render'), 'wire into a function of the broken module is cut');
  });
});
