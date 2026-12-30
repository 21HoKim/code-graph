import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  askFlags,
  buildFileFlags,
  configToolsIn,
  expandFlagQueries,
  includeDirsIn,
  isFlagQuery,
  missingHeaders,
  packagesIn,
} from '../src/core/verify/buildflags';
import { includeDirsFromCompileCommands } from '../src/core/analysis/analyze';
import { cmakeBuildDirs, readBuildTargets, readMakeDryRun, shellCommands } from '../src/core/verify/buildinfo';
import { loadCompileCommands, type CompileCommand } from '../src/core/verify/compiledb';
import { COMPILED_AS, parseCompilerOutput } from '../src/core/verify/compiler';
import { langsOf, roleOf, type LangOf } from '../src/shared/langs';
import { checkFiles, sourceName, tc } from './toolchain';

const has = (cmd: string) => spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0;
const PKG = has('pkg-config');

/**
 * A library installed outside the default include folders, the way distributions install client libraries:
 *
 *   <sys>/include/wrap/wrap-db.h       a wrapper library's header, found by default — it does `#include <dbclient.h>`
 *   <sys>/include/dbclient/dbclient.h  the client library's header, in a folder of its own that builds add
 *   <sys>/lib/pkgconfig/dbclient.pc    `Cflags: -I<sys>/include/dbclient`
 *
 * The workspace's files include the wrapper. Its build finds dbclient.h through pkg-config; a check that does not
 * read how the build adds that folder fails inside the wrapper's header, not in the workspace's code.
 */
function system(withClient = true): string {
  const sys = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sys-'));
  fs.mkdirSync(path.join(sys, 'include', 'wrap'), { recursive: true });
  fs.writeFileSync(path.join(sys, 'include', 'wrap', 'wrap-db.h'), '#pragma once\n#include <dbclient.h>\nstatic inline int wrap_open(void) { return db_connect(); }\n');
  if (withClient) {
    fs.mkdirSync(path.join(sys, 'include', 'dbclient'), { recursive: true });
    fs.writeFileSync(path.join(sys, 'include', 'dbclient', 'dbclient.h'), '#pragma once\nint db_connect(void);\n');
  }
  fs.mkdirSync(path.join(sys, 'lib', 'pkgconfig'), { recursive: true });
  fs.writeFileSync(
    path.join(sys, 'lib', 'pkgconfig', 'dbclient.pc'),
    `prefix=${sys}\nincludedir=\${prefix}/include\n\nName: dbclient\nDescription: database client\nVersion: 1.0\nCflags: -I\${includedir}/dbclient\n`,
  );
  return sys;
}

/** A program over the wrapper, and what a build script calls its compiler. */
const UNIT: Readonly<Record<LangOf<'cc'>, { src: string; compiler: string }>> = {
  c: { src: '#include <wrap/wrap-db.h>\nint main(void) { return wrap_open(); }\n', compiler: 'cc' },
  cpp: { src: '#include <wrap/wrap-db.h>\n#include <cstdio>\nint main() { std::printf("%d", wrap_open()); return 0; }\n', compiler: 'c++' },
};

