/**
 * The checks of a pull request, run on this machine before the push: `./scripts/dev.mjs check` (dev.mjs calls
 * `checkCommit`), and what the hook before a push asks (.githooks/pre-push calls `pushed`).
 *
 * - What is checked is the last commit, checked out on its own with its packages installed afresh: a file that was never
 *   added, or a package only this checkout has, shows here and not in CI
 * - `CHECKS` says what is run, in order, and for which changes. A new job of the workflows gets its line there
 *   (test/checks.test.ts compares them)
 * - What passed is noted in the repository's `.git`, for the content of the commit: a second run does only what is
 *   left, a reworded commit needs none, and after a change only what the change calls for is checked again
 * - What this machine cannot run is said and left to CI
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { privateIn, titleProblem, wordsOf } from './lint/text.mjs';

const WINDOWS = process.platform === 'win32';
/** Where changes go; the one a commit left last is what it is compared with. */
const BASES = ['origin/main', 'origin/dev', 'upstream/main', 'upstream/dev'];
/** The lines of a failed check's output that are shown; its log has all of them. */
const SHOWN = 60;
/** What the checks leave beside their logs, and its name there. */
const REPORTS = [
  ['out/visual/report', 'visual'],
  ['test/ui/results', 'ui'],
  ['out/perf', 'perf'],
];
/** The commits whose results are kept. */
const KEPT = 50;

const text = (f) => /\.md$|^docs\/|^\.github\/ISSUE_TEMPLATE\//.test(f);
const code = (f) => !text(f);
const analysis = (f) => /^(src\/(core|shared)|runtime)\/|^src\/cli\.ts$|^test\/(host-perf|compare)\.mjs$|^package-lock\.json$/.test(f);
const view = (f) => /^src\/(webview|shared)\/|^src\/core\/analysis\/|^test\/ui\/(perf|demo|build-page)\.mjs$|^test\/compare\.mjs$|^package-lock\.json$/.test(f);
const python = (f) => /^(runtime|examples)\/python\/|^src\/core\/(runtime|docker|verify)\//.test(f);

/**
 * Every check: its name, the jobs of the workflows that run it, for which changed files (`of`; all without it), and
 * `run`, which resolves to true, false or a note on why this machine cannot run it (`Machine` has the commands).
 */
export const CHECKS = [
  { name: 'typecheck', jobs: ['test'], run: (m) => m.npm('run', 'typecheck') },
  { name: 'lint', jobs: ['lint'], run: async (m) => (await m.tools()) ?? m.run('npm', ['run', 'lint'], { shell: true, env: { PATH: m.toolsBin + path.delimiter + m.env.PATH } }) },
  { name: 'test', jobs: ['test'], run: (m) => m.npm('test') },
  { name: 'package', jobs: ['test'], of: code, run: (m) => m.npm('run', 'package', '--', '--out', 'out/check.vsix') },
  { name: 'ui', jobs: ['ui'], of: code, run: async (m) => (await m.browser()) ?? m.npx('test/ui', 'playwright', 'test') },
  { name: 'visual', jobs: ['visual'], of: code, run: async (m) => (await m.browser()) ?? visual(m) },
  { name: 'python 3.8', jobs: ['test (Python 3.8)'], of: python, run: (m) => olderPython(m, '3.8') },
  { name: 'python 3.11', jobs: ['test (Python 3.11)'], of: python, run: (m) => olderPython(m, '3.11') },
  { name: 'perf', jobs: ['perf'], of: analysis, run: async (m) => (await m.basePage()) && m.node('test/host-perf.mjs', m.base, '.', 'out/perf', ...m.meant('perf-change')) },
  {
    name: 'perf of the view',
    jobs: ['perf'],
    of: view,
    run: async (m) => (await m.browser()) ?? ((await m.basePage()) && m.node('test/ui/perf.mjs', 'out/before.html', 'out/after.html', 'out/perf', ...m.meant('perf-change'))),
  },
];

async function visual(m) {
  const shoot = (side) => m.node('test/ui/visual.mjs', 'shoot', `out/${side}.html`, `out/visual/${side}`);
  if (!(await m.basePage()) || !(await shoot('before')) || !(await shoot('after'))) return false;
  return m.node('test/ui/visual.mjs', 'compare', 'out/visual/before', 'out/visual/after', 'out/visual/report', ...m.meant('ui-change'));
}

