/**
 * Syntax newer than the tree-sitter grammars (core/analysis/extract/newer-syntax.ts): read as the language reads it, no
 * syntax error shown for it, the functions and calls around it found at their own lines, and a real error beside it
 * still reported. Each case passes as well once a grammar reads the syntax itself.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { extractFile, loadParsers, type Parsers } from '../src/core/analysis/extract';
import type { FileFacts } from '../src/core/analysis/model';

const WASM = path.join(path.resolve(__dirname, '..'), 'dist', 'wasm');
let parsers: Parsers;
before(async () => {
  parsers = await loadParsers(WASM);
});

const read = (file: string, lines: string[]) => extractFile(parsers, file, lines.join('\n') + '\n');
/** Functions and classes as `name@line`, scopes joined with `::`. */
const defs = (f: FileFacts) => f.entities.filter((e) => e.kind === 'function' || e.kind === 'class').map((e) => `${[...e.scope, e.name].join('::')}@${e.line}`);
const calls = (f: FileFacts) => [...new Set(f.calls.map((c) => c.name))].sort();
const clean = (f: FileFacts) => assert.equal(f.syntaxErrors, undefined, JSON.stringify(f.syntaxErrors));

describe('newer syntax: Python', () => {
  it('type parameter defaults (3.13, PEP 696), in classes, functions and type aliases', async () => {
    const f = await read('defaults.py', [
      'class Registry[T: Entity = Entity]:', // 1
      '    def add(self, item: T) -> T:',
      '        return store(item)',
      '',
      'def first[T = int](items: list[T]) -> T:', // 5
      '    return pick(items)',
      '',
      'type Table[K = str, V = dict[str, int]] = dict[K, V]',
      '',
      'class Pack[*Ts = *tuple[int, str]]:', // 10
      '    pass',
      '',
      'class Hook[**P = [int, str]]:',
      '    pass',
      '', // 15
      'class Pair[',
      '    K: str = str,  # the key',
      '    V = "Forward",',
      ']:',
      '    def get(self, k: K) -> V:', // 20
      '        return lookup(k)',
    ]);
    clean(f);
    assert.deepEqual(defs(f), ['Registry@1', 'Registry::add@2', 'first@5', 'Pack@10', 'Hook@13', 'Pair@16', 'Pair::get@20']);
    assert.deepEqual(calls(f), ['lookup', 'pick', 'store']);
  });

  it('a real error beside them is still reported, and a default that is no expression is not taken for one', async () => {
    const f = await read('broken.py', ['class Ok[T = int]:', '    pass', '', 'class Empty[T = ]:', '    pass', '', 'class Twice[T = int int]:', '    pass', '', 'def f(:', '    pass']);
    assert.deepEqual(
      f.syntaxErrors?.map((e) => e.line),
      [4, 7, 10],
    );
  });
});

describe('newer syntax: C++', () => {
  it('modules (C++20): module and import declarations, export before declarations and around them', async () => {
    const f = await read('shapes.cpp', [
      'module;', // 1
      '#include <cmath>',
      'export module shapes;',
      'import std;',
      'export import shapes.detail;', // 5
      'export int area(int w, int h) { return mul(w, h); }',
      'export namespace geo {',
      'int perimeter(int a) { return twice(a); }',
      '}',
      'export {', // 10
      '  int volume(int a) { return cube(a); }',
      '}',
      'export template <class T> T same(T x) { return keep(x); }',
      'module :private;',
      'int mul(int a, int b) { return a * b; }', // 15
    ]);
    clean(f);
    assert.deepEqual(defs(f), ['area@6', 'geo::perimeter@8', 'volume@11', 'same@13', 'mul@15']);
    assert.deepEqual(calls(f), ['cube', 'keep', 'mul', 'twice']);
  });

  it('explicit object parameters and if consteval (C++23)', async () => {
    const f = await read('counter.cpp', [
      'struct Counter {',
      '  int n = 0;',
      '  void bump(this Counter& self) { self.add(1); }',
      '  template <class Self> auto&& get(this Self&& self) { return self.value(); }',
      '  void add(int k) { n += k; }', // 5
      '};',
      'int pick() { if consteval { return slow(); } else { return fast(); } }',
      'int other() {',
      '  if !consteval { return fast(); }',
      '  return 0;', // 10
      '}',
    ]);
    clean(f);
    assert.deepEqual(defs(f), ['Counter@1', 'Counter::bump@3', 'Counter::get@4', 'Counter::add@5', 'pick@7', 'other@8']);
    assert.deepEqual(calls(f), ['add', 'fast', 'slow', 'value']);
  });

  it('a real error beside them is still reported', async () => {
    const f = await read('broken.cpp', ['export module m;', 'export int f() { return g(; }', 'int h() { return 1; }']);
    assert.deepEqual(
      f.syntaxErrors?.map((e) => e.line),
      [2],
    );
  });
});

describe('newer syntax: C', () => {
  it('bit-precise integers, auto and #embed (C23)', async () => {
    const f = await read('wide.c', [
      'unsigned _BitInt(7) small;',
      '_BitInt(128) widen(_BitInt(128) a) { return twice(a); }',
      'void run(void) {',
      '  auto x = make();',
      '  static auto y = 1;', // 5
      '  use(x, y);',
      '}',
      'static const unsigned char logo[] = {',
      '#embed "logo.png" limit(64)',
      '};', // 10
      'int main(void) { return show(logo); }',
    ]);
    clean(f);
    assert.deepEqual(defs(f), ['widen@2', 'run@3', 'main@11']);
    assert.deepEqual(calls(f), ['make', 'show', 'twice', 'use']);
  });

  it('a real error beside them is still reported', async () => {
    const f = await read('broken.c', ['_BitInt(8) ok(void) { return 1; }', 'int bad(void) { return g(; }']);
    assert.deepEqual(
      f.syntaxErrors?.map((e) => e.line),
      [2],
    );
  });

  it('code the grammar reads is parsed once and left as it is', async () => {
    const f = await read('plain.c', ['int auto_count = 1;', 'int f(void) { return g(auto_count); }']);
    clean(f);
    assert.deepEqual(defs(f), ['f@2']);
  });
});
