/**
 * The whole extension as it ships, run without an editor (vscode.ts): what a view is told, and in which order, when it is
 * opened, opened for something, closed, opened again, in this session or the next one, while files are saved and while a
 * program runs.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { ALL_LANGS, FAMILIES, familyOf, familyTraits, LANGS, roleOf, type Family } from '../src/shared/langs';
import { atOnce, called, Disk, linesOf, ONE_MORE, saysThe } from './disk';
import { ADDS, GUESSED, programIn } from './programs';
import { noToolchain, sourceName } from './toolchain';
import { additions, traceIn, written } from './traced';
import { until, VsCode, type Page, type Session } from './vscode';

/** (Compilers are run only where that is what is tested.) */
const QUIET = { 'codeGraph.verify.mode': 'manual' };

function session(t: TestContext, disk: Disk, more: Session = {}): VsCode {
  const vscode = new VsCode(disk, { ...more, settings: { ...QUIET, ...more.settings } });
  t.after(() => vscode.close());
  return vscode;
}

/** Programs of every language in one workspace. */
const everything = (modules: number): Disk => new Disk(Object.fromEntries(ALL_LANGS.flatMap((lang) => programIn(lang, modules).map((f) => [`${lang}/${f.rel}`, f.text]))));

/** A line of the log about an analysis that is over. */
const analyses = ({ log }: VsCode): string[] => log.filter((line) => /^\[.*\] \d+ files/.test(line));
const AS_IT_WAS = /as they were at the end of the last session/;
const kinds = (page: Page): string[] => page.told.map((m) => m.type).filter((type) => type !== 'progress');
/** What went wrong, by the extension's log (what a compile check found is not that). */
const failures = ({ log }: VsCode): string[] => log.filter((line) => !line.startsWith('verify: ') && /fail|error|could not|ended/i.test(line));

describe('the extension: a workspace that is not trusted', () => {
  it('git is not asked what changed: the settings of a repository name commands that it runs', async (t) => {
    const offered: string[][] = [];
    const vscode = session(t, everything(1), { untrusted: true, picks: (labels) => void offered.push(labels) });
    const page = vscode.open().starts();
    await page.graphs(1);
    await vscode.command('changeImpact');
    assert.match(page.heardOf('changes')[0].error!, /untrusted/);
    assert.deepEqual(offered, []);
  });
});

