/**
 * No layout made twice (src/webview/layout/): what the page keeps (layouts.ts), what is laid out first (queue.ts), and
 * what a change of view asks ELK about (place.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { layOut } from '../src/webview/layout/layout';
import { Layouts, type Maker } from '../src/webview/layout/layouts';
import type { LayoutResult } from '../src/webview/layout/model';
import { Placer, type Elk } from '../src/webview/layout/place';
import { LayoutQueue, type Answer, type Ask } from '../src/webview/layout/queue';
import type { NamedSheet, Sheet } from '../src/webview/layout/sheet';
import { atOnce } from '../src/webview/slices';
import { elk } from './elk';
import { madeUp, shown, type Shape, type Showing } from './made-up';

const SMALL: Shape = { folders: 2, files: 4, methods: 4 };
const LARGE: Shape = { folders: 8, files: 15, methods: 6 };

/** The sheet of a made-up program's functions, the files in `collapse` closed: a new one each time, the same from the same arguments. */
const sheet = (shape: Shape, collapse: string[] = [], options: Showing = {}): NamedSheet => shown(madeUp(shape), 'function', { collapse, ...options }).named;
const file = (folder: number, i: number) => `f:src/part${folder}/Unit${folder}_${i}.cpp`;
const placesOf = (l: LayoutResult) => ({ boxes: [...l.boxes], routes: [...l.routes], width: l.width, height: l.height });

/** Lays out here, giving way between the slices as the worker does. */
const here: Maker = async (hear) => {
  const queue = new LayoutQueue(new Placer(elk), hear, setImmediate);
  return (m) => queue.tell(m);
};
/** Lays out nothing: `told` is what it was asked, `answer` what it says. */
function silent() {
  const told: Ask[] = [];
  let answer: (a: Answer) => void = () => {};
  const maker: Maker = async (hear) => {
    answer = hear;
    return (m) => told.push(m);
  };
  return { maker, told, answer: (a: Answer) => answer(a) };
}
const laid = (s: Sheet) => atOnce(layOut(s, new Placer(elk)));
/** What was promised until now has been told. */
const told = () => new Promise((done) => setImmediate(done));

describe('layouts kept on the page', () => {
  it('a picture seen before is there at once, the same as laid out anew; each result is its own', async () => {
    const layouts = new Layouts(here);
    const first = await layouts.get(sheet(SMALL));
    const was = structuredClone(placesOf(first));
    // what is done with one result does not reach the next
    for (const r of first.routes.values()) r.reverse();
    for (const b of first.boxes.values()) b.x += 1000;
    const again = layouts.get(sheet(SMALL));
    assert.ok(!(again instanceof Promise), 'nothing to wait for');
    assert.ok(first.ms > 0 && again.ms === 0, `waited for ${first.ms} and ${again.ms} ms`);
    assert.deepEqual(placesOf(again), was);
    assert.deepEqual(placesOf(await new Layouts(here).get(sheet(SMALL))), was);
    assert.equal(layouts.asked, 1);
    // anything else that shows is another picture
    for (const other of [sheet(SMALL, [file(0, 1)]), sheet(SMALL, [], { dir: 'DOWN' }), sheet(SMALL, [], { measure: (text) => text.length * 7 })]) assert.ok(layouts.get(other) instanceof Promise);
    assert.equal(layouts.asked, 4);
  });

  it('asked for again on its way: laid out once, for both', async () => {
    const layouts = new Layouts(here);
    const [a, b] = await Promise.all([layouts.get(sheet(SMALL)), layouts.get(sheet(SMALL))]);
    assert.deepEqual(placesOf(a), placesOf(b));
    assert.equal(layouts.asked, 1);
  });

  it('what may come next is laid out ahead, the one waited for first; what is no longer likely is given up', async () => {
    const { maker, told: asks, answer } = silent();
    const layouts = new Layouts(maker);
    const [level, block, other] = [sheet(SMALL), sheet(SMALL, [file(0, 1)]), sheet(SMALL, [file(1, 1)])];
    layouts.ahead([block, level]);
    await told();
    assert.deepEqual(asks.map((m) => [m.t, m.id]), [['lay', 1], ['lay', 2], ['first', 1]]);
    asks.length = 0;
    // the pointer went on to another block, and it was clicked
    layouts.ahead([other, level]);
    const waited = layouts.get(other);
    await told();
    assert.deepEqual(asks.map((m) => [m.t, m.id]), [['lay', 3], ['drop', 1], ['first', 3], ['first', 3]]);
    asks.length = 0;
    // while it is waited for nothing goes before it
    layouts.ahead([level]);
    await told();
    assert.deepEqual(asks, []);
    answer({ id: 3, laid: laid(other.sheet) });
    assert.ok((await waited).boxes.size > 0);
  });

  it('one that failed says why, and is tried again when asked for again', async () => {
    const { maker, told: asks, answer } = silent();
    const layouts = new Layouts(maker);
    const named = sheet(SMALL);
    const failed = layouts.get(named) as Promise<LayoutResult>;
    await told();
    answer({ id: 1, error: 'out of memory' });
    await assert.rejects(failed, /out of memory/);
    const again = layouts.get(named);
    await told();
    assert.deepEqual(asks.map((m) => m.t), ['lay', 'first', 'lay', 'first']);
    answer({ id: 2, laid: laid(named.sheet) });
    assert.ok((await again).boxes.size > 0);
  });

  it('nobody to lay out: said to whoever waits', async () => {
    const layouts = new Layouts(async () => {
      throw new Error('ELK could not be loaded');
    });
    await assert.rejects(async () => layouts.get(sheet(SMALL)), /ELK could not be loaded/);
  });
});

