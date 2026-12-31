/** scripts/dev.mjs: which commands each step runs, with an npm and an editor that only write down how they were called. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';

const WINDOWS = process.platform === 'win32';

/** A repository of its own (its path has a space) and a `PATH` that starts with the stand-ins. */
function setup(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg dev-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'calls.log');
  for (const d of ['scripts/lint', 'test/ui', 'bin']) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const f of ['dev.mjs', 'checks.mjs', 'lint/text.mjs']) fs.copyFileSync(path.join('scripts', f), path.join(root, 'scripts', f));
  for (const d of ['', 'test/ui']) fs.writeFileSync(path.join(root, d, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"code-graph-vscode","version":"1.2.3"}');

  /** A command that notes its name and arguments, and fails when they contain `failOn`. */
  const standIn = (name: string, failOn = 'nothing-fails') => {
    const js = path.join(bin, `${name}.js`);
    fs.writeFileSync(
      js,
      `const a = process.argv.slice(2); require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([${JSON.stringify(name)}, ...a]) + '\\n'); process.exit(a.includes(${JSON.stringify(failOn)}) ? 1 : 0);`,
    );
    if (WINDOWS) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${js}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  };
  const installed = (dir: string) => {
    fs.mkdirSync(path.join(root, dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'node_modules', '.package-lock.json'), '{}');
  };
  const dev = (...args: string[]) => {
    fs.rmSync(log, { force: true });
    const env = { ...process.env, PATH: bin + path.delimiter + (process.env.PATH ?? '') };
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'dev.mjs'), ...args], { cwd: root, env, encoding: 'utf8' });
    const calls = fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as string[]).join(' '))
      : [];
    return { status: r.status, out: r.stdout + r.stderr, calls };
  };
  return { root, standIn, installed, dev };
}

const VSIX = 'code-graph-vscode-1.2.3.vsix';
const PACKAGE = 'npm run package';
const INSTALL = `code --install-extension ${VSIX} --force`;

test('dev script: without a step, installs the packages once, then packages and installs the extension', (t) => {
  const { root, standIn, installed, dev } = setup(t);
  standIn('npm');
  standIn('code');
  assert.deepEqual(dev().calls, ['npm ci', PACKAGE, INSTALL]);
  installed('');
  assert.deepEqual(dev().calls, [PACKAGE, INSTALL]);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(root, 'package-lock.json'), later, later);
  assert.deepEqual(dev().calls, ['npm ci', PACKAGE, INSTALL], 'package-lock.json changed since');
});

test('dev script: quick runs every one of its checks also after one fails, and nothing after it', (t) => {
  const { standIn, installed, dev } = setup(t);
  installed('');
  installed('test/ui');
  standIn('npm', 'lint');
  standIn('code');
  const r = dev('quick', 'install');
  assert.deepEqual(r.calls, ['npm run typecheck', 'npm run lint', 'npm run test']);
  assert.equal(r.status, 1);
  assert.match(r.out, /✓ typecheck\n✗ lint\n✓ test/);
});

test('dev script: try builds and opens the folder in the editor named', (t) => {
  const { root, standIn, installed, dev } = setup(t);
  installed('');
  standIn('npm');
  standIn('my-editor');
  const r = dev('try', '--editor', 'my-editor', '--folder', 'some project');
  assert.deepEqual(r.calls, ['npm run build', `my-editor --extensionDevelopmentPath=${root} ${path.join(root, 'some project')}`]);
  assert.equal(r.status, 0);
});

test('dev script: package builds the .vsix, leaves the editor alone and says how to install it', (t) => {
  const { root, standIn, dev } = setup(t);
  standIn('npm');
  standIn('code');
  const r = dev('package');
  assert.deepEqual(r.calls, ['npm ci', PACKAGE]);
  assert.equal(r.status, 0);
  assert.ok(r.out.includes(`code --install-extension "${path.join(root, VSIX)}" --force`), r.out);
  assert.ok(r.out.includes(`CodeGraph 1.2.3 is built:\n  ${path.join(root, VSIX)}`), r.out);
  standIn('npm', 'package');
  const failed = dev('package');
  assert.equal(failed.status, 1);
  assert.match(failed.out, /No package was built/);
  assert.doesNotMatch(failed.out, /--install-extension/);
});

test('build.sh and install.sh: run from any folder, the first without the editor, and ask for a Node.js that is missing or too old', { skip: WINDOWS && 'a shell script' }, (t) => {
  const { root, standIn } = setup(t);
  for (const f of ['build.sh', 'install.sh']) fs.copyFileSync(f, path.join(root, f));
  standIn('npm');
  standIn('code');
  standIn('codium');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'calls.log');
  const sh = (PATH: string, script: string, ...args: string[]) => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(path.join(root, script), args, { cwd: os.tmpdir(), env: { ...process.env, PATH }, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  };
  const PATH = [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  const built = sh(PATH, 'build.sh');
  assert.equal(built.status, 0, built.out);
  assert.match(built.out, /CodeGraph 1\.2\.3 is built:/);
  assert.doesNotMatch(built.calls, /install-extension/);
  assert.match(sh(PATH, 'install.sh').calls, /\["code","--install-extension"/);
  assert.match(sh(PATH, 'install.sh', '--editor', 'codium').calls, /\["codium","--install-extension"/);
  // the shell and what the scripts call, without a Node.js the machine may have beside them
  for (const tool of ['sh', 'dirname']) fs.symlinkSync(spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim(), path.join(bin, tool));
  const missing = sh(bin, 'install.sh');
  assert.equal(missing.status, 1);
  assert.match(missing.out, /Node\.js 22 or later, with npm, is needed/);
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\n[ "$1" = -p ] && echo 18 || echo v18.0.0\n', { mode: 0o755 });
  const old = sh(bin, 'install.sh');
  assert.equal(old.status, 1);
  assert.match(old.out, /this is v18\.0\.0/);
});

test('dev script: an unknown step or option runs nothing and shows the usage', (t) => {
  const { standIn, dev } = setup(t);
  standIn('npm');
  for (const args of [['instal'], ['toString'], ['--nope'], ['quick', 'nope']]) {
    const r = dev(...args);
    assert.equal(r.status, 2);
    assert.deepEqual(r.calls, []);
    assert.match(r.out, /Usage:/);
  }
});

test('dev script: without the editor on the PATH, fails and says where the package is', (t) => {
  const { root, standIn, installed, dev } = setup(t);
  installed('');
  standIn('npm');
  const r = dev('--editor', 'no-such-editor');
  assert.equal(r.status, 1);
  assert.ok(r.out.includes(`Not installed. The package is there: ${path.join(root, VSIX)}`), r.out);
});
