#!/usr/bin/env node
/**
 * The npm commands of everyday work on the repository, bundled: ./scripts/dev.mjs [step ...] [options]
 *
 *   install   build this checkout, package it and install it in the editor (what runs when no step is given)
 *   package   the same without the editor: only the .vsix, and how to install it (what ./build.sh runs)
 *   check     every check of a pull request that this machine can run, on the last commit (scripts/checks.mjs)
 *   quick     type check, lint and tests of the files as they are, every one reported also after one fails
 *   hooks     from now on, git stops the push of a commit that `check` did not pass
 *   try       build, then open a folder in an editor window that runs this checkout, nothing installed
 *
 * Steps run in the order given and stop at the first that fails: `./scripts/dev.mjs check install`. Those that work on
 * the files as they are first install the npm packages when package-lock.json changed since they were installed. On Windows:
 * `node scripts/dev.mjs`. A new step is a function in `STEPS`.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkCommit, pushed } from './checks.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { name: NAME, version: VERSION } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
/** The name `vsce package` gives the package, in the root of the repository. */
const VSIX = `${NAME}-${VERSION}.vsix`;
const NOT_FOUND = 127;

const USAGE = `Usage: ./scripts/dev.mjs [step ...] [options]     (Windows: node scripts/dev.mjs)

Steps, run in the order given (install when none is):
  install            build, package and install the extension in the editor
  package            build and package the extension, and say how to install it
  check              every check of a pull request that this machine can run, on the last commit
  quick              type check, lint and tests of the files as they are
  hooks              git stops the push of a commit that \`check\` did not pass
  try                build and open a folder with this checkout, nothing installed

Options:
  --editor <command> the editor's command (default: code), for example codium or cursor
  --folder <path>    the folder \`try\` opens (default: examples/cpp/router)
  --only <checks>    of \`check\`, these alone, for example ui,visual
  --ui-change        the look is meant to change: \`check\` lists the differences and passes
  --perf-change      the same for the speed
  -h, --help         this text`;

/**
 * Runs a command in a folder of the repository and returns its exit status. On Windows npm and the editors are `.cmd`
 * files, which only a shell starts, so the arguments are quoted for it.
 */
function run(cmd, args, dir = '.') {
  console.log(`\n$ ${dir === '.' ? '' : `(${dir}) `}${[cmd, ...args].join(' ')}`);
  const opts = { cwd: path.join(ROOT, dir), stdio: 'inherit' };
  const r =
    process.platform === 'win32'
      ? spawnSync([cmd, ...args].map((a) => `"${a}"`).join(' '), { ...opts, shell: true })
      : spawnSync(cmd, args, opts);
  if (r.error?.code === 'ENOENT') {
    console.error(`\`${cmd}\` is not on the PATH.`);
    return NOT_FOUND;
  }
  if (r.error) throw r.error;
  return r.status ?? 1;
}

/** Installs a folder's npm packages, unless they are those of its package-lock.json (npm notes what it installed last). */
function packages(dir = '.') {
  const time = (file) => fs.statSync(path.join(ROOT, dir, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (time('node_modules/.package-lock.json') >= time('package-lock.json')) return true;
  return run('npm', ['ci'], dir) === 0;
}

/** Runs the editor's command; says what to do when there is none. */
function editor(args) {
  const status = run(options.editor, args);
  if (status === NOT_FOUND) {
    console.error("Name your editor's command with --editor, or in VS Code run");
    console.error("\"Shell Command: Install 'code' command in PATH\" from the command palette (WSL: open a folder there from VS Code once).");
  }
  return status === 0;
}

/** Builds the package and says last, below all that npm and vsce print, which version it is and where. */
function vsix() {
  // `vsce package` makes the production build itself (`vscode:prepublish`)
  if (!packages() || run('npm', ['run', 'package']) !== 0) {
    console.error('\n✗ No package was built: the error is above.');
    return false;
  }
  console.log(`\n✓ CodeGraph ${VERSION} is built:\n  ${path.join(ROOT, VSIX)}`);
  return true;
}

/** Each step returns whether it succeeded. */
const STEPS = {
  install() {
    if (!vsix()) return false;
    if (!editor(['--install-extension', VSIX, '--force'])) {
      console.error(`\n✗ Not installed. The package is there: ${path.join(ROOT, VSIX)}`);
      return false;
    }
    console.log(`\n✓ CodeGraph ${VERSION} is installed. Reload the editor window to use it (Developer: Reload Window).`);
    return true;
  },

  package() {
    if (!vsix()) return false;
    console.log('\nInstall it from the Extensions view (… > Install from VSIX…), or with:');
    console.log(`  code --install-extension "${path.join(ROOT, VSIX)}" --force`);
    return true;
  },

  check() {
    const meant = ['ui-change', 'perf-change'].filter((label) => options[label]);
    return checkCommit(ROOT, { only: options.only?.split(',').map((s) => s.trim()), meant });
  },

  quick() {
    // the lint reads the types of the browser tests' packages
    if (!packages() || !packages('test/ui')) return false;
    const results = ['typecheck', 'lint', 'test'].map((script) => ({ script, ok: run('npm', ['run', script]) === 0 }));
    console.log('\n── quick');
    for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.script}`);
    return results.every((r) => r.ok);
  },

  hooks() {
    if (run('git', ['config', 'core.hooksPath', '.githooks']) !== 0) return false;
    console.log('\nA push now needs `./scripts/dev.mjs check` passed first. Off again: git config --unset core.hooksPath');
    return true;
  },

  /** What the hook before a push runs (.githooks/pre-push): git writes what is pushed on the standard input. */
  pushed() {
    const missing = pushed(ROOT, fs.readFileSync(0, 'utf8').split('\n').filter(Boolean));
    for (const m of missing) console.error(m);
    if (missing.length) console.error('Run `./scripts/dev.mjs check` first (to push all the same: git push --no-verify).');
    return !missing.length;
  },

  try() {
    if (!packages() || run('npm', ['run', 'build']) !== 0) return false;
    return editor([`--extensionDevelopmentPath=${ROOT}`, options.folder]);
  },
};

function readArgs() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        editor: { type: 'string', default: 'code' },
        folder: { type: 'string', default: path.join(ROOT, 'examples', 'cpp', 'router') },
        only: { type: 'string' },
        'ui-change': { type: 'boolean', default: false },
        'perf-change': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    const unknown = positionals.find((s) => !Object.hasOwn(STEPS, s));
    if (unknown !== undefined) throw new Error(`Unknown step: ${unknown}`);
    // a path is meant from where the command was typed
    return { options: { ...values, folder: path.resolve(values.folder) }, steps: positionals.length ? positionals : ['install'] };
  } catch (e) {
    console.error(`${e.message}\n\n${USAGE}`);
    process.exit(2);
  }
}

const { options, steps } = readArgs();
if (options.help) console.log(USAGE);
else {
  process.exitCode = 0;
  for (const step of steps) {
    if (await STEPS[step]()) continue;
    process.exitCode = 1;
    break;
  }
}