/** The tests with an older Python as the `python3` they find: this machine's, or one that uv installed. */
async function olderPython(m, version) {
  if (WINDOWS) return 'the tests take the first Python of the PATH, which is exchanged by a link';
  const says = (cmd) => read(cmd, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])']);
  if (says('python3') === version) return true; // `test` ran with it
  const found = [`python${version}`, read('uv', ['python', 'find', version])].find((cmd) => cmd && says(cmd) === version);
  if (!found) return `no Python ${version} (\`uv python install ${version}\`)`;
  const bin = path.join(m.dir, 'out', `python-${version}`);
  fs.mkdirSync(bin, { recursive: true });
  const real = read(found, ['-c', 'import sys; print(sys.executable)']);
  for (const name of ['python3', 'python']) fs.symlinkSync(real, path.join(bin, name));
  return (await m.node('scripts/build.mjs', '--tests')) && m.run(process.execPath, ['scripts/test.mjs'], { env: { PATH: bin + path.delimiter + m.env.PATH } });
}

/** What a command prints, or undefined when it is not there or fails. */
function read(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

const git = (root, ...args) => read('git', args, root);

/** The files of a commit that are not as they were where it left the branch it goes to; undefined without such a branch. */
function changedSince(root, from, commit) {
  return from && git(root, 'diff', '--name-only', from, commit)?.split('\n').filter(Boolean);
}

/** Where a commit left the branch it goes to: of those branches' commits, the last one it has. */
function left(root, commit) {
  const from = BASES.map((b) => git(root, 'merge-base', b, commit)).filter(Boolean);
  const ahead = (c) => Number(git(root, 'rev-list', '--count', `${c}..${commit}`));
  return from.sort((a, b) => ahead(a) - ahead(b))[0];
}

/** The checks the changed files call for: every one when it is not known what changed. */
export const calledFor = (files) => CHECKS.filter((c) => !c.of || !files || files.some(c.of));

/**
 * What is wrong with the messages of the commits a branch adds, which are public the moment they are pushed and which no
 * workflow reads: a title without its area, something private. Looked at every time, as a new message is no new content.
 */
function messageProblems(root, from, commit) {
  const own = path.resolve(root, git(root, 'rev-parse', '--git-common-dir'), 'private-words');
  const words = fs.existsSync(own) ? wordsOf(fs.readFileSync(own, 'utf8')) : [];
  const commits = git(root, 'rev-list', ...(from ? [`${from}..${commit}`] : ['-1', commit]))?.split('\n').filter(Boolean) ?? [];
  return commits.flatMap((c) => {
    const text = git(root, 'log', '-1', '--format=%B', c);
    const title = titleProblem(text.split('\n')[0]);
    const problems = [...(title ? [title] : []), ...privateIn(text, words).map((f) => `line ${f.line}: ${f.message}`)];
    return problems.map((p) => `${git(root, 'log', '-1', '--format=%h %s', c)}\n  ${p}`);
  });
}

/** The notes on what passed, by the content (git's tree) of a commit: `{ tree: { check: 'passed' or why it was left } }`. */
function notes(root) {
  const file = path.resolve(root, git(root, 'rev-parse', '--git-common-dir') ?? '.git', 'code-graph-checks.json');
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // none yet
  }
  return {
    of: (tree) => all[tree] ?? {},
    trees: () => Object.keys(all),
    add(tree, check, outcome) {
      const { [tree]: old, ...rest } = all;
      all = Object.fromEntries([...Object.entries(rest).slice(1 - KEPT), [tree, { ...old, [check]: outcome }]]);
      fs.writeFileSync(file, JSON.stringify(all, null, 2) + '\n');
    },
  };
}

/** What passed for a commit's content, or for an earlier one, when nothing differs between the two that the check is for. */
function passedFor(root, results, tree) {
  const held = results.trees().flatMap((earlier) => {
    const files = changedSince(root, earlier, tree);
    return CHECKS.filter((c) => c.of && files && !files.some(c.of) && results.of(earlier)[c.name] === 'passed');
  });
  return { ...results.of(tree), ...Object.fromEntries(held.map((c) => [c.name, 'passed'])) };
}

/** A commit checked out in a folder of its own, and what the checks run there, each command's output in the check's log. */
class Machine {
  children = new Set();
  done = new Map();
  log = undefined;

  constructor(root, dir, from, meant) {
    this.root = root;
    this.dir = path.join(dir, 'commit');
    this.base = path.join(dir, 'base');
    this.from = from;
    this.meantLabels = meant;
    this.toolsDir = path.join(root, 'out', 'lint-tools');
    this.toolsBin = path.join(this.toolsDir, WINDOWS ? 'Scripts' : 'bin');
    // last on the PATH: the tests use the ShellCheck in it, not its Python
    this.env = { ...process.env, PATH: (process.env.PATH ?? '') + path.delimiter + this.toolsBin };
    // real containers, where there are any for Linux programs
    if (read('docker', ['info', '--format', '{{.OSType}}']) === 'linux') this.env.CODE_GRAPH_DOCKER_TEST = '1';
  }

