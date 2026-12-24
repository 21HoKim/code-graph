/**
 * scripts/lint/text.mjs: excuses that say why, nothing private in what is published, titles of commits.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bareExcuses, privateIn, titleProblem, wordsOf } from '../scripts/lint/text.mjs';

describe('lint: excuses', () => {
  // (each put together here, so that the lint does not read them as excuses of this file)
  const no = 'NO' + 'LINT';
  const ox = 'oxlint-' + 'disable-next-line';
  const cases: [file: string, bare: string[], whole: string[]][] = [
    ['a.py', ['x = 1  # noqa', 'x = 1  # noqa: F401', 'x = 1  # novermin'], ['x = 1  # noqa: F401, E9 - kept for the type', 'x = 1  # novermin - after a version check']],
    ['a.ts', [`// ${ox}`, `// ${ox} eslint/eqeqeq`, '// @ts-' + 'ignore: no'], [`// ${ox} eslint/eqeqeq -- null and undefined alike`, '// @ts-' + 'expect-error the wrong type on purpose']],
    ['a.c', [`f(); // ${no}`, `f(); // ${no}(bugprone-x)`], [`f(); // ${no}(bugprone-x): checked above`, `// ${no}END(bugprone-x)`]],
    ['a.yml', ['# zizmor: ignore[x]', '# shellcheck disable=SC1'], ['# zizmor: ignore[x] pushes with it', '# shellcheck disable=SC1 # split on purpose']],
  ];
  for (const [file, bare, whole] of cases) {
    it(`${file}: the rule and the reason`, () => {
      assert.deepEqual(bareExcuses(file, [...bare, ...whole].join('\n')).map((f) => f.line), bare.map((_, i) => i + 1));
    });
  }
});

describe('lint: nothing private', () => {
  it("paths of a home folder, but a made-up one's", () => {
    const text = ['/home/' + 'jdoe/app', '/Users/' + 'jdoe', 'C:\\Users\\' + 'jdoe\\x', '/home/me/ws', '/Users/me/Library', 'https://example.com/home/page', '/home/<you>/x'];
    assert.deepEqual(privateIn(text.join('\n')).map((f) => f.line), [1, 2, 3]);
  });

  it('your own words, which the message does not repeat', () => {
    const words = wordsOf('# of a private project\n\nBlueHeron\n');
    const found = privateIn('a\nnamespace blueheron {', words);
    assert.deepEqual(found.map((f) => f.line), [2]);
    assert.doesNotMatch(found[0].message, /blueheron/i);
  });

  it('titles of commits: the area, a colon, what is true now', () => {
    for (const t of ['Python: a call gets its wire', 'Run & Trace: a run ends', 'CI: the tests run once', 'Merge pull request #1: x', 'Revert "x"']) assert.equal(titleProblem(t), undefined, t);
    for (const t of ['fix: a call', 'feat(python): a call', 'WIP', 'Update cpp.ts']) assert.ok(titleProblem(t), t);
  });
});
