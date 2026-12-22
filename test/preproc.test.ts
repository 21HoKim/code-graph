import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import { commandDefines, conditionalChains, configurationGuard, oneBranchText } from '../src/core/analysis/preproc';
import { buildFileMacros } from '../src/core/verify/checkers/cc';
import type { CompileCommand } from '../src/core/verify/compiledb';
import { COMPILED_AS } from '../src/core/verify/compiler';
import { verifyWorkspace } from '../src/core/verify/verify';
import { langsOf, type LangOf } from '../src/shared/langs';
import { sourceName, tc } from './toolchain';

const ROOT = path.resolve(__dirname, '..');

/** The programs of these tests in a language whose files go through the preprocessor. */
interface Programs {
  /** A configuration chosen by a build define, `#error` without one. */
  guarded: string;
  /** Only includes `config.h` and prints what it chose. */
  prints: string;
}

const PROGRAMS: Readonly<Record<LangOf<'cc'>, Programs>> = {
  c: {
    guarded: `#include <stdio.h>
int main(void) {
  const char *local_cfg;
  const char *remote_cfg;
#if defined(NODE_A)
  local_cfg = "cfg/a.conf";
  remote_cfg = "cfg/a.json";
#elif defined(NODE_B)
  local_cfg = "cfg/b.conf";
  remote_cfg = "cfg/b.json";
#else
#error "node type must be defined (NODE_A or NODE_B)"
#endif
  printf("%s %s\\n", local_cfg, remote_cfg);
  return 0;
}
`,
    prints: '#include <stdio.h>\n#include "config.h"\nint main(void) { printf("%s\\n", NODE_NAME); return 0; }\n',
  },
  cpp: {
    guarded: `#include <iostream>
#include <string>
int main() {
  std::string local_cfg;
  std::string remote_cfg;
#if defined(NODE_A)
  local_cfg = "cfg/a.conf";
  remote_cfg = "cfg/a.json";
#elif defined(NODE_B)
  local_cfg = "cfg/b.conf";
  remote_cfg = "cfg/b.json";
#else
#error "node type must be defined (NODE_A or NODE_B)"
#endif
  std::cout << local_cfg << remote_cfg << std::endl;
  return 0;
}
`,
    prints: '#include <cstdio>\n#include "config.h"\nint main() { std::printf("%s\\n", NODE_NAME); return 0; }\n',
  },
};

/** Branches that each open the same block: valid for the compiler, unbalanced for a parser reading both. */
const SPLIT_BRACES = `int pick(int a) {
#ifdef FAST_PATH
  if (a > 0) {
#else
  if (a > 1) {
#endif
    return 1;
  }
  return 0;
}
int use_pick(void) { return pick(2); }
`;

function workspace(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-preproc-'));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text);
  return dir;
}

async function check(dir: string, lang: LangOf<'cc'>, extraFlags?: string[], more: { compileCommands?: CompileCommand[] } = {}) {
  const files = walk(dir).files.map((f) => ({ abs: f.abs, rel: f.rel, lang }));
  return verifyWorkspace({ root: dir, files, includePaths: [], toolchain: tc, extraFlags, ...more });
}