  /** Runs a command to its end; true when it succeeded. */
  run(cmd, args, { cwd = this.dir, env = {}, shell = false } = {}) {
    fs.writeSync(this.log, `\n$ ${[cmd, ...args].join(' ')}\n`);
    return new Promise((resolve) => {
      const opts = { cwd, env: { ...this.env, ...env }, stdio: ['ignore', this.log, this.log] };
      // npm and npx are .cmd files on Windows, which only a shell starts
      const child = shell && WINDOWS ? spawn([cmd, ...args].map((a) => `"${a}"`).join(' '), { ...opts, shell: true }) : spawn(cmd, args, opts);
      this.children.add(child);
      child.on('error', (e) => {
        fs.writeSync(this.log, `${e.message}\n`);
        resolve(false);
      });
      child.on('close', (status) => {
        this.children.delete(child);
        resolve(status === 0);
      });
    });
  }

  node = (...args) => this.run(process.execPath, args);
  npm = (...args) => this.run('npm', args, { shell: true });
  npx = (folder, ...args) => this.run('npx', args, { shell: true, cwd: path.join(this.dir, folder) });
  meant = (label) => (this.meantLabels.includes(label) ? ['--allow'] : []);

  /** Does something once, however many checks need it. */
  once(name, fn) {
    if (!this.done.has(name)) this.done.set(name, fn());
    return this.done.get(name);
  }

  /** The commit's packages; the demo page is made before the browser tests' are there, as the workflows do it. */
  packages = () => this.once('packages', async () => (await this.npm('ci')) && (await this.npm('run', 'demo')) && this.run('npm', ['ci'], { shell: true, cwd: path.join(this.dir, 'test', 'ui') }));

  /** The commit's page for the comparisons, from a build like the base's (`package` leaves one for production). */
  page = () => this.once('page', async () => (await this.node('scripts/build.mjs')) && this.node('test/ui/build-page.mjs', '.', 'out/after.html'));

  /** The base built, and its page with this commit's data. */
  basePage = () =>
    this.once('base', async () => {
      if (!(await this.page())) return false;
      return (
        (await this.run('git', ['worktree', 'add', '--detach', this.base, this.from], { cwd: this.root })) &&
        (await this.run('npm', ['ci'], { shell: true, cwd: this.base })) &&
        (await this.run(process.execPath, ['scripts/build.mjs'], { cwd: this.base })) &&
        this.node('test/ui/build-page.mjs', this.base, 'out/before.html')
      );
    });

  /** The lint's Python-side tools at the versions CI uses, in out/; a note when there is no Python to install them with. */
  tools = () =>
    this.once('tools', async () => {
      const wanted = path.join(this.dir, 'scripts', 'lint', 'requirements.txt');
      const hash = createHash('sha256').update(fs.readFileSync(wanted)).digest('hex');
      const stamp = path.join(this.toolsDir, 'installed');
      if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === hash) return undefined;
      const py = ['python3', 'python'].find((cmd) => read(cmd, ['-c', 'import venv, ensurepip; print(1)']));
      if (!py) return 'no Python with venv, which the lint tools are installed with';
      const pip = path.join(this.toolsBin, 'python');
      const ok = (await this.run(py, ['-m', 'venv', '--clear', this.toolsDir])) && (await this.run(pip, ['-m', 'pip', 'install', '-q', '-r', wanted]));
      if (!ok) return 'the lint tools could not be installed (see the log)';
      fs.writeFileSync(stamp, hash);
      return undefined;
    });

  /** The browser of the browser tests: the one `CHROMIUM` names, Playwright's own, or the one of a shared folder of browsers. */
  browser = () =>
    this.once('browser', async () => {
      const shared = path.join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? '', 'chromium');
      if (this.env.CHROMIUM) return undefined;
      if (process.env.PLAYWRIGHT_BROWSERS_PATH && fs.statSync(shared, { throwIfNoEntry: false })?.isFile()) {
        this.env.CHROMIUM = shared;
        return undefined;
      }
      return (await this.npx('test/ui', 'playwright', 'install', 'chromium')) ? undefined : 'no browser (name one with CHROMIUM=<path>)';
    });
}

/** Runs the checks one after another, each reported also after one fails; false when one did. */
export async function runChecks(checks, machine, { logs, passed, note }) {
  fs.mkdirSync(logs, { recursive: true });
  const rows = [];
  for (const c of checks) {
    if (passed[c.name] === 'passed') {
      rows.push(`✓ ${c.name}  (passed before, nothing it is for changed)`);
      continue;
    }
    const file = path.join(logs, `${c.name.replace(/ /g, '-')}.log`);
    console.log(`\n── ${c.name}  (${path.relative(process.cwd(), file)})`);
    machine.log = fs.openSync(file, 'w');
    const t0 = Date.now();
    let outcome;
    try {
      outcome = await c.run(machine);
    } catch (e) {
      fs.writeSync(machine.log, `${e.stack}\n`);
      outcome = false;
    }
    fs.closeSync(machine.log);
    const took = `${Math.round((Date.now() - t0) / 1000)} s`;
    if (outcome === true) rows.push(`✓ ${c.name}  ${took}`);
    else if (outcome === false) {
      rows.push(`✗ ${c.name}  ${took}`);
      console.log(fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-SHOWN).join('\n'));
    } else rows.push(`○ ${c.name}  left to CI: ${outcome}`);
    if (outcome !== false) note(c.name, outcome === true ? 'passed' : `left to CI: ${outcome}`);
  }
  console.log(`\n── check\n${rows.join('\n')}`);
  return !rows.some((r) => r.startsWith('✗'));
}

