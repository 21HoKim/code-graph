import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analyze';
import { ParsePool } from '../src/core/pool';
import { commandMacros, conditionalChains, configurationGuard, oneBranchText } from '../src/core/preproc';
import { detectToolchain, verifyWorkspace } from '../src/core/verify';

const ROOT = path.resolve(__dirname, '..');
const tc = detectToolchain();

/** The same program in C and in C++: a configuration chosen by a build define, `#error` without one. */
const GUARDED = {
  c: `#include <stdio.h>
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
  cpp: `#include <iostream>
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

async function check(dir: string, lang: 'c' | 'cpp', extraFlags?: string[]) {
  const files = walk(dir).files.map((f) => ({ abs: f.abs, rel: f.rel, lang }));
  return verifyWorkspace({ root: dir, files, includePaths: [], toolchain: tc, extraFlags });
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

  it('tells a configuration guard from an #error that is meant', () => {
    const lines = GUARDED.c.split('\n');
    assert.deepEqual(configurationGuard(GUARDED.c, lines.findIndex((l) => l.startsWith('#error'))), [['NODE_A'], ['NODE_B']]);
    assert.deepEqual(configurationGuard('#ifndef CONFIG_X\n#error "set CONFIG_X"\n#endif\n', 1), [['CONFIG_X']]);
    assert.deepEqual(configurationGuard('#if !defined(A) && 0\n#error x\n#endif\n', 1), undefined);
    assert.deepEqual(configurationGuard('#if A && defined(B)\n#elif C\n#else\n#error x\n#endif\n', 3), [['A', 'B'], ['C']]);
    // unconditional, or a condition on values: a real error
    assert.equal(configurationGuard('#error "unsupported"\n', 0), undefined);
    assert.equal(configurationGuard('#if VERSION > 2\n#else\n#error old\n#endif\n', 2), undefined);
    assert.deepEqual([...commandMacros(['-DNODE_A', '-D', 'X=1', '-UY', '-I.'])], ['NODE_A', 'X', 'Y']);
  });

  it('keeps one branch of every chain, at the same positions', () => {
    const one = oneBranchText(SPLIT_BRACES)!;
    assert.equal(one.length, SPLIT_BRACES.length);
    assert.deepEqual(one.split('\n').map((l) => l.trim()), ['int pick(int a) {', '', 'if (a > 0) {', '', '', '', 'return 1;', '}', 'return 0;', '}', 'int use_pick(void) { return pick(2); }', '']);
    // `#if 0` keeps the next branch
    assert.match(oneBranchText('#if 0\nold();\n#else\nnew_();\n#endif\n')!, /^\s+\n\s+\n\s+\nnew_\(\);\n\s+\n$/);
    assert.equal(oneBranchText('int x;\n#ifdef A\nint y;\n#endif\n'), undefined);
  });
});

describe('preprocessor branches, the same in C and C++', () => {
  for (const lang of ['c', 'cpp'] as const) {
    const ext = lang === 'c' ? 'c' : 'cpp';
    const compiler = lang === 'c' ? tc.cc : tc.cxx;

    it(`${lang}: no parse warning for branches that open the same block`, async () => {
      const dir = workspace({ [`pick.${ext}`]: SPLIT_BRACES });
      const session = new AnalysisSession(dir, new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0));
      const g = await session.analyze(walk(dir).files);
      assert.deepEqual((g.diagnostics ?? []).filter((d) => d.source === 'syntax'), []);
      assert.ok(g.entities.some((e) => e.name === 'pick'));
      assert.ok(g.relations.some((r) => r.kind === 'call' && r.to.endsWith(':pick') && r.from.endsWith('use_pick')));
    });

    it(`${lang}: a configuration guard is checked with a configuration, not reported`, { skip: !compiler && `no ${lang} compiler` }, async () => {
      const dir = workspace({ [`main.${ext}`]: GUARDED[lang] });
      const r = await check(dir, lang);
      assert.deepEqual(r.diagnostics, []);
      assert.ok(r.notes.some((n) => n.includes(`main.${ext}: checked with -DNODE_A`)), r.notes.join('\n'));
    });

    it(`${lang}: the build's own choice and real errors still count`, { skip: !compiler && `no ${lang} compiler` }, async () => {
      // a define the build gives is used as it is
      const dir = workspace({ [`main.${ext}`]: GUARDED[lang] });
      const b = await check(dir, lang, ['-DNODE_B']);
      assert.deepEqual(b.diagnostics, []);
      assert.ok(!b.notes.some((n) => n.includes('checked with')));
      // an error in the configured code is still found, on its line
      const broken = GUARDED[lang].replace('remote_cfg = "cfg/a.json";', 'remote_cfg = undeclared_name;');
      const bad = workspace({ [`main.${ext}`]: broken });
      const e = await check(bad, lang);
      const line = broken.split('\n').findIndex((l) => l.includes('undeclared_name')) + 1;
      assert.deepEqual(e.diagnostics.filter((d) => d.severity === 'error').map((d) => d.line), [line]);
      // an unconditional #error stays
      const always = workspace({ [`main.${ext}`]: '#error "not supported here"\nint main(void) { return 0; }\n' });
      const a = await check(always, lang);
      assert.equal(a.diagnostics.filter((d) => d.severity === 'error').length, 1);
    });
  }
});