describe('the extension: a view that opens', () => {
  it('its code is read while its page starts, which is told the graph first, and once', async (t) => {
    const disk = everything(3);
    const vscode = session(t, disk);
    const page = vscode.open();
    await until('the analysis', () => analyses(vscode).length);
    assert.equal(page.told.length, 0);
    await page.starts().graphs(1);
    await until('the hooks', () => page.heardOf('hooks')[0]);
    assert.deepEqual(kinds(page).slice(0, 1), ['graph']);
    const [graph, ...others] = page.heardOf('graph');
    assert.equal(graph.reason, 'initial');
    assert.equal(others.length, 0);
    assert.equal(analyses(vscode).length, 1);
    assert.deepEqual(saysThe(page.held!.graph), await atOnce(disk));
    assert.deepEqual(failures(vscode), []);
  });

  it('a page that is there before the code is read says how far that is', async (t) => {
    const vscode = session(t, everything(12));
    const page = vscode.open().starts();
    await page.graphs(1);
    assert.equal(kinds(page)[0], 'graph');
    const last = page.heardOf('progress').at(-1)!;
    assert.equal(last.done, last.total);
  });

  it('in the next session its code is not read again, and shown as it is where it changed since', async (t) => {
    const disk = everything(3);
    const first = session(t, disk);
    await first.open().starts().graphs(1);
    await first.close();

    const second = session(t, disk, { after: first });
    const page = second.open().starts();
    await page.graphs(1);
    assert.match(analyses(second)[0], AS_IT_WAS);
    assert.deepEqual(saysThe(page.held!.graph), await atOnce(disk));
    await second.close();

    for (const lang of ALL_LANGS) disk.add(sourceName(`${lang}/src/part0/unit1`, lang), ONE_MORE[lang].right);
    const third = session(t, disk, { after: second });
    const later = third.open().starts();
    await later.graphs(1);
    assert.doesNotMatch(analyses(third)[0], AS_IT_WAS);
    assert.deepEqual(saysThe(later.held!.graph), await atOnce(disk));
    assert.equal(later.held!.graph.entities.filter((e) => e.name === 'one_more').length, ALL_LANGS.length);
  });

  it('a page that starts anew gets all of the graph again, one that lost it too', async (t) => {
    const disk = everything(2);
    const vscode = session(t, disk);
    const page = vscode.open().starts();
    await page.graphs(1);
    const again = await page.starts().graphs(2);
    assert.deepEqual([again.reason, again.base], ['initial', undefined]);
    page.says({ type: 'needGraph' });
    const whole = await page.graphs(3);
    assert.deepEqual([whole.reason, whole.base], ['update', undefined], 'the view stays as it is');
    assert.equal(analyses(vscode).length, 1);
  });

  it('its code could not be read when it opened: it says why, and shows it once it can', async (t) => {
    const disk = everything(2);
    // (it is read as the view opens, and again when its page is there)
    const vscode = session(t, disk, { searchFails: 2 });
    const page = vscode.open().starts();
    const [{ message }] = await until('the reason', () => page.heardOf('error').length > 0 && page.heardOf('error'));
    assert.match(message, /no files can be looked for yet/);
    assert.equal(page.heardOf('graph').length, 0);
    vscode.save(sourceName('a_new_one', ALL_LANGS[0]), ONE_MORE[ALL_LANGS[0]].right);
    assert.equal((await page.graphs(1)).reason, 'initial');
    await until('the hooks', () => page.heardOf('hooks')[0]);
    assert.deepEqual(saysThe(page.held!.graph), await atOnce(disk));
  });

  it('closed while its code is read, or before its page was there: nothing fails, and the next one has it', async (t) => {
    const vscode = session(t, everything(6));
    const first = vscode.open();
    first.close();
    const second = vscode.open().starts();
    second.close();
    const third = vscode.open().starts();
    await third.graphs(1);
    assert.equal(third.heardOf('graph').length, 1);
    assert.deepEqual([kinds(first), kinds(second)], [[], []]);
    assert.deepEqual(failures(vscode), []);
  });
});

