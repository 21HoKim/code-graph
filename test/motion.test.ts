/**
 * Opening and closing blocks (src/webview/scene/motion.ts): what moves where between two pictures, and how far it is
 * at a time. No browser: the same in Node.
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { Box } from '../src/webview/layout';
import { applyFit, durationFor, ease, fitOnto, momentAt, planMotion, WIRES_MS, type Fit, type Track } from '../src/webview/scene/motion';
import type { Picture } from '../src/webview/scene/picture';
import { drawn, madeUp } from './made-up';

const STILL: Fit = { sx: 1, sy: 1, tx: 0, ty: 0 };
const FILE = 'f:src/part0/Unit0_1.cpp';
let open: Picture;
let closed: Picture;
before(async () => {
  const graph = madeUp({ folders: 2, files: 4, methods: 5 });
  open = (await drawn(graph, 'function')).pic;
  closed = (await drawn(graph, 'function', { collapse: [FILE] })).pic;
});

const boxOf = (boxes: Float32Array, i: number): Box => ({ x: boxes[i * 4], y: boxes[i * 4 + 1], w: boxes[i * 4 + 2], h: boxes[i * 4 + 3] });
const inside = (a: Box, b: Box) => a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.w <= b.x + b.w + 1 && a.y + a.h <= b.y + b.h + 1;

describe('from one picture to the next', () => {
  it('nothing moves when nothing changed', () => {
    assert.equal(planMotion(open, open, STILL, 1e9), undefined);
  });

  it('a block opened: it grows into its container, and what is in it grows with it', () => {
    const motion = planMotion(closed, open, STILL, 1e9)!;
    const was = boxOf(closed.blockBoxes, closed.blocks.findIndex((b) => b.id === FILE));
    const now = open.zones.findIndex((z) => z.id === FILE);
    const zone = motion.zones.find((t) => !t.old && t.i === now)!;
    assert.deepEqual([zone.from, zone.to, zone.fade], [was, boxOf(open.zoneBoxes, now), 'in']);
    const goes = motion.blocks.filter((t) => t.old);
    assert.deepEqual(goes.map((t) => [closed.blocks[t.i].id, t.fade]), [[FILE, 'out']], 'the block fades into it');
    assert.deepEqual(goes[0].to, zone.to);
    const fresh = motion.blocks.filter((t) => t.late);
    assert.equal(fresh.length, 5, 'its five functions');
    for (const t of fresh) assert.ok(inside(t.from, was), 'start inside the block it was');
  });

  it('closed again: what was in it shrinks into the block, the rest goes back', () => {
    const motion = planMotion(open, closed, STILL, 1e9)!;
    const to = boxOf(closed.blockBoxes, closed.blocks.findIndex((b) => b.id === FILE));
    const gone = [...motion.zones, ...motion.blocks].filter((t) => t.old);
    assert.equal(gone.length, 2 + 5, 'the file, its class and five functions');
    for (const t of gone) assert.ok(t.fade === 'out' && inside(t.to, to));
    for (const t of motion.blocks) if (!t.old) assert.deepEqual(t.to, boxOf(closed.blockBoxes, t.i), 'everything ends where the picture has it');
  });

  it('what keeps its place on the screen does not move when the view does', () => {
    // the camera of the next picture shows the world twice as large and shifted
    const world: Fit = { sx: 0.5, sy: 0.5, tx: 30, ty: -20 };
    const motion = planMotion(open, open, world, 1e9)!;
    motion.blocks.forEach((t: Track) => assert.deepEqual(t.from, applyFit(world, boxOf(open.blockBoxes, t.i))));
  });

  it('does not cross the screen: a long way is a fade in its place', () => {
    const far = planMotion(open, open, { ...STILL, tx: 5000 }, 1000)!;
    for (const t of far.blocks) assert.deepEqual([t.from, t.fade], [t.to, 'in']);
  });
});

describe('boxes', () => {
  it('are mapped onto each other (a container at the size of the block it was)', () => {
    const block = { x: 100, y: 50, w: 120, h: 40 };
    const container = { x: 100, y: 50, w: 480, h: 200 };
    const f = fitOnto(container, block);
    assert.deepEqual(applyFit(f, container), block);
    assert.ok(inside(applyFit(f, { x: 340, y: 150, w: 120, h: 40 }), block));
  });
});

describe('the time it takes', () => {
  it('is about a quarter of a second, a little longer for big changes, with a limit', () => {
    assert.equal(durationFor(10), 251);
    assert.ok(durationFor(600) > durationFor(10));
    assert.equal(durationFor(100_000), 340);
  });

  it('starts quickly and slows down, without a bounce', () => {
    assert.deepEqual([ease(0), ease(1)], [0, 1]);
    let last = 0;
    for (let t = 0.05; t <= 1; t += 0.05) {
      assert.ok(ease(t) >= last && ease(t) <= 1);
      last = ease(t);
    }
    assert.ok(ease(0.25) > 0.6);
  });

  it('takes the old wires away first and brings the new ones in at the end', () => {
    const at = (ms: number) => momentAt(ms, 300);
    assert.deepEqual([at(0).oldWires, at(0).newWires, at(0).move], [1, 0, 0]);
    assert.deepEqual([at(150).oldWires, at(150).newWires], [0, 0]);
    assert.ok(at(300).move === 1 && !at(300).over && at(300).newWires === 0);
    assert.deepEqual([at(300 + WIRES_MS).newWires, at(300 + WIRES_MS).over], [1, true]);
    assert.ok(at(100).late < at(100).move, 'what appears comes a little after its container');
  });
});
