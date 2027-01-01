import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { namedByTools, relativeTo } from '../src/core/paths';
import { collectTargets, guessLibraries, libraryFlags, parseMakeDryRun, readMakeTargets, shellCommands, targetsFor } from '../src/core/verify/buildinfo';

const ROOT = path.resolve(__dirname, '..');
const PAIR = path.join(ROOT, 'examples', 'compose/net-pair');

describe('build info: shell words', () => {
  it('splits commands and honours quotes', () => {
    assert.deepEqual(shellCommands(`cd src && g++ -DNAME="a b" 'x y.cpp' -o out; echo done`), [
      ['cd', 'src'],
      ['g++', '-DNAME=a b', 'x y.cpp', '-o', 'out'],
      ['echo', 'done'],
    ]);
  });

  it('keeps the backslashes of Windows paths, and opens the shell a build step runs in (CMake on Windows)', () => {
    assert.deepEqual(shellCommands('C:\\mingw64\\bin\\c++.exe -IC:\\p\\inc -c "C:\\Program Files\\x\\a.cpp" -o CMakeFiles\\app.dir\\a.cpp.obj'), [
      ['C:\\mingw64\\bin\\c++.exe', '-IC:\\p\\inc', '-c', 'C:\\Program Files\\x\\a.cpp', '-o', 'CMakeFiles\\app.dir\\a.cpp.obj'],
    ]);
    assert.deepEqual(shellCommands('g++ -DNAME=\\"x\\" a\\ b.cpp'), [['g++', '-DNAME="x"', 'a b.cpp']], 'POSIX escapes as before');
    assert.deepEqual(shellCommands('cmd.exe /C "cd . && C:\\mingw64\\bin\\c++.exe a.obj -o app.exe && cd ."'), [['cd', '.'], ['C:\\mingw64\\bin\\c++.exe', 'a.obj', '-o', 'app.exe'], ['cd', '.']]);
    assert.deepEqual(shellCommands("sh -c 'g++ -c a.cpp' x"), [['g++', '-c', 'a.cpp']]);
    const into = path.join(os.tmpdir(), 'build dir');
    const [inv] = parseMakeDryRun(`cd /d "${into}" && c++ -c a.cpp -o a.obj`, os.tmpdir());
    assert.equal(inv?.cwd, into, "cmd.exe's cd /d (MinGW Makefiles)");
  });
});

describe('build info: what CMake writes on Windows', () => {
  it('reads the objects a link takes from a response file, and names the program without .exe', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rsp-'));
    fs.mkdirSync(path.join(dir, 'CMakeFiles', 'app.dir'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'CMakeFiles', 'app.dir', 'objects1.rsp'), 'CMakeFiles/app.dir/src/app.cpp.obj\n');
    const src = path.join(dir, 'src', 'app.cpp');
    const [t] = collectTargets(
      [
        { cwd: dir, argv: ['C:/mingw64/bin/c++.exe', '-DX=1', '-o', 'CMakeFiles/app.dir/src/app.cpp.obj', '-c', src] },
        { cwd: dir, argv: ['C:/mingw64/bin/ar.exe', 'qc', 'CMakeFiles/app.dir/objects.a', '@CMakeFiles/app.dir/objects1.rsp'] },
        { cwd: dir, argv: ['C:/mingw64/bin/c++.exe', '-Wl,--whole-archive', 'CMakeFiles/app.dir/objects.a', '-Wl,--no-whole-archive', '-o', 'app.exe'] },
      ],
      'cmake',
    );
    assert.ok(t);
    assert.equal(t.name, 'app');
    assert.equal(t.output, path.join(dir, 'app.exe'));
    assert.deepEqual(t.units.map((u) => u.file), [src]);
    assert.ok(t.units[0].args.includes('-DX=1'));
  });

  it('takes the links its makefiles keep in their rules (no link scripts there)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rules-'));
    const build = path.join(dir, 'build');
    fs.mkdirSync(path.join(build, 'CMakeFiles', 'app.dir'), { recursive: true });
    fs.writeFileSync(path.join(build, 'CMakeFiles', 'app.dir', 'objects1.rsp'), 'CMakeFiles/app.dir/src/app.cpp.obj\n');
    const src = path.join(dir, 'src', 'app.cpp');
    // what `make -nBwk` prints there (cmake.exe steps left out)
    const printed = [
      `make[2]: Entering directory '${build.replace(/\\/g, '/')}'`,
      `C:/mingw64/bin/c++.exe -DFROM_CMAKE=1   -MD -MT CMakeFiles/app.dir/src/app.cpp.obj -MF CMakeFiles/app.dir/src/app.cpp.obj.d -o CMakeFiles/app.dir/src/app.cpp.obj -c "${src.replace(/\\/g, '/')}"`,
      'C:/mingw64/bin/ar.exe qc CMakeFiles/app.dir/objects.a @CMakeFiles/app.dir/objects1.rsp',
      'C:/mingw64/bin/c++.exe -Wl,--whole-archive CMakeFiles/app.dir/objects.a -Wl,--no-whole-archive -o app.exe -Wl,--out-implib,libapp.dll.a @CMakeFiles/app.dir/linkLibs.rsp',
      `make[2]: Leaving directory '${build.replace(/\\/g, '/')}'`,
    ].join('\n');
    const [t] = collectTargets(parseMakeDryRun(printed, build), 'cmake');
    assert.equal(t?.name, 'app');
    assert.deepEqual(t.units.map((u) => u.file), [path.resolve(src)]);
  });
});

