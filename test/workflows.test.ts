/**
 * The checks a pull request into main needs are named in three places that GitHub does not compare: the ruleset
 * (.github/rulesets/main.json), the jobs that run them (.github/workflows/) and the script that reports them on the
 * changelog pull request of a release (.github/scripts/changelog-pr.sh). A check required but never reported leaves a
 * pull request waiting for good, so the three say the same.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

const GITHUB = path.resolve(__dirname, '..', '.github');
const read = (...rel: string[]) => fs.readFileSync(path.join(GITHUB, ...rel), 'utf8').replace(/\r\n/g, '\n');

/** The names of a workflow's jobs as checks show them, and whether it can be started on a branch by hand. */
function workflow(file: string): { jobs: string[]; byHand: boolean } {
  const text = read('workflows', file);
  const jobs = [...text.slice(text.indexOf('\njobs:\n')).matchAll(/^ {4}name: (.+)$/gm)].map((m) => m[1]);
  return { jobs, byHand: /^ {2}workflow_dispatch:/m.test(text) };
}

interface Ruleset {
  rules: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[];
}

const required = (JSON.parse(read('rulesets', 'main.json')) as Ruleset).rules
  .flatMap((r) => r.parameters?.required_status_checks ?? [])
  .map((c) => c.context)
  .sort();

/** changelog-pr.sh: `declare -A checks=([ci.yml]="test lint ui" [visual.yml]="visual" …)`. */
const reported = [...(/^declare -A checks=\((.+)\)$/m.exec(read('scripts', 'changelog-pr.sh'))?.[1] ?? '').matchAll(/\[([\w.-]+)\]="([^"]+)"/g)].map(
  ([, file, names]) => ({ file, checks: names.split(' ') }),
);

describe('the checks a pull request into main needs', () => {
  it('are reported on the changelog pull request of a release, every one', () => {
    assert.ok(required.length >= 5, `the ruleset requires ${required.join(', ')}`);
    assert.deepEqual(reported.flatMap((r) => r.checks).sort(), required);
  });

  for (const { file, checks } of reported) {
    it(`${file}: runs ${checks.join(', ')}, on a branch it is started on too`, () => {
      const { jobs, byHand } = workflow(file);
      assert.deepEqual(checks.filter((c) => !jobs.includes(c)), [], `jobs of ${file}: ${jobs.join(', ')}`);
      assert.ok(byHand, `${file} has workflow_dispatch, which changelog-pr.sh starts it with`);
    });
  }
});

describe('the checks of a pull request', () => {
  const files = fs.readdirSync(path.join(GITHUB, 'workflows'));

  it('run once for a commit: a workflow of pull requests starts on a push to main alone', () => {
    for (const file of files) {
      const on = /\non:\n([\s\S]+?)\n(?=\S)/.exec(read('workflows', file))?.[1] ?? '';
      if (!/^ {2}pull_request:/m.test(on) || !/^ {2}push:/m.test(on)) continue;
      assert.match(on, /^ {2}push:\n {4}branches: \[main\]$/m, file);
    }
  });

  it('use one version of an action everywhere', () => {
    const uses = new Set(files.flatMap((f) => [...read('workflows', f).matchAll(/uses: ([\w/-]+@\w+ # \S+)/g)].map((m) => m[1])));
    const actions = [...uses].map((u) => u.slice(0, u.indexOf('@')));
    assert.ok(actions.length);
    assert.deepEqual(actions.sort(), [...new Set(actions)].sort(), [...uses].join('\n'));
  });

  it('that a label lets pass: CONTRIBUTING.md says how the label is made', () => {
    const labels = files.flatMap((f) => [...read('workflows', f).matchAll(/labels\.\*\.name, '([\w-]+)'/g)].map((m) => m[1]));
    assert.ok(labels.length >= 2, labels.join(', '));
    const guide = fs.readFileSync(path.join(GITHUB, '..', 'CONTRIBUTING.md'), 'utf8');
    for (const label of labels) assert.ok(guide.includes(`gh label create ${label} `), label);
  });
});
