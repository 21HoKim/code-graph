/**
 * Long work in slices: a generator that gives way every so often (src/shared/slices.ts), kept and shared by whoever asks
 * for it, and gone on with between everything else the page (src/webview/giveway.ts) or a thread of Node's
 * (src/core/giveway.ts) has to do. And work that others do, several at a time (src/core/several.ts).
 */
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { inSlices as inSlicesOfAThread } from '../src/core/giveway';
import { several } from '../src/core/several';
import { atOnce, onceFor, Shared } from '../src/shared/slices';
import { inSlices, inTurn, whenIdle } from '../src/webview/giveway';

/** Work of so many steps, and how many of them are done. */
function counted<T>(steps: number, result: T, busyFor = 0) {
  const log = { done: 0 };
  const work = (function* (): Generator<void, T> {
    for (let i = 0; i < steps; i++) {
      for (const until = performance.now() + busyFor; performance.now() < until; );
      log.done++;
      yield;
    }
    return result;
  })();
  return { work, log };
}

const later = () => new Promise((goOn) => setTimeout(goOn));

describe('work whose result is kept', () => {
  it('goes on where it stands, whoever asks for it, and is there at once when it is done', () => {
    const { work, log } = counted(4, 'made');
    const shared = new Shared(work);
    const [one, other] = [shared.get(), shared.get()];
    one.next();
    one.next();
    assert.equal(log.done, 2);
    assert.equal(atOnce(other), 'made');
    assert.equal(log.done, 4);
    assert.deepEqual(one.next(), { value: 'made', done: true });
    assert.deepEqual(shared.get().next(), { value: 'made', done: true });
  });

  it('fails for everyone who asks', () => {
    let tries = 0;
    const shared = new Shared(
      (function* (): Generator<void, never> {
        yield;
        tries++;
        throw new Error('no');
      })(),
    );
    for (let i = 0; i < 3; i++) assert.throws(() => atOnce(shared.get()), /no/);
    assert.equal(tries, 1);
  });

  it('is done once about each object, and again when it depends on something else', () => {
    const made: string[] = [];
    const sized = onceFor(
      function* (word: { text: string }, by: { times: number }) {
        yield;
        made.push(word.text.repeat(by.times));
        return made.length;
      },
      (a, b) => a.times === b.times,
    );
    const [a, b] = [{ text: 'a' }, { text: 'b' }];
    assert.equal(atOnce(sized(a, { times: 1 })), 1);
    assert.equal(atOnce(sized(a, { times: 1 })), 1);
    assert.equal(atOnce(sized(b, { times: 1 })), 2);
    assert.equal(atOnce(sized(a, { times: 2 })), 3);
    // (kept for what it depended on last)
    assert.equal(atOnce(sized(a, { times: 1 })), 4);
    assert.deepEqual(made, ['a', 'b', 'aa', 'a']);
  });
});

describe('giving way', () => {
  it('does little work at once', () => {
    const { work, log } = counted(3, 'made');
    void inSlices(work);
    assert.equal(log.done, 3);
  });

  for (const [where, giving] of [
    ['on the page', inSlices],
    ['on a thread', inSlicesOfAThread],
  ] as const) {
    it(`${where}: lets what is due go first every few milliseconds of long work`, async () => {
      const { work, log } = counted(12, 'made', 2);
      const seen: number[] = [];
      const timer = setInterval(() => seen.push(log.done), 0);
      assert.equal(await giving(work), 'made');
      clearInterval(timer);
      assert.ok(seen.length >= 2 && seen[0] < 12, `timers had their turn after ${seen.join(', ')} of 12 steps`);
    });

    it(`${where}: stops when nobody wants it any more`, async () => {
      const { work, log } = counted(1000, 'made', 1);
      let wanted = true;
      const made = giving(work, () => wanted);
      wanted = false;
      assert.equal(await made, undefined);
      assert.ok(log.done < 1000);
      const { done } = log;
      await later();
      assert.equal(log.done, done);
    });
  }

  it('begins work done ahead only when nothing else is due', async () => {
    const { work, log } = counted(3, 'made');
    const made = whenIdle(work);
    assert.equal(log.done, 0);
    assert.equal(await made, 'made');
    const other = counted(3, 'made');
    assert.equal(await whenIdle(other.work, () => false), undefined);
    assert.equal(other.log.done, 0);
  });

  it('takes in one after the other, in order, also after one that failed', async () => {
    const taken: string[] = [];
    const said = mock.method(console, 'error', () => {});
    const take = inTurn(function* (one: { name: string; steps: number }): Generator<void> {
      yield* counted(one.steps, undefined, 1).work;
      taken.push(one.name);
      if (one.name === 'bad') throw new Error('cannot be taken in');
    });
    take({ name: 'large', steps: 20 });
    take({ name: 'small', steps: 0 });
    take({ name: 'bad', steps: 0 });
    assert.deepEqual(taken, [], 'what comes meanwhile waits');
    take({ name: 'last', steps: 0 });
    while (taken.length < 4) await later();
    assert.deepEqual(taken, ['large', 'small', 'bad', 'last']);
    assert.equal(said.mock.callCount(), 1);
    said.mock.restore();
    // nothing waits any more: the next one is taken in at once
    take({ name: 'alone', steps: 0 });
    assert.equal(taken.at(-1), 'alone');
  });
});

describe('several at a time', () => {
  /** Notes what begins and what ends; `fails`: the ones that do. */
  function noted(fails: number[] = []) {
    const log = { begun: [] as number[], under: 0, most: 0 };
    const work = async (n: number) => {
      log.begun.push(n);
      log.most = Math.max(log.most, ++log.under);
      await new Promise((goOn) => setTimeout(goOn, 6 - n));
      log.under--;
      if (fails.includes(n)) throw new Error(`no ${n}`);
    };
    return { log, work };
  }

  it('in their order, and no more than that', async () => {
    const { log, work } = noted();
    await several([1, 2, 3, 4, 5], 2, work);
    assert.deepEqual(log, { begun: [1, 2, 3, 4, 5], under: 0, most: 2 });
    await several([], 2, work);
    await several([6], 5, work);
    assert.deepEqual(log.begun, [1, 2, 3, 4, 5, 6]);
  });

  it('none is begun once one has failed, and that is told when the others are over', async () => {
    const { log, work } = noted([2]);
    await assert.rejects(several([1, 2, 3, 4, 5], 2, work), /no 2/);
    assert.equal(log.under, 0);
    assert.deepEqual(log.begun, [1, 2]);
  });

  it('as long as it is wanted', async () => {
    const { log, work } = noted();
    await several([1, 2, 3, 4, 5], 1, work, () => log.begun.length < 3);
    assert.deepEqual(log.begun, [1, 2, 3]);
  });
});
