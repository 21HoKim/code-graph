/**
 * The workspace as the extension asks for it (core/workspace). Whatever was saved, asked for at the same time, said by a
 * language server in between or kept from the last session, its graph has to be the one that reading all the files at
 * once gives, and the view, told only what changed, has to hold that same graph; on a thread of its own it does the same.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph, Relation } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { unitsAffectedBy } from '../src/core/verify/checks';
import type { Analysis, CheckSettings, EditorCalls, Progress, Reading, WorkspaceCalls } from '../src/core/workspace/api';
import { Folders } from '../src/core/workspace/folders';
import { RemoteWorkspace } from '../src/core/workspace/remote';
import { Store } from '../src/core/workspace/store';
import { Workspace, type WorkspaceParts } from '../src/core/workspace/workspace';
import { receiveGraph, type GraphSent, type NumberedGraph } from '../src/shared/graphpatch';
import { ALL_LANGS, familyOf, LANGS } from '../src/shared/langs';
import { atOnce, called, DIST, Disk, linesOf, ONE_MORE, saysThe } from './disk';
import { GUESSED, programIn, type Guessed } from './programs';
import { noToolchain, sourceName } from './toolchain';
import { until } from './vscode';

/** (Its programs are run in runs.test.ts.) */
const PARTS: WorkspaceParts = new Disk().parts;

/** The extension's side: a language server that answers with `says`, and what it was told. */
class Editor implements EditorCalls {
  readonly asked: string[] = [];
  readonly refinements: Analysis[] = [];

  constructor(private readonly says: (file: string, line: number) => Promise<{ file: string; line: number } | undefined> = async () => undefined) {}

  async tokenTypes(): Promise<undefined> {
    return undefined;
  }
  async definition({ file, at }: { file: string; at: { line: number } }) {
    this.asked.push(`${file}:${at.line + 1}`);
    return this.says(file, at.line + 1);
  }
  async refined(a: Analysis): Promise<void> {
    this.refinements.push(a);
  }
  async confirmRestart(): Promise<boolean> {
    return false;
  }
  async log(): Promise<void> {}
}

/** The view: holds the graph it was given last, and is told what changed since. */
class View {
  held?: NumberedGraph;

  async show(calls: WorkspaceCalls): Promise<GraphSent> {
    const sent = await calls.graph(this.held?.seq);
    const graph = receiveGraph(sent, this.held);
    assert.ok(graph, 'told by the graph it holds');
    this.held = { seq: sent.seq, graph };
    return sent;
  }

  get graph(): CodeGraph {
    return this.held!.graph;
  }
}

function open(t: TestContext, editor = new Editor(), storage?: string, parts: Partial<WorkspaceParts> = {}): Workspace {
  const workspace = new Workspace(editor, { ...PARTS, storage, ...parts });
  t.after(() => workspace.dispose());
  return workspace;
}

