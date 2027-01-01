/** Calls between threads (shared/calls.ts), over the two ends of a channel in one thread, which carries them alike. */
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { talk, type Line, type With } from '../src/shared/calls';

/** What one side does for the other. */
interface Library {
  find(title: string): Promise<{ title: string; pages: number } | undefined>;
  /** Tells of each page, and stops when it is told to. */
  copy(pages: number, w?: With<number>): Promise<string>;
  /** Fails. */
  burn(title: string): Promise<void>;
  weigh(bytes: ArrayBuffer): Promise<number>;
  print(size: number): Promise<{ bytes: ArrayBuffer }>;
  /** Asks who asked. */
  greet(from: string): Promise<string>;
  /** A part of it. */
  loans: Loans;
}

interface Loans {
  extend(days: number, w?: With<string>): Promise<number>;
}

interface Reader {
  name(polite: boolean): Promise<string>;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

class Extended implements Loans {
  constructor(private days: number) {}

  async extend(days: number, { news }: With<string> = {}): Promise<number> {
    news?.(`${days} more`);
    return (this.days += days);
  }
}

/** A library and a reader who talk; what the library was asked, and what it was told to stop. */
function together(t: TestContext) {
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  const heard: string[] = [];
  talk<Reader, Library>(port1, (reader) => ({
    find: async (title) => (title === 'none' ? undefined : { title, pages: 3 }),
    copy: async (pages, { news, signal } = {}) => {
      for (let i = 1; i <= pages; i++) {
        if (signal?.aborted) {
          heard.push(`stopped at ${i}`);
          throw new Error('stopped');
        }
        news?.(i);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return `${pages} copied`;
    },
    burn: (title) => {
      throw new Error(`${title} does not burn`);
    },
    weigh: async (bytes) => bytes.byteLength,
    print: async (size) => ({ bytes: new Uint8Array(size).fill(7).buffer }),
    greet: async (from) => `${from} greets ${await reader.name(true)}`,
    loans: new Extended(14),
  }));
  const line: Line<Library> = talk<Library, Reader>(port2, () => ({ name: async (polite) => (polite ? 'dear reader' : 'reader') }));
  return { library: line.theirs, line, heard, port: port1 };
}

describe('calls between threads', () => {
  it('are answered, each with its own answer', async (t) => {
    const { library } = together(t);
    assert.deepEqual(await Promise.all([library.find('a'), library.find('none'), library.find('b')]), [{ title: 'a', pages: 3 }, undefined, { title: 'b', pages: 3 }]);
  });

  it('both sides ask, one while it is asked', async (t) => {
    const { library } = together(t);
    assert.equal(await library.greet('the library'), 'the library greets dear reader');
  });

  it('a part of the other side is asked as it is', async (t) => {
    const { library } = together(t);
    const { loans } = library;
    const news: string[] = [];
    assert.equal(await loans.extend(7, { news: (n) => news.push(n) }), 21);
    assert.equal(await loans.extend(7), 28, 'by the same object');
    assert.deepEqual(news, ['7 more']);
    await assert.rejects((loans as unknown as { end(): Promise<void> }).end(), /no such call: loans\.end/);
  });

  it('news of a call come in order, before its answer, and to who asked for them only', async (t) => {
    const { library } = together(t);
    const [one, two]: number[][] = [[], []];
    const both = Promise.all([library.copy(3, { news: (n) => one.push(n) }), library.copy(2, { news: (n) => two.push(n) }), library.copy(1)]);
    assert.deepEqual(await both, ['3 copied', '2 copied', '1 copied']);
    assert.deepEqual([one, two], [[1, 2, 3], [1, 2]]);
  });

  it('a call that is stopped fails at once with the reason, and the other side stops', async (t) => {
    const { library, heard } = together(t);
    const stop = new AbortController();
    const news: number[] = [];
    const copying = library.copy(1000, { news: (n) => (news.push(n), n === 3 && stop.abort(new Error('enough'))), signal: stop.signal });
    await assert.rejects(copying, /enough/);
    await settled();
    assert.equal(heard.length, 1, 'the other side was told');
    assert.equal(news.length, 3, 'and nothing it said after that was passed on');
  });

  it('a call stopped before it began does not begin', async (t) => {
    const { library, heard } = together(t);
    await assert.rejects(library.copy(2, { signal: AbortSignal.abort(new Error('never mind')) }), /never mind/);
    await settled();
    assert.deepEqual(heard, []);
  });

  it('what fails on the other side fails here, with what went wrong', async (t) => {
    const { library } = together(t);
    await assert.rejects(library.burn('stone'), /stone does not burn/);
    await assert.rejects((library as unknown as { sell(x: number): Promise<void> }).sell(1), /no such call: sell/);
    assert.ok(await library.find('a'), 'and the next is answered');
  });

  it('a failure nobody waits for ends nothing', async (t) => {
    const { library } = together(t);
    void library.burn('stone');
    await settled();
    assert.ok(await library.find('a'));
  });

  it('bytes are handed over, not copied: who sent them has none', async (t) => {
    const { library } = together(t);
    const bytes = new ArrayBuffer(1000);
    assert.equal(await library.weigh(bytes), 1000);
    assert.equal(bytes.byteLength, 0);
    assert.deepEqual([...new Uint8Array((await library.print(3)).bytes)], [7, 7, 7]);
  });

  it('when the other side is gone, what it was asked fails, and whatever it is asked then', async (t) => {
    const { library, line } = together(t);
    const asked = [library.copy(1000), library.find('a')];
    line.hangUp(new Error('it is gone'));
    for (const a of asked) await assert.rejects(a, /it is gone/);
    await assert.rejects(library.find('a'), /it is gone/);
  });
});
