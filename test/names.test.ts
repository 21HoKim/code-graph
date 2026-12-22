import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { arrowPath, roundedPath, smoothPath, splitPath, type Box, type Measure, type Pt } from '../src/webview/layout';
import { FAR_SCALE, fillName, LINE, placeNames, type ZoneTitle } from '../src/webview/names';

const measure: Measure = (s) => s.length * 6;
const none = () => [];
const zone = (id: string, name: string, box: Box): ZoneTitle => ({ id, name, box, before: 40, after: 30 });
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('a name filling its block', () => {
  it('is as large as fits, on one line or two', () => {
    assert.deepEqual(fillName('send', 100, 36, measure), { lines: ['send'], size: 24 });
    for (const [name, lines] of [
      ['handle_incoming_request', ['handle_', 'incoming_request']],
      ['handleIncomingRequest', ['handle', 'IncomingRequest']],
      ['HTTPServer', ['HTTPServer']],
    ] as const) {
      const got = fillName(name, 100, 36, measure);
      assert.equal(got.lines.join(''), name, 'nothing lost');
      assert.equal(got.lines.length, lines.length, name);
      assert.ok(Math.max(...got.lines.map((l) => l.length)) * 0.5 * got.size <= 100.01, 'inside, across');
      assert.ok(got.lines.length * LINE * got.size <= 36.01, 'inside, down');
    }
  });
});

describe('names of containers, zoomed out', () => {
  it('one size on screen at the top left of each', () => {
    for (const k of [0.4, 0.2, 0.1]) {
      const [p] = placeNames([zone('a', 'src', { x: 100, y: 50, w: 3000, h: 900 })], k, measure, none);
      assert.equal(p.text, 'src');
      assert.ok(Math.abs(p.size * k - 10) < 1e-9);
      assert.deepEqual([p.box.x, p.box.y], [100, 50]);
    }
  });

  it('a container just inside another has its name beside it, never over it', () => {
    const zones = [0, 1, 2].map((i) => zone(String(i), `folder${i}`, { x: i * 14, y: i * 42, w: 2000 - i * 28, h: 900 }));
    const got = placeNames(zones, 0.12, measure, none);
    assert.equal(got.length, 3);
    for (const [i, a] of got.entries()) for (const b of got.slice(i + 1)) assert.ok(!overlap(a.box, b.box), `${a.text} over ${b.text}`);
  });

  it('beside a block under the header while the whole name fits there, else over it', () => {
    const block = { x: 10, y: 42, w: 150, h: 42 };
    const wide = placeNames([zone('a', 'Router', { x: 0, y: 0, w: 900, h: 300 })], 0.2, measure, () => [block]);
    assert.ok(!overlap(wide[0].box, block));
    const narrow = placeNames([zone('a', 'Router', { x: 0, y: 0, w: 200, h: 300 })], 0.2, measure, () => [block]);
    assert.equal(narrow[0].box.x, 0);
  });

  it('too long: smaller, then cut; no room at all: left to the header', () => {
    const at = (w: number) => placeNames([zone('a', 'configuration', { x: 0, y: 0, w, h: 300 })], 0.2, measure, none)[0];
    assert.equal(at(400).text, 'configuration');
    assert.ok(at(330).size < at(400).size && at(330).text === 'configuration');
    assert.match(at(200).text, /^conf.*…$/);
    assert.equal(at(60), undefined);
  });

  it('leaves the header its tag and buttons until it is drawn without them', () => {
    const z = zone('a', 'src', { x: 0, y: 0, w: 900, h: 300 });
    assert.equal(placeNames([z], FAR_SCALE, measure, none)[0].box.x, 40);
    assert.equal(placeNames([z], FAR_SCALE - 0.01, measure, none)[0].box.x, 0);
  });
});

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