describe('the workspace: read once, then what changes', () => {
  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: files saved, added and removed, in the end the graph is that of the files there are`, async (t) => {
      const disk = Disk.of(programIn(lang, 10));
      const [workspace, view] = [open(t), new View()];
      const first = await workspace.analyze(disk.reading());
      assert.deepEqual(first.families, [familyOf(lang)]);
      assert.equal((await view.show(workspace)).base, undefined, 'to a view that holds none, all of it');
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));

      const source = sourceName('src/part0/unit3', lang);
      disk.add(source, ONE_MORE[lang].right);
      await workspace.analyze(disk.reading({ files: undefined }));
      const saved = await view.show(workspace);
      assert.equal(saved.base, first.seq, 'what changed since the graph it held');
      assert.ok(saved.bytes!.byteLength < 20_000, `${saved.bytes!.byteLength} bytes`);
      assert.ok(view.graph.entities.some((e) => e.name === 'one_more'));
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));
      assert.equal((await view.show(workspace)).bytes, undefined, 'nothing since: nothing is sent');

      // a file whose place is before all others
      disk.save(sourceName('a_new_one', lang), ONE_MORE[lang].right);
      disk.remove(source);
      await workspace.analyze(disk.reading());
      await view.show(workspace);
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));
    });

  it('a view that lost its graph gets all of it, one that holds an older one too', async (t) => {
    const disk = Disk.of(programIn('c', 3));
    const [workspace, view, other] = [open(t), new View(), new View()];
    for (const v of [view, other]) {
      await workspace.analyze(disk.reading());
      await v.show(workspace);
    }
    disk.add('src/part0/unit1.c', ONE_MORE.c.right);
    await workspace.analyze(disk.reading());
    await other.show(workspace);
    assert.equal((await view.show(workspace)).base, undefined, 'the one it holds is not known any more');
    assert.deepEqual(saysThe(view.graph), saysThe(other.graph));
    assert.equal((await new View().show(workspace)).base, undefined);
  });

  it('asked for several times at once: read for the newest, which all of them get', async (t) => {
    const disk = Disk.of(programIn('c', 3));
    const workspace = open(t);
    const all = disk.files;
    const news: Progress[] = [];
    const readings = [
      workspace.analyze(disk.reading({ files: all.slice(0, 1) })),
      workspace.analyze(disk.reading({ files: all })),
      // (the files are those said before, though that reading was passed over)
      workspace.analyze(disk.reading({ files: undefined }), { news: (n) => news.push(n) }),
    ];
    const [a, b, c] = await Promise.all(readings);
    assert.equal(a, c);
    assert.equal(b, c);
    assert.equal(c.seq, 2, 'the one under way and the newest, none in between');
    assert.deepEqual(news.at(-1), { done: 5, total: 5 }, 'the files not read yet');
    const view = new View();
    await view.show(workspace);
    assert.equal(view.graph.files.length, all.length);
  });

  it('read anew: every file again, also those that look unchanged', async (t) => {
    const disk = Disk.of(programIn('python', 3));
    const workspace = open(t);
    await workspace.analyze(disk.reading());
    const read = async (more: Partial<Reading>) => {
      const news: Progress[] = [];
      await workspace.analyze(disk.reading(more), { news: (n) => news.push(n) });
      return news.at(-1)?.total ?? 0;
    };
    assert.equal(await read({}), 0);
    assert.equal(await read({ anew: true }), disk.files.length);
  });

  it('nothing can be asked of it before it was read', async (t) => {
    await assert.rejects(open(t).graph(undefined), /not been read/);
  });

  it('a workspace too large to be read at once: the folder of the file wanted is read too', async (t) => {
    const disk = Disk.of(programIn('c', 30));
    const [workspace, view] = [open(t), new View()];
    const part = (more: Partial<Reading>) => workspace.analyze(disk.reading({ maxFiles: 30, ...more }));
    const first = await part({ paths: ['src/part0'] });
    assert.deepEqual(first.partial?.paths, ['src/part0']);
    assert.equal(await workspace.isRead('src/part0/unit1.c'), true);
    // (read only as far as part0 needs it)
    const far = 'src/part2/unit25.c';
    assert.equal(await workspace.isRead(far), false);
    const more = await part({ paths: ['src/part0'], also: far });
    assert.deepEqual(more.partial?.paths, ['src/part2'], 'both are more than the limit: the newest stays');
    assert.equal(await workspace.isRead(far), true);
    await view.show(workspace);
    assert.equal(view.graph.files.length, disk.files.length, 'every file is in the graph, by its path');
    assert.ok(workspace.code().files.every((f) => f.rel.startsWith('src/')));
  });

  it('exported: the graph and what was guessed in it', async (t) => {
    const guess = GUESSED.python;
    const disk = new Disk(linesOf(guess));
    const workspace = open(t);
    await workspace.analyze(disk.reading());
    const file = path.join(disk.folder, 'graph.json');
    await workspace.exportTo(file);
    const g = JSON.parse(fs.readFileSync(file, 'utf8')) as CodeGraph;
    const written = g.relations as (Relation & { id?: string })[];
    assert.deepEqual(written.map((r) => r.id), written.map((_, i) => `r${i}`), 'each relation numbered, as in every file of this format');
    for (const r of written) delete r.id;
    assert.deepEqual(saysThe(g), await atOnce(disk));
    assert.ok(g.questions?.some((q) => q.file === guess.call.file && q.line === guess.call.line));
  });
});

describe('the workspace: what was guessed is put to the language servers', () => {
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

  for (const lang of ALL_LANGS) {
    const guess = GUESSED[lang];
    const exact = [[guess.to.qname, 'exact']];
    const servers = [familyOf(lang)];
    const says = async (file: string, line: number) => (file === guess.call.file && line === guess.call.line ? guess.to : undefined);

    it(`${LANGS[lang].name}: what one says at once is in the first graph, and known in the next session`, async (t) => {
      const disk = new Disk(linesOf(guess));
      const { storage } = disk;
      const editor = new Editor(says);
      const [workspace, view] = [open(t, editor, storage), new View()];
      const { guesses } = await workspace.analyze(disk.reading({ servers }));
      assert.ok(editor.asked.includes(`${guess.call.file}:${guess.call.line}`), editor.asked.join());
      await view.show(workspace);
      assert.deepEqual(called(view.graph, guess), exact);
      assert.equal(editor.refinements.length, 0);

      await until('what it said, written', () => fs.existsSync(disk.kept('language-servers')));
      const none = new Editor();
      const next = open(t, none, storage);
      assert.equal((await next.analyze(disk.reading({ servers: [] }))).guesses, guesses);
      const later = new View();
      await later.show(next);
      assert.deepEqual(called(later.graph, guess), exact, 'without asking');

      // turned off by the user: nothing is asked, nor what was said used
      await next.analyze(disk.reading({ servers: undefined }));
      await later.show(next);
      assert.notDeepEqual(called(later.graph, guess), exact);
      assert.equal(none.asked.length, 0);
    });

    it(`${LANGS[lang].name}: a save is shown at once, as exact as before; a new graph follows only when more is said`, async (t) => {
      const disk = new Disk(linesOf(guess));
      const editor = new Editor(says);
      const [workspace, view] = [open(t, editor), new View()];
      await workspace.analyze(disk.reading({ servers }));
      await view.show(workspace);
      const asked = editor.asked.length;

      disk.add(guess.call.file, ONE_MORE[lang].right);
      await workspace.analyze(disk.reading({ servers }));
      await view.show(workspace);
      assert.ok(view.graph.entities.some((e) => e.name === 'one_more'));
      assert.deepEqual(called(view.graph, guess), exact);
      for (let i = 0; i < 5; i++) await nextTurn();
      assert.ok(editor.asked.slice(asked).includes(`${guess.call.file}:${guess.call.line}`), 'asked again: the file is another');
      assert.equal(editor.refinements.length, 0, 'and it says what it said');
    });
  }

  it('what one says later makes a newer graph, unless the files were read again meanwhile', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const guess = GUESSED.cpp;
    const exact = [[guess.to.qname, 'exact']];
    const disk = new Disk(linesOf(guess));
    let answer: (to: Guessed['to']) => void = () => undefined;
    let asked: () => void = () => undefined;
    const editor = new Editor(() => {
      asked();
      return new Promise((resolve) => (answer = resolve));
    });
    const [workspace, view] = [open(t, editor), new View()];
    const slowly = async () => {
      const wasAsked = new Promise<void>((resolve) => (asked = resolve));
      const reading = workspace.analyze(disk.reading({ servers: ['cc'] }));
      await wasAsked;
      return { reading, answer };
    };

    const first = await slowly();
    t.mock.timers.tick(10_000);
    const { seq } = await first.reading;
    await view.show(workspace);
    assert.notDeepEqual(called(view.graph, guess), exact, 'waited for no longer');

    // the files are read again: what is said now is about a graph nobody has any more
    const second = await slowly();
    first.answer(guess.to);
    t.mock.timers.tick(1);
    await second.reading;
    assert.equal(editor.refinements.length, 0);
    second.answer(guess.to);
    await nextTurn();
    assert.equal(editor.refinements.length, 1);
    assert.ok(editor.refinements[0].seq > seq);
    assert.equal((await view.show(workspace)).seq, editor.refinements[0].seq);
    assert.deepEqual(called(view.graph, guess), exact);
  });
});

/** A file with a mistake that is found when it is compiled, and without it. */
const SETTINGS: CheckSettings = { tools: {}, asBuilt: true, extraFlags: [], timeoutMs: 60_000 };

describe('the workspace: compiled', () => {
  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: after a save, what was saved is checked again, the rest is known`, { skip: noToolchain(lang) }, async (t) => {
      const { wrong, right } = ONE_MORE[lang];
      const [one, two] = [sourceName('one', lang), sourceName('two', lang)];
      const disk = new Disk({ [one]: wrong, [two]: wrong });
      const workspace = open(t);
      const wrongIn = async (units?: string[]) => {
        await workspace.analyze(disk.reading());
        const { diagnostics, info } = await workspace.check({ units, settings: SETTINGS });
        assert.ok(Object.values(info.checked).some((n) => n), JSON.stringify(info));
        return [...new Set(diagnostics.filter((d) => d.severity === 'error').map((d) => d.file))].sort();
      };
      assert.deepEqual(await wrongIn(), [one, two]);
      disk.save(one, right);
      const again = await workspace.affectedBy([one]);
      assert.deepEqual(again, [one]);
      assert.deepEqual(await wrongIn(again), [two]);
      disk.remove(two);
      assert.deepEqual(await wrongIn([one]), [], 'a file that is gone has no mistakes');
    });

  it('a header that is saved: every file that includes it, by others too, is to be checked again', async (t) => {
    const disk = new Disk({ 'a.h': 'int a(void);\n', 'b.h': '#include "a.h"\n', 'uses.c': '#include "b.h"\n', 'too.cpp': '#include "a.h"\n', 'not.c': 'int n;\n' });
    const [workspace, view] = [open(t), new View()];
    await workspace.analyze(disk.reading());
    assert.deepEqual((await workspace.affectedBy(['a.h'])).sort(), ['too.cpp', 'uses.c']);
    await view.show(workspace);
    assert.deepEqual(unitsAffectedBy(['not.c', 'b.h'], view.graph).sort(), ['not.c', 'uses.c']);
  });

  it('a check that is stopped leaves the problems known before as they were', { skip: noToolchain('python') }, async (t) => {
    const disk = new Disk({ 'one.py': ONE_MORE.python.wrong });
    const workspace = open(t);
    await workspace.analyze(disk.reading());
    const before = await workspace.check({ settings: SETTINGS });
    assert.equal(before.diagnostics.length, 1);
    await assert.rejects(workspace.check({ settings: SETTINGS }, { signal: AbortSignal.abort(new Error('saved again')) }), /saved again/);
    disk.save('two.py', ONE_MORE.python.right);
    await workspace.analyze(disk.reading());
    assert.deepEqual((await workspace.check({ units: ['two.py'], settings: SETTINGS })).diagnostics, before.diagnostics);
  });
});

