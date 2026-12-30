/** What the speed checks say of a pull request and its base (test/compare.mjs), as they are measured round by round. */
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { judge, LEAST, ROUNDS, settled } from './compare.mjs';

/** Both sides measured, a run a round with these times (the last of them from then on): what is said, and after how many rounds. */
async function said(t: TestContext, before: number[], after: number[]): Promise<{ status: string; rounds: number }> {
  t.mock.method(console, 'log', () => {});
  const got = { before: [] as number[], after: [] as number[] };
  let rounds = 0;
  const measure = () => {
    for (const [side, times] of [[got.before, before] as const, [got.after, after] as const]) side.push(times[Math.min(rounds, times.length - 1)]);
    rounds++;
  };
  const [{ status }] = await settled(measure, () => [judge({ name: 'some work', unit: ' ms', ratio: 1.1, slack: 5, says: LEAST, ...got })]);
  return { status, rounds };
}

describe('a speed compared with the base', () => {
  it('as quick, or quicker: said at once', async (t) => {
    assert.deepEqual(await said(t, [100], [114]), { status: 'ok', rounds: 1 });
    assert.deepEqual(await said(t, [100], [20]), { status: 'ok', rounds: 1 });
  });

  it('slower by chance: measured again, and not said', async (t) => {
    assert.deepEqual(await said(t, [100], [130, 120, 101]), { status: 'ok', rounds: 3 });
    assert.deepEqual(await said(t, [100, 125], [130, 120, 118, 119]), { status: 'slower', rounds: ROUNDS }, 'a slower run of the base is no excuse');
  });

  it('slower however often it is measured: said', async (t) => {
    assert.deepEqual(await said(t, [100], [130]), { status: 'slower', rounds: ROUNDS });
  });
});
