/**
 * `npm run lint`: every lint check of the repository, as the `lint` job in CI runs them (.github/workflows/ci.yml).
 *
 *   npm run lint                             every check
 *   npm run lint -- --lower-baseline         after fixing old findings, lower their counts in scripts/lint/baseline.json
 *   npm run lint -- --baseline-rule <rule>   a rule new to the repository starts from what it finds (baseline.mjs)
 *
 * The checks run one after another and each is reported, also after one fails:
 *   versions    TypeScript and oxlint-tsgolint are a pair (`checkVersions`)
 *   ui types    the type check of the browser tests (test/ui/tsconfig.json; `npm run typecheck` checks the rest)
 *   oxlint      Oxlint with its type-aware rules and this repository's rules (scripts/lint/rules/), as .oxlintrc.json
 *               sets them, against the baseline (scripts/lint/baseline.mjs)
 *   ruff        the Python (ruff.toml)
 *   vermin      the Python tracer runs on Python 3.8, the oldest one it supports
 *   shellcheck  the shell scripts
 *   actionlint  the workflows and the shell in their steps
 * A tool that is not installed is skipped with a note; in CI (`CI` set) that fails instead. The Python-side tools
 * install with `python -m pip install -r scripts/lint/requirements.txt`, at the versions CI uses.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, lowered, withRule } from './baseline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE = path.join(ROOT, 'scripts', 'lint', 'baseline.json');
const REQUIREMENTS = 'scripts/lint/requirements.txt';
/** The Python that runs inside the user's program, on the user's Python (README: 3.8+). */
const TRACER = ['runtime/python'];
const OLDEST_PYTHON = '3.8';

const args = process.argv.slice(2);
const inCI = Boolean(process.env.CI);
/** GitHub Actions shows `::error` lines as notes on the lines of the pull request. */
const inActions = process.env.GITHUB_ACTIONS === 'true';

/** One check's outcome: passed, failed, or skipped (the tool is not installed). */
const results = [];

/** Runs a command in the repository; `missing` true when the program is not installed. */
function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', missing: r.error?.code === 'ENOENT', error: r.error };
}

/** Runs a script of an npm package installed here with this Node, which works the same on every platform. */
function runPackage(pkg, bin, argv, opts) {
  return run(process.execPath, [path.join(ROOT, 'node_modules', pkg, bin), ...argv], opts);
}

function packageVersion(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
}

/** The version of an installed tool, as its `--version` says it, or undefined when it is not installed. */
function toolVersion(cmd) {
  const r = run(cmd, ['--version']);
  return r.missing ? undefined : (/(?<!\d)\d+(?:\.\d+)+/.exec(r.stdout + r.stderr)?.[0] ?? '?');
}

/** The version of a Python tool that requirements.txt pins. */
function pinned(name) {
  const text = fs.readFileSync(path.join(ROOT, REQUIREMENTS), 'utf8');
  return new RegExp(`^${name}==(\\S+)`, 'm').exec(text)?.[1];
}