describe('the workspace: what changed since a commit', () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8' });

  it('of several folders those that are in git, each file by its path in the graph', async (t) => {
    const [kept, loose] = [new Disk({ 'a.py': 'def f():\n    return 1\n' }), new Disk({ 'b.py': 'def g():\n    return 1\n' })];
    for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'base']]) git(kept.folder, ...args);
    const workspace = open(t);
    const folders = [{ abs: loose.folder, prefix: 'loose/' }, { abs: kept.folder, prefix: 'kept/' }];
    const files = ['loose/b.py', 'kept/a.py'];
    await workspace.analyze(kept.reading({ folders, files }));
    assert.equal((await workspace.changes({ mergeBase: false })).changes.length, 0, 'nothing changed, which is no failure');
    kept.save('a.py', 'def f():\n    return 2\n');
    await workspace.analyze(kept.reading({ folders, files: undefined }));
    const changed = await workspace.changes({ mergeBase: false });
    assert.deepEqual(changed.files.map((f) => f.path), ['kept/a.py']);
    assert.deepEqual(changed.changes.map((c) => c.kind), ['body']);
    // in none of them: that is said
    await workspace.analyze(loose.reading());
    await assert.rejects(workspace.changes({ mergeBase: false }));
  });
});

describe('the folders of a workspace', () => {
  const at = (...parts: string[]) => path.join(path.parse(process.cwd()).root, 'work', ...parts);

  it('one: paths in it are relative to it, and written with / on every system', () => {
    const one = new Folders([{ abs: at('app'), prefix: '' }]);
    assert.equal(one.root, at('app'));
    assert.equal(one.rel(at('app', 'src', 'main.c')), 'src/main.c');
    assert.equal(one.rel(at('app', 'lib', '..', 'src', 'main.c')), 'src/main.c');
    assert.equal(one.rel(at('app')), '');
    assert.equal(one.rel(at('app2', 'main.c')), undefined, 'a folder whose name starts the same is another');
    assert.equal(one.abs('src/main.c'), at('app', 'src', 'main.c'));
  });

  it('several, one inside another: a file is of the closest, and its path begins with the folder name', () => {
    const several = new Folders([{ abs: at('app'), prefix: 'app/' }, { abs: at('app', 'plugins', 'x'), prefix: 'x/' }]);
    assert.equal(several.root, at('app'));
    assert.equal(several.rel(at('app', 'main.c')), 'app/main.c');
    assert.equal(several.rel(at('app', 'plugins', 'x', 'main.c')), 'x/main.c');
    assert.equal(several.abs('x/main.c'), at('app', 'plugins', 'x', 'main.c'));
    assert.equal(several.abs('other/main.c'), undefined);
  });
});

