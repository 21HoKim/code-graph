/**
 * This repository's lint rules (scripts/lint/rules/, run by `npm run lint`), the lint baseline and the counts of work.
 *
 * Each rule has its cases in test/lint/, in files named after it (`name-table.ts`, `name-table.mjs`; with a word
 * between, where the rule goes by the file's name: `lang-branch.python.ts`): a line the rule must report ends in
 * `// reported`, and every other line is one it must leave alone. Oxlint runs on them with these rules alone turned
 * on, the way .oxlintrc.json loads them. A line that a rule reports in the tests as well, where .oxlintrc.json gives
 * it options of their own, ends in `// reported in the tests too`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { compare, lowered, withRule, type BaselineJson, type Finding } from '../scripts/lint/baseline.mjs';
import { compareWork, loweredWork, sizesOf, type WorkJson } from '../scripts/lint/work.mjs';

const ROOT = path.resolve(__dirname, '..');
const LINT = path.join(ROOT, 'scripts', 'lint');
const CASES = path.join(ROOT, 'test', 'lint');
const MARK = /\/\/ reported(?: in the tests too)?$/;
const MARK_IN_TESTS = /\/\/ reported in the tests too$/;
const ruleOf = (file: string): string => file.slice(0, file.indexOf('.'));

const rules = fs
  .readdirSync(path.join(LINT, 'rules'))
  .filter((f) => f.endsWith('.mjs'))
  .map((f) => f.slice(0, -'.mjs'.length))
  .sort();

interface Report {
  file: string;
  line: number;
  code: string;
}

interface OxlintJson {
  diagnostics: { code: string; filename: string; message: string; labels?: { span: { line: number } }[] }[];
}

/** The lines of a case file that end in `mark`. */
const markedLines = (file: string, mark: RegExp): number[] =>
  fs
    .readFileSync(path.join(CASES, file), 'utf8')
    .split(/\r?\n/)
    .flatMap((l, i) => (mark.test(l) ? [i + 1] : []));

