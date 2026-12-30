/**
 * What compilers made for a run is kept for the next one (src/core/runtime/buildcache.ts), and made again as soon as
 * anything it was made of is not what it was. The runtime's own parts are kept so, in every language.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { BuildCache, type Compile } from '../src/core/runtime/buildcache';
import { filesRead } from '../src/core/verify/compilercalls';
import { ALL_LANGS, LANGS } from '../src/shared/langs';
import { ADDS } from './programs';
import { noToolchain, sourceName, tc } from './toolchain';
import { additions, tmp, traced } from './traced';

const compiler = tc.cc ?? tc.cxx;
const posix = process.platform !== 'win32';
const HOUR = 3_600_000;

/** A folder with `a.c`, which includes `a.h`, both written an hour ago, and one to keep what is made of them. */
class Place {
  readonly dir = tmp('build-cache');
  readonly kept = path.join(this.dir, 'kept');
  /** Each file written gets a time of its own. */
  private time = Date.now() - HOUR;

  constructor() {
    this.write('a.c', '#include "a.h"\nint f(void) { return N; }\n');
    this.write('a.h', '#define N 1\n');
  }

  path(name: string): string {
    return path.join(this.dir, name);
  }

  write(name: string, text: string, time = (this.time += 1000)): void {
    fs.writeFileSync(this.path(name), text);
    fs.utimesSync(this.path(name), new Date(time), new Date(time));
  }

  /** What is kept, by name. */
  files(): string[] {
    const folder = path.join(this.kept, 'compiled');
    return fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [];
  }

  /** As a build does it: a cache of its own. `meanwhile`: what happens once the compiler is done. */
  async make(c: Partial<Compile> = {}, { cache = this.cache(), meanwhile = () => undefined as unknown } = {}) {
    return cache.make({ what: 'a.c', cmd: compiler!, args: ['-c', 'a.c'], cwd: this.dir, ...c }, async (compile) => {
      const { code } = await compile();
      meanwhile();
      return code === 0 ? { said: 'as it was made' } : undefined;
    });
  }

  cache(): BuildCache {
    return new BuildCache([this.kept], { timeoutMs: 60_000 });
  }
}

