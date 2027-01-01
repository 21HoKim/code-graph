/**
 * The pulses along the wires (src/webview/flow-engine.ts), live and in a replay: how fast they go, how close they come
 * after each other, and how long charges stay where a call was. No browser: a canvas that notes what is drawn on it.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { FlowEngine, PULSE_GAP_MS, PULSE_SPEED, type FlowPalette } from '../src/webview/flow-engine';

const W = 1000;
const H = 400;
const RED = '#ff0000';
const AMBER = '#ffaa00';

/** A canvas that notes the middle of every sprite drawn since it was last wiped. */
function canvas() {
  const drawn: number[] = [];
  const gradient = { addColorStop() {} };
  const ctx = {
    createRadialGradient: () => gradient,
    clearRect: () => void (drawn.length = 0),
    drawImage: (s: { width: number }, x: number) => void drawn.push(x + s.width / 2),
    fillRect() {},
    setTransform() {},
  };
  return { drawn, surface: { width: W, height: H, getContext: () => ctx } };
}

describe('pulses along the wires', () => {
  let now = 0;
  let engine: FlowEngine;
  let drawn: number[];
  const real = globalThis.OffscreenCanvas;

  /** One wire across the world at y = 100, `len` long from `x`, on a canvas of 1000 × 400. */
  function wire(x: number, len: number): void {
    const c = canvas();
    drawn = c.drawn;
    engine = new FlowEngine(c.surface as never, 0);
    engine.setPalette({ call: '#00ffff' } as FlowPalette);
    engine.setSize(W, H, 1);
    engine.setWires({ ids: ['w'], start: Uint32Array.of(0, 2), points: Float32Array.of(x, 100, x + len, 100), style: 'circuit', kind: Uint8Array.of(0), kinds: ['call'], weight: Float64Array.of(1), traits: Uint8Array.of(0) });
    engine.setRunning(new Set());
  }
  /** What is on the canvas `ms` from now, from the left. */
  function after(ms: number): number[] {
    for (const end = now + ms; now < end; ) {
      now += 1;
      mock.timers.tick(1);
    }
    return [...drawn].sort((a, b) => a - b);
  }

  beforeEach(() => {
    now = 1000;
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(performance, 'now', () => now);
    globalThis.OffscreenCanvas = class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext = () => canvas().surface.getContext();
    } as never;
  });
  afterEach(() => {
    engine.stop();
    mock.timers.reset();
    mock.restoreAll();
    globalThis.OffscreenCanvas = real;
  });

  /** How fast the head of the one pulse goes (px/s). */
  function speed(): number {
    const from = Math.max(...after(300));
    return ((Math.max(...after(200)) - from) / 200) * 1000;
  }

  it('one along a long wire is no faster than the eye follows, and is in view at once', () => {
    wire(-20_000, 40_000);
    engine.pulse('w', RED);
    const x = Math.max(...after(100));
    assert.ok(x > 0 && x < 150, `in view from its left side on: ${x}`);
    const v = speed();
    assert.ok(Math.abs(v - PULSE_SPEED) < 40, `${v} px/s`);
  });

  it('one along a short wire takes its time', () => {
    wire(100, 140);
    engine.pulse('w', RED);
    const v = speed();
    assert.ok(Math.abs(v - 200) < 40, `${v} px/s`);
    assert.deepEqual(after(400), [], 'gone at the end');
  });

  it('calls at every frame are pulses apart from each other, each colour and direction for itself', () => {
    wire(0, 900);
    for (let t = 0; t < 2 * PULSE_GAP_MS; t += 10) {
      engine.pulse('w', RED);
      after(10);
    }
    // each is drawn as a head and three more behind it
    assert.equal(after(20).length, 2 * 4);
    engine.clearPulses();
    engine.pulse('w', RED);
    engine.pulse('w', AMBER);
    engine.pulse('w', AMBER, true);
    assert.equal(after(200).length, 3 * 4);
  });

  it('none on a wire out of view, and none left after a jump to another moment', () => {
    wire(2000, 500);
    engine.pulse('w', RED);
    assert.deepEqual(after(200), []);
    wire(0, 900);
    engine.pulse('w', RED);
    assert.notEqual(after(200).length, 0);
    engine.clearPulses();
    assert.deepEqual(after(20), []);
  });

  it('charges stay for a moment where a call shorter than a frame was', () => {
    wire(0, 900);
    engine.setRunning(new Set(['w']));
    after(5);
    engine.setRunning(new Set());
    assert.notEqual(after(150).length, 0);
    assert.deepEqual(after(200), []);
  });
});
