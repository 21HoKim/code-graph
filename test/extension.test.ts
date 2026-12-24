/**
 * The whole extension as it ships, run without an editor (vscode.ts): what a view is told, and in which order, when it is
 * opened, opened for something, closed, opened again, in this session or the next one, and while files are saved.
 */
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { ALL_LANGS, familyOf, LANGS, type Family } from '../src/shared/langs';
import { atOnce, called, Disk, linesOf, ONE_MORE, saysThe } from './disk';
import { GUESSED, programIn } from './programs';
import { noToolchain, sourceName } from './toolchain';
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
const failures = ({ log }: VsCode): string[] => log.filter((line) => /fail|error|could not|ended/i.test(line));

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

  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: a mistake saved while no view was open is found when one opens`, { skip: noToolchain(lang) }, async (t) => {
      const disk = Disk.of(programIn(lang, 2));
      const vscode = session(t, disk, { settings: { 'codeGraph.verify.mode': 'onOpenAndSave' } });
      const problems = (page: Page) => page.heardOf('diagnostics').flatMap((m) => (m.set === 'compile' ? [m.diagnostics.map((d) => d.file)] : []));
      const page = vscode.open().starts();
      assert.deepEqual(await until('the check', () => problems(page).at(-1)), []);
      page.close();
      const file = sourceName('src/part0/unit1', lang);
      vscode.save(file, disk.text(file) + ONE_MORE[lang].wrong);
      const later = vscode.open().starts();
      await until('the mistake', () => problems(later).at(-1)?.includes(file));
      assert.deepEqual(problems(later)[0], [], 'what was known, until it was checked');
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