describe('what is kept in files', () => {
  const bytes = (...of: number[]) => new Uint8Array(of);
  const said = async (store: Store, name = 'one') => {
    const { pieces, whole } = await store.read(name);
    return { pieces: pieces.map((p) => [p.head, [...p.bytes]]), whole };
  };

  it('pieces under a name: written in place of those before, or added to them', async () => {
    const { storage } = new Disk();
    const store = new Store(storage);
    const made: string[] = [];
    const pieces = (function* () {
      for (const head of ['a', 'b']) {
        made.push(head);
        yield { head, bytes: bytes(1, 2, 3) };
      }
    })();
    void store.write('one', [{ head: 'old' }]);
    void store.write('one', pieces);
    void store.add('one', { head: { n: 'ㄱ' } });
    void store.add('two', { head: null, bytes: bytes(4) });
    assert.deepEqual(made, [], 'made when they are written');
    await store.written();
    const later = new Store(storage);
    assert.deepEqual(await said(later), { pieces: [['a', [1, 2, 3]], ['b', [1, 2, 3]], [{ n: 'ㄱ' }, []]], whole: true });
    assert.deepEqual(await said(later, 'two'), { pieces: [[null, [4]]], whole: true });
    assert.deepEqual(await said(later, 'three'), { pieces: [], whole: true });
    assert.deepEqual(fs.readdirSync(storage).sort(), ['one.kept', 'two.kept']);
  });

  it('cut off, or damaged anywhere: the pieces before that place are there, and it is said that there was more', async () => {
    const disk = new Disk();
    const store = new Store(disk.storage);
    for (const head of ['a', 'b', 'c']) void store.add('one', { head, bytes: bytes(1, 2, 3, 4, 5, 6, 7, 8, 9) });
    await store.written();
    const file = fs.readFileSync(disk.kept('one'));
    const size = file.length / 3;
    for (let at = 0; at < file.length; at += 5) {
      const before = Math.floor(at / size);
      const expected = { pieces: ['a', 'b', 'c'].slice(0, before).map((head) => [head, [1, 2, 3, 4, 5, 6, 7, 8, 9]]), whole: false };
      const damaged = Buffer.from(file);
      damaged[at] ^= 0x10;
      fs.writeFileSync(disk.kept('one'), damaged);
      assert.deepEqual(await said(store), expected, `damaged at ${at}`);
      fs.writeFileSync(disk.kept('one'), file.subarray(0, at));
      assert.deepEqual(await said(store), { ...expected, whole: at % size === 0 }, `cut off at ${at}`);
    }
  });

  it('without a place for them: there is nothing, and nothing fails', async () => {
    const disk = new Disk({ 'a.file': '' });
    for (const store of [new Store(undefined), new Store(path.join(disk.folder, 'a.file', 'below it'))]) {
      await store.write('one', [{ head: 1 }]);
      await store.add('one', { head: 1 });
      assert.deepEqual(await said(store), { pieces: [], whole: true });
    }
  });
});

