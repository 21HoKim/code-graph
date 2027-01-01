/**
 * The compile check (src/core/verify/checks.ts) checks a file again only when something it came of has changed, and what
 * it found is there in the next session too. Whatever changed, and whoever changed it, it has to say what a check says
 * that knows nothing yet; and nothing is checked that did not have to be.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { inEnglish } from '../src/core/exec';
import { CompileChecks, type Checked, type CheckInput, type ChecksFound } from '../src/core/verify/checks';
import { loadCompileCommands } from '../src/core/verify/compiledb';
import { COMPILED_AS } from '../src/core/verify/compiler';
import type { CheckSettings, EditorCalls, Progress } from '../src/core/workspace/api';
import { Store } from '../src/core/workspace/store';
import { Workspace, type WorkspaceParts } from '../src/core/workspace/workspace';
import type { With } from '../src/shared/calls';
import { ALL_LANGS, familyOf, languageOf, LANGS, langsOf, type Lang } from '../src/shared/langs';
import { Disk, ONE_MORE } from './disk';
import { checkFiles, noToolchain, sourceName, tc, TOOL } from './toolchain';
import { tmp } from './traced';
import { until } from './vscode';

const posix = process.platform !== 'win32';
/** The files of these tests were written long ago: one that was just written may change again while it is read. */
const YESTERDAY = Date.now() / 1000 - 24 * 3600;

/** An editor without language servers. */
const EDITOR: EditorCalls = {
  tokenTypes: async () => undefined,
  definition: async () => undefined,
  refined: async () => undefined,
  confirmRestart: async () => false,
  log: async () => undefined,
};

/** A workspace that is read and compile-checked as the extension does it, in one session after the other. */
class Sessions {
  readonly disk = new Disk({}, YESTERDAY);
  /** Where what is found is kept. */
  readonly storage = tmp('checks-kept');
  readonly settings: CheckSettings = { tools: {}, asBuilt: true, extraFlags: [], timeoutMs: 60_000 };
  readonly parts: WorkspaceParts = { ...new Disk().parts, storage: this.storage };
  private workspace = new Workspace(EDITOR, this.parts);

  constructor(t: TestContext, files: Readonly<Record<string, string>> = {}) {
    for (const [rel, text] of Object.entries(files)) this.disk.save(rel, text);
    t.after(() => this.workspace.dispose());
  }

  /** The session ends, and the next one begins. */
  async next(): Promise<void> {
    await this.workspace.close();
    this.workspace.dispose();
    this.workspace = new Workspace(EDITOR, this.parts);
  }

  /** As after a save, or `again`, as the user asks for it. */
  async check({ again, ...w }: { again?: boolean } & With<Progress> = {}): Promise<Checked> {
    await this.workspace.analyze(this.disk.reading());
    return this.workspace.check({ settings: this.settings, again }, w);
  }

  /** How many files were checked by that, and which have problems. */
  async due(again?: boolean): Promise<[now: number | undefined, wrong: string[]]> {
    const { diagnostics, info } = await this.check({ again });
    return [info.now, [...new Set(diagnostics.map((d) => d.file))].sort()];
  }

  /** It says what a check of the same files says that knows nothing of them. */
  async isAsAnew(what: string, again?: boolean): Promise<void> {
    const { diagnostics, info } = await this.check({ again });
    const { root, files, includePaths } = this.workspace.code();
    const { asBuilt, extraFlags, timeoutMs } = this.settings;
    const anew = await checkFiles({ root, files, includePaths, toolchain: tc, extraFlags, timeoutMs, compileCommands: asBuilt ? loadCompileCommands(root) : undefined });
    const said = (o: object) => JSON.parse(JSON.stringify({ ...o, now: 0, ms: 0 })) as unknown;
    assert.deepEqual(said({ diagnostics, ...info }), said(anew), what);
  }
}

/** Numbers that seem to be drawn at random, the same every time. */
function drawn(seed: number): (below: number) => number {
  let last = seed;
  return (below) => {
    last = (Math.imul(last, 1103515245) + 12345) >>> 0;
    return (last >>> 16) % below;
  };
}

/** Changes that are drawn one after the other, some of them several times. */
async function changed(s: Sessions, draw: (below: number) => number, times: number, changes: Readonly<Record<string, () => unknown>>): Promise<void> {
  const all: [string, () => unknown][] = [...Object.entries(changes), ['nothing', () => undefined], ['the session', () => s.next()]];
  for (let i = 0; i < times; i++) {
    const [what, change] = all[draw(all.length)];
    await change();
    await s.isAsAnew(`change ${i}: ${what}`, !draw(10));
  }
}

