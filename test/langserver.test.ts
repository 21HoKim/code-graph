/**
 * Language servers (core/analysis/langserver.ts): what the analysis had to guess is put to one, its answers make the
 * graph exact, and they outlive a save and a session. A stand-in for a server says what a test has it say; the same in
 * every language.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, statAll, walk } from '../src/core/analysis/analyze';
import { blankFacts } from '../src/core/analysis/extract';
import { AnswerBook, askAll, askInRounds, columnsOf, decodeTokens, tokenKind, type LanguageOracle, type Question, type Rounds } from '../src/core/analysis/langserver';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { LEXIS } from '../src/core/source/lexical';
import { ALL_LANGS, LANGS } from '../src/shared/langs';
import { GUESSED, type Guessed } from './programs';

const WASM = path.resolve(__dirname, '..', 'dist', 'wasm');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What was read of a file of which nothing counts but its content's hash. */
const file = (rel: string, hash: string) => ({ now: { ...blankFacts(rel), hash } });
const KIND: Question = { ask: 'kind', lang: 'cpp', file: 'a.cpp', line: 1, name: 'cfg_' };
const TARGET: Question = { ask: 'target', lang: 'cpp', file: 'a.cpp', line: 2, name: 'send' };
const SOURCE = ['  Router r(cfg_);', '  w.send(x);'];
const lineOf = (_file: string, line: number) => SOURCE[line - 1];

describe('language servers: reading what one says', () => {
  it('semantic tokens and their kinds', () => {
    const toks = decodeTokens([0, 2, 3, 0, 0, 0, 5, 4, 1, 0, 2, 1, 6, 0, 0], ['variable', 'class']);
    assert.deepEqual(toks, [
      { line: 0, col: 2, len: 3, type: 'variable' },
      { line: 0, col: 7, len: 4, type: 'class' },
      { line: 2, col: 1, len: 6, type: 'variable' },
    ]);
    assert.equal(tokenKind('property'), 'value');
    assert.equal(tokenKind('macro'), 'value');
    assert.equal(tokenKind('typeParameter'), 'type');
    assert.equal(tokenKind('comment'), undefined);
    assert.deepEqual(columnsOf('  run(x); runner.run();', 'obj.run'), [2, 17]);
  });
});

describe('language servers: questions put to one', () => {
  it('one request for the names of a file, one for each call; what it has nothing to say about stays open', async () => {
    let defs = 0;
    const oracle: LanguageOracle = {
      tokenTypes: async (_file, at) => at.map((p) => (p.col === 11 ? 'property' : undefined)),
      definition: async () => (defs++ ? { file: 'b.cpp', line: 7 } : undefined),
    };
    const book = new AnswerBook();
    assert.equal(await askAll([KIND, TARGET], oracle, book, lineOf), 1, 'the kind; the definition not yet (indexing)');
    assert.equal(book.kindAt('a.cpp', 'cfg_'), 'value');
    assert.deepEqual([book.isDone(KIND), book.isDone(TARGET)], [true, false]);
    assert.equal(await askAll([KIND, TARGET], oracle, book, lineOf), 1, 'the definition now; that the kind is the same is no news');
    assert.deepEqual(book.targetAt('a.cpp', 2, 'send'), { file: 'b.cpp', line: 7, endLine: 7 });
    assert.equal(await askAll([TARGET], { ...oracle, definition: async () => null }, book, lineOf), 1, 'outside the workspace: that is news too');
    assert.equal(book.targetAt('a.cpp', 2, 'send'), undefined);
  });

  it('a few places at a time, so that the user has not long to wait for the server', async () => {
    const calls = Array.from({ length: 40 }, (_, i): Question => ({ ...TARGET, line: i + 1 }));
    let [now, most, all] = [0, 0, 0];
    const definition = async () => {
      most = Math.max(most, ++now);
      await wait(1);
      now--;
      all++;
      return null;
    };
    await askAll(calls, { tokenTypes: async () => undefined, definition }, new AnswerBook(), () => 'send(x);');
    assert.equal(all, calls.length);
    assert.ok(most > 1 && most <= 8, `${most} at a time`);
  });

  it('what is said once the files were read again is of how they were, and not kept', async () => {
    const stop = new AbortController();
    const late = async <T>(said: T): Promise<T> => (stop.abort(), said);
    const oracle: LanguageOracle = { tokenTypes: () => late(['class']), definition: () => late({ file: 'b.cpp', line: 7 }) };
    for (const q of [KIND, TARGET]) {
      const book = new AnswerBook();
      assert.equal(await askAll([q], oracle, book, lineOf, stop.signal), 0);
      assert.equal(book.size, 0);
    }
  });
});

/** A workspace on disk, read, saved and read again in one session. */
class Work {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-langserver-'));
  private time = Date.now() / 1000;
  session = this.open();