/** What Oxlint reports on the cases with this repository's rules alone, each as `on` sets it. */
function lintCases(on: Record<string, unknown>): Report[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-lint-'));
  try {
    const config = path.join(dir, '.oxlintrc.json');
    fs.writeFileSync(config, JSON.stringify({ plugins: [], categories: { correctness: 'off' }, jsPlugins: [path.join(LINT, 'plugin.mjs')], rules: on }));
    const oxlint = path.join(ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint');
    const r = spawnSync(process.execPath, [oxlint, '--config', config, '--format', 'json', CASES], { cwd: ROOT, encoding: 'utf8' });
    assert.ok(r.stdout.trim().startsWith('{'), `oxlint ran: ${r.stderr || r.stdout}`);
    const out = JSON.parse(r.stdout) as OxlintJson;
    return out.diagnostics.map((d) => ({ file: path.basename(d.filename), line: d.labels?.[0]?.span.line ?? 0, code: d.code }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("the repository's lint rules", () => {
  let reports: Report[] = [];
  before(() => {
    reports = lintCases(Object.fromEntries(rules.map((r) => [`codegraph/${r}`, 'error'])));
  });

  for (const rule of rules) {
    it(`${rule}: reports the lines marked, and only those`, () => {
      const files = fs.readdirSync(CASES).filter((f) => ruleOf(f) === rule);
      assert.ok(files.length, `the cases of ${rule}: test/lint/${rule}.ts (or .mjs)`);
      assert.ok(files.some((f) => markedLines(f, MARK).length), `${rule}: at least one line to report`);
      for (const f of files) {
        const marked = markedLines(f, MARK);
        const found = reports.filter((r) => r.file === f);
        assert.deepEqual(new Set(found.map((r) => r.code)), new Set(marked.length ? [`codegraph(${rule})`] : []), `${f}: reported by ${rule} alone`);
        assert.deepEqual(
          found.map((r) => r.line).sort((a, b) => a - b),
          marked,
          `${f}: the lines reported, once each`,
        );
      }
    });
  }

  it('lang-branch in the tests: reports what decides by a name, not the names a test tries', () => {
    const found = lintCases({ 'codegraph/lang-branch': ['error', { only: 'branches' }] });
    for (const f of fs.readdirSync(CASES).filter((x) => ruleOf(x) === 'lang-branch')) {
      assert.deepEqual(found.filter((r) => r.file === f).map((r) => r.line).sort((a, b) => a - b), markedLines(f, MARK_IN_TESTS), f);
    }
  });

  it('every rule is in the plugin and turned on, and every case file has its rule', () => {
    const plugin = fs.readFileSync(path.join(LINT, 'plugin.mjs'), 'utf8');
    const config = fs.readFileSync(path.join(ROOT, '.oxlintrc.json'), 'utf8');
    for (const rule of rules) {
      assert.ok(plugin.includes(`'./rules/${rule}.mjs'`) && plugin.includes(`'${rule}':`), `${rule} in scripts/lint/plugin.mjs`);
      assert.ok(config.includes(`"codegraph/${rule}": "error"`), `${rule} turned on in .oxlintrc.json`);
    }
    for (const f of fs.readdirSync(CASES)) assert.ok(rules.includes(ruleOf(f)), `test/lint/${f}: named after a rule`);
  });
});

describe('lint baseline', () => {
  const finding = (rule: string, file: string, line = 1): Finding => ({ rule, file, line, column: 1, message: 'm' });
  const base: BaselineJson = { $comment: 'note', 'x/old': { 'src/a.ts': 2, 'src/b.ts': 1 } };

  it('passes when every file has as many findings as counted', () => {
    assert.deepEqual(compare([finding('x/old', 'src/a.ts', 1), finding('x/old', 'src/a.ts', 9), finding('x/old', 'src/b.ts')], base), { grown: [], shrunk: [] });
  });

  it('fails on a finding more than counted, showing all of that rule in that file', () => {
    const findings = [finding('x/old', 'src/a.ts', 1), finding('x/old', 'src/a.ts', 5), finding('x/old', 'src/a.ts', 9), finding('x/old', 'src/b.ts')];
    const { grown, shrunk } = compare(findings, base);
    assert.deepEqual(
      grown.map((g) => [g.rule, g.file, g.count, g.allowed, g.findings.map((f) => f.line)]),
      [['x/old', 'src/a.ts', 3, 2, [1, 5, 9]]],
    );
    assert.deepEqual(shrunk, []);
  });

  it('fails on a finding of a rule or in a file the baseline does not have', () => {
    const findings = [finding('x/old', 'src/a.ts'), finding('x/old', 'src/a.ts'), finding('x/old', 'src/b.ts'), finding('x/old', 'src/c.ts'), finding('y/new', 'src/a.ts')];
    assert.deepEqual(
      compare(findings, base).grown.map((g) => [g.rule, g.file, g.allowed]),
      [
        ['x/old', 'src/c.ts', 0],
        ['y/new', 'src/a.ts', 0],
      ],
    );
  });

  it('fails on fewer findings than counted, until the baseline is lowered', () => {
    const findings = [finding('x/old', 'src/a.ts')];
    assert.deepEqual(
      compare(findings, base).shrunk.map((s) => [s.file, s.allowed, s.count]),
      [
        ['src/a.ts', 2, 1],
        ['src/b.ts', 1, 0],
      ],
    );
    const low = lowered(base, findings);
    assert.deepEqual(low, { $comment: 'note', 'x/old': { 'src/a.ts': 1 } }, 'a file without findings leaves the baseline');
    assert.deepEqual(compare(findings, low), { grown: [], shrunk: [] });
  });

  it('never raises a count nor adds a file or rule when lowering', () => {
    const findings = ['src/a.ts', 'src/a.ts', 'src/a.ts', 'src/b.ts', 'src/b.ts', 'src/c.ts'].map((f) => finding('x/old', f));
    assert.deepEqual(lowered(base, [...findings, finding('y/new', 'src/a.ts')]), base);
  });

  it('counts a rule it does not have yet, once', () => {
    const findings = [finding('y/new', 'src/z.ts'), finding('y/new', 'src/z.ts'), finding('y/new', 'src/a.ts')];
    assert.deepEqual(withRule(base, findings, 'y/new'), { ...base, 'y/new': { 'src/a.ts': 1, 'src/z.ts': 2 } });
    assert.equal(withRule(base, findings, 'x/old'), undefined, 'a rule the baseline has only ever comes down');
  });

  it('keeps files named like built-in object properties', () => {
    const json = JSON.parse('{ "x/old": { "__proto__": 1, "constructor": 1 } }') as BaselineJson;
    const findings = [finding('x/old', 'constructor'), finding('x/old', 'toString')];
    const { grown, shrunk } = compare(findings, json);
    assert.deepEqual([grown.map((g) => g.file), shrunk.map((s) => s.file)], [['toString'], ['__proto__']]);
    assert.deepEqual(JSON.stringify(lowered(json, findings)), '{"x/old":{"constructor":1}}');
  });
});

describe('counts of work', () => {
  const json: WorkJson = { $comment: 'note', small: { pan: 0, sheet: 100 }, large: { sheet: 1000 } };
  const keys = (rows: { of: string; what: string }[]) => rows.map((r) => `${r.of} ${r.what}`);

  it('pass as they are, and a little off', () => {
    for (const sheet of [100, 104, 91]) assert.deepEqual(compareWork({ small: { pan: 0, sheet }, large: { sheet: 1000 } }, json), { grown: [], shrunk: [], fresh: [] });
  });

  it('fail when one grows: from nothing at all, the smallest', () => {
    const { grown } = compareWork({ small: { pan: 0.1, sheet: 106 }, large: { sheet: 1000 } }, json);
    assert.deepEqual(keys(grown), ['small pan', 'small sheet']);
  });

  it('fail when one falls, until it is lowered; none is raised', () => {
    const now = { small: { pan: 0, sheet: 80 }, large: { sheet: 1040 } };
    assert.deepEqual(keys(compareWork(now, json).shrunk), ['small sheet']);
    const low = loweredWork(json, now);
    assert.deepEqual(low, { $comment: 'note', small: { pan: 0, sheet: 80 }, large: { sheet: 1000 } });
    assert.deepEqual(compareWork(now, low), { grown: [], shrunk: [], fresh: [] });
  });

  it('fail on one that is new or gone, until written down', () => {
    const now = { small: { pan: 0, sheet: 100, zoom: 3 } };
    const { fresh, shrunk } = compareWork(now, json);
    assert.deepEqual([keys(fresh), keys(shrunk)], [['small zoom'], ['large sheet']]);
    assert.deepEqual(loweredWork(json, now), { $comment: 'note', small: { pan: 0, sheet: 100, zoom: 3 } });
  });

  it('steps: the calls of functions, and the turns of a loop after the first, on whichever machine', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-steps-'));
    try {
      const bundle = path.join(dir, 'tasks.cjs');
      fs.writeFileSync(
        bundle,
        `const add = (a, b) => a + b;
const sum = (n) => { let s = 0; for (let i = 0; i < n; i++) { if (i % 2) s++; for (let k = 0; k < 3; k++) s = add(s, k); } return s; };
exports.tasks = async function* (name) {
  yield { of: name, what: 'calls', run: () => { for (const x of Array(5000).fill(1)) add(x, x); } };
  yield { of: name, what: 'loops in loops', run: () => sum(10000) };
  yield { of: name, what: 'one call', run: () => {} };
  yield { of: name, what: 'its variables', run: () => { for (const v of Object.keys(process.env)) add(v, v); } };
};
`,
      );
      const steps = (env: NodeJS.ProcessEnv) => {
        const r = spawnSync(process.execPath, ['--no-opt', path.join(ROOT, 'scripts', 'lint', 'steps.mjs'), bundle, 'made up'], { encoding: 'utf8', env });
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout) as Record<string, Record<string, number>>;
      };
      const counted = steps(process.env);
      // 5,000 calls and as many turns; 10,000 turns, in each of them two more of the inner loop and three calls
      const { calls, 'loops in loops': loops, 'one call': one } = counted['made up'];
      assert.deepEqual([calls, loops, one], [10, 60, 0.001]);
      const others = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`npm_made_up_${i}`, 'x']));
      assert.deepEqual(steps({ ...process.env, ...others }), counted);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sizes: every file that ships, the tracers together', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sizes-'));
    try {
      fs.mkdirSync(path.join(dir, 'runtime', 'c'), { recursive: true });
      for (const [file, bytes] of Object.entries({ 'main.js': 1540, 'main.js.map': 9000, 'main.js.LEGAL.txt': 100, 'runtime/a.py': 1000, 'runtime/c/b.c': 2000 })) fs.writeFileSync(path.join(dir, file), 'x'.repeat(bytes));
      assert.deepEqual(sizesOf(dir), { 'main.js': 1.5, runtime: 3 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