describe('what is laid out first', () => {
  it('the one waited for before those asked for earlier; one given up is not laid out', async () => {
    const done: number[] = [];
    await new Promise<void>((all) => {
      const queue = new LayoutQueue(
        new Placer(elk),
        (a) => {
          assert.ok('laid' in a);
          if (done.push(a.id) === 2) all();
        },
        setImmediate,
      );
      [sheet(SMALL), sheet(SMALL, [file(0, 1)]), sheet(SMALL, [file(1, 1)])].forEach((s, i) => queue.tell({ t: 'lay', id: i, sheet: s.sheet }));
      queue.tell({ t: 'drop', id: 1 });
      queue.tell({ t: 'first', id: 2 });
    });
    await told();
    assert.deepEqual(done, [2, 0]);
  });

  it('gives way to other work while a large picture is laid out', async () => {
    let turns = 0;
    const { boxes } = await new Promise<{ boxes: Float64Array }>((done, failed) => {
      const queue = new LayoutQueue(
        new Placer(elk),
        (a) => ('laid' in a ? done(a.laid) : failed(new Error(a.error))),
        (goOn) => {
          turns++;
          setImmediate(goOn);
        },
      );
      queue.tell({ t: 'lay', id: 1, sheet: sheet(LARGE).sheet });
    });
    assert.ok(turns > 5, `${turns} turns`);
    assert.deepEqual(boxes, laid(sheet(LARGE).sheet).boxes, 'the same picture');
  });
});

describe('what ELK is asked about', () => {
  it('a block opened in a large picture: that block and what it is in, nothing else', () => {
    const placer = new Placer(elk);
    const closed = sheet(LARGE, [file(3, 2)]).sheet;
    const open = sheet(LARGE).sheet;
    assert.ok(open.compact && closed.compact, 'large enough to be placed one container at a time');
    atOnce(layOut(closed, placer));
    const before = placer.work.graphs;
    const now = atOnce(layOut(open, placer));
    // its class, itself, its folder, the folder of those, and the top
    assert.ok(placer.work.graphs - before <= 5, `${placer.work.graphs - before} graphs of ${before}`);
    assert.deepEqual(now.boxes, laid(open).boxes, 'the same as laid out from nothing');
    // and back: nothing at all
    atOnce(layOut(closed, placer));
    assert.ok(placer.work.graphs - before <= 5);
  });

  it('a graph ELK fails on in one go is placed one container at a time', () => {
    const fails: Elk = (graph) => {
      if (graph.children!.some((c) => c.children)) throw new Error('too deep');
      return elk(graph);
    };
    const warn = console.warn;
    let said = 0;
    console.warn = () => said++;
    try {
      const { sheet: s } = sheet(SMALL);
      assert.ok(!s.compact);
      assert.deepEqual(atOnce(layOut(s, new Placer(fails))).boxes, laid(sheet(SMALL, [], { placement: 'compact' }).sheet).boxes);
      assert.equal(said, 1, 'the console says so');
    } finally {
      console.warn = warn;
    }
  });
});