describe('the extension: what a view is opened for', () => {
  // the first time, when nothing was read yet, and again after the view was closed
  const both = async (t: TestContext, disk: Disk, command: string, on: string, more: Session = {}) => {
    const vscode = session(t, disk, more);
    const pages: Page[] = [];
    for (let i = 0; i < 2; i++) {
      const page = vscode.open(command, on).starts();
      pages.push(page);
      await until('the hooks', () => page.heardOf('hooks')[0]);
      page.close();
    }
    assert.deepEqual(failures(vscode), []);
    return { vscode, pages };
  };

  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: a file, a folder alone, a folder in the whole picture: shown once there is a graph to show it in`, async (t) => {
      const disk = everything(2);
      const file = sourceName(`${lang}/src/part0/unit1`, lang);
      const { pages } = await both(t, disk, 'showFile', file);
      for (const page of pages) {
        await until('the file', () => page.heardOf('focusFile')[0]);
        assert.deepEqual(kinds(page).filter((k) => k !== 'hooks' && k !== 'diagnostics'), ['graph', 'focusFile']);
        assert.equal(page.heardOf('focusFile')[0].file, file);
      }
      const alone = await both(t, disk, 'showFolder', `${lang}/src`);
      for (const page of alone.pages) assert.deepEqual(page.heardOf('showFolder'), [{ type: 'showFolder', path: `${lang}/src` }]);
      const inIt = await both(t, disk, 'analyzeFolder', lang);
      for (const page of inIt.pages) {
        await until('the folder', () => page.heardOf('revealPath')[0]);
        assert.deepEqual(page.heardOf('revealPath'), [{ type: 'revealPath', path: lang }]);
      }
    });

  it('a workspace too large to be read at once: the first reading takes in the folder or file asked for', async (t) => {
    const disk = Disk.of(programIn('c', 30));
    const settings = { 'codeGraph.maxFiles': 30 };
    const folder = await both(t, disk, 'analyzeFolder', 'src/part1', { settings });
    const file = await both(t, disk, 'showFile', 'src/part2/unit25.c', { settings });
    for (const [{ vscode, pages }, part] of [
      [folder, 'src/part1'],
      [file, 'src/part2'],
    ] as const) {
      const [first] = pages;
      assert.deepEqual(first.held!.graph.partial?.paths, [part]);
      assert.equal(first.heardOf('graph').length, 1);
      assert.equal(first.heardOf('revealPath').length, 0, 'the view opens the newest part itself');
      assert.deepEqual(vscode.said, []);
    }
    assert.equal(file.pages[0].heardOf('focusFile')[0].file, 'src/part2/unit25.c');
  });
});

describe('the extension: files change', () => {
  it('a view is told what a save changed, one that opens later sees it at once', async (t) => {
    const disk = everything(3);
    const vscode = session(t, disk);
    const page = vscode.open().starts();
    const first = await page.graphs(1);
    const save = (name: string) => {
      for (const lang of ALL_LANGS) vscode.save(sourceName(`${lang}/${name}`, lang), ONE_MORE[lang].right);
    };
    save('a_new_one');
    await until('the new files', () => page.held!.graph.files.length === disk.files.length);
    assert.equal(page.heardOf('graph')[1].base, first.seq, 'what changed since the graph it held');
    assert.deepEqual(saysThe(page.held!.graph), await atOnce(disk));

    page.close();
    save('another');
    vscode.remove(sourceName(`${ALL_LANGS[0]}/a_new_one`, ALL_LANGS[0]));
    const later = vscode.open().starts();
    await later.graphs(1);
    assert.deepEqual(saysThe(later.held!.graph), await atOnce(disk), 'the first graph it is told');
    assert.deepEqual(failures(vscode), []);
  });

});

describe('the extension: the compile check', () => {
  const checking = (t: TestContext, disk: Disk, mode: string, more: Session = {}) => session(t, disk, { ...more, settings: { 'codeGraph.verify.mode': mode } });
  /** The files with problems, each time a view was told of any. */
  const problems = (page: Page) => page.heardOf('diagnostics').flatMap((m) => (m.set === 'compile' ? [[...new Set(m.diagnostics.map((d) => d.file))]] : []));
  const told = (page: Page) => page.heardOf('task').flatMap((m) => (m.task === 'verify' ? [m.state] : []));
  /** How many files each check so far compiled. */
  const checks = ({ log }: VsCode) => log.flatMap((line) => /^verify: .*\((\d+) checked this time\)$/.exec(line)?.slice(1).map(Number) ?? []);

  for (const lang of ALL_LANGS)
    describe(LANGS[lang].name, { skip: noToolchain(lang) }, () => {
      const file = sourceName('src/part0/unit1', lang);
      const place = () => Disk.of(programIn(lang, 2));
      const units = place().files.filter((f) => familyTraits(lang).checks !== 'units' || roleOf(f) === 'source').length;

      it('a mistake saved while no view was open is found when one opens', async (t) => {
        const disk = place();
        const vscode = checking(t, disk, 'onOpenAndSave');
        const page = vscode.open().starts();
        assert.deepEqual(await until('the check', () => problems(page).at(-1)), []);
        page.close();
        vscode.save(file, disk.text(file) + ONE_MORE[lang].wrong);
        const later = vscode.open().starts();
        await until('the mistake', () => problems(later).at(-1)?.includes(file));
        assert.deepEqual(problems(later), [[], [file]], 'what was known, until it was checked');
        // (the save asks for a check too, which has nothing left to do where the view was quicker)
        assert.deepEqual(checks(vscode).filter((n) => n), [units, 1]);
      });

      it('a view hears of one when there is something to check, or when it asks for it, in the next session too', async (t) => {
        const disk = place();
        disk.add(file, ONE_MORE[lang].wrong);
        const first = checking(t, disk, 'onOpenAndSave');
        const page = first.open().starts();
        await until('the check', () => told(page).includes('done'));
        assert.deepEqual([told(page)[0], problems(page)], ['progress', [[file]]]);
        await first.close();

        const vscode = checking(t, disk, 'onOpenAndSave', { after: first });
        const later = vscode.open().starts();
        await until('the check', () => checks(vscode).length === 1 && problems(later)[0]);
        assert.deepEqual([checks(vscode), told(later), problems(later)], [[0], [], [[file]]]);
        later.says({ type: 'verify' });
        await until('the check', () => told(later).includes('done'));
        assert.deepEqual([checks(vscode), told(later).filter((s) => s !== 'progress'), problems(later)], [[0, 1], ['start', 'done'], [[file], [file]]]);
      });

      it('before a program runs: what has not been checked yet, whether or not that is done with each save', async (t) => {
        const main = sourceName('main', lang);
        const disk = new Disk({ [main]: ADDS[lang] });
        for (const [mode, expected] of [['onOpenAndSave', [1, 0]], ['onOpen', [1, 0]], ['manual', [1]]] as const) {
          disk.add(main, '\n');
          const vscode = checking(t, disk, mode);
          const page = vscode.open().starts();
          if (mode === 'manual') await page.graphs(1);
          else await until('the check', () => problems(page)[0]);
          await vscode.command('runTrace');
          assert.deepEqual(checks(vscode), expected, mode);
          assert.equal(page.heardOf('trace').length, 1);
          await vscode.close();
        }
      });
    });

  const some = ALL_LANGS.find((lang) => !noToolchain(lang));
  it('checked when a view opens, or when it asks, but not with each save, where the user wants it so', { skip: !some }, async (t) => {
    const file = sourceName('one', some!);
    for (const [mode, atOpening] of [['onOpen', [1]], ['manual', []]] as const) {
      const vscode = checking(t, new Disk({ [file]: ONE_MORE[some!].right }), mode);
      const page = vscode.open().starts();
      await page.graphs(1);
      if (atOpening.length) await until('the check', () => problems(page)[0]);
      vscode.save(file, ONE_MORE[some!].wrong);
      await page.graphs(2);
      page.says({ type: 'verify' });
      await until('the mistake', () => problems(page).at(-1)?.includes(file));
      assert.deepEqual(checks(vscode), [...atOpening, 1], mode);
    }
  });
});

describe('the extension: language servers', () => {
  /** An extension that brings a language server for a family's languages. */
  const INSTALLED: Readonly<Record<Family, string>> = { cc: 'llvm-vs-code-extensions.vscode-clangd', py: 'ms-python.vscode-pylance' };
  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: what one says of a guess is in the first graph a view is told`, async (t) => {
      const guess = GUESSED[lang];
      const { call, to } = guess;
      const disk = new Disk(linesOf(guess));
      const definition = (file: string, line: number) => (file === call.file && line === call.line ? to : undefined);
      const vscode = session(t, disk, { server: { id: INSTALLED[familyOf(lang)], definition } });
      const page = vscode.open().starts();
      await page.graphs(1);
      assert.deepEqual(called(page.held!.graph, guess), [[to.qname, 'exact']]);
    });
});

