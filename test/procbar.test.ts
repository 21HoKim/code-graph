import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { atOnce } from '../src/shared/slices';
import { liveWindow } from '../src/webview/livelanes';
import { nextSelection, sparkPath } from '../src/webview/procbar';
import { ReplayCards, countUpTo } from '../src/webview/replaycards';
import { modelOf } from '../src/webview/traceview';
import type { RunTrace } from '../src/core/runtime/trace';

describe('container cards', () => {
  const sel = (...xs: string[]) => new Set(xs);

  it('a click shows only that container; clicking the only one shown shows all again', () => {
    assert.deepEqual([...nextSelection(sel(), 'node-a', false)], ['node-a']);
    assert.deepEqual([...nextSelection(sel('node-a'), 'node-b', false)], ['node-b']);
    assert.deepEqual([...nextSelection(sel('node-a'), 'node-a', false)], []);
    assert.deepEqual([...nextSelection(sel('node-a', 'node-b'), 'node-a', false)], ['node-a'], 'of two, only the clicked one');
  });

  it('Ctrl / ⌘ + click adds or removes one', () => {
    assert.deepEqual([...nextSelection(sel('node-a'), 'node-b', true)], ['node-a', 'node-b']);
    assert.deepEqual([...nextSelection(sel('node-a', 'node-b'), 'node-a', true)], ['node-b']);
  });

  it('draws activity as a sparkline scaled to its peak', () => {
    assert.equal(sparkPath([5]), '', 'one value is no line');
    const p = sparkPath([0, 10, 5]);
    assert.match(p, /M0\.0,15\.5 L50\.0,1\.5 L100\.0,8\.5/);
    assert.doesNotMatch(p, /class="at"/, 'no playhead outside a replay');
    assert.match(sparkPath([0, 10, 5], 0.25), /<line class="at" x1="25\.0"/);
  });
});

describe('container cards in a replay', () => {
  /** Two containers on one clock: service-a's thread 1 calls from 0 to 10 s, service-b's thread 2 from 2 s to 4 s. */
  function run(): RunTrace {
    const s = { t: [] as number[], end: [] as number[], th: [] as number[], fn: [] as number[], parent: [] as number[], depth: [] as number[] };
    const call = (t: number, end: number, th: number) => {
      s.t.push(t);
      s.end.push(end);
      s.th.push(th);
      s.fn.push(0);
      s.parent.push(-1);
      s.depth.push(0);
    };
    const S = 1e9;
    for (let k = 0; k < 10; k++) {
      call(k * S, k * S + S / 2, 1);
      if (k === 2 || k === 3) call(k * S + S / 4, k * S + S / 2, 2);
    }
    // spans are kept in start order
    const order = s.t.map((_, i) => i).sort((a, b) => s.t[a] - s.t[b]);
    for (const k of Object.keys(s) as (keyof typeof s)[]) s[k] = order.map((i) => s[k][i]);
    return {
      schema: 1, lang: 'cpp', command: 'compose', started: '', durationNs: 10 * S, exit: { code: 0 }, truncated: false, events: 0, dropped: 0,
      fns: [{ name: 'serve' }], threads: [{ id: 1, name: 'service-a · main' }, { id: 2, name: 'service-b · main' }], spans: s,
      args: {}, rets: {}, selfs: {}, exceptions: [], calls: [], edges: [], objects: [], output: '',
      procs: [
        { name: 'service-a', exit: { code: null, stopped: true }, threads: [1] },
        { name: 'service-b', exit: { code: 3 }, threads: [2] },
      ],
    } as unknown as RunTrace;
  }
  const cards = () => {
    const tr = run();
    return new ReplayCards(atOnce(modelOf(tr)), (k, v) => (v ? `${k} ${JSON.stringify(v)}` : k));
  };

  it('before the replay starts: the whole run and how each container ended', () => {
    const [a, b] = cards().at(0, true);
    assert.deepEqual([a.calls, a.state, a.status, a.at], [10, 'stop', 'stoppedByYou', undefined]);
    assert.deepEqual([b.calls, b.state, b.threads], [2, 'bad', 1]);
  });

  it('says how each ended in the words of the run\'s own flag, and no more than is known', () => {
    const words = (exit: RunTrace['exit']) => {
      const tr = run();
      tr.procs![0].exit = exit;
      const [card] = new ReplayCards(atOnce(modelOf(tr)), (k, v) => (v ? `${k} ${JSON.stringify(v)}` : k)).at(0, true);
      return [card.state, card.status];
    };
    assert.deepEqual(words({ code: 0 }), ['ok', 'exitOk']);
    assert.deepEqual(words({ code: 3 }), ['bad', 'exitCode {"n":"3"}']);
    assert.deepEqual(words({ code: null, crash: 'ValueError' }), ['bad', '✕ ValueError']);
    assert.deepEqual(words({ code: 139 }), ['bad', '✕ SIGSEGV']);
    assert.deepEqual(words({ code: 137 }), ['bad', 'endedBy {"sig":"SIGKILL"}']);
    assert.deepEqual(words({ code: null, signal: 'SIGKILL' }), ['bad', 'endedBy {"sig":"SIGKILL"}']);
    assert.deepEqual(words({ code: 143 }), ['stop', 'stopped'], 'by someone else, not at the time limit');
    assert.deepEqual(words({ code: null, timedOut: true }), ['stop', 'timedOut']);
    assert.deepEqual(words({ code: null }), ['ok', 'procEnded'], 'not known: it ended, no more');
  });

  it('at the playhead: calls so far, threads alive, running until its last call ended', () => {
    const c = cards();
    const [a, b] = c.at(2.3e9, false);
    assert.deepEqual([a.calls, a.state, a.threads, a.at], [3, 'run', 1, 0.23]);
    assert.deepEqual([b.calls, b.state, b.threads], [1, 'run', 1]);
    assert.ok(a.rate! > 0, 'calls per second around that moment');
    const [, later] = c.at(5e9, false);
    assert.deepEqual([later.calls, later.state, later.threads, later.rate], [2, 'bad', 0, undefined], 'ended by then: how it ended');
    const [early] = c.at(0.1e9, false);
    assert.equal(early.calls, 1);
  });

  it('counts sorted times up to a moment', () => {
    assert.equal(countUpTo([1, 2, 2, 5], 2), 3);
    assert.equal(countUpTo([1, 2, 2, 5], 0), 0);
    assert.equal(countUpTo([1, 2, 2, 5], 9), 4);
  });
});

describe('live swimlanes', () => {
  it('follow now, or stay where the user moved them, inside the run', () => {
    assert.deepEqual(liveWindow(true, 0, 30_000, 100_000, 0), [70_000, 100_000]);
    assert.deepEqual(liveWindow(true, 0, 30_000, 9_000, 0), [0, 30_000], 'a young run fills from the left');
    assert.deepEqual(liveWindow(false, 50_000, 30_000, 100_000, 0), [20_000, 50_000], 'moved back');
    assert.deepEqual(liveWindow(false, 10_000, 30_000, 100_000, 0), [0, 30_000], 'not before the start');
    assert.deepEqual(liveWindow(false, 500_000, 30_000, 100_000, 0), [70_000, 100_000], 'not past now');
  });
});