describe('the compile check says what a check of everything anew says', () => {
  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: files that change, come and go`, { skip: noToolchain(lang) }, async (t) => {
      const draw = drawn(1);
      const s = new Sessions(t);
      const file = () => sourceName(`src/unit${draw(6)}`, lang);
      const save = () => s.disk.save(file(), ONE_MORE[lang][draw(3) ? 'right' : 'wrong']);
      save();
      await changed(s, draw, 30, { 'a file': save, 'another file': save, 'a file that goes': () => s.disk.removed(file()) });
    });

  for (const lang of langsOf('cc'))
    it(`${LANGS[lang].name}: headers here and elsewhere, missing, found in another folder, flags, commands and files of the build`, { skip: noToolchain(lang) }, async (t) => {
      const draw = drawn(7);
      const oneOf = <T>(all: readonly T[]): T => all[draw(all.length)];
      const s = new Sessions(t);
      const { disk, settings } = s;
      const lib = new Disk({}, YESTERDAY);
      const FOLDERS = ['inc', 'src', 'inc/deep'];
      const save = (rel: string, lines: (string | false)[], to = disk) => to.save(rel, lines.filter((l) => l !== false).join('\n') + '\n');
      const unit = (i: number) => sourceName(`src/unit${i}`, lang);
      const saveUnit = (i = draw(6)) => {
        const [a, b] = [draw(5), draw(5)];
        save(unit(i), [`#include "h${a}.h"`, `#include <h${b}.h>`, !draw(4) && '#include "part.inc"', !draw(4) && '#include <lib.h>', `int f${i}(void) { return V${a} + V${b}; }`, !draw(5) && 'int wrong(void) { return missing; }']);
      };
      const saveHeader = (i = draw(5), folder = 'inc') =>
        save(`${folder}/h${i}.h`, ['#pragma once', `#define V${i} ${draw(9)}`, i > 0 && !draw(3) && `#include "h${draw(i)}.h"`, !draw(6) && `int bad${i}(void) { return nowhere; }`, ...(draw(8) ? [] : ['#ifndef CHOSEN', '#error "choose"', '#endif'])]);
      for (let i = 0; i < 5; i++) saveHeader(i);
      for (let i = 0; i < 6; i++) saveUnit(i);

      await changed(s, draw, 40, {
        'a unit': () => saveUnit(),
        'a unit that goes': () => disk.removed(unit(draw(6))),
        'a header': () => saveHeader(),
        'a header in another folder': () => saveHeader(undefined, oneOf(FOLDERS)),
        'a header that goes': () => disk.removed(`${oneOf(FOLDERS)}/h${draw(5)}.h`),
        'a file that is included, no header by its name, in another folder': () => {
          for (const folder of FOLDERS) disk.removed(`${folder}/part.inc`);
          save(`${oneOf(FOLDERS)}/part.inc`, [draw(3) ? `int part${draw(2)}(void);` : 'int part(void) { return none; }']);
        },
        'a library': () => save('lib.h', [draw(3) ? `int lib${draw(2)}(void);` : 'int lib(void) { return none; }'], lib),
        'a library that goes': () => lib.removed('lib.h'),
        'the flags': () => {
          settings.extraFlags = [...(draw(2) ? [] : [`-DCHOSEN=${draw(2)}`]), ...(draw(3) ? [`-I${lib.folder}`] : [])];
        },
        'the commands of the build': () => {
          const command = (rel: string) => ({
            directory: draw(6) ? disk.folder : path.join(disk.folder, 'gone'),
            file: path.join(disk.folder, rel),
            arguments: [tc[COMPILED_AS[lang].compiler], '-Iinc', ...(draw(3) ? [`-I${lib.folder}`] : []), `-DBUILT=${draw(2)}`, '-c', rel, '-o', 'x.o'],
          });
          disk.save('compile_commands.json', JSON.stringify([0, 1, 2, 3].filter(() => draw(2)).map((i) => command(unit(i)))));
        },
        'no commands of the build': () => disk.removed('compile_commands.json'),
        'the build files': () => save('CMakeLists.txt', [`include_directories(${oneOf(['inc/deep', 'src', 'nothing'])})`, !draw(2) && 'add_definitions(-DCHOSEN)']),
      });
    });
});

/** Files of a language, the first of them with a mistake: `one`, and as many others as asked for. */
function filesIn(lang: Lang, others: number): Record<string, string> {
  const right = Array.from({ length: others }, (_, i) => [sourceName(`other${i}`, lang), ONE_MORE[lang].right]);
  return { [sourceName('one', lang)]: ONE_MORE[lang].wrong, ...(Object.fromEntries(right) as Record<string, string>) };
}