describe('the extension: a program that runs', () => {
  const adding = (t: TestContext, lang: (typeof ALL_LANGS)[number], how: string, more: Session = {}) =>
    session(t, new Disk({ [sourceName('main', lang)]: ADDS[lang] }), { ...more, settings: { 'codeGraph.run.args': [how], ...more.settings } });
  const traces = (page: Page) => page.heardOf('trace').map((m) => m.trace && traceIn(m.trace));
  /** A run as a view hears of it, from its start to its end. */
  const OF_A_RUN = ['task', 'live', 'trace', 'diagnostics'] as const;
  const story = (page: Page) =>
    page.heardOf(...OF_A_RUN).flatMap((m) => {
      if (m.type === 'task') return m.task === 'verify' ? [] : [`${m.task} ${m.state}`];
      if (m.type === 'live') return [`live ${m.state}`];
      return m.type === 'trace' ? ['trace'] : m.set === 'runtime' ? [`${m.diagnostics.length} problems`] : [];
    });
  const once = (told: string[]) => told.filter((what, i) => what !== told[i - 1]);

  for (const lang of ALL_LANGS)
    describe(LANGS[lang].name, { skip: noToolchain(lang) }, () => {
      it('its trace takes the place of what was followed, with the problems in it; a view that opens later is told them too', async (t) => {
        const vscode = adding(t, lang, 'fails');
        const page = vscode.open().starts();
        await page.graphs(1);
        page.says({ type: 'runTrace' });
        await until('the start', () => vscode.contexts.get('codeGraph.running') === true);
        await until('the end', () => vscode.contexts.get('codeGraph.running') === false);
        const told = once(story(page));
        assert.deepEqual(told.slice(0, 2), ['live end', FAMILIES[familyOf(lang)].built ? 'build start' : 'run start'], told.join(', '));
        assert.deepEqual(
          told.slice(told.indexOf('1 problems')),
          ['1 problems', 'trace', 'run done', 'live end'],
          told.join(', '),
        );
        const [trace] = traces(page);
        assert.deepEqual(additions(trace!), ['0 + 0 = 0', '0 + 1 = 1', '1 + 2 = 3']);
        assert.match(vscode.said.join(), /1 runtime failure/);
        assert.deepEqual(failures(vscode), []);

        page.close();
        const later = vscode.open().starts();
        await until('the trace', () => later.heardOf('trace').length);
        assert.deepEqual(kinds(later).filter((k) => ['graph', 'trace'].includes(k)), ['graph', 'trace']);
        assert.deepEqual(traces(later), [trace]);
        assert.deepEqual(later.heardOf('diagnostics').flatMap((m) => (m.set === 'runtime' ? m.diagnostics : [])), page.heardOf('diagnostics').flatMap((m) => (m.set === 'runtime' ? m.diagnostics : [])));
        later.says({ type: 'clearTrace' });
        await until('no trace', () => later.heardOf('trace').at(-1)!.trace === null);
        // (it was let go of)
        const last = later.starts();
        await last.graphs(2);
        await until('the hooks', () => last.heardOf('hooks')[1]);
        assert.equal(last.heardOf('trace').length, 2);
      });

      it('followed while it goes on, it stops at a hook the view sets, goes on, and is stopped from there', async (t) => {
        const vscode = adding(t, lang, 'endless');
        const page = vscode.open().starts();
        await page.graphs(1);
        page.says({ type: 'runTrace' });
        const calls = () => page.heardOf('live').at(-1)?.update?.calls ?? 0;
        await until('its calls', () => calls() > 3);
        const add = page.held!.graph.entities.find((e) => e.kind === 'function' && e.name === 'add')!;
        const paused = () => page.heardOf('hooks').at(-1)!.pauses?.paused ?? [];
        page.says({ type: 'setHook', hook: { fn: add.id } });
        const [stop] = await until('the hook', () => paused().length > 0 && paused());
        assert.equal(stop.fn, add.id);
        assert.equal(vscode.contexts.get('codeGraph.paused'), true);
        page.says({ type: 'step', key: stop.key });
        await until('one step', () => paused().length > 0 && paused()[0].key !== stop.key);
        page.says({ type: 'removeHooks' });
        page.says({ type: 'resume' });
        const now = calls();
        await until('more calls', () => !paused().length && calls() > now + 3);
        page.says({ type: 'stopRun' });
        const [trace] = await until('its trace', () => page.heardOf('trace').length > 0 && traces(page));
        assert.equal(trace!.exit.stopped, true);
        await until('the end', () => vscode.contexts.get('codeGraph.running') === false);
        assert.equal(page.heardOf('hooks').at(-1)!.pauses, null, 'no run follows the hooks any more');
      });
    });

  const some = ALL_LANGS.find((lang) => !noToolchain(lang));
  it('run again while it goes on: the views follow the new run alone', { skip: !some }, async (t) => {
    const args = ['endless'];
    const vscode = adding(t, some!, '', { settings: { 'codeGraph.run.args': args } });
    const page = vscode.open().starts();
    await page.graphs(1);
    const first = vscode.command('runTrace');
    await until('its calls', () => page.heardOf('live').some((m) => m.update?.calls));
    args.pop();
    const before = page.told.length;
    await Promise.all([first, vscode.command('runTrace')]);
    const [trace, ...others] = traces(page);
    assert.deepEqual([trace!.exit.code, others.length], [0, 0]);
    page.told.splice(0, before);
    const told = once(story(page).filter((what) => what !== 'live tick'));
    assert.deepEqual([told.filter((what) => what.endsWith('start')).length, told.filter((what) => what.endsWith('error')).length], [1, 0], told.join(', '));
    assert.deepEqual(told.slice(-3), ['trace', 'run done', 'live end']);
    assert.equal(vscode.contexts.get('codeGraph.running'), false);
  });

  it('a view of one process of a trace shows its part, and closes with a trace without that process', async (t) => {
    const disk = new Disk({ 'main.py': 'def serve():\n    pass\n', 'a.jsonl': written('serve', 2, 7), 'b.jsonl': written('serve', 5, 8), 'c.jsonl': written('serve', 1, 9) });
    let files = ['a.jsonl', 'b.jsonl'];
    const vscode = session(t, disk, { chooses: () => files.map((f) => path.join(disk.folder, f)), picks: (offered) => offered.find((o) => o === 'b') });
    const page = vscode.open().starts();
    await page.graphs(1);
    await vscode.command('loadTrace');
    assert.equal(vscode.contexts.get('codeGraph.multiProcess'), true);
    assert.equal(traces(page)[0]!.spans.t.length, 7);
    await vscode.command('splitTrace');
    const part = vscode.pages.at(-1)!.starts();
    assert.notEqual(part, page);
    const [{ scope }] = await until('its part', () => part.heardOf('trace').length > 0 && part.heardOf('trace'));
    assert.deepEqual([scope, traces(part)[0]!.spans.t.length], ['b', 5]);
    files = ['a.jsonl', 'c.jsonl'];
    await vscode.command('loadTrace');
    assert.equal(traces(page)[1]!.spans.t.length, 3);
    assert.ok(part.isClosed);
    files = ['main.py'];
    await vscode.command('loadTrace');
    assert.match(vscode.said.at(-1)!, /^Not a CodeGraph trace: main.py/);
    assert.equal(traces(page).length, 2, 'the trace there is stays');
  });

  it('the settings file to start from names what there is to run', async (t) => {
    const disk = new Disk(Object.fromEntries(ALL_LANGS.map((lang) => [`${lang}/${sourceName('main', lang)}`, ADDS[lang]])));
    const vscode = session(t, disk);
    await vscode.command('createConfig');
    const file = path.join(disk.folder, '.codegraph.json');
    assert.deepEqual(vscode.documents, [file]);
    const text = fs.readFileSync(file, 'utf8');
    for (const lang of ALL_LANGS) assert.ok(text.includes(`${lang}/${sourceName('main', lang)}`), text);
  });
});