function workspace(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-flags-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** pkg-config sees only the fixture's packages while a test runs. */
function onlyPackagesOf(sys: string | undefined) {
  const saved = { path: process.env.PKG_CONFIG_PATH, libdir: process.env.PKG_CONFIG_LIBDIR };
  process.env.PKG_CONFIG_PATH = '';
  process.env.PKG_CONFIG_LIBDIR = sys ? path.join(sys, 'lib', 'pkgconfig') : path.join(os.tmpdir(), 'cg-no-packages');
  return () => {
    for (const [k, v] of [
      ['PKG_CONFIG_PATH', saved.path],
      ['PKG_CONFIG_LIBDIR', saved.libdir],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function check(dir: string, lang: LangOf<'cc'>, sys: string, more: { compileCommands?: CompileCommand[] } = {}) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => roleOf(f) === 'source')
    .map((f) => ({ abs: path.join(dir, f), rel: f, lang }));
  // <sys>/include stands for /usr/include: a folder the compiler searches by itself
  return checkFiles({ root: dir, files, includePaths: [], toolchain: tc, extraFlags: ['-isystem', path.join(sys, 'include')], ...more });
}

describe('build flags: flag queries', () => {
  it('runs only commands that print flags', () => {
    assert.ok(isFlagQuery(['pkg-config', '--cflags', 'dbclient']));
    assert.ok(isFlagQuery(['pkg-config', '--cflags', '--libs', 'a', 'b>=1.2']));
    assert.ok(isFlagQuery(['dbclient_config', '--cflags']));
    assert.ok(isFlagQuery(['python3', '-m', 'pybind11', '--includes']));
    assert.ok(!isFlagQuery(['rm', '-rf', '/']));
    assert.ok(!isFlagQuery(['pkg-config', '--cflags', 'x', '>', '/tmp/out']));
    assert.ok(!isFlagQuery(['sh', '-c', 'echo --cflags']));
    assert.ok(!isFlagQuery(['git', 'rev-parse', 'HEAD']));
  });

  it('expands substitutions the shell would expand, and drops the rest', { skip: process.platform === 'win32' && 'the stand-in tool is a shell script' }, async () => {
    const env = { ...process.env, PATH: process.env.PATH };
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tool-'));
    fs.writeFileSync(path.join(fake, 'dbclient_config'), '#!/bin/sh\necho "-I/opt/dbclient/include -DDB_FROM_TOOL"\n', { mode: 0o755 });
    env.PATH = `${fake}${path.delimiter}${env.PATH}`;
    const said = await askFlags([['dbclient_config', '--cflags'], ['git', 'rev-parse', 'HEAD'], ['none_config', '--cflags']].map((words) => ({ words, cwd: '/' })), env);
    const expand = (line: string) => expandFlagQueries(line, shellCommands, (words) => said(words, '/'));
    assert.equal(expand('g++ -c a.cpp `dbclient_config --cflags`'), 'g++ -c a.cpp -I/opt/dbclient/include -DDB_FROM_TOOL');
    assert.equal(expand('g++ -c a.cpp $(dbclient_config --cflags) -o a.o'), 'g++ -c a.cpp -I/opt/dbclient/include -DDB_FROM_TOOL -o a.o');
    assert.equal(expand("g++ -DV=$(git --version) '-DQ=$(x)' a.cpp $(none_config --cflags)"), "g++ -DV= '-DQ=$(x)' a.cpp ", 'not a flag query, a query that fails: nothing; single quotes: not a substitution');
    // a make dry run with the query left to the shell
    const invs = await readMakeDryRun('g++ -c -O2 src/a.cpp `dbclient_config --cflags` -o a.o', os.tmpdir(), env);
    assert.deepEqual(invs[0].argv, ['g++', '-c', '-O2', 'src/a.cpp', '-I/opt/dbclient/include', '-DDB_FROM_TOOL', '-o', 'a.o']);
  });
});

describe('build flags: what build files ask for', () => {
  it('names pkg-config packages, config tools and include folders', () => {
    assert.deepEqual(packagesIn('CXXFLAGS += $(shell pkg-config --cflags dbclient libalpha)\nLIBS = `pkg-config --libs dbclient`'), ['dbclient', 'libalpha']);
    assert.deepEqual(packagesIn('find_package(PkgConfig REQUIRED)\npkg_check_modules(DB REQUIRED IMPORTED_TARGET dbclient>=2.0 libbeta)'), ['dbclient', 'libbeta']);
    assert.deepEqual(packagesIn("db = dependency('dbclient')"), ['dbclient']);
    assert.deepEqual(packagesIn('RUN pkg-config --modversion x'), [], 'no compile or link query');
    assert.deepEqual(configToolsIn('CFLAGS += $(shell dbclient_config --cflags)\nLDLIBS += $(shell dbclient_config --libs)'), [['dbclient_config', '--cflags']]);
    const dir = workspace({ 'inc/a.h': '', 'sub/CMakeLists.txt': 'include_directories(${CMAKE_CURRENT_SOURCE_DIR}/../inc ${SOME_VAR}/x)\n', Makefile: 'CPPFLAGS = -Iinc -I/nowhere/at/all\n' });
    assert.deepEqual(includeDirsIn({ abs: path.join(dir, 'Makefile'), text: 'CPPFLAGS = -Iinc -I/nowhere/at/all\n' }, dir), [path.join(dir, 'inc')], 'only folders on this machine');
    assert.deepEqual(includeDirsIn({ abs: path.join(dir, 'sub', 'CMakeLists.txt'), text: 'include_directories(${CMAKE_CURRENT_SOURCE_DIR}/../inc ${SOME_VAR}/x)\n' }, dir), [path.join(dir, 'inc')]);
  });

  it('runs them on this machine', { skip: !PKG && 'no pkg-config' }, async () => {
    const sys = system();
    const restore = onlyPackagesOf(sys);
    try {
      const dir = workspace({ 'CMakeLists.txt': 'pkg_check_modules(DB REQUIRED dbclient)\n' });
      const d = await buildFileFlags(dir);
      assert.deepEqual(d.flags, [`-I${path.join(sys, 'include', 'dbclient')}`]);
      assert.deepEqual(d.from, ['pkg-config dbclient (CMakeLists.txt)']);
    } finally {
      restore();
    }
  });
});

describe('build flags: the include chain', () => {
  it('puts a library header error on the workspace line that includes it, gcc and clang order', () => {
    const gcc = ['In file included from /sys/include/wrap/wrap-db.h:2,', '                 from /w/src/app.cpp:3:', '/sys/include/wrap/wrap-db.h:2:10: fatal error: dbclient.h: No such file or directory'].join('\n');
    const clang = ['In file included from /w/src/app.cpp:3:', 'In file included from /sys/include/wrap/wrap-db.h:2:', "/sys/include/wrap/inner.h:1:10: fatal error: 'dbclient.h' file not found"].join('\n');
    for (const out of [gcc, clang]) {
      const p = parseCompilerOutput(out, '/w', '/w');
      assert.equal(p.diags.length, 0);
      assert.equal(p.elsewhere.length, 1);
      assert.deepEqual(p.elsewhere[0].via, { file: 'src/app.cpp', line: 3, col: undefined });
    }
    // as this system spells the path the compiler printed (D:\\sys\\… on Windows)
    assert.deepEqual(missingHeaders(gcc, '/w'), [{ file: path.resolve('/sys/include/wrap/wrap-db.h'), line: 2, header: 'dbclient.h' }]);
    assert.deepEqual(missingHeaders(clang, '/w'), [{ file: path.resolve('/sys/include/wrap/inner.h'), line: 1, header: 'dbclient.h' }]);
  });
});

for (const lang of langsOf('cc')) {
  const compiler = tc[COMPILED_AS[lang].compiler];
  const app = sourceName('app', lang);
  describe(`build flags: a library header's own include (${lang})`, { skip: !compiler && 'no compiler' }, () => {
    let restore: (() => void) | undefined;
    after(() => restore?.());

    it('found through the package that holds it', { skip: !PKG && 'no pkg-config' }, async () => {
      const sys = system();
      restore = onlyPackagesOf(sys);
      const dir = workspace({ [app]: UNIT[lang].src });
      const v = await check(dir, lang, sys);
      restore();
      assert.deepEqual(v.diagnostics, []);
      assert.ok(v.notes.some((n) => n.includes('dbclient.h → pkg-config dbclient')), v.notes.join('\n'));
    });

    it('found in a folder below one the compiler searches, without pkg-config', async () => {
      const sys = system();
      restore = onlyPackagesOf(undefined);
      const dir = workspace({ [app]: UNIT[lang].src });
      const v = await check(dir, lang, sys);
      restore();
      assert.deepEqual(v.diagnostics, []);
      assert.ok(v.notes.some((n) => n.includes(`dbclient.h → folder ${path.join(sys, 'include', 'dbclient')}`)), v.notes.join('\n'));
    });

    it('taken from the build files before any guess', { skip: !PKG && 'no pkg-config' }, async () => {
      const sys = system();
      restore = onlyPackagesOf(sys);
      const dir = workspace({ [app]: UNIT[lang].src, 'build.sh': `${UNIT[lang].compiler} ${app} $(pkg-config --cflags dbclient) -o app\n` });
      const v = await check(dir, lang, sys);
      restore();
      assert.deepEqual(v.diagnostics, []);
      assert.ok(v.notes.some((n) => n.includes('pkg-config dbclient (build.sh)')), v.notes.join('\n'));
      assert.ok(!v.notes.some((n) => n.includes('headers found')), 'no header had to be looked for');
    });

    it('not on this machine: a warning on the include line, not a broken file', async () => {
      const sys = system(false);
      restore = onlyPackagesOf(undefined);
      const dir = workspace({ [app]: UNIT[lang].src });
      const v = await check(dir, lang, sys);
      restore();
      assert.equal(v.diagnostics.length, 1, JSON.stringify(v.diagnostics));
      const d = v.diagnostics[0];
      assert.equal(d.severity, 'warning');
      assert.equal(d.file, app);
      assert.equal(d.line, 1, 'the #include of the wrapper');
      assert.match(d.message, /wrap-db\.h:2: .*dbclient\.h/);
    });

    it("with the build's own command: an error, on the include line", async () => {
      const sys = system();
      restore = onlyPackagesOf(sys);
      const dir = workspace({ [app]: UNIT[lang].src });
      const abs = path.join(dir, app);
      const v = await check(dir, lang, sys, { compileCommands: [{ file: abs, directory: dir, args: [compiler!, '-c', abs, '-o', 'app.o'] }] });
      restore();
      assert.equal(v.diagnostics.length, 1);
      assert.equal(v.diagnostics[0].severity, 'error');
      assert.equal(v.diagnostics[0].line, 1);
    });

    it('a header the workspace itself includes, missing everywhere, stays an error', async () => {
      const sys = system();
      restore = onlyPackagesOf(undefined);
      const dir = workspace({ [app]: '#include <no_such_header_anywhere.h>\nint main(void) { return 0; }\n' });
      const v = await check(dir, lang, sys);
      restore();
      assert.equal(v.diagnostics.length, 1);
      assert.equal(v.diagnostics[0].severity, 'error');
    });
  });
}

describe('build info: a CMake build folder without compile_commands.json', { skip: (!has('cmake') || !tc.cxx) && 'no cmake' }, () => {
  let dir: string;
  before(() => {
    dir = workspace({
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.10)\nproject(p CXX)\nadd_executable(app src/app.cpp)\ntarget_compile_definitions(app PRIVATE FROM_CMAKE=1)\n',
      'src/app.cpp': 'int main() { return FROM_CMAKE - 1; }\n',
    });
  });

  for (const gen of ['Unix Makefiles', 'Ninja']) {
    it(`reads its commands from the generator (${gen})`, { skip: gen === 'Ninja' && !has('ninja') && 'no ninja' }, async () => {
      const build = path.join(dir, gen === 'Ninja' ? 'build-ninja' : 'build');
      const r = spawnSync('cmake', ['-S', dir, '-B', build, '-G', gen], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(cmakeBuildDirs(dir).includes(build));
      const bt = await readBuildTargets(dir, {});
      // on failure: what the generator gave (the dry run of its makefiles, or Ninja's database)
      const why = () => {
        const dry = gen === 'Ninja' ? spawnSync('ninja', ['-C', build, '-t', 'compdb'], { encoding: 'utf8' }) : spawnSync('make', ['-nBwk'], { cwd: build, encoding: 'utf8' });
        return `${bt.error ?? ''}\n${String(dry.stdout ?? dry.error).slice(0, 3000)}\n${String(dry.stderr ?? '').slice(0, 1000)}`;
      };
      assert.equal(bt.from, 'cmake', why());
      const app = bt.targets.find((t) => t.name === 'app');
      assert.ok(app, bt.targets.map((t) => t.name).join(','));
      assert.ok(app.units[0].args.includes('-DFROM_CMAKE=1'));
      fs.rmSync(build, { recursive: true, force: true });
    });

    it(`finds the programs beside an exported compile_commands.json (${gen})`, { skip: gen === 'Ninja' && !has('ninja') && 'no ninja' }, async () => {
      // links are in link scripts (makefiles on Linux and macOS), in the makefiles' rules (on Windows) or in build.ninja
      const build = path.join(dir, 'build');
      const r = spawnSync('cmake', ['-S', dir, '-B', build, '-G', gen, '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const compileCommands = loadCompileCommands(dir);
      assert.ok(compileCommands?.length);
      const bt = await readBuildTargets(dir, { compileCommands });
      assert.equal(bt.from, 'cmake');
      assert.deepEqual(
        bt.targets.map((t) => t.name),
        ['app'],
      );
      assert.ok(bt.targets[0].units[0].args.includes('-DFROM_CMAKE=1'));
      fs.rmSync(build, { recursive: true, force: true });
    });
  }
});

describe('build info: one reader for compile_commands.json', () => {
  it('gives the analyzer the include folders the compile check sees, from every database', () => {
    const dir = workspace({ 'lib a/x.h': '', 'gen/y.h': '', 'third/z.h': '', 'deep/w.h': '', '..odd/v.h': '' });
    const db = (entries: object[]) => JSON.stringify(entries);
    fs.writeFileSync(path.join(dir, 'compile_commands.json'), db([{ directory: dir, file: 'a.cpp', command: `c++ "-Ilib a" -I..odd -I../beside -isystem third -c a.cpp` }]));
    fs.mkdirSync(path.join(dir, 'build'));
    fs.writeFileSync(path.join(dir, 'build', 'compile_commands.json'), db([{ directory: path.join(dir, 'build'), file: '../b.cpp', arguments: ['c++', '-I../gen', '-idirafter', '../deep', '-I/usr/include/x', '-c', '../b.cpp'] }]));
    assert.deepEqual(includeDirsFromCompileCommands(dir).sort(), ['..odd', 'deep', 'gen', 'lib a', 'third']);
  });
});
