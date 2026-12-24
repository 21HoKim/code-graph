/**
 * What the calls of a run passed and gave back, as the view gets it (src/core/runtime/values.ts): as one text of each
 * call, which says what the records of a run in a file say.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseTrace, type ArgVal, type RunTrace, type Val } from '../src/core/runtime/trace';
import { recordedRun, shownRun, Values, type CallValues } from '../src/core/runtime/values';
import { pack } from '../src/shared/pack';
import { madeUp } from './made-up';
import { traceIn, written } from './traced';

/** Texts that JSON writes in another way than they are, and one that looks like values and is none. */
const AWKWARD = ['"quoted"', 'back\\slash', 'line\nbreak', '\u2028', '한글', '\ud800', '[1, "0x10"]'];

const number = (name: string, n: number): ArgVal => [name, 'i', String(n)];
const object = (name: string, id: string): ArgVal => [name, 'o', '{…}', id];
const back = (...value: Val): Val => value;

const CALLS: CallValues[] = [
  {},
  { args: [number('a', 1), number('b', 2)] },
  { args: [] },
  { ret: back('i', '3') },
  { self: '0x10' },
  { args: [object('of', '0x10')], ret: back('o', '{…}', '0x20', 3) },
  { args: [number('a', 1)], ret: back('n', 'None'), self: '0x1' },
  { ret: back('s', ''), self: '0x10' },
  ...AWKWARD.map((text): CallValues => ({ args: [[text, 'c', text, text, 1]], ret: back('s', text, null, 2), self: text })),
];

/** A run of those calls, with their values in records, as one read from a file. */
function recorded(calls: CallValues[]): RunTrace {
  const each = <T>(of: (c: CallValues) => T | undefined) => Object.fromEntries(calls.flatMap((c, i) => (of(c) === undefined ? [] : [[i, of(c)!]])));
  const run = parseTrace(written('f', calls.length, 1), madeUp({ folders: 1, files: 1, methods: 1 }));
  return { ...run, args: each((c) => c.args), rets: each((c) => c.ret), selfs: each((c) => c.self) };
}

describe('the values of calls', () => {
  const run = recorded(CALLS);
  const shown = shownRun(run);

  it('come back as they were recorded, also from bytes', () => {
    assert.equal(run.spans.t.length, CALLS.length);
    assert.deepEqual(recordedRun(shown), run);
    // (what is not set is not in the bytes)
    assert.deepEqual(traceIn(pack(shown)), JSON.parse(JSON.stringify(run)));
    const none = recorded([]);
    assert.deepEqual(recordedRun(shownRun(none)), none);
  });

  for (const [how, values] of [
    ['in texts', new Values(shown)],
    ['in records', new Values(run)],
  ] as const) {
    it(`${how}: those of one call`, () => {
      for (const [i, { args, ret, self }] of CALLS.entries()) {
        const found = values.of(i);
        assert.deepEqual([found.args, found.ret, found.self], [args, ret, self], `call ${i}`);
      }
    });

    it(`${how}: every call that had an object is among those that may have had it`, () => {
      for (const id of ['0x10', '0x20', '0x1', ...AWKWARD]) {
        const had = CALLS.flatMap(({ args, ret, self }, i) => (self === id || ret?.[2] === id || args?.some((a) => a[3] === id) ? [i] : []));
        assert.ok(had.length > 0);
        const named = new Set(values.naming(id));
        assert.deepEqual(
          had.filter((i) => !named.has(i)),
          [],
          id,
        );
      }
    });
  }

  it('in texts: a call without the id in them is none of them', () => {
    const values = new Values(shown);
    assert.deepEqual(values.naming('0x20'), [5]);
    assert.deepEqual(values.naming('0x2'), [], 'the beginning of another id is none');
    assert.deepEqual(values.naming('0x99'), []);
  });
});
