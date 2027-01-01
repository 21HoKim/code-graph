/** Long lists put in order and looked up (src/webview/layout/order.ts), held to the plain way of doing it. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { listBy, Ranks, sortBy } from '../src/webview/layout/order';
import { made } from './pictures';

const SIZES = [0, 1, 2, 11, 12, 13, 24, 25, 100, 1000];

describe('lists put in order', () => {
  it('by a number of each, what is equal staying as it was, a part of a list alone', () => {
    for (const n of SIZES) {
      const any = made(n + 1);
      const by = Float64Array.from({ length: n }, () => any(0, 20) / 2);
      const order = Int32Array.from(by.keys());
      sortBy(order, by);
      assert.deepEqual([...order], [...by.keys()].sort((a, b) => by[a] - by[b] || a - b));
      const [from, to] = [n >> 2, n - (n >> 2)];
      const part = Int32Array.from(by.keys());
      sortBy(part, by, from, to);
      const rest = [...by.keys()];
      assert.deepEqual([...part], [...rest.slice(0, from), ...rest.slice(from, to).sort((a, b) => by[a] - by[b] || a - b), ...rest.slice(to)]);
    }
  });

  it('places listed by the value they hold', () => {
    const any = made(7);
    const of = Int32Array.from({ length: 200 }, () => any(0, 30));
    const [from, listed] = listBy(of, 40);
    for (let v = 0; v < 40; v++) assert.deepEqual([...listed.subarray(from[v], from[v + 1])], [...of.keys()].filter((i) => of[i] === v));
  });
});

describe('a set of numbers', () => {
  it('finds the next before and after any number, in sets of any size', () => {
    for (const n of [1, 31, 32, 33, 1023, 1024, 1025, 5000]) {
      const any = made(n);
      const ranks = new Ranks(n);
      const there = new Set<number>();
      for (let k = 0; k < 300; k++) {
        const r = any(0, n - 1);
        if (there.has(r) && any(0, 1)) {
          there.delete(r);
          ranks.remove(r);
        } else {
          there.add(r);
          ranks.add(r);
        }
        const at = any(0, n - 1);
        const list = [...there];
        assert.equal(ranks.before(at), Math.max(-1, ...list.filter((v) => v < at)), `before ${at} of ${n}`);
        const next = Math.min(...list.filter((v) => v > at));
        assert.equal(ranks.after(at), next === Infinity ? -1 : next, `after ${at} of ${n}`);
      }
    }
  });
});
