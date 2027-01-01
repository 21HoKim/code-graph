/** Dashed lines (src/webview/scene/dashes.ts), on a canvas that keeps what it is told: each dash lies where it would if the browser had stroked it. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Pt } from '../src/webview/layout/model';
import { Dashes, type DashLook } from '../src/webview/scene/dashes';
import type { Ctx, Rect } from '../src/webview/scene/surface';
import { numbers } from './made-up';

const PART: Rect = { x: 0, y: 0, w: 1600, h: 1000 };
const LOOK: DashLook = { dash: 2, gap: 4, width: 1.5, color: '#fff', opacity: 0.5 };

/** A canvas that keeps the calls made to its context, each with what was set at the time. */
class Canvas {
  readonly calls: { name: string; args: number[]; set: ReadonlyMap<string, unknown> }[] = [];
  private readonly set = new Map<string, unknown>();
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext(): Ctx {
    return new Proxy({} as Ctx, {
      get: (_, name: string) => (...args: unknown[]) => {
        if (name === 'createPattern') return args[0];
        this.calls.push({ name, args: args as number[], set: new Map(this.set) });
        if (name === 'setTransform' || name === 'setLineDash') this.set.set(name, args.length > 1 ? args : args[0]);
        return undefined;
      },
      set: (_, name: string, value) => !!this.set.set(name, value),
    });
  }
  of(name: string) {
    return this.calls.filter((c) => c.name === name);
  }
}

const global = globalThis as { OffscreenCanvas?: unknown };
const was = global.OffscreenCanvas;
before(() => void (global.OffscreenCanvas = Canvas));
after(() => void (global.OffscreenCanvas = was));

/** The line from `a` to `b` as it is drawn. */
function drawn(look: DashLook, a: Pt, b: Pt, done = 0, dashes = new Dashes(look)): Canvas {
  const canvas = new Canvas(PART.w, PART.h);
  dashes.line(canvas.getContext(), a, b, done, PART);
  return canvas;
}

/** Where the dashes of a filled line start and end, those cut short at an end left out, and where it lies across. */
function filled(canvas: Canvas): { dashes: [number, number][]; at: number } {
  const dashes: [number, number][] = [];
  let at = 0;
  for (const { args, set } of canvas.of('fillRect')) {
    const [, , , , ox, oy] = set.get('setTransform') as number[];
    const tile = set.get('fillStyle') as Canvas;
    const down = tile.height > tile.width;
    const along = down ? 1 : 0;
    const [from, long] = [args[along], args[2 + along]];
    const size = down ? tile.height : tile.width;
    const starts = tile.of('moveTo').map((c) => c.args);
    const ends = tile.of('lineTo').map((c) => c.args);
    at = (down ? ox : oy) + starts[0][1 - along];
    for (let t = Math.floor(from / size) * size; t < from + long; t += size)
      starts.forEach((s, i) => {
        const [a, b] = [t + s[along], t + ends[i][along]];
        // (a tile has a dash more at each end, for the round ends that reach into it)
        if (s[along] >= -1e-6 && s[along] < size - 1e-6 && a >= from && b <= from + long) dashes.push([(down ? oy : ox) + a, (down ? oy : ox) + b]);
      });
  }
  return { dashes, at };
}

describe('a line across or down', () => {
  it('has its dashes where they belong, on the way there and on the way back, at every scale', () => {
    const random = numbers(7);
    for (let n = 0; n < 400; n++) {
      const k = 0.4 + random() * 4;
      const look = { ...LOOK, dash: 2 * k, gap: 4 * k, width: 1.5 * k };
      const [at, from, to, done] = [random() * 900, random() * 1500, random() * 1500, random() * 5000];
      const down = n % 2 === 1;
      const lo = Math.min(from, to);
      const hi = Math.min(down ? PART.h : PART.w, Math.max(from, to));
      if (hi - lo < 60) continue;
      const pt = (along: number): Pt => (down ? { x: at, y: along } : { x: along, y: at });
      const line = filled(drawn(look, pt(from), pt(to), done));
      assert.ok(Math.abs(line.at - at) <= 1 / 8 + 1e-6, `${line.at} instead of ${at}`);
      assert.ok(Math.abs(line.dashes.length - (hi - lo) / (6 * k)) < 2.5, `${line.dashes.length} dashes on ${hi - lo} px at scale ${k}`);
      for (const [a, b] of line.dashes) {
        // from where its wire starts to the dash there is room for a whole number of them
        const start = done + (to > from ? a - from : from - b);
        const off = Math.abs(start - Math.round(start / (6 * k)) * 6 * k);
        assert.ok(off < 0.8, `a dash ${off.toFixed(2)} px off at scale ${k}`);
        assert.ok(Math.abs(b - a - 2 * k) < 1e-6);
      }
    }
  });

  it('is filled at once, however many dashes it has, and with few tiles, wherever it lies', () => {
    const random = numbers(3);
    const dashes = new Dashes(LOOK);
    const tiles = new Set<unknown>();
    for (let n = 0; n < 1000; n++) {
      const [a, b] = [random() * 1000, random() * 1000];
      const canvas = drawn(LOOK, { x: 0, y: a }, n % 2 ? { x: 0, y: b } : { x: 1600, y: a }, 0, dashes);
      assert.equal(canvas.of('stroke').length, 0);
      const fills = canvas.of('fillRect');
      assert.equal(fills.length, 1);
      tiles.add(fills[0].set.get('fillStyle'));
    }
    assert.ok(tiles.size <= 8, `${tiles.size} tiles`);
  });

  it('out of sight is not drawn, and of one that goes on far beyond only what is in sight', () => {
    assert.equal(drawn(LOOK, { x: 0, y: -20 }, { x: 900, y: -20 }).calls.length, 0);
    const [{ args }] = drawn(LOOK, { x: -90_000, y: 20 }, { x: 90_000, y: 20 }).of('fillRect');
    assert.ok(args[2] < 1610, `${args[2]} px filled`);
  });
});

describe('a line aslant', () => {
  it('is stroked as far as it is in sight, its dashes going on as if all of it were', () => {
    const [a, b] = [{ x: -3000, y: -4000 }, { x: 3000, y: 4000 }];
    const canvas = drawn(LOOK, a, b, 100);
    const [{ set }] = canvas.of('stroke');
    const [from] = canvas.of('moveTo').map((c) => c.args);
    const [to] = canvas.of('lineTo').map((c) => c.args);
    assert.ok(Math.hypot(to[0] - from[0], to[1] - from[1]) < 1260, 'no more than the canvas and a little around it');
    assert.ok(from[0] <= 0 && from[1] <= 0 && to[1] >= PART.h, 'all that is in sight');
    assert.ok(Math.abs((set.get('lineDashOffset') as number) - 100 - Math.hypot(from[0] - a.x, from[1] - a.y)) < 1e-6);
    assert.deepEqual(set.get('setLineDash'), [2, 4]);
  });
});