describe('the workspace opened again', () => {
  /** A session with it: how many files are read, and when its graph was linked. */
  async function session(t: TestContext, disk: Disk, more: Partial<Reading> = {}, parts: Partial<WorkspaceParts> = {}) {
    const workspace = open(t, new Editor(), disk.storage, parts);
    let read = 0;
    const view = new View();
    const analysis = await workspace.analyze(disk.reading(more), { news: (n) => (read = n.total) });
    await view.show(workspace);
    return { workspace, view, analysis, read, linked: view.graph.generatedAt, end: () => workspace.close() };
  }

  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: as it was left, its graph is there and no file is read; what is saved then changes it`, async (t) => {
      const disk = Disk.of(programIn(lang, 10));
      const first = await session(t, disk);
      assert.equal(first.read, disk.files.length);
      await first.end();

      const { workspace, view, analysis, ...again } = await session(t, disk);
      assert.deepEqual([again.read, again.linked], [0, first.linked], 'the graph of the session before');
      assert.equal(JSON.stringify(analysis), JSON.stringify(first.analysis));
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));
      assert.deepEqual(workspace.code().files, first.workspace.code().files);

      const source = sourceName('src/part0/unit3', lang);
      disk.add(source, ONE_MORE[lang].right);
      let read = 0;
      await workspace.analyze(disk.reading({ files: undefined }), { news: (n) => (read = n.total) });
      const saved = await view.show(workspace);
      assert.equal(read, 1);
      assert.equal(saved.base, analysis.seq, 'what changed since');
      assert.ok(saved.bytes!.byteLength < 20_000, `${saved.bytes!.byteLength} bytes`);
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));
    });

  it('changed meanwhile: what was saved or is new is read, what is gone is gone', async (t) => {
    const disk = Disk.of(programIn('c', 10));
    await (await session(t, disk)).end();
    const [saved, gone] = ['src/part0/unit3.c', 'src/part0/unit4.c'];
    for (const change of [() => disk.add(saved, ONE_MORE.c.right), () => disk.save('src/part0/new.c', ONE_MORE.c.right), () => disk.remove(gone)]) {
      const before = (await session(t, disk)).linked;
      change();
      const { read, linked, view, end } = await session(t, disk);
      assert.equal(read, change.toString().includes('remove') ? 0 : 1);
      assert.notEqual(linked, before);
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));
      await end();
    }
  });

  it('a session that was not ended: what it read is there, and only linked again', async (t) => {
    const disk = Disk.of(programIn('python', 10));
    const first = await session(t, disk);
    const isWritten = async () => (await new Store(disk.storage).read('files')).pieces.length > 1;
    for (let i = 0; i < 100 && !(await isWritten()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const next = await session(t, disk);
    assert.equal(next.read, 0);
    assert.notEqual(next.linked, first.linked);
    assert.deepEqual(saysThe(next.view.graph), await atOnce(disk));
  });

  it('what else the graph is made of is another: it is linked again', async (t) => {
    const disk = Disk.of(programIn('cpp', 3));
    disk.save('src/env.cpp', '#include <cstdlib>\nconst char *peer() { return std::getenv("PEER"); }\n');
    const compose = (peer: string) => fs.writeFileSync(path.join(disk.folder, 'compose.yaml'), `services:\n  app:\n    image: app\n    environment:\n      PEER: ${peer}\n`);
    const changes: [what: string, more: Partial<Reading>, change?: () => void][] = [
      ['the settings', { includePaths: ['src/part0'] }],
      ['the compose file', {}, () => compose('one')],
      ['what it says', {}, () => compose('other')],
      ['a folder of headers', {}, () => fs.mkdirSync(path.join(disk.folder, 'inc'))],
    ];
    let linked = '';
    for (const [what, more, change] of changes) {
      change?.();
      const { end, ...now } = await session(t, disk, more);
      assert.notEqual(now.linked, linked, what);
      await end();
      const again = await session(t, disk, more);
      ({ linked } = again);
      assert.deepEqual([again.read, linked], [0, now.linked], what);
      await again.end();
    }
  });

  it('by another version of the extension: every file is read again', async (t) => {
    const disk = Disk.of(programIn('c', 3));
    const parseWorker = path.join(disk.folder, 'parseWorker.js');
    fs.copyFileSync(PARTS.parseWorker, parseWorker);
    await (await session(t, disk, {}, { parseWorker })).end();
    assert.equal((await session(t, disk, {}, { parseWorker })).read, 0);
    fs.appendFileSync(parseWorker, ' ');
    const next = await session(t, disk, {}, { parseWorker });
    assert.equal(next.read, disk.files.length);
    await next.end();
    assert.equal((await session(t, disk, {}, { parseWorker })).read, 0, 'and that is what is kept then');
  });

  it('what is kept is damaged: what is lost is read again, and kept whole', async (t) => {
    const disk = Disk.of(programIn('c', 60));
    await (await session(t, disk)).end();
    const all = disk.files.length;
    for (const [name, least, most] of [['files', 1, all - 1], ['graph', 0, 0]] as const) {
      const file = fs.readFileSync(disk.kept(name));
      file[Math.floor(file.length / 2)] ^= 1;
      fs.writeFileSync(disk.kept(name), file);
      const { read, view, end } = await session(t, disk);
      assert.ok(least <= read && read <= most, `${name}: ${read} of ${all} files read`);
      assert.deepEqual(saysThe(view.graph), await atOnce(disk));
      await end();
      const next = await session(t, disk);
      assert.equal(next.read, 0);
      assert.deepEqual(saysThe(next.view.graph), await atOnce(disk));
      await next.end();
    }
  });

  it('a file that could not be read is tried again', async (t) => {
    const disk = Disk.of(programIn('python', 3));
    fs.mkdirSync(path.join(disk.folder, 'a_folder.py'));
    const files = [...disk.files, 'a_folder.py'];
    for (const read of [files.length, 1, 1]) {
      const now = await session(t, disk, { files });
      assert.equal(now.read, read);
      await now.end();
    }
  });

  it('too large to be read at once: the part read is there; files elsewhere count by their path', async (t) => {
    const disk = Disk.of(programIn('c', 30));
    const part = { maxFiles: 30, paths: ['src/part0'] };
    const first = await session(t, disk, part);
    await first.end();
    const elsewhere = 'src/part2/unit25.c';
    assert.equal(await first.workspace.isRead(elsewhere), false);
    disk.add(elsewhere, ONE_MORE.c.right);
    const again = await session(t, disk, part);
    assert.deepEqual([again.read, again.linked], [0, first.linked]);
    assert.deepEqual(again.analysis.partial, first.analysis.partial);
    assert.deepEqual([await again.workspace.isRead(elsewhere), await again.workspace.isRead('src/part0/unit1.c')], [false, true]);

    // linked again from what is kept: the same part, and the others by their path
    disk.add('src/part0/unit1.c', ONE_MORE.c.right);
    await again.workspace.analyze(disk.reading({ ...part, files: undefined }));
    await again.view.show(again.workspace);
    const fresh = await new AnalysisSession(disk.folder, new ParsePool(PARTS.wasmDir, undefined, 0)).analyzePartial(walk(disk.folder).files, part.paths, part.maxFiles);
    assert.deepEqual(saysThe(again.view.graph), saysThe(fresh));
    await again.end();

    disk.save('src/part2/new.c', ONE_MORE.c.right);
    const more = await session(t, disk, part);
    assert.equal(more.read, 0);
    assert.equal(more.view.graph.files.length, first.view.graph.files.length + 1, 'a new file elsewhere');
  });

  it('what language servers said is in it; what they say now is not waited for', async (t) => {
    const guess = GUESSED.python;
    const disk = new Disk(linesOf(guess));
    const servers = [familyOf('python')];
    const says = new Editor(async (file, line) => (file === guess.call.file && line === guess.call.line ? guess.to : undefined));
    const first = open(t, says, disk.storage);
    await first.analyze(disk.reading({ servers }));
    await first.close();
    // one that does not answer: the graph is there all the same
    const [silent, view] = [new Editor(() => new Promise(() => undefined)), new View()];
    const next = open(t, silent, disk.storage);
    const t0 = performance.now();
    await next.analyze(disk.reading({ servers }));
    assert.ok(performance.now() - t0 < 1000, 'not waited for');
    await view.show(next);
    assert.deepEqual(called(view.graph, guess), [[guess.to.qname, 'exact']]);
  });

  it('ended while a language server answers: what is known then is linked in the next session', async (t) => {
    const guess = GUESSED.python;
    const disk = new Disk(linesOf(guess));
    disk.save('second.py', disk.text(guess.call.file));
    const servers = [familyOf('python')];
    let answered = 0;
    let isAnswered: () => void = () => undefined;
    const some = new Promise<void>((resolve) => (isAnswered = resolve));
    // the first question is answered, the others wait for ever
    const slow = new Editor((file, line) => {
      if (file !== guess.call.file || line !== guess.call.line) return new Promise(() => undefined);
      answered++;
      setImmediate(isAnswered);
      return Promise.resolve(guess.to);
    });
    const first = open(t, slow, disk.storage);
    const reading = first.analyze(disk.reading({ servers }));
    await some;
    await first.close();
    await reading;
    assert.equal(answered, 1);
    const { view } = await session(t, disk, { servers: [] });
    assert.deepEqual(saysThe(view.graph), await atOnce(disk), 'no graph, nor an answer that is in none');
  });

  it('saved again and again: what is kept does not grow with it', async (t) => {
    const disk = Disk.of(programIn('python', 3));
    const { workspace } = await session(t, disk);
    const sizes: number[] = [];
    for (let i = 0; i < 500; i++) {
      disk.save('src/part0/unit1.py', `x = ${i}\n`);
      await workspace.analyze(disk.reading({ files: undefined }));
      // (what was read is written while the workspace goes on)
      if (i % 50 === 0) sizes.push(await until('what was read, written', () => fs.statSync(disk.kept('files'), { throwIfNoEntry: false })?.size));
    }
    await workspace.close();
    assert.ok(Math.max(...sizes) < 200_000, sizes.join());
    const { read, view } = await session(t, disk);
    assert.equal(read, 0);
    assert.deepEqual(saysThe(view.graph), await atOnce(disk));
  });
});

describe('the workspace on a thread of its own', () => {
  const script = path.join(DIST, 'workspace.js');

  it('does what it does here: every language read, a server asked, the graph told as what changed', async (t) => {
    const guess = GUESSED.python;
    const disk = Disk.of(ALL_LANGS.flatMap((lang) => programIn(lang, 10)));
    for (const [rel, text] of Object.entries(linesOf(guess))) disk.save(rel, text);
    const editor = new Editor(async (file, line) => (file === guess.call.file && line === guess.call.line ? guess.to : undefined));
    const remote = new RemoteWorkspace(editor, script, { ...PARTS, workers: 1 }, () => undefined);
    t.after(() => remote.close());
    const view = new View();
    const news: Progress[] = [];
    await remote.calls.analyze(disk.reading({ servers: ['py'] }), { news: (n) => news.push(n) });
    assert.deepEqual(news.at(-1), { done: disk.files.length, total: disk.files.length });
    await view.show(remote.calls);
    assert.deepEqual(called(view.graph, guess), [[guess.to.qname, 'exact']]);

    disk.add(guess.call.file, ONE_MORE.python.right);
    await remote.calls.analyze(disk.reading({ files: undefined, servers: undefined }));
    assert.ok((await view.show(remote.calls)).base);
    assert.deepEqual(saysThe(view.graph), await atOnce(disk));
  });

  it('should the thread end, what it was asked fails, and it starts anew when it is asked again', async (t) => {
    const disk = Disk.of(programIn('c', 3));
    // a thread that ends when it is asked something, the first time
    const ends = path.join(disk.folder, 'ends.cjs');
    fs.writeFileSync(
      ends,
      `const fs = require('node:fs'), { parentPort } = require('node:worker_threads');
       if (fs.existsSync(__filename + '.ended')) require(${JSON.stringify(script)});
       else parentPort.on('message', () => (fs.writeFileSync(__filename + '.ended', ''), process.exit(1)));`,
    );
    const why: string[] = [];
    const remote = new RemoteWorkspace(new Editor(), ends, PARTS, (e) => why.push(e.message));
    t.after(() => remote.close());
    await assert.rejects(Promise.all([remote.calls.analyze(disk.reading()), remote.calls.isRead('src/part0/unit1.c')]), /ended/);
    assert.equal(why.length, 1, why.join());
    await remote.calls.analyze(disk.reading());
    assert.equal(await remote.calls.isRead('src/part0/unit1.c'), true);
    assert.equal(why.length, 1);
  });
});