describe('build info: make dry run', () => {
  // `make -nBwk` of a project whose root makefile runs `$(MAKE) -C src/app all`
  const out = [
    "make: Entering directory '/w'",
    'make -C src/app all',
    "make[1]: Entering directory '/w/src/app'",
    'g++ -o ../../build/app-a -DROLE_A main.cpp link.cpp ../common/utils.cpp -std=c++17 -Wall -I/opt/boost-1.87/include -L/opt/boost-1.87/lib -Wl,-rpath,/opt/boost-1.87/lib -lboost_json -lssl -lcrypto -pthread',
    'g++ -o ../../build/app-b -DROLE_B main.cpp link.cpp ../common/utils.cpp -std=c++17 -Wall -I/opt/boost-1.87/include -L/opt/boost-1.87/lib -Wl,-rpath,/opt/boost-1.87/lib -lboost_json -lssl -lcrypto -pthread',
    "make[1]: Leaving directory '/w/src/app'",
    "make: Leaving directory '/w'",
  ].join('\n');

  it('finds both programs with their flags, libraries and directory', () => {
    // the folders make printed, as this system spells them (D:\\w\\… on Windows)
    const at = (p: string) => path.resolve(p);
    const targets = collectTargets(parseMakeDryRun(out, '/w'), 'make');
    assert.deepEqual(
      targets.map((t) => t.name),
      ['app-a', 'app-b'],
    );
    const a = targets[0];
    assert.equal(a.dir, at('/w/src/app'));
    assert.equal(a.output, at('/w/build/app-a'));
    assert.deepEqual(
      a.units.map((u) => u.file),
      ['/w/src/app/main.cpp', '/w/src/app/link.cpp', '/w/src/common/utils.cpp'].map(at),
    );
    assert.ok(a.units[0].args.includes('-DROLE_A'));
    assert.ok(a.units[0].args.includes(at('/opt/boost-1.87/include')));
    assert.ok(!a.units[0].args.some((x) => x.startsWith('-l') || x.startsWith('-Wl')), 'no link flags in compile commands');
    assert.deepEqual(a.linkFlags, [`-L${at('/opt/boost-1.87/lib')}`, '-Wl,-rpath,/opt/boost-1.87/lib', '-lboost_json', '-lssl', '-lcrypto', '-pthread']);
    assert.deepEqual(
      targetsFor(targets, at('/w/src/app/main.cpp')).map((t) => t.name),
      ['app-a', 'app-b'],
    );
  });

  it('follows objects and archives back to their sources', () => {
    const text = [
      'g++ -c -O2 -Iinc src/a.cpp -o build/a.o',
      'g++ -c -O2 -Iinc src/b.cpp -o build/b.o',
      'ar rcs build/libcore.a build/b.o',
      'g++ -c -O2 -DMAIN src/main.cpp -o build/main.o',
      'g++ build/main.o build/a.o -Lbuild -lcore -lm -o app',
    ].join('\n');
    const [t] = collectTargets(parseMakeDryRun(text, '/p'), 'make');
    assert.equal(t.name, 'app');
    assert.deepEqual(t.units.map((u) => path.basename(u.file)).sort(), ['a.cpp', 'b.cpp', 'main.cpp']);
    assert.ok(t.units.find((u) => u.file.endsWith('main.cpp'))!.args.includes('-DMAIN'));
    assert.ok(!t.linkFlags.includes('-lcore'), 'the archive built here became sources');
    assert.ok(t.linkFlags.includes('-lm'));
  });

  it('runs make on the network sample', async () => {
    const { targets } = await readMakeTargets(PAIR);
    const names = targets.map((t) => t.name).sort();
    assert.deepEqual(names, ['node-a', 'node-b']);
    const b = targets.find((t) => t.name === 'node-b')!;
    assert.equal(b.dir, path.join(PAIR, 'src'));
    assert.ok(b.linkFlags.includes('-lcrypto'));
    assert.equal(b.units.length, 4);
  });
});

