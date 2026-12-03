import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultSpeed, panView, replayRate, scrollThumb, SPEEDS, thumbToView } from '../src/webview/timeline';
import { shiftPan, timelineWheel } from '../src/webview/wheel';

const wheel = (deltaY: number, o: { deltaX?: number; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; deltaMode?: number } = {}) => ({
  deltaX: o.deltaX ?? 0,
  deltaY,
  deltaMode: o.deltaMode ?? 0,
  shiftKey: o.shiftKey ?? false,
  ctrlKey: o.ctrlKey ?? false,
  metaKey: o.metaKey ?? false,
});
const pan = (a: ReturnType<typeof timelineWheel>) => (typeof a === 'object' && 'pan' in a ? a.pan : undefined);
const zoom = (a: ReturnType<typeof timelineWheel>) => (typeof a === 'object' && 'zoom' in a ? a.zoom : undefined);

describe('timeline: the wheel', () => {
  it('scrolls the lanes; Ctrl or ⌘ + wheel zooms around the pointer (down = out, up = in)', () => {
    assert.equal(timelineWheel(wheel(100)), 'scroll');
    assert.ok(zoom(timelineWheel(wheel(100, { ctrlKey: true })))! > 1, 'down shows more time');
    assert.ok(zoom(timelineWheel(wheel(-100, { ctrlKey: true })))! < 1);
    assert.ok(zoom(timelineWheel(wheel(-100, { metaKey: true })))! < 1, '⌘ on macOS');
    const pinch = zoom(timelineWheel(wheel(-4, { ctrlKey: true })))!;
    assert.ok(pinch < 1 && pinch > 0.9, 'a trackpad pinch (small Ctrl + wheel steps) zooms gently');
  });

  it('Shift + wheel down moves right (later), up moves left (earlier)', () => {
    assert.ok(pan(timelineWheel(wheel(100, { shiftKey: true })))! > 0);
    assert.ok(pan(timelineWheel(wheel(-100, { shiftKey: true })))! < 0);
  });

  it('the same when the browser turns Shift + wheel into a sideways scroll', () => {
    assert.ok(pan(timelineWheel(wheel(0, { shiftKey: true, deltaX: 100 })))! > 0);
    assert.ok(pan(timelineWheel(wheel(0, { shiftKey: true, deltaX: -100 })))! < 0);
  });

  it('a sideways scroll (trackpad, tilt wheel) moves the way it scrolls', () => {
    assert.equal(pan(timelineWheel(wheel(2, { deltaX: 40 }))), 40);
    assert.equal(pan(timelineWheel(wheel(2, { deltaX: -40 }))), -40);
  });

  it('wheel steps in lines count as pixels', () => {
    assert.equal(pan(timelineWheel(wheel(3, { shiftKey: true, deltaMode: 1 }))), 48);
  });

  it('the circuit uses the same Shift + wheel rule', () => {
    assert.equal(shiftPan(wheel(100, { shiftKey: true })), 100);
    assert.equal(shiftPan(wheel(0, { shiftKey: true, deltaX: -30 })), -30);
    assert.equal(shiftPan(wheel(100)), null);
  });
});

describe('timeline: moving the view', () => {
  it('stops at both ends of the run and keeps the width', () => {
    assert.deepEqual(panView(-50, 100, 1000), [0, 100]);
    assert.deepEqual(panView(950, 100, 1000), [900, 1000]);
    assert.deepEqual(panView(300, 100, 1000), [300, 400]);
    assert.deepEqual(panView(10, 2000, 1000), [0, 1000], 'never wider than the run');
  });
});

describe('timeline: the scrollbar', () => {
  it('hides when the whole run is in view; otherwise the thumb is the part in view', () => {
    assert.equal(scrollThumb(0, 1000, 1000, 400), null);
    assert.deepEqual(scrollThumb(0, 250, 1000, 400), { x: 0, w: 100 });
    assert.deepEqual(scrollThumb(750, 1000, 1000, 400), { x: 300, w: 100 }, 'at the end of the run');
    assert.deepEqual(scrollThumb(375, 625, 1000, 400), { x: 150, w: 100 });
  });

  it('keeps a thumb that can be grabbed when zoomed far in, and maps it back to the view', () => {
    const th = scrollThumb(500, 501, 1000, 400)!;
    assert.equal(th.w, 24);
    assert.ok(Math.abs(thumbToView(th.x, 400, th.w, 1, 1000) - 500) < 1e-9, 'round trip');
    assert.equal(thumbToView(-50, 400, th.w, 1, 1000), 0, 'stops at the start');
    assert.equal(thumbToView(1e6, 400, th.w, 1, 1000), 999, 'and at the end');
  });
});

describe('timeline: replay speed', () => {
  it('1× is real time: a second of replay is a second of the run', () => {
    assert.equal(replayRate(1) * 1000, 1e9);
    assert.equal(replayRate(0.1) * 1000, 1e8, '0.1×: a tenth of a second of the run per second');
    assert.equal(replayRate(10) * 1000, 1e10);
  });

  it('a run of ten seconds or more starts at 1×, a shorter one slowed down to last ten seconds', () => {
    assert.equal(defaultSpeed(300e9), 1, 'a 300 s recording plays in 300 s');
    assert.equal(defaultSpeed(10e9), 1);
    assert.equal(defaultSpeed(5e9), 0.5);
    assert.equal(defaultSpeed(1e9), 0.1);
    assert.equal(defaultSpeed(50e6), 0.001, '50 ms: 0.01× would be over in 5 s');
    assert.equal(defaultSpeed(0.2e6), SPEEDS[0], 'shorter than any speed allows: the slowest');
    for (const ns of [300e9, 5e9, 1e9, 50e6, 2e6]) assert.ok(SPEEDS.includes(defaultSpeed(ns)), 'always one of the listed speeds');
  });
});
