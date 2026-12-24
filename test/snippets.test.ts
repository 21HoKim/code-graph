import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { codeLines } from '../src/core/source/lexical';
import * as snippets from '../src/core/source/snippets';
import type { Lang } from '../src/shared/langs';
import { placeLabel } from '../src/webview/layout/labels';

const statementAt = (text: string, line: number, lang: Lang) => snippets.statementAt(codeLines(text, lang), line);
const returnStatements = (text: string, lines: number[], lang: Lang) => snippets.returnStatements(codeLines(text, lang), lines);

const cpp = [
  'int pick(const Table& t, int key) {', // 1
  '  // return early when empty', // 2
  '  if (t.empty()) return -1;', // 3
  '  const char* s = "return me;";', // 4
  '  auto it = t.find(key,', // 5
  '                   Policy::Exact);', // 6
  '  if (it == t.end()) {', // 7
  '    return fallback(key,', // 8
  '                    t.size());', // 9
  '  }', // 10
  '  return it->second;', // 11
  '}', // 12
].join('\n');

describe('code snippets', () => {
  it('blanks comments and strings but keeps positions', () => {
    const [a, b] = codeLines('x = "a;b"; // c;\ny /* z */ = 1;', 'cpp').code;
    assert.equal(a.length, 'x = "a;b"; // c;'.length);
    assert.ok(!a.includes('a;b') && !a.includes('c;'));
    assert.ok(b.startsWith('y ') && b.endsWith('= 1;') && !b.includes('z'));
  });

  it('finds every return of a C++ function as a whole statement', () => {
    const r = returnStatements(cpp, [3, 8, 11], 'cpp');
    assert.deepEqual(
      r.map((s) => [s.first, s.last]),
      [[3, 3], [8, 9], [11, 11]],
      'not the comment on line 2 nor the string on line 4',
    );
    assert.match(r[1].lines.join('\n'), /fallback\(key,\n\s+t\.size\(\)\);/);
  });

  it('takes the whole call statement around a call site', () => {
    assert.deepEqual(statementAt(cpp, 6, 'cpp'), { first: 5, last: 6, lines: ['  auto it = t.find(key,', '                   Policy::Exact);'] });
    assert.equal(statementAt(cpp, 8, 'cpp')?.last, 9);
  });

  it('a preprocessor line is its own statement', () => {
    const src = '#include "net/router.h"\n\n#include <chrono>\n#define TWICE(x) \\\n  ((x) * 2)\nint a;';
    assert.deepEqual(statementAt(src, 1, 'cpp'), { first: 1, last: 1, lines: ['#include "net/router.h"'] });
    assert.equal(statementAt(src, 4, 'cpp')?.last, 5);
  });

  it('returns of a one-line C function', () => {
    assert.deepEqual(returnStatements('static int one(void) { return 1; }', [1], 'c').map((s) => s.first), [1]);
  });

  it('a return statement starts at its keyword and ends at its own `;`', () => {
    const src = ['int f(bool ok) {', '  if (ok) { return g(a,', '                    b); }', '  return P{h(),', '           k()};', '}'].join('\n');
    assert.deepEqual(returnStatements(src, [2, 4], 'cpp').map((s) => [s.first, s.last]), [[2, 3], [4, 5]]);
  });

  it('Python: whole logical lines', () => {
    const py = [
      'def load(path):', // 1
      '    """return the rows"""', // 2
      '    def helper(x):', // 3
      '        return x * 2', // 4
      '    if not path:', // 5
      '        return []', // 6
      '    rows = read(path,', // 7
      '                strict=True)', // 8
      '    return [helper(r)', // 9
      '            for r in rows]', // 10
    ].join('\n');
    const r = returnStatements(py, [6, 9], 'python');
    assert.deepEqual(r.map((s) => [s.first, s.last]), [[6, 6], [9, 10]]);
    assert.deepEqual(statementAt(py, 8, 'python'), { first: 7, last: 8, lines: ['    rows = read(path,', '                strict=True)'] });
  });

  it('a quote inside a number, a raw string and a text over several lines are passed over whole', () => {
    const lines = (text: string[], line: number, lang: Lang) => {
      const s = statementAt(text.join('\n'), line, lang)!;
      return [s.first, s.last];
    };
    // C++14 and C23: 1'000 is a number, not the start of a character
    for (const lang of ['c', 'cpp'] as const) assert.deepEqual(lines(["wait(1'000, \"a\");", 'int b;', 'int c;'], 1, lang), [1, 1]);
    const raw = ['send(R"q(', '  SELECT ";" FROM (t', ')q", 3);', 'next();'];
    assert.deepEqual([lines(raw, 1, 'cpp'), lines(raw, 3, 'cpp'), lines(raw, 4, 'cpp')], [[1, 3], [1, 3], [4, 4]]);
    const doc = ['text = """', '  a (', '""".strip()', 'use(text)'];
    assert.deepEqual([lines(doc, 1, 'python'), lines(doc, 3, 'python'), lines(doc, 4, 'python')], [[1, 3], [1, 3], [4, 4]]);
  });
});

describe('wire labels', () => {
  const blocks = [
    { x: 0, y: 0, w: 100, h: 40 },
    { x: 130, y: 0, w: 100, h: 40 },
  ];

  it('gives up on a wire between two close blocks', () => {
    assert.equal(placeLabel([{ x: 100, y: 20 }, { x: 130, y: 20 }], 90, 16, blocks, []), null);
  });

  it('moves off a block along a longer wire', () => {
    const r = placeLabel([{ x: 100, y: 20 }, { x: 115, y: 20 }, { x: 115, y: 140 }, { x: 130, y: 140 }], 60, 16, blocks, []);
    assert.ok(r);
    assert.ok(!blocks.some((b) => r.x < b.x + b.w && b.x < r.x + r.w && r.y < b.y + b.h && b.y < r.y + r.h));
  });

  it('does not stack labels', () => {
    const wire = [{ x: 0, y: 100 }, { x: 400, y: 100 }];
    const a = placeLabel(wire, 80, 16, [], [])!;
    const b = placeLabel(wire, 80, 16, [], [a])!;
    assert.ok(a && b && (b.x >= a.x + a.w || b.x + b.w <= a.x || b.y >= a.y + a.h || b.y + b.h <= a.y));
  });
});
