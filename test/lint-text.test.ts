/**
 * scripts/lint/text.mjs: excuses that say why, nothing private in what is published, titles of commits. And the
 * functions the tracers may not use, which Ruff (ruff.toml) and clang-tidy (runtime/c/.clang-tidy) report.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { bareExcuses, privateIn, titleProblem, wordsOf } from '../scripts/lint/text.mjs';

const ROOT = path.resolve(__dirname, '..');
const installed = (cmd: string) => spawnSync(cmd, ['--version']).status === 0;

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

describe('lint: what the tracers may not use', () => {
  const file = (t: TestContext, name: string, text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lint-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };

  it('Python: what the program would notice, or hung it', { skip: !installed('ruff') && 'Ruff is not installed (scripts/lint/requirements.txt)' }, (t) => {
    const f = file(t, 'a.py', 'import sys\nimport threading\n\nthreading.current_thread()\nsys.setswitchinterval(1)\nthreading.get_ident()\n');
    const r = spawnSync('ruff', ['check', '--no-cache', '--config', path.join(ROOT, 'ruff.toml'), '--output-format', 'concise', f], { encoding: 'utf8' });
    assert.deepEqual([...r.stdout.matchAll(/:(\d+):\d+: (\w+)/g)].map((m) => `${m[1]} ${m[2]}`), ['4 TID251', '5 TID251'], r.stdout + r.stderr);
  });

  it('C: a pause or a thread but the one way there is', { skip: !installed('clang-tidy') && 'clang-tidy is not installed (scripts/lint/requirements.txt)' }, (t) => {
    const f = file(t, 'a.c', '#include <pthread.h>\n#include <time.h>\nvoid *f(void *);\nvoid g(void) {\n  struct timespec t = {0, 1};\n  nanosleep(&t, 0);\n  pthread_t th;\n  pthread_create(&th, 0, f, 0);\n}\n');
    const r = spawnSync('clang-tidy', ['--quiet', `--config-file=${path.join(ROOT, 'runtime', 'c', '.clang-tidy')}`, f, '--'], { encoding: 'utf8' });
    assert.deepEqual([...r.stdout.matchAll(/:(\d+):\d+: error: .*\[bugprone-unsafe-functions/g)].map((m) => Number(m[1])), [6, 8], r.stdout + r.stderr);
  });
});
