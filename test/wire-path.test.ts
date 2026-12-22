import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { arrowPath, roundedPath, smoothPath, splitPath, type Pt } from '../src/webview/layout';

describe('a dashed wire in parts', () => {
  const wire: Pt[] = [{ x: 0, y: 0 }, { x: 900, y: 0 }, { x: 900, y: 40 }, { x: 930, y: 40 }, { x: 930, y: 700 }];
  /** Where each step of a path starts and ends. */
  const ends = (d: string) => {
    const steps = [...d.matchAll(/([MLQC])([^MLQC]*)/g)].map((m) => ({ op: m[1], to: m[2].trim().split(' ').at(-1)! }));
    return { from: steps[0].to, to: steps.at(-1)!.to, ops: steps.slice(1).map((s) => s.op) };
  };

  it('goes on where the part before ended, and leaves nothing out', () => {
    for (const d of [roundedPath(wire), smoothPath(wire), roundedPath(wire.slice(0, 2))]) {
      const parts = splitPath(d);
      assert.equal(parts[0].at, 0);
      for (let i = 1; i < parts.length; i++) {
        assert.equal(ends(parts[i].d).from, ends(parts[i - 1].d).to);
        assert.ok(parts[i].at > parts[i - 1].at);
      }
      assert.deepEqual(parts.flatMap((p) => ends(p.d).ops), ends(d).ops);
      assert.equal(ends(parts.at(-1)!.d).to, ends(d).to);
    }
  });

  it('a long straight stretch alone, the short ones between together', () => {
    const parts = splitPath(roundedPath(wire));
    assert.deepEqual(parts.map((p) => ends(p.d).ops.join('')), ['L', 'QLQLQ', 'L']);
    // 893 along the first stretch, then three corners and what lies between them
    assert.equal(parts[1].at, 893);
    assert.ok(Math.abs(parts[2].at - (893 + 3 * 11.4 + 26 + 16)) < 1, String(parts[2].at));
  });

  it('its arrowhead ends at the wire’s end and points along its last stretch', () => {
    assert.equal(arrowPath([{ x: 0, y: 0 }, { x: 100, y: 0 }], false), 'M94.5,2.5L100,0L94.5,-2.5Z');
    assert.equal(arrowPath([{ x: 0, y: 0 }, { x: 0, y: 100 }, { x: 0, y: 100 }], true), 'M-4.6,90.8L0,100L4.6,90.8Z');
  });
});