describe('what compilers made is kept', { skip: !compiler && 'no C compiler' }, () => {
  it('while nothing has changed: the same file, and what was said of it', async () => {
    const at = new Place();
    const first = await at.make();
    assert.equal(first?.kept, false);
    assert.ok(fs.statSync(first.file).size > 0);
    assert.deepEqual(await at.make(), { ...first, kept: true });
    assert.equal(at.files().length, 2, 'the file, and the note that says what it was made of');
  });

  const CHANGES: readonly { of: string; change: (at: Place) => Partial<Compile> | void }[] = [
    { of: 'the source', change: (at) => at.write('a.c', '#include "a.h"\nint f(void) { return N + 1; }\n') },
    { of: 'a header', change: (at) => at.write('a.h', '#define N 2\n') },
    { of: 'a header, for another one of its size and time', change: (at) => {
      const { mtimeMs } = fs.statSync(at.path('a.h'));
      at.write('other.h', '#define N 2\n', mtimeMs);
      fs.renameSync(at.path('other.h'), at.path('a.h'));
    } },
    { of: 'a flag', change: () => ({ args: ['-c', '-DMORE', 'a.c'] }) },
    { of: 'what the caller says of the files that were read', change: () => ({ also: (read) => `a header came beside ${read.length}` }) },
  ];
  for (const { of, change } of CHANGES) {
    it(`and made again after a change of ${of}`, async () => {
      const at = new Place();
      const first = await at.make();
      const now = change(at) ?? {};
      const second = await at.make(now);
      assert.equal(second?.kept, false);
      assert.notEqual(second.file, first?.file);
      assert.deepEqual(await at.make(now), { ...second, kept: true });
    });
  }

  it('and made again after a change of a file that only a flag names', async () => {
    const at = new Place();
    at.write('flags', '-DMORE=1\n');
    const named = { args: ['-c', '@flags', 'a.c'] };
    await at.make(named);
    assert.equal((await at.make(named))?.kept, true);
    at.write('flags', '-DMORE=2\n');
    assert.equal((await at.make(named))?.kept, false);
  });

  it('and made again when compilers are told of other folders by the environment', async () => {
    const at = new Place();
    await at.make();
    const before = process.env.CPATH;
    try {
      process.env.CPATH = at.dir;
      assert.equal((await at.make())?.kept, false);
    } finally {
      if (before === undefined) delete process.env.CPATH;
      else process.env.CPATH = before;
    }
    assert.equal((await at.make())?.kept, true, 'what was made before is still there');
  });

  it('the files of a folder with a name that make has to be told of', async () => {
    const at = new Place();
    const dir = at.path('a b#$c');
    fs.mkdirSync(dir);
    for (const name of ['a.c', 'a.h']) fs.renameSync(at.path(name), path.join(dir, name));
    const args = ['-c', path.join(dir, 'a.c')];
    await at.make({ args });
    assert.equal((await at.make({ args }))?.kept, true);
    at.write('a b#$c/a.h', '#define N 2\n');
    assert.equal((await at.make({ args }))?.kept, false);
  });

  it('but not when a file changed while it was read', async () => {
    const at = new Place();
    const change = () => fs.writeFileSync(at.path('a.h'), '#define N 2\n');
    await at.make({}, { meanwhile: change });
    assert.equal((await at.make())?.kept, false);
    // nor when it was looked at before: what was made is not of the file as it is now
    const cache = at.cache();
    cache.look([at.path('a.h')]);
    await at.make({ args: ['-c', '-DMORE', 'a.c'] }, { cache, meanwhile: () => at.write('a.h', '#define N 3\n') });
    assert.equal((await at.make({ args: ['-c', '-DMORE', 'a.c'] }))?.kept, false);
  });

  it('files that were only just written: kept when they were looked at first', async () => {
    const at = new Place();
    at.write('a.h', '#define N 2\n', Date.now());
    const cache = at.cache();
    cache.look([at.path('a.h')]);
    await at.make({}, { cache });
    assert.equal((await at.make())?.kept, true);
  });

  // (gcc on Windows writes the path of a header in its own way)
  it('looked at by one name, and read by another', async () => {
    const at = new Place();
    const link = path.join(tmp('build-cache-link'), 'to');
    fs.symlinkSync(at.dir, link, 'junction');
    for (const changed of [false, true]) {
      at.write('a.h', `#define N ${changed ? 3 : 2}\n`, Date.now());
      const cache = at.cache();
      cache.look([at.path('a.h')]);
      await at.make({ cwd: link }, { cache, meanwhile: () => changed && at.write('a.h', '#define N 4\n', Date.now() + 1) });
      assert.equal((await at.make({ cwd: link }))?.kept, !changed, `changed while it was read: ${changed}`);
    }
  });

  it('files of a folder in which none changes any more, in whichever letters its name is told', async () => {
    const at = new Place();
    at.write('a.h', '#define N 2\n', Date.now());
    await at.make({}, { cache: new BuildCache([at.kept], { timeoutMs: 60_000, settled: at.dir.toUpperCase() }) });
    assert.equal((await at.make())?.kept, true);
  });

  it('nothing is left of what could not be made', async () => {
    const at = new Place();
    at.write('a.h', '#error no\n');
    assert.equal(await at.make(), undefined);
    assert.deepEqual(at.files(), []);
    const told = await at.cache().compile({ what: 'a.c', cmd: compiler!, args: ['-c', 'a.c'], cwd: at.dir });
    assert.match('error' in told ? told.error : '', /#error/);
  });

  it('a note that cannot be read is as none', async () => {
    const at = new Place();
    await at.make();
    const note = path.join(at.kept, 'compiled', at.files().find((f) => f.endsWith('.json'))!);
    fs.truncateSync(note, 20);
    assert.equal((await at.make())?.kept, false);
    assert.equal((await at.make())?.kept, true);
  });

  it('in the first folder that can be written to', async () => {
    const at = new Place();
    const cache = new BuildCache([undefined, at.path('a.c/not a folder'), at.kept], { timeoutMs: 60_000 });
    const made = await at.make({}, { cache });
    assert.equal(path.dirname(path.dirname(made!.file)), at.kept);
  });

  describe('by the compiler that made it', { skip: !posix && 'needs a shell' }, () => {
    /** A compiler that says this of itself. */
    const called = (at: Place, words: string): Partial<Compile> => {
      const cmd = at.path('cc');
      fs.writeFileSync(cmd, `#!/bin/sh\nif [ "$1" = --version ]; then echo '${words}'; else exec '${compiler}' "$@"; fi\n`, { mode: 0o755 });
      return { cmd };
    };

    it('another version makes it again', async () => {
      const at = new Place();
      await at.make(called(at, 'clang 1'));
      assert.equal((await at.make(called(at, 'clang 1')))?.kept, true);
      assert.equal((await at.make(called(at, 'clang 2')))?.kept, false);
    });

    it('one that does not say what it read makes it each time', async () => {
      const at = new Place();
      for (let i = 0; i < 3; i++) assert.equal((await at.make(called(at, 'some compiler')))?.kept, false);
      assert.equal(at.files().length, 2, 'only the last one stays');
    });
  });
});

describe('what is kept does not grow without end', { skip: !compiler && 'no C compiler' }, () => {
  const old = (file: string, days: number) => fs.utimesSync(file, new Date(), new Date(Date.now() - days * 24 * HOUR));

  it('of each file the commands used last, and nothing that was not used for a month', async () => {
    const at = new Place();
    const flag = (n: number) => ({ args: ['-c', `-DV=${n}`, 'a.c'] });
    for (let n = 0; n < 8; n++) await at.make(flag(n));
    assert.ok(at.files().length <= 2 * 5, at.files().join(' '));
    assert.equal((await at.make(flag(7)))?.kept, true);
    assert.equal((await at.make(flag(0)))?.kept, false, 'not one of the last');
    for (const name of at.files()) old(path.join(at.kept, 'compiled', name), 40);
    await at.make({ what: 'b.c', args: ['-c', '-DB', 'a.c'] });
    assert.equal(at.files().length, 2);
  });

  it('nor what a process left when it ended, but what one may be making, and what is not its own', async () => {
    const at = new Place();
    const { file } = (await at.make())!;
    const folder = path.dirname(file);
    const beside = (letters: string) => file.replace(/[\da-f]{8}\.o$/, `${letters}.o`);
    for (const name of [beside('00000000'), beside('11111111'), path.join(folder, 'notes.txt')]) fs.writeFileSync(name, 'x');
    old(beside('00000000'), 2);
    old(path.join(folder, 'notes.txt'), 400);
    await at.make({ what: 'b.c', args: ['-c', '-DB', 'a.c'] });
    assert.deepEqual([beside('00000000'), beside('11111111'), path.join(folder, 'notes.txt'), file].map((f) => fs.existsSync(f)), [false, true, true, true]);
  });
});

it('the list a compiler writes of what it read', () => {
  const lines = ['made: a.c /usr/include/x.h a\\ b/c.h \\', ' p$$q.h n\\#1.h \\', '  C:\\src\\d.h C\\:/e.h C:\\my\\ files\\f.h', ''];
  assert.deepEqual(filesRead(lines.join('\n')), ['a.c', '/usr/include/x.h', 'a b/c.h', 'p$q.h', 'n#1.h', 'C:\\src\\d.h', 'C:/e.h', 'C:\\my files\\f.h']);
  assert.deepEqual(filesRead(lines.join('\r\n')), filesRead(lines.join('\n')));
  assert.deepEqual(filesRead(''), []);
});

/** What compilers and interpreters made, in all of a folder. */
const made = (folder: string): string[] => fs.readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => /\.(o|so|pyc)$/.test(file)).sort();

describe('the parts of the runtime are built once (every language)', () => {
  for (const lang of ALL_LANGS) {
    it(LANGS[lang].name, { skip: noToolchain(lang) }, async () => {
      const cacheDir = tmp(`parts-${lang}`);
      const run = () => traced(`parts-${lang}`, sourceName('main', lang), ADDS[lang], { cacheDir });
      const built = () => made(cacheDir).map((file) => [file, fs.statSync(path.join(cacheDir, file)).mtimeMs]);
      const first = await run();
      const parts = built();
      const second = await run();
      assert.deepEqual(additions(second.r.trace!), additions(first.r.trace!));
      assert.ok(parts.length > 0);
      assert.deepEqual(built(), parts);
    });
  }

  it('Python: a tracer that was not kept whole is compiled anew', { skip: noToolchain('python') }, async () => {
    const cacheDir = tmp('parts-damaged');
    const run = async () => additions((await traced('parts-damaged', sourceName('main', 'python'), ADDS.python, { cacheDir })).r.trace!);
    const first = await run();
    const file = path.join(cacheDir, made(cacheDir).find((name) => name.endsWith('.pyc'))!);
    fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2));
    assert.deepEqual(await run(), first);
  });
});