// make prints the folders it works in resolved (macOS's /var is /private/var): the programs keep the workspace's
// spelling, or their files would not be the workspace's (see core/paths.ts)
const make = spawnSync('make', ['--version']).status === 0;
describe('build info: a workspace opened through a link', { skip: (!make || process.platform === 'win32') && 'needs make and symbolic links' }, () => {
  it('names the programs and their files by the path the workspace was opened with', async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-real-'));
    fs.mkdirSync(path.join(real, 'src'));
    fs.writeFileSync(path.join(real, 'src', 'main.c'), 'int main(void) { return 0; }\n');
    fs.writeFileSync(path.join(real, 'makefile'), 'all:\n\t$(MAKE) -C src\n');
    // (`CURDIR` is the folder as the system resolves it)
    fs.writeFileSync(path.join(real, 'src', 'makefile'), 'app: main.o\n\tcc -o app main.o\nmain.o: main.c\n\tcc -I$(CURDIR)/../inc -c $(CURDIR)/main.c -o main.o\n');
    const link = `${real}-link`;
    fs.symlinkSync(real, link, 'dir');
    const { targets } = await readMakeTargets(link);
    const app = targets.find((t) => t.name === 'app');
    assert.ok(app, targets.map((t) => t.name).join(','));
    assert.equal(app.dir, path.join(link, 'src'));
    assert.equal(app.output, path.join(link, 'src', 'app'));
    assert.deepEqual(app.units.map((u) => u.file), [path.join(link, 'src', 'main.c')]);
    assert.ok(app.units[0].args.includes(path.join(link, 'inc')), app.units[0].args.join(' '));
  });
});

describe('a file as a tool names it', () => {
  it('is the one of the workspace, in other letters too', (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-letters-')));
    t.after(() => fs.rmSync(root, { recursive: true }));
    const files = ['Inc/Far.h', 'Other/Far.h', 'Inc/Near.h'].map((rel) => ({ abs: path.join(root, rel), rel }));
    for (const { abs } of files) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, '');
    }
    // where letters tell files apart, a link stands in for a disk on which they do not
    if (!fs.existsSync(path.join(root, 'inc'))) {
      fs.mkdirSync(path.join(root, 'inc'));
      fs.symlinkSync(files[0].abs, path.join(root, 'inc', 'far.h'));
    }
    const relOf = namedByTools(files, relativeTo(root));
    const named = (rel: string) => relOf(path.join(root, rel));
    assert.deepEqual(['inc/far.h', 'Inc/Far.h', 'inc/gone.h', '../far.h'].map(named), ['Inc/Far.h', 'Inc/Far.h', 'inc/gone.h', undefined]);
  });
});

describe('build info: libraries behind undefined symbols', () => {
  it('recognises OpenSSL and Boost.JSON from a failed link', () => {
    const g = guessLibraries(['SSL_CTX_new', 'EVP_DigestInit_ex', 'ERR_get_error', 'boost::json::value::~value()', 'boost::json::parse(boost::core::basic_string_view<char>)', 'net::Router::send(int)']);
    assert.deepEqual(
      g.map((x) => x.label).sort(),
      ['Boost.JSON', 'OpenSSL (libcrypto)', 'OpenSSL (libssl)'],
    );
    assert.deepEqual(libraryFlags(g, []), ['-lboost_json', '-lssl', '-lcrypto']);
    assert.deepEqual(libraryFlags(g, ['-lssl', '-lcrypto']), ['-lboost_json']);
  });
});