/** Checks the last commit of the repository in `root`. `only`: the names of the checks to run; `meant`: the labels its pull request will have. */
export async function checkCommit(root, { only = [], meant = [] } = {}) {
  const unknown = only.find((n) => !CHECKS.some((c) => c.name === n));
  if (unknown !== undefined) {
    console.error(`Unknown check: ${unknown}. There are: ${CHECKS.map((c) => c.name).join(', ')}`);
    return false;
  }
  const commit = git(root, 'rev-parse', 'HEAD');
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  if (!commit || !tree) {
    console.error('There is no commit to check here.');
    return false;
  }
  if (git(root, 'status', '--porcelain')) console.log('What is not committed is not checked (`./scripts/dev.mjs quick` checks the files as they are).');
  // on the branch itself nothing is ahead: compared with the commit before
  let from = left(root, commit);
  if (from === commit) from = git(root, 'rev-parse', 'HEAD^1');
  const files = changedSince(root, from, commit);
  const checks = only.length ? CHECKS.filter((c) => only.includes(c.name)) : calledFor(files);
  const unfit = messageProblems(root, from, commit);
  if (unfit.length) {
    console.error(`The message of a commit (git commit --amend, git rebase -i):\n${unfit.join('\n')}`);
    return false;
  }
  const results = notes(root);
  const passed = passedFor(root, results, tree);
  const logs = path.join(root, 'out', 'checks');
  for (const [, kept] of REPORTS) fs.rmSync(path.join(logs, kept), { recursive: true, force: true });
  if (checks.every((c) => passed[c.name] === 'passed')) {
    console.log(`Passed before, and nothing changed since: ${checks.map((c) => c.name).join(', ')}`);
    return true;
  }
  console.log(`${git(root, 'log', '-1', '--format=%h %s')}\n${files ? `${files.length} files changed since ${from.slice(0, 7)}: ` : ''}${checks.map((c) => c.name).join(', ')}`);

  git(root, 'worktree', 'prune'); // of a run that was killed
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-check-')));
  const machine = new Machine(root, dir, from ?? commit, meant);
  const clean = () => {
    for (const child of machine.children) child.kill();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    git(root, 'worktree', 'prune');
  };
  const stop = () => {
    clean();
    process.exit(130);
  };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    const packages = { name: 'packages', run: async (m) => (await m.run('git', ['worktree', 'add', '--detach', m.dir, commit], { cwd: root })) && m.packages() };
    if (!(await runChecks([packages], machine, { logs, passed: {}, note() {} }))) return false;
    return await runChecks(checks, machine, { logs, passed, note: (check, outcome) => results.add(tree, check, outcome) });
  } finally {
    // the pictures, the page of a failed browser test and the numbers, for a look at what differs
    for (const [made, kept] of REPORTS) {
      const report = path.join(machine.dir, made);
      if (fs.existsSync(report)) fs.cpSync(report, path.join(logs, kept), { recursive: true });
    }
    process.off('SIGINT', stop).off('SIGTERM', stop);
    clean();
  }
}

/**
 * For the hook before a push: of the lines git gives it (`<local ref> <commit> <remote ref> <commit there>`), the commits
 * that no remote has yet and that are not ready, each with what is left to do.
 */
export function pushed(root, lines) {
  const results = notes(root);
  const missing = [];
  for (const line of lines) {
    const [, commit, ref] = line.split(' ');
    if (!commit || /^0+$/.test(commit) || !ref?.startsWith('refs/heads/')) continue; // a branch deleted, a tag
    if (git(root, 'branch', '-r', '--contains', commit)) continue;
    const done = passedFor(root, results, git(root, 'rev-parse', `${commit}^{tree}`));
    const from = left(root, commit);
    const checks = calledFor(changedSince(root, from, commit)).filter((c) => !done[c.name]).map((c) => c.name);
    if (checks.length) missing.push(`${git(root, 'log', '-1', '--format=%h %s', commit)}\n  not checked on this machine: ${checks.join(', ')}`);
    missing.push(...messageProblems(root, from, commit));
  }
  return missing;
}