  constructor(files: Record<string, string[]>) {
    for (const [rel, lines] of Object.entries(files)) this.save(rel, lines.join('\n') + '\n');
  }

  open(): AnalysisSession {
    return new AnalysisSession(this.dir, new ParsePool(WASM, undefined, 0));
  }

  save(rel: string, text: string): void {
    fs.writeFileSync(path.join(this.dir, rel), text);
    this.time += 10;
    fs.utimesSync(path.join(this.dir, rel), this.time, this.time);
  }

  /** The text as it is, with something before and after it. */
  add(rel: string, before: string, after = ''): void {
    this.save(rel, before + fs.readFileSync(path.join(this.dir, rel), 'utf8') + after);
  }

  async read(session = this.session): Promise<CodeGraph> {
    return session.analyze(await statAll(walk(this.dir).files));
  }
}

/** The question about the call that the syntax alone leaves open, `below` lines further down than it was written. */
const questionOf = (g: CodeGraph, { call }: Guessed, below = 0) => g.questions?.find((q) => q.ask === 'target' && q.file === call.file && q.line === call.line + below);
/** What the call goes to, and how sure that is. */
function called(g: CodeGraph, { call }: Guessed, below = 0): string[] {
  const names = new Map(g.entities.map((e) => [e.id, `${e.qname} ${(e.def ?? e.decl)?.file}`]));
  return g.relations.filter((r) => r.kind === 'call' && r.sites?.some((s) => s.file === call.file && s.line === call.line + below)).map((r) => `${r.conf} ${names.get(r.to)}`);
}

describe('language servers: a guessed call, in every language', () => {

  for (const lang of ALL_LANGS) {
    const guess = GUESSED[lang];
    const exact = [`exact ${guess.to.qname} ${guess.to.file}`];
    /** The workspace, its call answered. */
    const answered = async () => {
      const work = new Work(guess.files);
      const first = await work.read();
      const q = questionOf(first, guess);
      assert.ok(q, `${guess.call.file}:${guess.call.line} is a question: ${JSON.stringify(first.questions)}`);
      assert.notDeepEqual(called(first, guess), exact);
      const { file: to, line } = guess.to;
      const news = await askAll([q], { tokenTypes: async () => undefined, definition: async () => ({ file: to, line }) }, work.session.answers, (rel, n) => guess.files[rel][n - 1]);
      assert.equal(news, 1);
      return { work, q };
    };

    it(`${LANGS[lang].name}: the answer is used, and the call is no question any more`, async () => {
      const { work } = await answered();
      const g = work.session.link();
      assert.deepEqual(called(g, guess), exact);
      assert.equal(questionOf(g, guess), undefined);
    });

    it(`${LANGS[lang].name}: files saved, their lines moved: what was said stands, and is put to the server again`, async () => {
      const { work, q } = await answered();
      for (const rel of new Set([guess.call.file, guess.to.file])) work.add(rel, `${LEXIS[lang].lineComment} a\n`.repeat(2));
      const g = await work.read();
      assert.deepEqual(called(g, guess, 2), exact);
      assert.deepEqual(questionOf(g, guess, 2), { ...q, line: q.line + 2 });
      assert.equal(work.session.answers.targetAt(q.file, q.line, q.name), undefined, 'nothing is left where it was');
    });

    it(`${LANGS[lang].name}: what the call goes to is gone: so is what was said`, async () => {
      const { work } = await answered();
      const { file: rel, line } = guess.to;
      work.save(rel, guess.files[rel].map((text, i) => (i === line - 1 ? text.replace('send', 'other') : text)).join('\n') + '\n');
      assert.notDeepEqual(called(await work.read(), guess), exact);
      assert.equal(work.session.answers.targetAt(guess.call.file, guess.call.line, 'send'), undefined);
    });

    it(`${LANGS[lang].name}: kept for the next session, for the files that have not changed since`, async () => {
      const { work, q } = await answered();
      const kept: unknown = JSON.parse(JSON.stringify(work.session.answers));
      const next = work.open();
      next.answers.restore(kept);
      assert.deepEqual(called(await work.read(next), guess), exact, 'the first graph of the next session is the answered one');
      assert.equal(next.answers.isDone(q), true, 'and the question is not put again');
      // the file the call goes into changed between the sessions, how is not known: the answer does not hold
      work.add(guess.to.file, '', '\n\n');
      const later = work.open();
      later.answers.restore(kept);
      assert.notDeepEqual(called(await work.read(later), guess), exact);
      assert.equal(later.answers.isDone(q), false);
    });
  }

  it('a call by its full name (C++ `net::send()`, defined in two programs)', async () => {
    const definition = ['namespace net { int send() { return 1; } }'];
    const work = new Work({ 'a.cpp': ['namespace net { int send(); }', 'int go() { return net::send(); }'], 'one.cpp': definition, 'two.cpp': definition });
    const q = (await work.read()).questions!.find((x) => x.file === 'a.cpp');
    assert.equal(q?.name, 'net::send');
    work.session.answers.setTarget('a.cpp', 2, 'net::send', { file: 'two.cpp', line: 1, endLine: 1 });
    assert.deepEqual(called(work.session.link(), { ...GUESSED.cpp, call: q! }), ['exact net::send two.cpp']);
  });

  it('what a name is (C++ `Router r(limit);`: an object of a value, or a function declared of a type)', async () => {
    const work = new Work({ 'a.cpp': ['#include <lib.h>', 'struct Router { Router(int) {} };', 'void go() { Router r(limit); }'] });
    const made = (g: CodeGraph) => g.relations.some((r) => r.kind === 'instantiate' && r.conf === 'exact');
    const kinds = (g: CodeGraph) => g.questions?.filter((q) => q.ask === 'kind').map((q) => `${q.line} ${q.name}`);
    const first = await work.read();
    assert.deepEqual([made(first), kinds(first)], [false, ['3 limit']]);
    const said = { tokenTypes: async () => ['variable'], definition: async () => null };
    await askAll(first.questions!, said, work.session.answers, () => 'void go() { Router r(limit); }');
    const told = work.session.link();
    assert.deepEqual([made(told), kinds(told)], [true, undefined]);
    work.add('a.cpp', '// a\n');
    const saved = await work.read();
    assert.deepEqual([made(saved), kinds(saved)], [true, ['4 limit']]);
  });

  it('a file saved that others call into: they are asked again only when it defines something else', async () => {
    const guess = GUESSED.c;
    const work = new Work(guess.files);
    const q = questionOf(await work.read(), guess)!;
    const { answers } = work.session;
    answers.setTarget(q.file, q.line, q.name, { file: 'two.c', line: 1, endLine: 1 });
    answers.done(q);
    work.save('two.c', '\n\nint send(void) { return 3; }\n');
    const same = await work.read();
    assert.deepEqual(called(same, guess), ['exact send two.c']);
    assert.equal(answers.targetAt(q.file, q.line, q.name)?.line, 3);
    assert.equal(questionOf(same, guess), undefined, 'another body, the same functions');
    work.add('two.c', '', 'int more(void) { return 4; }\n');
    const more = await work.read();
    assert.deepEqual(called(more, guess), ['exact send two.c']);
    assert.deepEqual(questionOf(more, guess), q);
  });
});