/** Escapes text for a GitHub Actions workflow command (`::error ...::text`). */
function escapeData(s) {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeProperty(s) {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

/** A note on a line of the pull request, when running in GitHub Actions. */
function annotate(file, line, column, title, message) {
  if (inActions) console.log(`::error file=${escapeProperty(file)},line=${line},col=${column},title=${escapeProperty(title)}::${escapeData(message)}`);
}

/** Runs a check: `fn` returns 'pass', 'fail' or a note on why it was skipped. */
function check(name, fn) {
  console.log(`\n── ${name}`);
  const t0 = Date.now();
  const outcome = fn();
  const ms = Date.now() - t0;
  const skipped = outcome !== 'pass' && outcome !== 'fail';
  if (skipped) console.log(`skipped: ${outcome}`);
  results.push({ name, outcome: skipped ? 'skip' : outcome, note: skipped ? outcome : '', ms });
}

/** A tool that is not installed: skipped with how to install it; a failure in CI, where every tool must run. */
function notInstalled(tool, how) {
  return `${tool} is not installed (${how})`;
}

/**
 * oxlint-tsgolint reads the types with a TypeScript of its own, so it must be the one made for the repository's
 * TypeScript, or the lint and the build would see the code differently. Its version says which: 7.0.2009 is made for
 * TypeScript 7.0.2 (major and minor the same, the patch times 1000 plus its own build). Update both in one change.
 */
function checkVersions() {
  const ts = packageVersion(path.join(ROOT, 'node_modules', 'typescript'));
  const tsgolint = packageVersion(path.join(ROOT, 'node_modules', 'oxlint-tsgolint'));
  const [, a, b, c] = /^(\d+)\.(\d+)\.(\d+)/.exec(ts) ?? [];
  const [, x, y, z] = /^(\d+)\.(\d+)\.(\d+)/.exec(tsgolint) ?? [];
  const madeFor = `${x}.${y}.${Math.floor(Number(z) / 1000)}`;
  console.log(`typescript ${ts}, oxlint-tsgolint ${tsgolint} (made for TypeScript ${madeFor}), oxlint ${packageVersion(path.join(ROOT, 'node_modules', 'oxlint'))}`);
  if (madeFor === `${a}.${b}.${c}`) return 'pass';
  const from = Number(c) * 1000;
  console.log(`oxlint-tsgolint ${tsgolint} is made for TypeScript ${madeFor}, but the repository has ${ts}.`);
  console.log(`Install the oxlint-tsgolint made for ${ts}, a version from ${a}.${b}.${from} to ${a}.${b}.${from + 999}.`);
  return 'fail';
}

function checkUiTypes() {
  if (!fs.existsSync(path.join(ROOT, 'test', 'ui', 'node_modules', '@playwright', 'test'))) {
    return notInstalled("the browser tests' packages", 'npm ci in test/ui');
  }
  const r = runPackage('typescript', 'bin/tsc', ['--noEmit', '-p', 'test/ui'], { stdio: 'inherit' });
  return r.status === 0 ? 'pass' : 'fail';
}

/** `typescript(no-unsafe-argument)` as .oxlintrc.json writes it: `typescript/no-unsafe-argument`. */
function ruleName(code) {
  const m = /^([\w-]+)\((.+)\)$/.exec(code ?? '');
  return m ? `${m[1]}/${m[2]}` : code || 'oxlint';
}

function oxlintFindings() {
  const r = runPackage('oxlint', 'bin/oxlint', ['--format', 'json']);
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    return undefined;
  }
  const findings = out.diagnostics.map((d) => ({
    rule: ruleName(d.code),
    file: d.filename.split(path.sep).join('/'),
    line: d.labels?.[0]?.span.line ?? 1,
    column: d.labels?.[0]?.span.column ?? 1,
    message: d.message,
    help: d.help,
  }));
  console.log(`${out.number_of_rules} rules on ${out.number_of_files} files`);
  return findings;
}

function printFinding(f, indent = '  ') {
  console.log(`${indent}${f.file}:${f.line}:${f.column}  ${f.rule}  ${f.message}`);
  if (f.help) console.log(`${indent}    ${f.help}`);
}

function checkOxlint() {
  const findings = oxlintFindings();
  if (!findings) return 'fail';
  let json = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : {};
  const write = (next) => {
    json = next;
    fs.writeFileSync(BASELINE, JSON.stringify(json, null, 2) + '\n');
  };
  const asked = args.indexOf('--baseline-rule');
  if (asked >= 0) {
    const rule = args[asked + 1];
    const next = rule ? withRule(json, findings, rule) : undefined;
    if (!next) {
      console.log(rule ? `the baseline has ${rule} already: its counts only come down` : '--baseline-rule needs the rule, as .oxlintrc.json writes it');
      return 'fail';
    }
    write(next);
    console.log(`the baseline counts what ${rule} finds now`);
  }
  if (args.includes('--lower-baseline')) write(lowered(json, findings));

  const { grown, shrunk } = compare(findings, json);
  const old = findings.length - grown.reduce((n, g) => n + g.count, 0);
  console.log(`${findings.length} findings, ${old} of them counted in the baseline`);
  for (const g of grown) {
    if (g.allowed === 0) {
      for (const f of g.findings) printFinding(f);
    } else {
      console.log(`  ${g.file}: ${g.count} findings of ${g.rule} where the baseline counts ${g.allowed}, so ${g.count - g.allowed} of these are new:`);
      for (const f of g.findings) printFinding(f, '    ');
    }
    for (const f of g.findings) annotate(f.file, f.line, f.column, f.rule, f.message + (f.help ? `\n${f.help}` : ''));
  }
  if (grown.length) {
    console.log('Fix what is new. Where a rule is wrong about a line, excuse it there with the reason:');
    console.log('  // oxlint-disable-next-line <rule> -- <why the rule does not apply here>');
  }
  if (shrunk.length) {
    console.log('Fewer findings than the baseline counts, which is good: lower it with `npm run lint -- --lower-baseline`.');
    for (const s of shrunk) console.log(`  ${s.file}  ${s.rule}  ${s.allowed} → ${s.count}`);
  }
  return grown.length || shrunk.length ? 'fail' : 'pass';
}

/** Says which version of a Python-side tool runs, and when it is not the one CI uses (its package's version). */
function pythonTool(cmd, pipName = cmd) {
  const version = toolVersion(cmd);
  if (!version) return undefined;
  const want = pinned(pipName);
  const same = !want || want === version || want.startsWith(version + '.');
  console.log(`${cmd} ${version}${same ? '' : `  (CI uses ${pipName} ${want}, so what it finds can differ)`}`);
  return version;
}

const PIP = `python -m pip install -r ${REQUIREMENTS}`;

function checkRuff() {
  if (!pythonTool('ruff')) return notInstalled('ruff', PIP);
  const r = run('ruff', ['check', '--output-format', inActions ? 'github' : 'concise'], { stdio: 'inherit' });
  return r.status === 0 ? 'pass' : 'fail';
}

/**
 * vermin finds what needs a newer Python than the oldest supported. Its parsable format is used since, in its usual
 * one, a file whose versions it cannot combine (a false positive, such as a `str.decode` it believes to see) passes
 * without being checked. A line that only runs on a newer Python, after a version check, is excused with
 * `# novermin - <why>`; on a method's `def` line that does not cover the method, so each such line takes one.
 */
function checkVermin() {
  if (!pythonTool('vermin')) return notInstalled('vermin', PIP);
  const r = run('vermin', ['--format', 'parsable', '--violations', '--no-tips', `-t=${OLDEST_PYTHON}-`, ...TRACER]);
  // `file:line:column:python2:python3:feature`; the last lines sum up, without a line
  const hits = r.stdout.split('\n').filter((l) => /^.+:\d+:\d*:/.test(l));
  for (const l of hits) {
    const [, file, line, , , py3, feature] = /^(.+):(\d+):(\d*):([^:]*):([^:]*):(.*)$/.exec(l) ?? [];
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const message = `${feature} needs Python ${py3}, older than ${OLDEST_PYTHON} is not supported`.replace(/needs Python !3/, 'is Python 2 only');
    console.log(`  ${rel}:${line}  ${message}`);
    annotate(rel, line, 1, 'vermin', message);
  }
  if (r.status === 0) return 'pass';
  if (!hits.length) process.stdout.write(r.stdout + r.stderr);
  console.log(`The tracer runs on Python ${OLDEST_PYTHON} and later: use what ${OLDEST_PYTHON} has, or check the version first and excuse that line.`);
  return 'fail';
}

/** The files git has of a pattern, relative to the repository. */
function gitFiles(pattern) {
  const r = run('git', ['ls-files', '-z', '--', pattern]);
  return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}

function checkShellcheck() {
  if (!pythonTool('shellcheck', 'shellcheck-py')) return notInstalled('shellcheck', PIP);
  const files = gitFiles('*.sh');
  if (!files.length) return 'pass';
  const r = run('shellcheck', ['--format', 'gcc', ...files], { stdio: 'inherit' });
  return r.status === 0 ? 'pass' : 'fail';
}

function checkActionlint() {
  if (!pythonTool('actionlint', 'actionlint-py')) return notInstalled('actionlint', PIP);
  // without ShellCheck it would pass over the shell in the steps without a word
  if (!toolVersion('shellcheck')) return notInstalled('shellcheck, which actionlint runs on the steps', PIP);
  const r = run('actionlint', ['-shellcheck', 'shellcheck'], { stdio: 'inherit' });
  return r.status === 0 ? 'pass' : 'fail';
}

check('versions', checkVersions);
check('ui types', checkUiTypes);
check('oxlint', checkOxlint);
check('ruff', checkRuff);
check('vermin', checkVermin);
check('shellcheck', checkShellcheck);
check('actionlint', checkActionlint);

console.log('\n── lint');
for (const r of results) {
  const mark = r.outcome === 'pass' ? '✓' : r.outcome === 'fail' ? '✗' : '–';
  console.log(`${mark} ${r.name.padEnd(11)} ${(r.ms / 1000).toFixed(1).padStart(5)} s${r.note ? `  ${r.note}` : ''}`);
}
const failed = results.filter((r) => r.outcome === 'fail' || (r.outcome === 'skip' && inCI));
if (failed.length && results.some((r) => r.outcome === 'skip' && inCI)) console.log('In CI every check must run.');
process.exit(failed.length ? 1 : 0);
