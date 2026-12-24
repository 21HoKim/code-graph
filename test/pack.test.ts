/**
 * Plain data as bytes and back (shared/pack.ts). Whatever JSON can say comes back as JSON would bring it back, the
 * fields of every object in their order: a graph, what was read of a file, and data made up to be awkward.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import { ALL_LANGS, LANGS } from '../src/shared/langs';
import { pack, unpack, unpacked } from '../src/shared/pack';
import { numbers } from './made-up';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');

/** `value` packed and read again says what it said (as JSON: the order of the fields counts). */
function same(value: unknown, message?: string): void {
  const said = JSON.stringify(value);
  assert.equal(JSON.stringify(unpack(pack(value))), said, message ?? said.slice(0, 200));
}

describe('data as bytes', () => {
  it('single values', () => {
    for (const v of [null, true, false, 0, 1, -1, 1.5, '', 'text', [], {}, [[]], [{}], { a: [] }]) same(v);
  });

  it('numbers of every size, side by side and alone', () => {
    const edges = [0, 1, 255, 256, 65535, 65536, 2 ** 31 - 1, 2 ** 31, -1, -(2 ** 31), -(2 ** 31) - 1, Number.MAX_SAFE_INTEGER, 0.1, -0.5, 1e-300, 1e300];
    same(edges);
    for (const n of edges) same([n, n, n]);
    // a row of each room in one value: none starts where it may not
    same(edges.map((n) => ({ [`of ${n}`]: Array.from({ length: 3 }, () => n) })));
    assert.ok(Object.is(unpack(pack(-0)), -0), 'JSON says 0 for it, here it stays what it is');
  });

  it('texts: empty, of any script, with control characters and halves of a pair', () => {
    const texts = ['', 'plain', 'é', '한글', '🙂', '\0', '\n\t"\\', '\u2028', '\ud800', 'a\udc00b', 'plain', '', '한글'];
    same(texts);
    for (const t of texts) same([t]);
    same(Object.fromEntries(texts.map((t, i) => [t, i])));
  });

  it('a text many have in common is written once', () => {
    const name = 'a/long/name/that/many/have/in/common.cpp';
    const one = pack([{ file: name }]).byteLength;
    assert.ok(pack(Array.from({ length: 100 }, () => ({ file: name }))).byteLength < one + 200);
  });

  it('lists of objects: fields there in some only, in another order, not set, and named like what objects have', () => {
    same([{ a: 1, b: 2 }, { b: 3, a: 4 }, { a: 5 }, {}, { c: { d: [1, 'x', null] } }, { a: 'text' }, { a: null }]);
    same([{ a: 1, b: undefined }, { a: undefined }, { b: 1 }]);
    const awkward = JSON.parse('[{"__proto__": {"x": 1}, "constructor": 2}, {"toString": null, "__proto__": 3}, {"hasOwnProperty": []}]') as unknown;
    same(awkward);
    const [first] = unpack<object[]>(pack(awkward));
    assert.equal(Object.getPrototypeOf(first), Object.prototype, 'a field of that name is a field, not where the object comes from');
  });

  it('objects whose names are data: thousands of sets of fields', () => {
    same(Array.from({ length: 500 }, (_, i) => ({ [`key ${i}`]: i, [`and ${i % 7}`]: { [`${i}`]: String(i) } })));
    same(JSON.parse(`[${Array.from({ length: 100 }, (_, i) => `{"n${i}": 1, "__proto__": ${i}}`).join()}]`));
  });

  it('one object of many names: few are fields, more are data, and a hundred thousand are no trouble', () => {
    const of = (names: number, value: (i: number) => unknown) => Object.fromEntries(Array.from({ length: names }, (_, i) => [`name ${i}`, value(i)]));
    for (const names of [63, 64, 65, 500]) {
      same(of(names, (i) => i));
      same([of(names, String), of(names - 1, (i) => [i]), { 'name 1': 1 }, {}], `${names} names, in a list with smaller ones`);
    }
    // (an object per call of a run, by its number)
    same({ calls: Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [i, { of: i % 7 }])) });
  });

  it('values of several kinds in one list, and what JSON has no word for', () => {
    same([1, 'one', null, [1], { one: 1 }, true, 'two', 2.5, [], [[['deep']]]]);
    same([undefined, 1, undefined, 'x']);
  });

  const long = <T>(length: number, item: (i: number) => T) => Array.from({ length }, (_, i) => item(i));
  for (const [what, list] of Object.entries({
    objects: long(10_000, (i) => ({ id: `item ${i}`, i })),
    'small numbers': long(300_000, (i) => i % 200),
    'numbers of any size': long(300_000, (i) => i * 1.5),
    texts: long(300_000, (i) => `text ${i % 50}`),
  }))
    it(`a long list of ${what} is read in many slices, also inside an object`, () => {
      const value = { name: 'long', list };
      const work = unpacked<typeof value>(pack(value));
      let slices = 1;
      let step = work.next();
      for (; !step.done; step = work.next()) slices++;
      assert.deepEqual(step.value, value);
      assert.ok(slices > 20, `${slices} slices`);
    });

  it('read from the middle of other bytes, as from a file', () => {
    const value = { rows: [1.5, 2.5], names: ['a', 'b'] };
    const bytes = new Uint8Array(pack(value));
    for (const before of [0, 1, 4, 8]) {
      const all = new Uint8Array(before + bytes.length);
      all.set(bytes, before);
      assert.deepEqual(unpack(all.subarray(before)), value, `${before} bytes before it`);
      assert.deepEqual(unpack(Buffer.from(all.buffer).subarray(before)), value, `${before} bytes before it, in a buffer of Node`);
    }
  });

  it('data made up at random', () => {
    const random = numbers(7);
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)];
    const names = ['id', 'kind', 'line', 'file', 'sites', 'def', 'a b', '이름', '__proto__', '0', '12'];
    const texts = ['', 'x', 'src/a.c', 'src/b.cpp', 'é', '\ud83d', 'a much longer text than the others '.repeat(4)];
    const make = (depth: number): unknown => {
      const r = random();
      if (depth === 0 || r < 0.25) return pick([null, true, false, ...texts, Math.floor(random() * 300), Math.floor(random() * 1e6), -Math.floor(random() * 1e10), random()]);
      const n = Math.floor(random() * (r < 0.3 ? 40 : 6));
      if (r < 0.6) return Array.from({ length: n }, () => make(depth - 1));
      if (r < 0.7) return Array.from({ length: n }, (_, i) => ({ id: `n${i}`, line: i, of: pick(texts) }));
      return Object.fromEntries(Array.from({ length: n }, () => [pick(names), make(depth - 1)]));
    };
    for (let i = 0; i < 2000; i++) same(make(5), `the ${i}th`);
  });

  for (const lang of ALL_LANGS)
    it(`${LANGS[lang].name}: what was read of the examples, and their graph, in a fraction of the room`, async () => {
      const session = new AnalysisSession(path.join(ROOT, 'examples', lang), new ParsePool(WASM, undefined, 0));
      const graph = await session.analyze(walk(session.root).files);
      for (const [what, value] of [['the graph', graph], ['the facts', session.facts()]] as const) {
        same(value, what);
        const share = pack(value).byteLength / JSON.stringify(value).length;
        assert.ok(share < 0.5, `${what}: ${share.toFixed(2)} of the bytes of JSON`);
      }
    });
});