describe('language servers: the answers kept', () => {
  it('they hold while a file has the content it had (a save that changed nothing keeps them)', () => {
    const book = new AnswerBook();
    book.read([file('a.cpp', 'h1'), file('b.cpp', 'h2')]);
    book.setKind('a.cpp', 'cfg_', 'value');
    book.setTarget('a.cpp', 2, 'send', { file: 'b.cpp', line: 7, endLine: 7 });
    book.read([file('a.cpp', 'h1'), file('b.cpp', 'h2')]);
    assert.equal(book.kindAt('a.cpp', 'cfg_'), 'value');
    assert.ok(book.targetAt('a.cpp', 2, 'send'));
    // (how these changed is not known: nothing can be found again in them)
    book.read([file('b.cpp', 'h3')]);
    assert.equal(book.targetAt('a.cpp', 2, 'send'), undefined, 'the file the call goes into changed');
    assert.equal(book.kindAt('a.cpp', 'cfg_'), 'value');
    book.read([file('a.cpp', '')]);
    assert.equal(book.kindAt('a.cpp', 'cfg_'), undefined, 'content not known: nothing holds');
    book.read([file('a.cpp', 'h1')]);
    book.setKind('a.cpp', 'cfg_', 'value');
    book.keepOnly(new Set(['b.cpp']));
    assert.equal(book.kindAt('a.cpp', 'cfg_'), undefined, 'a file no longer analyzed is forgotten');
  });

  it('for the next session: those of files with a known content; anything else is ignored', () => {
    const book = new AnswerBook();
    book.read([file('a.py', 'h1')]);
    book.setKind('a.py', 'x', 'type');
    book.setTarget('a.py', 3, 'go', { file: 'lib.py', line: 1, endLine: 1 }); // lib.py never read
    const back = new AnswerBook();
    back.restore(JSON.parse(JSON.stringify(book)));
    back.read([file('a.py', 'h1'), file('lib.py', 'h2')]);
    assert.equal(back.kindAt('a.py', 'x'), 'type');
    assert.equal(back.targetAt('a.py', 3, 'go'), undefined);
    const of = (said: object) => ({ v: 1, files: { 'a.py': { hash: 'h', kinds: [], targets: [], answered: [], ...said } } });
    for (const junk of [undefined, null, 3, 'x', { v: 2, files: {} }, { v: 1 }, { v: 1, files: { 'a.py': 3 } }, of({ hash: 1 }), of({ kinds: [['x', 'maybe']] }), of({ kinds: [1, 2] }), of({ targets: [[]] }), of({ targets: 'none' }), of({ answered: [null] })]) {
      const b = new AnswerBook();
      b.restore(junk);
      assert.equal(b.size, 0, JSON.stringify(junk));
    }
  });

  it('what to put next: what was put least often, all of it together, after a longer wait each time, and not for ever', () => {
    const book = new AnswerBook();
    const waits = [0, 3000, 10_000];
    const next = () => {
      const n = book.next([KIND, TARGET], waits);
      return n && { ask: n.ask.map((q) => q.ask), inS: Math.round(n.inMs / 1000) };
    };
    assert.deepEqual(next(), { ask: ['kind', 'target'], inS: 0 });
    book.unanswered(KIND);
    assert.deepEqual(next(), { ask: ['target'], inS: 0 });
    book.unanswered(TARGET);
    assert.deepEqual(next(), { ask: ['kind', 'target'], inS: 3 });
    book.unanswered(KIND);
    book.done(TARGET);
    assert.deepEqual(next(), { ask: ['kind'], inS: 10 });
    book.unanswered(KIND);
    assert.equal(next(), undefined, 'put as often as there are waits');
    book.read([file('a.cpp', 'changed')]);
    assert.deepEqual(next(), { ask: ['kind', 'target'], inS: 0 }, 'its file changed');
  });
});

