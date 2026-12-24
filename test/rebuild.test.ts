/**
 * A program that is run again is the one that would be built anew, and only what a change is about is built again:
 * the copies with probes (src/core/runtime/tracedsources.ts), the units compiled of them (runners/units.ts), and the
 * folder where both stay (buildfolder.ts). The programs are written in what C and C++ have in common.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import nodeFs, * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, sourceFiles, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import { folderAmong, put } from '../src/core/files';
import { tracedCopy } from '../src/core/runtime/mirror';
import { runAndTrace, type RunInput, type RunResult } from '../src/core/runtime/runner';
import { COMPILED_AS } from '../src/core/verify/compiler';
import { ALL_LANGS, LANGS, langsOf, type Lang } from '../src/shared/langs';
import { ADDS } from './programs';
import { noToolchain, sourceName, tc } from './toolchain';
import { additions, askedOf, tmp, WASM } from './traced';

const posix = process.platform !== 'win32';
const HOUR = 3_600_000;

interface Ran {
  r: RunResult;
  /** The units a compiler was called for. */
  compiled: string[];
}

/** A program in a folder of its own, which is changed and run again as in an editor. Its files were written an hour ago. */
class Program {
  readonly dir = tmp('rebuild');
  /** What stays from one build to the next. */
  readonly kept = path.join(tmp('rebuild-kept'), 'built');
  private time = Date.now() - HOUR;

  /** Sources are named without an ending: that is their language's. */
  constructor(
    private readonly lang: Lang,
    files: Readonly<Record<string, string>>,
  ) {
    for (const [name, text] of Object.entries(files)) this.write(name, text);
  }

  file(name: string): string {
    return name.includes('.') ? name : sourceName(name, this.lang);
  }

  path(name: string): string {
    return path.join(this.dir, this.file(name));
  }

  read(name: string): string {
    return fs.readFileSync(this.path(name), 'utf8');
  }

  write(name: string, text: string): void {
    fs.mkdirSync(path.dirname(this.path(name)), { recursive: true });
    fs.writeFileSync(this.path(name), text);
    this.time += 1000;
    fs.utimesSync(this.path(name), new Date(this.time), new Date(this.time));
  }

  replace(name: string, what: string, by: string): void {
    assert.ok(this.read(name).includes(what), `${name} has ${what}`);
    this.write(name, this.read(name).replace(what, by));
  }

  remove(name: string): void {
    fs.rmSync(this.path(name));
  }

  async asked(): Promise<RunInput> {
    const session = new AnalysisSession(this.dir, new ParsePool(WASM, undefined, 0));
    const { files } = walk(this.dir);
    const graph = await session.analyze(files);
    return { ...askedOf(this.dir, graph, sourceFiles(files, graph), session.includePaths), workDir: tmp('rebuild-run'), buildDir: this.kept };
  }

  async run(extra: Partial<RunInput> = {}): Promise<Ran> {
    const compiled: string[] = [];
    const r = await runAndTrace({
      ...(await this.asked()),
      ...extra,
      onStage: (stage, unit, done) => {
        if (stage === 'build' && done !== undefined) compiled.push(unit!);
      },
    });
    return { r, compiled: compiled.sort() };
  }

  /** As if it had never been built. */
  anew(): Promise<Ran> {
    return this.run({ buildDir: undefined });
  }

  /** Its units by their files. */
  units(...names: string[]): string[] {
    return names.map((n) => this.file(n)).sort();
  }
}

/** All that a run shows but for its times and addresses: what could be called, what was, with which values, and what was said. */
function shown({ r }: Ran) {
  assert.ok(r.trace, `it ran: ${r.notes.join('; ')}\n${r.output}\n${r.buildDiagnostics.map((d) => d.message).join('\n')}`);
  const tr = r.trace;
  return {
    functions: tr.fns.map((f) => `${f.id} ${f.name} ${f.file}:${f.line}`),
    calls: tr.spans.fn.map((fn, i) => `${tr.fns[fn].id}(${(tr.args[i] ?? []).map((a) => `${a[0]}=${a[2]}`).join(', ')}) = ${tr.rets[i]?.[1]}`.replace(/0x[\da-f]+/gi, 'an address')),
    output: r.output,
    notes: r.notes,
    exit: tr.exit.code,
  };
}