describe('the compile check does what is due, and no more', () => {
  for (const lang of ALL_LANGS)
    describe(LANGS[lang].name, { skip: noToolchain(lang) }, () => {
      const { right, wrong } = ONE_MORE[lang];
      const [one, other] = [sourceName('one', lang), sourceName('other0', lang)];

      it('each file once, then those that somebody changed, in the next session too', async (t) => {
        const s = new Sessions(t, filesIn(lang, 2));
        const first = await s.check();
        assert.deepEqual([first.info.now, first.info.checked], [3, { [familyOf(lang)]: 3 }]);
        assert.deepEqual(await s.due(), [0, [one]]);
        assert.equal((await s.check()).id, first.id, 'nothing else was found');
        s.disk.save(other, wrong);
        assert.deepEqual(await s.due(), [1, [one, other]]);
        await s.next();
        const later = await s.check();
        assert.deepEqual([later.info.now, later.info.checked], [0, first.info.checked]);
        assert.notEqual(later.id, first.id);
        await s.next();
        s.disk.save(one, right);
        assert.deepEqual(await s.due(), [1, [other]]);
        s.disk.remove(other);
        assert.deepEqual(await s.due(), [0, []]);
      });

      it('asked for by the user: also those that have problems', async (t) => {
        const s = new Sessions(t, filesIn(lang, 2));
        assert.deepEqual(await s.due(true), [3, [one]]);
        assert.deepEqual(await s.due(true), [1, [one]]);
        s.disk.save(one, right);
        assert.deepEqual([await s.due(true), await s.due(true)], [[1, []], [0, []]]);
      });

      it('how far it is, and what was found until it is stopped', async (t) => {
        const s = new Sessions(t, filesIn(lang, 149));
        const told: Progress[] = [];
        const stop = new AbortController();
        const news = (p: Progress) => {
          told.push(p);
          if (p.done === 1) stop.abort(new Error('the view is closed'));
        };
        await assert.rejects(s.check({ news, signal: stop.signal }), /the view is closed/);
        assert.deepEqual(told.slice(0, 2), [{ done: 0, total: 150 }, { done: 1, total: 150 }]);
        const [left, wrong] = await s.due();
        assert.ok(left! < 150, `${left} were left`);
        assert.deepEqual(wrong, [one]);
        const more: Progress[] = [];
        await s.check({ news: (p) => more.push(p) });
        assert.deepEqual(more, [], 'nothing is due: nothing is told');
      });

      it('nothing to check them with: that is said, and once there is something all are checked', async (t) => {
        const s = new Sessions(t, filesIn(lang, 1));
        const before = process.env.PATH;
        try {
          process.env.PATH = tmp('no-tools');
          const { info, diagnostics } = await s.check();
          assert.deepEqual([info.now, info.checked, diagnostics.length], [0, {}, 0]);
          assert.match(info.notes.join('\n'), /^no .* found \(set codeGraph\.verify\./);
        } finally {
          process.env.PATH = before;
        }
        assert.deepEqual(await s.due(true), [2, [one]]);
      });

      it('while it asks which tools there are it can be stopped, and what was known is known', { skip: !posix && 'the stand-in is a shell script' }, async () => {
        const disk = new Disk(filesIn(lang, 1), YESTERDAY);
        const tool = standIn(lang, 'case "$*" in *--version*|*find_spec*) [ -e slow ] && touch asked && exec sleep 60;; esac');
        const checks = new CompileChecks();
        const input = inputOf(disk, { toolchain: { ...tc, ...tool.toolchain } });
        const first = await checks.check(input);
        assert.equal(first.info.now, 2);
        tool.write('slow');
        const stop = new AbortController();
        const checking = checks.check({ ...input, again: true, signal: stop.signal });
        await until('the question', () => tool.has('asked'));
        stop.abort(new Error('the view is closed'));
        await assert.rejects(checking, /the view is closed/);
        tool.remove('slow');
        const { info, id } = await checks.check(input);
        assert.deepEqual([info.now, id], [0, first.id]);
      });
    });

  for (const lang of langsOf('cc'))
    describe(`${LANGS[lang].name}: what else a file comes of`, { skip: noToolchain(lang) }, () => {
      const [a, b] = [sourceName('src/a', lang), sourceName('src/b', lang)];

      it('a header: the files that include it, by others too', async (t) => {
        const lib = new Disk({ 'lib.h': 'int lib(void);\n' }, YESTERDAY);
        const s = new Sessions(t, { 'src/near.h': '#include "far.h"\n', 'src/far.h': '#include <lib.h>\n', [a]: '#include "near.h"\n', [b]: 'int b;\n' });
        s.settings.extraFlags = [`-I${lib.folder}`];
        assert.deepEqual(await s.due(), [2, []]);
        s.disk.save('src/far.h', '#include <lib.h>\nint far(void) { return missing; }\n');
        assert.deepEqual(await s.due(), [1, ['src/far.h']]);
        s.disk.save('src/far.h', '#include <lib.h>\n');
        assert.deepEqual(await s.due(), [1, []]);
        lib.save('lib.h', 'int lib(void) { return missing; }\n');
        assert.deepEqual(await s.due(), [1, ['src/far.h']], 'one outside the workspace: said where it is included');
      });

      it('a problem in a file that the compiler names by where a link leads: at the file of the workspace', async (t) => {
        const s = new Sessions(t, { 'inc/far.h': 'int far(void) { return missing; }\n', [a]: '#include "far.h"\nint a;\n', [b]: 'int b;\nint wrong(void) { return missing; }\n' });
        // (a junction: Windows makes one without a privilege, and other systems make a link of it)
        const link = `${s.disk.folder}-link`;
        fs.symlinkSync(s.disk.folder, link, 'junction');
        t.after(() => fs.unlinkSync(link));
        const files = ['inc/far.h', a, b].map((rel) => ({ abs: path.join(link, rel), rel, lang }));
        const real = fs.realpathSync.native(s.disk.folder);
        const db = [a, b].map((file) => ({ directory: real, file: path.join(real, file), arguments: [TOOL[lang], `-I${path.join(real, 'inc')}`, '-c', path.join(real, file)] }));
        s.disk.save('compile_commands.json', JSON.stringify(db));
        const wrong = async (o: Pick<Parameters<typeof checkFiles>[0], 'compileCommands' | 'extraFlags'>) => {
          const { diagnostics } = await checkFiles({ root: link, files, includePaths: [], toolchain: tc, ...o });
          return [...new Set(diagnostics.map((d) => `${d.file}:${d.line}`))].sort();
        };
        const each = ['inc/far.h:1', `${b}:2`];
        assert.deepEqual(await wrong({ compileCommands: loadCompileCommands(link) }), each, 'by the commands of a build');
        assert.deepEqual(await wrong({ extraFlags: [`-I${path.join(real, 'inc')}`] }), each, 'by flags that somebody wrote');
      });

      it('a header of the same name that is found before the other', async (t) => {
        const s = new Sessions(t, { 'inc/one.h': 'int one(void);\n', [a]: '#include "one.h"\n', [b]: 'int b;\n' });
        s.settings.extraFlags = [`-I${path.join(s.disk.folder, 'inc')}`];
        assert.deepEqual([await s.due(), await s.due()], [[2, []], [0, []]]);
        s.disk.save('src/one.h', 'int one(void) { return missing; }\n');
        assert.deepEqual(await s.due(), [1, ['src/one.h']]);
        s.disk.remove('src/one.h');
        assert.deepEqual(await s.due(), [1, []]);
        s.disk.save('src/ONE.h', 'int one(void);\n');
        assert.equal((await s.due())[0], 1, 'one that some file systems take for it, which Clang then remarks on');
      });

      for (const [where, place] of [
        ['beside the file', 'src/late.h'],
        ['in a folder of headers', 'inc/late.h'],
        ['in a folder that is new, below one', 'inc/new/late.h'],
      ])
        it(`a header that was missing, once it is there: ${where}`, async (t) => {
          const s = new Sessions(t, { 'inc/first.h': '\n', [a]: '#include "late.h"\n', [b]: 'int b;\n' });
          s.settings.extraFlags = [`-I${path.join(s.disk.folder, 'inc')}`];
          assert.deepEqual([await s.due(), await s.due()], [[2, [a]], [0, [a]]]);
          s.disk.save(place, 'int late(void);\n');
          assert.deepEqual([await s.due(), await s.due()], [[1, []], [0, []]]);
          s.disk.save(place, 'int late(void) { return missing; }\n');
          assert.equal((await s.due())[0], 1);
        });

      it('a header that is missing behind more mistakes than the compiler goes on after: not everything there is', async (t) => {
        const s = new Sessions(t, { [a]: `${'#error one more\n'.repeat(40)}#include "late.h"\n`, [b]: 'int b;\n' });
        assert.deepEqual([await s.due(), await s.due()], [[2, [a]], [0, [a]]]);
        s.disk.save(b, 'int b, c;\n');
        assert.deepEqual(await s.due(), [1, [a]]);
      });

      it('the flags: all of them; a command of the build: the file it is for', async (t) => {
        const s = new Sessions(t, { [a]: '#ifdef WRONG\nint a(void) { return missing; }\n#endif\n', [b]: 'int b;\n' });
        assert.deepEqual(await s.due(), [2, []]);
        s.settings.extraFlags = ['-DWRONG'];
        assert.deepEqual(await s.due(), [2, [a]]);
        s.settings.extraFlags = [];
        assert.deepEqual(await s.due(), [2, []]);
        const command = { directory: s.disk.folder, file: a, arguments: [tc[COMPILED_AS[lang].compiler], '-DWRONG', '-c', a] };
        s.disk.save('compile_commands.json', JSON.stringify([command]));
        assert.deepEqual(await s.due(), [1, [a]]);
        s.disk.remove('compile_commands.json');
        assert.deepEqual(await s.due(), [1, []]);
      });

      it('a configuration that was guessed: it is said each time, and guessed again when a build file names another', async (t) => {
        const s = new Sessions(t, { [a]: '#if defined(FIRST)\n#elif defined(SECOND)\n#else\n#error "which?"\n#endif\n', [b]: 'int b;\n' });
        const said = async () => {
          const { info } = await s.check();
          return [info.now, /-D\w+/.exec(info.notes.join('\n'))?.[0]];
        };
        assert.deepEqual([await said(), await said()], [[2, '-DFIRST'], [0, '-DFIRST']]);
        s.disk.save('build.sh', 'cc -DSECOND src/*\n');
        assert.deepEqual([await said(), await said()], [[1, '-DSECOND'], [0, '-DSECOND']]);
      });

      describe('its compiler', { skip: !posix && 'the stand-in is a shell script' }, () => {
        /** A session with a compiler that does this first. */
        const by = (t: TestContext, does: string, files: Record<string, string>) => {
          const s = new Sessions(t, files);
          const tool = standIn(lang, does);
          s.settings.tools = tool.toolchain;
          return { s, tool };
        };

        it('does not say which files it reads: each may have read any', async (t) => {
          const { s } = by(t, 'case "$*" in *--version*) echo "a compiler 1.0"; exit;; esac', { 'src/a.h': '\n', [a]: '#include "a.h"\n', [b]: 'int b;\n', 'c.py': '\n' });
          assert.deepEqual((await s.check()).info.checked.cc, 2);
          assert.deepEqual(await s.due(), [0, []]);
          s.disk.save('src/a.h', 'int a;\n');
          assert.deepEqual(await s.due(), [2, []]);
        });

        it('takes too long: that is known until it has longer for it', async (t) => {
          const { s, tool } = by(t, 'case "$*" in *--version*|*-MG*) ;; *) [ -e slow ] && exec sleep 60;; esac', { [a]: 'int a;\n' });
          tool.write('slow');
          s.settings.timeoutMs = 1000;
          const { diagnostics } = await s.check();
          assert.deepEqual(diagnostics.map((d) => [d.file, d.severity, d.message]), [[a, 'warning', 'compile check timed out after 1 s']]);
          tool.remove('slow');
          assert.deepEqual(await s.due(), [0, [a]]);
          s.settings.timeoutMs = 60_000;
          assert.deepEqual(await s.due(), [1, []]);
        });

        it('is ended, and what it had started writes on: the check ends as it should, and nothing is left of it', async (t) => {
          const { s, tool } = by(t, 'case "$*" in *-MF*) while [ "$1" != -MF ]; do shift; done; echo "$2" >list; exec sleep 60;; esac', { [a]: 'int a;\n' });
          const stop = new AbortController();
          const ended = s.check({ signal: stop.signal }).then(() => 'to the end', String);
          const list = await until('the list', () => tool.has('list') && tool.read('list'));
          // (as the compiler does whose driver is ended: more files, until the check has begun to clear them away)
          const left = spawn('/bin/sh', ['-c', 'while :; do : >"$1.$((i=i+1))"; done', 'sh', list]);
          await until('more files', () => fs.existsSync(`${list}.9`));
          stop.abort(new Error('the view is closed'));
          await until('them to go', () => !fs.existsSync(`${list}.9`));
          left.kill();
          assert.match(await ended, /the view is closed/);
          assert.ok(!fs.existsSync(path.dirname(list)));
        });

        it('fails by itself: it is tried again the next time', async (t) => {
          const { s, tool } = by(t, 'case "$*" in *--version*) ;; *) [ -e ill ] && echo "cc: internal compiler error: Killed (program cc1)" >&2 && exit 4;; esac', { [a]: 'int a;\n' });
          tool.write('ill');
          assert.deepEqual([await s.due(), await s.due()], [[1, [a]], [1, [a]]]);
          tool.remove('ill');
          assert.deepEqual([await s.due(), await s.due()], [[1, []], [0, []]]);
        });

        it('has read a file that then changed: the next time it is read again', async (t) => {
          const { s, tool } = by(t, 'if [ -e then ]; then "$real" "$@"; code=$?; mv then "$(cat where)"; exit $code; fi', { 'src/a.h': 'int a;\n', [a]: '#include "a.h"\n' });
          tool.write('where', path.join(s.disk.folder, 'src/a.h'));
          await s.check();
          tool.write('then', 'int a(void) { return missing; }\n');
          s.disk.save(a, '#include "a.h"\nint more;\n');
          assert.deepEqual(await s.due(), [1, []]);
          assert.deepEqual([await s.due(), await s.due()], [[1, ['src/a.h']], [0, ['src/a.h']]]);
        });

        it('is another one now, with the same name', async (t) => {
          const { s, tool } = by(t, 'case "$*" in *--version*) cat edition;; esac', { [a]: 'int a;\n' });
          tool.write('edition', '1\n');
          assert.deepEqual([await s.due(), await s.due()], [[1, []], [0, []]]);
          tool.write('edition', '2\n');
          assert.deepEqual(await s.due(), [0, []], 'it was asked once');
          await s.next();
          assert.deepEqual([await s.due(), await s.due()], [[1, []], [0, []]]);
        });

        it('speaks the language of the system: it is asked to speak English', async (t) => {
          // as gcc does it where its translations are installed
          const speaks = 'case "${LC_ALL:-${LC_MESSAGES:-$LANG}}" in ko*) "$real" "$@" 2>said; code=$?; sed "s/No such file or directory/그런 파일이나 디렉터리가 없습니다/" said >&2; exit $code;; esac';
          const { s } = by(t, speaks, { 'inc/deep/late.h': '\n', [a]: '#include <late.h>\n' });
          s.settings.extraFlags = [`-I${path.join(s.disk.folder, 'inc')}`];
          const before = { ...process.env };
          try {
            for (const names of [{ LANG: 'ko_KR.UTF-8' }, { LC_ALL: 'ko_KR.UTF-8' }]) {
              for (const name of ['LANG', 'LC_ALL', 'LC_MESSAGES']) delete process.env[name];
              Object.assign(process.env, names);
              const { diagnostics, info } = await s.check({ again: true });
              assert.deepEqual(diagnostics, [], JSON.stringify(names));
              assert.match(info.notes.join('\n'), /late\.h → folder /);
              s.disk.save(a, '#include <late.h>\nint a;\n');
            }
          } finally {
            for (const name of ['LANG', 'LC_ALL', 'LC_MESSAGES']) delete process.env[name];
            Object.assign(process.env, before);
          }
        });
      });
    });

  for (const lang of langsOf('py'))
    describe(`${LANGS[lang].name}: its interpreter`, { skip: noToolchain(lang) }, () => {
      const [a, b] = [sourceName('a', lang), sourceName('b', lang)];

      it('finds names that are not defined once pyflakes is installed', async (t) => {
        const s = new Sessions(t, { [a]: 'x = missing\n', [b]: 'x = 1\n' });
        const own = interpreter();
        s.settings.tools = { python: own.python };
        assert.deepEqual(await s.due(), [2, []]);
        await s.next();
        assert.deepEqual(await s.due(), [0, []]);
        // (as much of it as the check uses, for names in files that end with one)
        own.install('pyflakes/__init__.py', '');
        own.install('pyflakes/messages.py', 'class UndefinedName:\n    message = "undefined name %r"\n    lineno, col, message_args = 1, 4, ("missing",)\nclass UndefinedLocal: pass\nclass UndefinedExport: pass\n');
        own.install('pyflakes/api.py', 'from . import messages\ndef check(text, name, reporter):\n    if text.endswith("missing\\n"): reporter.flake(messages.UndefinedName())\n');
        await s.next();
        const { diagnostics, info } = await s.check();
        assert.deepEqual([info.now, diagnostics.map((d) => `${d.file}:${d.line}:${d.col} ${d.message}`)], [2, [`${a}:1:5 undefined name 'missing' (pyflakes)`]]);
      });

      it('ends while it checks a file, or takes too long for it: that is said of it, and the others are checked', async (t) => {
        const s = new Sessions(t, { ...filesIn(lang, 8), [a]: '# ends it\n', [b]: '# ends it, too\n' });
        const own = interpreter();
        own.install('ends.pth', 'import ends\n');
        own.install('ends.py', 'import builtins, os\nreal = builtins.compile\ndef compile(text, *args, **more):\n    if isinstance(text, bytes) and text.startswith(b"# ends it"): os._exit(3)\n    return real(text, *args, **more)\nbuiltins.compile = compile\n');
        s.settings.tools = { python: own.python };
        const { diagnostics, info } = await s.check();
        assert.deepEqual([info.now, info.notes], [11, []]);
        assert.deepEqual(diagnostics.map((d) => [d.file, d.severity]), [[a, 'error'], [b, 'error'], [sourceName('one', lang), 'error']]);
        assert.equal(diagnostics[0].message, 'compile check ended the interpreter');
        assert.equal((await s.check()).info.now, 0);
      });
    });

  it('files by any name, in every language, and one that is gone when it is its turn', { skip: ALL_LANGS.map(noToolchain).find(Boolean) }, async () => {
    const named = (lang: Lang) => sourceName('폴더 하나/한글 $이름', lang);
    const disk = new Disk(Object.fromEntries(ALL_LANGS.map((lang) => [named(lang), ONE_MORE[lang].wrong])), YESTERDAY);
    const input = inputOf(disk);
    const gone = ALL_LANGS.map((lang) => ({ rel: sourceName('gone', lang), abs: path.join(disk.folder, sourceName('gone', lang)), lang }));
    const { diagnostics, info } = await new CompileChecks().check({ ...input, files: [...input.files, ...gone] });
    const wrong = new Set(diagnostics.map((d) => d.file));
    for (const lang of ALL_LANGS) assert.ok(wrong.has(named(lang)), `${named(lang)} in ${[...wrong].join(', ')}`);
    assert.ok((info.now ?? 0) >= ALL_LANGS.length);
  });
});

/** A compiler or interpreter that is a shell script: it `does` this in a folder of its own, then what the one of this machine does. */
function standIn(lang: Lang, does: string) {
  const dir = tmp('stand-in');
  const tool = path.join(dir, 'tool');
  fs.writeFileSync(tool, `#!/bin/sh\nreal='${TOOL[lang]}'\nat="$PWD"\ncd '${dir}'\n${does}\ncd "$at"\nexec "$real" "$@"\n`, { mode: 0o755 });
  const file = (name: string) => path.join(dir, name);
  return {
    toolchain: { cc: tool, cxx: tool, python: tool },
    write: (name: string, text = '') => fs.writeFileSync(file(name), text),
    read: (name: string) => fs.readFileSync(file(name), 'utf8').trim(),
    remove: (name: string) => fs.rmSync(file(name)),
    has: (name: string) => fs.existsSync(file(name)),
  };
}

/** A Python interpreter of its own, to install modules in. */
function interpreter() {
  const dir = path.join(tmp('interpreter'), 'own');
  const { status, stderr } = spawnSync(tc.python!, ['-m', 'venv', '--without-pip', dir], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  const python = path.join(dir, ...(posix ? ['bin', 'python3'] : ['Scripts', 'python.exe']));
  const where = spawnSync(python, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' }).stdout.trim();
  return {
    python,
    install(name: string, text: string) {
      fs.mkdirSync(path.dirname(path.join(where, name)), { recursive: true });
      fs.writeFileSync(path.join(where, name), text);
    },
  };
}

/** What the engine is asked for, to check all that is on the disk. */
function inputOf(disk: Disk, more: Partial<CheckInput> = {}): CheckInput {
  const files = disk.files.map((rel) => ({ rel, abs: path.join(disk.folder, rel), lang: languageOf(rel)! }));
  return { root: disk.folder, files, includePaths: [], toolchain: tc, ...more };
}

describe('the compile check asked for by several', { skip: noToolchain('c') }, () => {
  const { right, wrong } = ONE_MORE.c;
  const place = (others = 0) => new Disk(filesIn('c', others), YESTERDAY);

  it('at once: what is asked for last counts, and all get it', async () => {
    const disk = place();
    const checks = new CompileChecks();
    let later: Promise<Checked> | undefined;
    // (the first one is under way)
    const first = await checks.check(
      inputOf(disk, {
        onProgress: () => {
          if (later) return;
          disk.save('one.c', right);
          disk.save('two.c', wrong);
          later = checks.check(inputOf(disk));
        },
      }),
    );
    assert.deepEqual(first.diagnostics.map((d) => d.file), ['two.c']);
    assert.equal(await later, first);
  });

  it('it goes on while one of them waits for it, and is stopped when none does', async () => {
    const disk = place(59);
    for (const [who, stays] of [['the first', 1], ['the second', 0], ['nobody', -1]] as const) {
      const checks = new CompileChecks();
      const stops = [new AbortController(), new AbortController()];
      const leave = () => {
        for (const [i, stop] of stops.entries()) if (i !== stays) stop.abort(new Error(`asker ${i} left`));
      };
      const both = await Promise.allSettled(stops.map(({ signal }) => checks.check(inputOf(disk, { signal, onProgress: (done) => done === 1 && leave() }))));
      assert.deepEqual(both.map((b) => b.status), stays < 0 ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled'], who);
      if (stays < 0) assert.ok(checks.size < 60, 'what was not under way was not begun');
    }
  });

  it('once its session has ended there is none any more', async () => {
    const checks = new CompileChecks();
    const checking = checks.check(inputOf(place(59), { onProgress: () => void checks.close() }));
    await assert.rejects(checking, /the session has ended/);
    await assert.rejects(checks.check(inputOf(place())), /the session has ended/);
  });

  it('two sessions that keep what they find in one place: what the next one takes back is right', async () => {
    const disk = place(3);
    const kept: ChecksFound[] = [];
    const session = async () => {
      const checks = new CompileChecks();
      checks.restore(JSON.parse(JSON.stringify(kept), (key, value: unknown) => (key === 'read' ? Uint32Array.from(Object.values(value as object) as number[]) : value)) as ChecksFound[]);
      checks.onChecked = (found) => void kept.push(found!);
      return checks;
    };
    await (await session()).check(inputOf(disk));
    const [first, second] = [await session(), await session()];
    // each of them finds something else in files that are new to it, and as many
    for (const [checks, name] of [[first, 'other0.c'], [second, 'other1.c'], [first, 'other2.c'], [second, 'one.c']] as const) {
      disk.save(name, wrong);
      const { files, ...input } = inputOf(disk);
      await checks.check({ ...input, files: files.filter((f) => f.rel === name) });
    }
    const third = await session();
    const { diagnostics } = await third.check(inputOf(disk));
    assert.deepEqual(diagnostics.map((d) => d.file), disk.files);
    for (const name of disk.files) {
      disk.save(name, right);
      const { info } = await (await session()).check(inputOf(disk));
      assert.ok(info.now! > 0, `${name} has changed`);
    }
  });
});

describe('what compile checks found is kept', { skip: noToolchain('c') }, () => {
  it('without what is not so any more, once that is most of it', async (t) => {
    const s = new Sessions(t, filesIn('c', 39));
    const pieces = async () => (await new Store(s.storage).read('compile-checks')).pieces.length;
    let most = 0;
    for (let i = 0; i < 8; i++) {
      for (const rel of s.disk.files) s.disk.save(rel, s.disk.text(rel));
      assert.equal((await s.due())[0], 40);
      most = Math.max(most, await pieces());
    }
    await s.next();
    assert.ok((await pieces()) < most, 'it was written anew');
    assert.deepEqual(await s.due(), [0, ['one.c']]);
  });

  it('but not when it is damaged, nor what another version found', async (t) => {
    const s = new Sessions(t, filesIn('c', 9));
    await s.check();
    await s.next();
    const file = path.join(s.storage, 'compile-checks.kept');
    const bytes = fs.readFileSync(file);
    bytes[Math.floor(bytes.length / 2)] ^= 1;
    fs.writeFileSync(file, bytes);
    assert.deepEqual(await s.due(), [10, ['one.c']]);
    await s.next();
    assert.deepEqual(await s.due(), [0, ['one.c']]);

    const parseWorker = path.join(tmp('version'), 'parseWorker.js');
    fs.copyFileSync(s.parts.parseWorker, parseWorker);
    s.parts.parseWorker = parseWorker;
    await s.next();
    assert.deepEqual(await s.due(), [10, ['one.c']]);
    await s.next();
    assert.deepEqual(await s.due(), [0, ['one.c']]);
  });
});

it('tools are asked to speak English, and may print every letter that they could before', () => {
  assert.deepEqual(inEnglish({ A: '1', LANG: 'ko_KR.UTF-8' }), { A: '1', LANG: 'ko_KR.UTF-8', LC_MESSAGES: 'C' });
  assert.deepEqual(inEnglish({ LC_ALL: 'ko_KR.UTF-8', LANG: 'C', LC_MESSAGES: 'fr' }), { LANG: 'ko_KR.UTF-8', LC_CTYPE: 'ko_KR.UTF-8', LC_MESSAGES: 'C' });
});