describe('language servers: asked in rounds, the first waited for a moment, the rest follow', () => {
  const lineText = () => '  w.send(x);';
  const server = (delayMs: number[], answers: boolean[]) => {
    let asked = 0;
    const oracle: LanguageOracle = {
      tokenTypes: async () => undefined,
      definition: async () => {
        const i = asked++;
        await wait(delayMs[i] ?? 0);
        return answers[i] ? { file: 'b.cpp', line: 7 } : undefined;
      },
    };
    return { oracle, times: () => asked };
  };
  const rounds = (oracle: LanguageOracle, refined: string[], more: Partial<Rounds<string>> = {}, book = new AnswerBook()) => {
    let links = 0;
    return askInRounds([TARGET], oracle, book, lineText, { waitsMs: [0, 30], firstMs: 500, relink: () => `graph ${++links}`, refined: (g) => refined.push(g), ...more });
  };

  it('answered in time: the caller gets the answered graph, nothing is sent after', async () => {
    const refined: string[] = [];
    assert.equal(await rounds(server([5], [true]).oracle, refined), 'graph 1');
    await wait(80);
    assert.deepEqual(refined, []);
  });

  it('answered late: the caller goes on without it, and it is sent when it comes', async () => {
    const refined: string[] = [];
    assert.equal(await rounds(server([120], [true]).oracle, refined, { firstMs: 20 }), undefined);
    await wait(200);
    assert.deepEqual(refined, ['graph 1']);
  });

  it('a server still indexing: nothing at first, the answer of a later round is sent', async () => {
    const refined: string[] = [];
    assert.equal(await rounds(server([0, 0], [false, true]).oracle, refined), undefined, 'the first round over: no waiting longer');
    await wait(120);
    assert.deepEqual(refined, ['graph 1']);
  });

  it('a server that says what was known makes no new graph', async () => {
    const refined: string[] = [];
    const book = new AnswerBook();
    book.setTarget('a.cpp', TARGET.line, 'send', { file: 'b.cpp', line: 7, endLine: 7 });
    const { oracle, times } = server([0], [true]);
    assert.equal(await rounds(oracle, refined, { firstMs: 0 }, book), undefined);
    await wait(80);
    assert.deepEqual([times(), refined.length], [1, 0]);
    assert.equal(book.isDone(TARGET), true);
  });

  it('a newer analysis stops the rounds, and the next go on where they were: a question is not put more often', async () => {
    const refined: string[] = [];
    const book = new AnswerBook();
    const { oracle, times } = server([], []);
    for (let i = 0; i < 5; i++) {
      const stop = new AbortController();
      await rounds(oracle, refined, { signal: stop.signal }, book);
      stop.abort();
    }
    assert.equal(times(), 1, 'the second time is not due yet');
    await rounds(oracle, refined, {}, book);
    await wait(120);
    assert.equal(times(), 2);
    assert.deepEqual(refined, []);

    const stop = new AbortController();
    const late = rounds(server([50], [true]).oracle, refined, { signal: stop.signal });
    stop.abort();
    assert.equal(await late, undefined, 'and who waits does not wait longer');
    await wait(80);
    assert.deepEqual(refined, []);
  });
});