const FILES: Readonly<Record<string, string>> = {
  main: `#include <stdio.h>
#include "shape.h"
#define LATE "late.h"
#include LATE
int count(int x);
int main(void) {
  printf("%d %d %d\\n", area(square(3)), late(4), count(5));
  return 0;
}
`,
  'shape.h': `#pragma once
struct shape { int sides, length; };
struct shape square(int length);
int area(struct shape s);
static inline int doubled(int x) { return 2 * x; }
`,
  shape: `#include "shape.h"
struct shape square(int length) { struct shape s = {4, length}; return s; }
int area(struct shape s) {return s.length * s.length + doubled(0);}
`,
  'late.h': 'static inline int late(int x) { return x - 1; }\n',
  'kinds.h': '#define KIND\n',
  count: `#include "kinds.h"
#include "limit.h"
KIND int step(int x) { return x < LIMIT ? x + 1 : x; }
int count(int x) { return step(x); }
`,
  'include/limit.h': '#define LIMIT 100\n',
};

/** Changes, one after the other, and the units that are to be compiled again after each. */
const CHANGES: readonly { of: string; change: (p: Program) => void; compiled: string[] }[] = [
  { of: 'nothing', change: () => undefined, compiled: [] },
  { of: 'nothing but the time of each file', change: (p) => Object.keys(FILES).forEach((name) => p.write(name, p.read(name))), compiled: [] },
  { of: 'what a function does', change: (p) => p.replace('shape', 'doubled(0)', 'doubled(1)'), compiled: ['shape'] },
  { of: 'the place of all functions of a file, by a new one', change: (p) => p.write('shape', `int corners(struct shape s);\nint corners(struct shape s) { return s.sides; }\n${p.read('shape')}`.replace(/^(.*\n.*\n)(#include.*\n)/, '$2$1')), compiled: ['shape'] },
  { of: 'two functions at once: one is gone, one is new elsewhere', change: (p) => {
    p.replace('shape', 'int corners(struct shape s);\nint corners(struct shape s) { return s.sides; }\n', '');
    p.write('count', `static int least(int x) { return x; }\n${p.read('count')}`.replace('return step(x)', 'return step(least(x))'));
  }, compiled: ['count', 'shape'] },
  { of: 'a function in a header', change: (p) => p.replace('shape.h', '2 * x', 'x + x'), compiled: ['main', 'shape'] },
  { of: 'a function in a header that only a macro names', change: (p) => p.replace('late.h', 'x - 1', 'x - 2'), compiled: ['main'] },
  { of: 'what a macro stands for in the head of a function, which takes no probe now', change: (p) => p.write('kinds.h', '#define KIND __attribute__((deprecated("constexpr")))\n'), compiled: ['count'] },
  { of: 'the same again, back', change: (p) => p.write('kinds.h', '#define KIND\n'), compiled: ['count'] },
  { of: 'whom a function is there for (static)', change: (p) => p.replace('count', 'KIND int step', 'KIND static int step'), compiled: ['count'] },
  { of: 'the header that a name means: a new one lies nearer', change: (p) => p.write('limit.h', '#define LIMIT 1\n'), compiled: ['count'] },
  { of: 'the same again, back', change: (p) => p.remove('limit.h'), compiled: ['count'] },
  { of: 'the name of a file', change: (p) => {
    p.write('figure', p.read('shape'));
    p.remove('shape');
  }, compiled: ['figure'] },
  { of: 'the units of the program: one more', change: (p) => {
    p.write('more', 'int more(int x) { return x; }\n');
    p.replace('main', 'int count(int x);', 'int count(int x);\nint more(int x);');
    p.replace('main', 'count(5)', 'more(count(5))');
  }, compiled: ['main', 'more'] },
];

for (const lang of langsOf('cc')) {
  describe(`${LANGS[lang].name}: built again`, { skip: noToolchain(lang) }, () => {
    it('after a change of …', async (t) => {
      const p = new Program(lang, FILES);
      const first = await p.run();
      assert.deepEqual(first.compiled, p.units('main', 'shape', 'count'));
      assert.deepEqual(first.r.notes.filter((n) => n.includes('without probes')), []);
      for (const { of, change, compiled } of CHANGES) {
        await t.test(of, async () => {
          change(p);
          const [again, anew] = await Promise.all([p.run(), p.anew()]);
          assert.deepEqual(shown(again), shown(anew));
          assert.deepEqual(again.compiled, p.units(...compiled));
        });
      }
    });

    it('with other flags, and with those from before', async () => {
      const p = new Program(lang, FILES);
      const flags = { buildFlags: ['-DLIMIT_NOT_USED'] };
      const all = p.units('main', 'shape', 'count');
      assert.deepEqual((await p.run()).compiled, all);
      assert.deepEqual((await p.run(flags)).compiled, all);
      assert.deepEqual((await p.run()).compiled, []);
      assert.deepEqual((await p.run(flags)).compiled, []);
    });

    it('a unit that does not compile with its probes: built without them, and said again each time', async () => {
      const p = new Program(lang, { ...FILES, count: '#define cgt_at(function) )\nint count(int x) { return x; }\n' });
      const first = await p.run();
      assert.ok(first.r.notes.some((n) => n.startsWith(`${p.file('count')}: built without probes`)), first.r.notes.join('\n'));
      const second = await p.run();
      assert.deepEqual(second.compiled, []);
      assert.deepEqual(shown(second), shown(first));
      p.write('count', FILES.count);
      const mended = await p.run();
      assert.deepEqual(mended.compiled, p.units('count'));
      assert.deepEqual(mended.r.notes.filter((n) => n.includes('without probes')), []);
    });

    it('several times at once: every one is whole, and one of them stays', async () => {
      const p = new Program(lang, FILES);
      const [one, other] = await Promise.all([p.run(), p.run()]);
      assert.deepEqual(shown(one), shown(other));
      assert.deepEqual((await p.run()).compiled, []);
    });

    it('beside a build that goes on, and after one whose process is gone', async () => {
      const p = new Program(lang, FILES);
      const all = (await p.run()).compiled;
      const mark = path.join(p.kept, 'building');
      const by = (pid: number, host = os.hostname()) => fs.writeFileSync(mark, JSON.stringify({ host, pid, build: 'another' }));
      by(process.pid);
      assert.deepEqual((await p.run()).compiled, all, 'in a folder of its own');
      assert.ok(fs.existsSync(mark), 'the other one’s');
      const { pid } = spawnSync(process.execPath, ['-e', '0']);
      by(pid);
      assert.deepEqual((await p.run()).compiled, []);
      assert.ok(!fs.existsSync(mark));
      // (of a process on another machine nothing is known but that it touches its mark)
      by(pid, 'another-machine');
      assert.deepEqual((await p.run()).compiled, all);
      fs.utimesSync(mark, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
      assert.deepEqual((await p.run()).compiled, []);
    });

    it('after one that was cancelled', async () => {
      const p = new Program(lang, FILES);
      const cancelled = new AbortController();
      const onStage: RunInput['onStage'] = (_, __, done) => {
        if (done) cancelled.abort();
      };
      const r = await runAndTrace({ ...(await p.asked()), signal: cancelled.signal, onStage });
      assert.equal(r.ok, false);
      assert.ok(!fs.existsSync(path.join(p.kept, 'building')), 'the next one can build there');
      p.replace('shape', 'doubled(0)', 'doubled(1)');
      const [again, anew] = await Promise.all([p.run(), p.anew()]);
      assert.deepEqual(shown(again), shown(anew));
    });

    it('when what was kept is damaged, or somebody changed it', async () => {
      const p = new Program(lang, FILES);
      const first = await p.run();
      const notes = path.join(p.kept, 'sources.json');
      fs.writeFileSync(notes, fs.readFileSync(notes, 'utf8').slice(0, 500));
      const second = await p.run();
      assert.deepEqual(shown(second), shown(first));
      fs.appendFileSync(path.join(p.kept, 'src', p.file('shape')), 'int never_asked_for(void) { return 0; }\n');
      const third = await p.run();
      assert.deepEqual(third.compiled, p.units('shape'));
      assert.deepEqual(shown(third), shown(first));
      const copy = path.join(p.kept, 'src', p.file('shape'));
      fs.rmSync(copy);
      fs.mkdirSync(path.join(copy, 'something of somebody else'), { recursive: true });
      const fourth = await p.run();
      assert.deepEqual(fourth.compiled, p.units('main', 'shape', 'count'));
      assert.deepEqual(shown(fourth), shown(first));
    });

    it('what runs before main runs in the same order each time', async () => {
      // the first has the most to compile: it is not the first that is ready
      const said = (n: number) => `#include <stdio.h>\n${n ? '' : Array.from({ length: 600 }, (_, i) => `static int idle${i}(void) { return ${i}; }`).join('\n')}
static void __attribute__((constructor)) begin${n}(void) { puts("part ${n}"); }\nint part${n}(void) { return ${n}; }\n`;
      const parts = [0, 1, 2, 3, 4, 5];
      const p = new Program(lang, {
        ...Object.fromEntries(parts.map((n) => [`part${n}`, said(n)])),
        main: `${parts.map((n) => `int part${n}(void);`).join('\n')}\nint main(void) { return ${parts.map((n) => `part${n}()`).join(' + ')} - 15; }\n`,
      });
      const first = shown(await p.run());
      assert.equal(first.output.match(/part \d/g)?.length, parts.length);
      p.write('part3', `${said(3)}\n`);
      assert.equal(shown(await p.run()).output, first.output);
      assert.equal(shown(await p.anew()).output, first.output);
    });

    it('with more to link than fits on a command line', async () => {
      const p = new Program(lang, FILES);
      const asked = await p.asked();
      // (folders that are not there, 29,800 characters of them)
      const linkFlags = Array.from({ length: 149 }, (_, i) => `-L/${String(i).padStart(3, '0')}${'x'.repeat(193)}`);
      const r = await runAndTrace({ ...asked, linkFlags });
      assert.ok(fs.existsSync(path.join(asked.workDir, 'objects.txt')));
      assert.deepEqual(shown({ r, compiled: [] }), shown(await p.run()));
    });

    it('units that only a function in a header calls are there at the first link', async () => {
      const p = new Program(lang, {
        main: '#include "log.h"\nint main(void) { return written(0); }\n',
        'log.h': '#pragma once\nint put(int x);\nint never(int x);\nstatic inline int written(int x) { return put(x); }\nstatic inline int not_asked_for(int x) { return never(x); }\n',
        log: 'int put(int x) { return x; }\n',
        never: '#error it is not part of the program\nint never(int x) { return x; }\n',
      });
      const log: string[] = [];
      const { compiled } = await p.run({ log: (line) => log.push(line) });
      assert.deepEqual(compiled, p.units('main', 'log'));
      assert.deepEqual(log.filter((l) => l.startsWith('link:')), []);
    });

    it('by a command of the project’s own, after all these changes', { skip: !posix && 'it needs a POSIX shell' }, async () => {
      const p = new Program(lang, FILES);
      const customBuild = { command: `${path.basename(tc[COMPILED_AS[lang].compiler]!)} -Iinclude ./*${p.file('')} -o "a program"`, program: 'a program' };
      const first = shown(await p.run({ customBuild }));
      assert.deepEqual(first.calls, shown(await p.run()).calls);
      for (const { change } of CHANGES) change(p);
      const [again, anew] = await Promise.all([p.run({ customBuild }), p.run({ customBuild, buildDir: undefined })]);
      assert.deepEqual(shown(again), shown(anew));
      assert.notDeepEqual(shown(again).calls, first.calls);
    });

    it('a copy for a build of the project’s own: links that lead out of it lead to nothing with probes', { skip: !posix && 'links need rights on Windows' }, async () => {
      const outside = tmp('rebuild-outside');
      const written: Record<string, string> = { one: 'int one(void) { return 1; }\n', 'more/two': 'int two(void) { return 2; }\n', 'more/data.txt': 'as it was\n' };
      const p = new Program(lang, { main: 'int one(void);\nint two(void);\nint three(void);\nint main(void) { return one() + two() + three() - 6; }\n', three: 'int three(void) { return 3; }\n' });
      const there = (name: string) => path.join(outside, p.file(name));
      fs.mkdirSync(path.join(outside, 'more'));
      for (const [name, text] of Object.entries(written)) fs.writeFileSync(there(name), text);
      fs.symlinkSync(there('one'), p.path('one'));
      fs.symlinkSync(path.join(outside, 'more'), path.join(p.dir, 'more'));
      fs.symlinkSync(p.file('three'), p.path('again'));
      const asked = await p.asked();
      // (an editor lists what lies behind links too, unlike the command line)
      const names = ['main', 'three', 'one', 'more/two', 'again'].map((n) => p.file(n));
      const files = names.map((rel) => {
        const abs = path.join(p.dir, rel);
        const { mtimeMs, size } = fs.statSync(abs);
        return { rel, abs, mtimeMs, size };
      });
      const session = new AnalysisSession(p.dir, new ParsePool(WASM, undefined, 0));
      const graph = await session.analyze(files);
      const { folder } = await tracedCopy({ ...asked, graph, files: sourceFiles(files, graph) });
      for (const [name, text] of Object.entries(written)) assert.equal(fs.readFileSync(there(name), 'utf8'), text, `${name} outside`);
      for (const name of names) assert.match(fs.readFileSync(path.join(folder, name), 'utf8'), /cgt_/, `${name} has probes in the copy`);
      assert.equal(fs.readFileSync(path.join(folder, 'more', 'data.txt'), 'utf8'), 'as it was\n');
      assert.ok(fs.lstatSync(path.join(folder, p.file('again'))).isSymbolicLink(), 'a link within the copy stays one');
      assert.doesNotMatch(p.read('main') + p.read('three'), /cgt_/, 'the workspace itself');
    });
  });
}

describe('run again after a change (every language)', () => {
  for (const lang of ALL_LANGS) {
    it(LANGS[lang].name, { skip: noToolchain(lang) }, async () => {
      const p = new Program(lang, { main: ADDS[lang] });
      assert.deepEqual(additions((await p.run()).r.trace!), ['0 + 0 = 0', '0 + 1 = 1', '1 + 2 = 3']);
      p.replace('main', 'return a + b', 'return a + b + 1');
      assert.deepEqual(additions((await p.run()).r.trace!), ['0 + 0 = 1', '1 + 1 = 3', '3 + 2 = 6']);
      assert.deepEqual(shown(await p.run()), shown(await p.anew()));
    });
  }
});

it('a folder among those of others: the ones nobody used for a month go', () => {
  const folders = tmp('folders');
  const mine = folderAmong(folders, '/one');
  const other = folderAmong(folders, '/other');
  assert.notEqual(mine, other);
  const long = new Date(Date.now() - 31 * 24 * HOUR);
  for (const folder of [mine, other]) fs.utimesSync(folder, long, long);
  assert.equal(folderAmong(folders, '/one'), mine);
  assert.deepEqual(fs.readdirSync(folders), [path.basename(mine)]);
  if (posix) assert.equal(fs.statSync(mine).mode & 0o777, 0o700, 'for nobody else to read');
});

it('a new file that somebody holds for a moment, as a virus scanner does on Windows, comes to its place', (t) => {
  const file = path.join(tmp('held'), 'file');
  const { renameSync } = nodeFs;
  let held = 3;
  t.mock.method(nodeFs, 'renameSync', (from: string, to: string) => {
    if (held-- > 0) throw Object.assign(new Error('it is held'), { code: 'EPERM' });
    renameSync(from, to);
  });
  put(file, 'text');
  assert.equal(held, -1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['file']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'text');
  // (what cannot be moved at all is told, and leaves nothing)
  held = Infinity;
  assert.throws(() => put(file, 'another'), { code: 'EPERM' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['file']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'text');
});