describe('preprocessor chains', () => {
  it('reads nested chains and their branches', () => {
    const chains = conditionalChains('#if A\n#ifdef B\nx\n#endif\n#elif C\ny\n#else\nz\n#endif\n');
    assert.equal(chains.length, 2);
    assert.deepEqual(chains[0].branches.map((b) => [b.kind, b.cond, b.line, b.end]), [
      ['if', 'A', 0, 3],
      ['elif', 'C', 4, 5],
      ['else', '', 6, 7],
    ]);
    assert.equal(chains[0].endif, 8);
    assert.equal(chains[1].parent?.chain, chains[0]);
  });

  it('tells a configuration guard from an #error that is meant, for any condition on macros', () => {
    const guard = (text: string) => configurationGuard(text, text.split('\n').findIndex((l) => /^\s*#\s*error/.test(l)))?.sets;
    assert.deepEqual(guard(PROGRAMS.c.guarded), [['NODE_A'], ['NODE_B']]);
    const cases: [string, string, string[][] | undefined][] = [
      ['#ifndef', '#ifndef CONFIG_X\n#error "set CONFIG_X"\n#endif\n', [['CONFIG_X']]],
      ['#elifdef', '#ifdef A\n#elifdef B\n#else\n#error x\n#endif\n', [['A'], ['B']]],
      ['&& with a negation', '#if defined(A) && !defined(B)\n#else\n#error x\n#endif\n', [['A']]],
      ['both missing', '#if !defined(A) && !defined(B)\n#error x\n#endif\n', [['A'], ['B']]],
      ['none of', '#if !(defined(A) || defined(B))\n#error x\n#endif\n', [['A'], ['B']]],
      ['|| over two lines', '#if defined(A) || \\\n    defined(B)\n#else\n#error x\n#endif\n', [['A'], ['B']]],
      ['&& of two', '#if A && defined(B)\n#elif C\n#else\n#error x\n#endif\n', [['A', 'B'], ['C']]],
      ['values', '#if NODE == 1\n#elif NODE == 2\n#else\n#error x\n#endif\n', [['NODE'], ['NODE=2']]],
      ['a minimum', '#if !defined(N) || N < 2\n#error x\n#endif\n', [['N=2']]],
      ['hex and suffixes', '#if (VER >= 0x10UL) && defined(X)\n#else\n#error x\n#endif\n', [['VER=16', 'X']]],
      ['comments', '#if defined(A) /* node a */\n#else // none\n#error x\n#endif\n', [['A']]],
      ['nested: its own chain first', '#if defined(A)\n#else\n#  if defined(B)\n#  else\n#    error x\n#  endif\n#endif\n', [['B'], ['A']]],
      ['unconditional', '#error "unsupported"\n', undefined],
      ['no macro avoids it', '#if 1\n#error x\n#endif\n', undefined],
      ['nothing to avoid', '#if !defined(A) && 0\n#error x\n#endif\n', undefined],
      ['not about macros', '#if __has_include(<x.h>)\n#else\n#error x\n#endif\n', undefined],
    ];
    for (const [name, text, want] of cases) assert.deepEqual(guard(text), want, name);
    assert.deepEqual(configurationGuard('#if defined(A) && !defined(B)\n#else\n#error x\n#endif\n', 2)?.names, ['A', 'B']);
    assert.deepEqual([...commandDefines(['-DNODE_A', '-D', 'X=2', '-UY', '/DWIN', '-DS="a"', '-I.'])], [['NODE_A', 1], ['X', 2], ['Y', undefined], ['WIN', 1], ['S', 1]]);
    // what the command defines stays: past the outer chain with NODE=2, only the transport is left
    const nested = '#if NODE == 1\n#elif NODE == 2\n#  ifndef TCP\n#    error t\n#  endif\n#else\n#  error n\n#endif\n';
    assert.deepEqual(configurationGuard(nested, 3, new Map([['NODE', 2]]))?.sets, [['TCP']]);
    // a macro of the #error's own chain set by the command: meant
    assert.equal(configurationGuard(nested, 3, new Map([['TCP', undefined]])), undefined);
  });

  it('reads the defines build files mention', () => {
    const dir = workspace({
      'CMakeLists.txt': 'add_compile_definitions(NODE_B)\ntarget_compile_definitions(app PRIVATE LEVEL=2 "MODE_X")\n',
      'Makefile': 'CFLAGS += -DFROM_MAKE -O2\n',
      'Dockerfile': 'RUN g++ -DIN_IMAGE main.cpp\n',
      'main.c': '-DNOT_A_BUILD_FILE\n',
    });
    assert.deepEqual([...buildFileMacros(dir)].sort(), ['FROM_MAKE', 'IN_IMAGE', 'LEVEL', 'MODE_X', 'NODE_B']);
  });

  it('keeps one branch of every chain, at the same positions', () => {
    const one = oneBranchText(SPLIT_BRACES)!;
    assert.equal(one.length, SPLIT_BRACES.length);
    assert.deepEqual(one.split('\n').map((l) => l.trim()), ['int pick(int a) {', '', 'if (a > 0) {', '', '', '', 'return 1;', '}', 'return 0;', '}', 'int use_pick(void) { return pick(2); }', '']);
    // `#if 0` keeps the next branch
    assert.match(oneBranchText('#if 0\nold();\n#else\nnew_();\n#endif\n')!, /^ +\n +\n +\nnew_\(\);\n +\n$/);
    assert.equal(oneBranchText('int x;\n#ifdef A\nint y;\n#endif\n'), undefined);
  });

  it('reads a file with CRLF line endings as the same file with LF', () => {
    const crlf = (s: string) => s.replace(/\n/g, '\r\n');
    const text = '#if defined(A) // node a\n#ifdef B\nx\n#endif\n#elif C\ny\n#else\nz\n#endif\n';
    const branches = (t: string) => conditionalChains(t).map((c) => c.branches.map((b) => [b.kind, b.cond, b.line, b.end]));
    assert.deepEqual(branches(crlf(text)), branches(text));
    assert.equal(branches(text).length, 2);
    const guarded = '#if defined(A)\n#elif defined(B)\n#else\n#error "pick one"\n#endif\n';
    assert.deepEqual(configurationGuard(crlf(guarded), 3)?.sets, [['A'], ['B']]);
    // one branch kept, at the same positions, each line keeping its \r
    assert.equal(oneBranchText(crlf(SPLIT_BRACES)), crlf(oneBranchText(SPLIT_BRACES)!));
  });
});

describe('preprocessor branches, the same in C and C++', () => {
  for (const lang of langsOf('cc')) {
    const compiler = tc[COMPILED_AS[lang].compiler];
    const main = sourceName('main', lang);

    it(`${lang}: no parse warning for branches that open the same block, with LF or CRLF line endings`, async () => {
      for (const text of [SPLIT_BRACES, SPLIT_BRACES.replace(/\n/g, '\r\n')]) {
        const dir = workspace({ [sourceName('pick', lang)]: text });
        const session = new AnalysisSession(dir, new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0));
        const g = await session.analyze(walk(dir).files);
        assert.deepEqual((g.diagnostics ?? []).filter((d) => d.source === 'syntax'), []);
        assert.ok(g.entities.some((e) => e.name === 'pick'));
        assert.ok(g.relations.some((r) => r.kind === 'call' && r.to.endsWith(':pick') && r.from.endsWith('use_pick')));
      }
    });

    it(`${lang}: no parse warning when only the last branches read, or the chains are nested`, async () => {
      const text = `int pick2(int a) {
#if defined(USE_MACRO_LOOP)
  if (legacy(a,
#elif defined(FAST)
  while (a > 0) { a--;
#else
  while (a > 1) { a--;
#endif
#ifdef TRACE_ON
#  if TRACE_LEVEL > 1
  if (a) {
#  else
  if (!a) {
#  endif
#else
  {
#endif
    a++;
  }
  }
  return a;
}
`;
      const dir = workspace({ [sourceName('pick2', lang)]: text });
      const g = await new AnalysisSession(dir, new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0)).analyze(walk(dir).files);
      assert.deepEqual((g.diagnostics ?? []).filter((d) => d.source === 'syntax'), []);
      assert.ok(g.entities.some((e) => e.name === 'pick2'));
    });

    it(`${lang}: a configuration guard is checked with a configuration, not reported`, { skip: !compiler && `no ${lang} compiler` }, async () => {
      const dir = workspace({ [main]: PROGRAMS[lang].guarded });
      const r = await check(dir, lang);
      assert.deepEqual(r.diagnostics, []);
      assert.ok(r.notes.some((n) => n.includes(`${main}: checked with -DNODE_A`)), r.notes.join('\n'));
    });

    it(`${lang}: guards in headers, nested, by value, several at once, inside and outside the workspace`, { skip: !compiler && `no ${lang} compiler` }, async () => {
      const notes = (r: { notes: string[] }) => r.notes.join('\n');
      // a header in the workspace: a value guard, and inside its branch another guard that shows only once past it
      const header = `#if NODE == 1
#  define NODE_NAME "one"
#elif NODE == 2
#  if !defined(TRANSPORT_TCP) && !defined(TRANSPORT_UDP)
#    error "pick a transport"
#  endif
#  define NODE_NAME "two"
#else
#  error "NODE must be 1 or 2"
#endif
`;
      const a = await check(workspace({ [main]: PROGRAMS[lang].prints, 'config.h': header }), lang);
      assert.deepEqual(a.diagnostics, [], notes(a));
      assert.ok(a.notes.some((n) => n.includes('checked with -DNODE') && n.includes('config.h:9')), notes(a));
      // NODE=2 chosen by the build: only the transport is missing, and found
      const b = await check(workspace({ [main]: PROGRAMS[lang].prints, 'config.h': header }), lang, ['-DNODE=2']);
      assert.deepEqual(b.diagnostics, [], notes(b));
      assert.ok(b.notes.some((n) => n.includes('-DTRANSPORT_TCP')), notes(b));
      // two independent guards: both get a define
      const two = `#ifndef BOARD_X
#error "board"
#endif
#if !defined(NODE_A) && !defined(NODE_B)
#error "node"
#endif
#define NODE_NAME "x"
`;
      const c = await check(workspace({ [main]: PROGRAMS[lang].prints, 'config.h': two }), lang);
      assert.deepEqual(c.diagnostics, [], notes(c));
      assert.ok(c.notes.some((n) => n.includes('-DBOARD_X') && n.includes('-DNODE_A')), notes(c));
      // a header outside the workspace (a library's configuration)
      const lib = workspace({ 'config.h': two });
      const d = await check(workspace({ [main]: PROGRAMS[lang].prints }), lang, ['-I' + lib]);
      assert.deepEqual(d.diagnostics, [], notes(d));
      assert.ok(d.notes.some((n) => n.includes('checked with')), notes(d));
    });

    it(`${lang}: the configuration the build files name is checked first, and a compile command's defines are used as they are`, { skip: !compiler && `no ${lang} compiler` }, async () => {
      // a CMake project not configured yet: no compile_commands.json, but CMakeLists.txt names NODE_B
      const dir = workspace({ [main]: PROGRAMS[lang].guarded, 'CMakeLists.txt': `add_executable(app ${main})` + '\nif(NODE STREQUAL "b")\n  target_compile_definitions(app PRIVATE NODE_B)\nendif()\n' });
      const r = await check(dir, lang);
      assert.deepEqual(r.diagnostics, []);
      assert.ok(r.notes.some((n) => n.includes('checked with -DNODE_B')), r.notes.join('\n'));
      // compile_commands.json (or what the makefile runs) with the define: no guess
      const abs = path.join(dir, main);
      const cc = await check(dir, lang, undefined, { compileCommands: [{ file: abs, directory: dir, args: [compiler!, '-DNODE_A', '-c', abs, '-o', 'main.o'] }] });
      assert.deepEqual(cc.diagnostics, []);
      assert.ok(!cc.notes.some((n) => n.includes('checked with')), cc.notes.join('\n'));
      // the same command defining something else the guard reads: its #error is meant
      const meant = workspace({ [main]: PROGRAMS[lang].guarded.replace('#elif defined(NODE_B)', '#elif defined(NODE_B) && !defined(NO_B)') });
      const mabs = path.join(meant, main);
      const m = await check(meant, lang, undefined, { compileCommands: [{ file: mabs, directory: meant, args: [compiler!, '-DNO_B', '-c', mabs] }] });
      assert.equal(m.diagnostics.filter((x) => x.severity === 'error').length, 1);
    });

    it(`${lang}: the build's own choice and real errors still count`, { skip: !compiler && `no ${lang} compiler` }, async () => {
      // a define the build gives is used as it is
      const dir = workspace({ [main]: PROGRAMS[lang].guarded });
      const b = await check(dir, lang, ['-DNODE_B']);
      assert.deepEqual(b.diagnostics, []);
      assert.ok(!b.notes.some((n) => n.includes('checked with')));
      // an error in the configured code is still found, on its line
      const broken = PROGRAMS[lang].guarded.replace('remote_cfg = "cfg/a.json";', 'remote_cfg = undeclared_name;');
      const bad = workspace({ [main]: broken });
      const e = await check(bad, lang);
      const line = broken.split('\n').findIndex((l) => l.includes('undeclared_name')) + 1;
      assert.deepEqual(e.diagnostics.filter((d) => d.severity === 'error').map((d) => d.line), [line]);
      // an unconditional #error stays
      const always = workspace({ [main]: '#error "not supported here"\nint main(void) { return 0; }\n' });
      const a = await check(always, lang);
      assert.equal(a.diagnostics.filter((d) => d.severity === 'error').length, 1);
    });
  }
});
