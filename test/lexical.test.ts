/**
 * Source text read without a parser (core/source/lexical.ts): what is a comment and what a text literal in each
 * language, the end of a bracket, and code compared without its comments and layout.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { closing, codeLines, normalize, pieces } from '../src/core/source/lexical';
import type { Lang } from '../src/shared/langs';

/** The text with each comment in `‹ ›` and each literal in `« »`. */
function marked(text: string, lang: Lang): string {
  return [...pieces(text, lang)].map(({ kind, from, to }) => (kind === 'code' ? text.slice(from, to) : kind === 'text' ? `«${text.slice(from, to)}»` : `‹${text.slice(from, to)}›`)).join('');
}

const C_LIKE: [string, string][] = [
  ['a = "x // y"; // it\'s "b"', 'a = «"x // y"»; ‹// it\'s "b"›'],
  ['f(/* "a", \' */ b, "/*");', 'f(‹/* "a", \' */› b, «"/*"»);'],
  ["c = '\"'; d = '\\''; e = L'x';", "c = «'\"'»; d = «'\\''»; e = L«'x'»;"],
  ['"a\\"b" "c\\\\" d', '«"a\\"b"» «"c\\\\"» d'],
  // a quote inside a number separates its digits
  ["n = 1'000'000; h = 0xFF'FF; e = 1.5e-3f; c = 'x';", "n = 1'000'000; h = 0xFF'FF; e = 1.5e-3f; c = «'x'»;"],
  // a `\` at the end of a line goes on with the literal on the next one
  ['s = "a\\\nb"; t', 's = «"a\\\nb"»; t'],
  ['s = "a\\\r\nb"; t', 's = «"a\\\r\nb"»; t'],
  // left open: a literal ends with its line, a comment over lines with the text
  ["#error don't\nx = 1;", "#error don«'t»\nx = 1;"],
  ['a /* b\nc', 'a ‹/* b\nc›'],
];

const CASES: Readonly<Record<Lang, readonly [string, string][]>> = {
  c: C_LIKE,
  cpp: [
    ...C_LIKE,
    ['s = R"(a" // b)" + x; // c', 's = «R"(a" // b)"» + x; ‹// c›'],
    ['s = u8R"q(\n)" )q"; LR"(\\)" "b"', 's = «u8R"q(\n)" )q"»; «LR"(\\)"» «"b"»'],
    ['NAMER"(a)"', 'NAMER«"(a)"»'],
    ['R"x(a)" b', '«R"x(a)" b»'],
  ],
  python: [
    ["s = 'a # b'  # it's", "s = «'a # b'»  ‹# it's›"],
    ['s = rb\'\\\'\' + f"{x}"', 's = rb«\'\\\'\'» + f«"{x}"»'],
    ['def f():\n    """a "b" \\""" \n    c"""\n    return 1', 'def f():\n    «"""a "b" \\""" \n    c"""»\n    return 1'],
    ["'''it's'''; ''; 'a", "«'''it's'''»; «''»; «'a»"],
    ["x = 'a\ny = 1", "x = «'a»\ny = 1"],
    ['"""a\nb', '«"""a\nb»'],
    // `//` divides, `/*` opens nothing
    ['a // b /* c', 'a // b /* c'],
  ],
};

describe('comments and text literals', () => {
  for (const [lang, cases] of Object.entries(CASES) as [Lang, [string, string][]][]) {
    it(lang, () => {
      for (const [text, want] of cases) assert.equal(marked(text, lang), want);
    });
  }

  it('lines keep their length, with quotes for literals: brackets and `;` are the code\'s', () => {
    const { lines, code, inText } = codeLines('f("(;", /* ; */ R"(\r\n;)");\r\ng();', 'cpp');
    assert.deepEqual(lines, ['f("(;", /* ; */ R"(', ';)");', 'g();']);
    assert.deepEqual(code, ['f("""",         """', '""");', 'g();']);
    assert.deepEqual([...inText], [0]);
  });

  it('a bracket is closed by the one that belongs to it', () => {
    const c = 'a { "}" /* } */ { \'}\' } // }\n } b }';
    assert.equal(closing(c, 2, 'cpp', '{', '}'), c.indexOf('} b'));
    assert.equal(closing('{ {}', 0, 'c', '{', '}'), -1);
  });
});

describe('code compared as the compiler reads it', () => {
  const same = (a: string, b: string, lang: Lang) => assert.equal(normalize(a, lang), normalize(b, lang));
  const differ = (a: string, b: string, lang: Lang) => assert.notEqual(normalize(a, lang), normalize(b, lang));

  it('comments and layout never count, text literals always do', () => {
    same('int f( int a ) { /* x */ return a+1; } // y', 'int f(int a)\n{\n  return a + 1;\n}', 'cpp');
    differ('puts("a  b");', 'puts("a b");', 'c');
    differ('puts("a//b");', 'puts("a");', 'c');
    same("wait(1'000); // one second", "wait(1'000);", 'cpp');
    differ('s = R"(a")"; f();', 's = R"(a")"; g();', 'cpp');
  });

  it('Python: indentation counts, the documentation of a function or module does not', () => {
    const body = (s: string) => normalize(`def f(x):\n${s}`, 'python', 'def');
    assert.equal(body('    """Doc."""\n    return x  # same\n'), body('    return x\n'));
    assert.notEqual(body('    if x:\n        x += 1\n    return x\n'), body('    if x:\n        x += 1\n        return x\n'), 'indentation');
    assert.notEqual(body('    log(\n        "a"\n    )\n'), body('    log(\n        "b"\n    )\n'), 'a string inside a call is code');
    assert.equal(normalize('"""Doc."""\nx = 1\n', 'python', 'module'), 'x = 1');
    // spaces at the end of a line never count, however many (a long run took quadratic time with /\s+$/)
    assert.equal(body(`    return x${' '.repeat(100_000)}\t\n`), body('    return x\n'));
  });
});
