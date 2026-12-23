import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { axisStep } from '../src/webview/axis';
import { LaneRows, placesIn, putCalls, putSamples, rowsOf } from '../src/webview/lanerows';
import { firstFrom, NAME_W, placesOf, ROW, ROWS, TimeScale } from '../src/webview/lanes';
import { css, type Color } from '../src/webview/scene/color';

const BLUE: Color = [92, 225, 255, 1];
const WHITE: Color = [255, 255, 255, 1];

/** Numbers that look random and are the same every time. */
function dice(seed: number): () => number {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

/** Red, green, blue (0 to 255) and alpha of pixels, and what a canvas does to them. */
class Pixels {
  /** The colours with the alpha multiplied in. */
  private readonly ink: Float64Array;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.ink = new Float64Array(width * height * 4);
  }

  /** Puts `alpha` of a colour on what is there. */
  private on(x: number, y: number, color: ArrayLike<number>, alpha: number): void {
    const at = (y * this.width + x) * 4;
    for (let i = 0; i < 4; i++) this.ink[at + i] += alpha * ((i < 3 ? color[i] : 1) - this.ink[at + i]);
  }

  /** A rectangle: on a pixel that it covers in part, as much less of it. */
  rect(x0: number, y0: number, x1: number, y1: number, color: Color, alpha: number): void {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.height, y1); y++)
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.width, x1); x++) {
        const covered = (Math.min(x1, x + 1) - Math.max(x0, x)) * (Math.min(y1, y + 1) - Math.max(y0, y));
        this.on(x, y, color, alpha * covered);
      }
  }

  /** `w` pixels of one line of an image, from `sx`, over `h` lines. */
  copy(image: ImageData, sx: number, sy: number, w: number, x: number, y: number, h: number, alpha: number): void {
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const at = (sy * image.width + sx + i) * 4;
        if (y + j < this.height) this.on(x + i, y + j, image.data.subarray(at, at + 3), (alpha * image.data[at + 3]) / 255);
      }
  }

  /** How far each pixel of these lines (or of all) is from the one of the other picture, of 255. */
  from(other: Pixels, lines = Array.from({ length: this.height }, (_, y) => y)): number[] {
    return lines.flatMap((y) =>
      Array.from({ length: this.width }, (_, x) => {
        const at = (y * this.width + x) * 4;
        return Math.max(...[0, 1, 2, 3].map((i) => Math.abs(this.ink[at + i] - other.ink[at + i]) * (i === 3 ? 255 : 1)));
      }),
    );
  }
}

/** A canvas `width` × `height` px with `dpr` pixels a px, as far as the rows of lanes draw on one. */
function canvas(width: number, height: number, dpr: number): { pixels: Pixels; context: CanvasRenderingContext2D; draws: () => number } {
  const pixels = new Pixels(Math.round(width * dpr), Math.round(height * dpr));
  let draws = 0;
  let k = dpr;
  const context = {
    globalAlpha: 1,
    fillStyle: '',
    save: () => undefined,
    restore: () => (k = dpr),
    setTransform: (a: number) => (k = a),
    fillRect(x: number, y: number, w: number, h: number) {
      draws++;
      pixels.rect(x * k, y * k, (x + w) * k, (y + h) * k, this.fillStyle.match(/[\d.]+/g)!.map(Number) as unknown as Color, this.globalAlpha);
    },
    drawImage(sheet: { image: ImageData }, sx: number, sy: number, sw: number, _sh: number, x: number, y: number, _w: number, h: number) {
      draws++;
      pixels.copy(sheet.image, sx, sy, sw, x, y, h, this.globalAlpha);
    },
  };
  return { pixels, context: context as unknown as CanvasRenderingContext2D, draws: () => draws };
}

interface Spans {
  t: number[];
  end: number[];
  depth: number[];
}

/**
 * A thread's calls over `duration`: bursts of short ones, some long ones that others are called from, and loops that
 * call the same function again and again.
 */
function madeUpCalls(n: number, duration: number, seed: number): Spans {
  const roll = dice(seed);
  const s: Spans = { t: [], end: [], depth: [] };
  const call = (t0: number, t1: number, depth: number) => {
    if (s.t.length >= n || t1 <= t0) return;
    const i = s.t.push(t0) - 1;
    s.end.push(t1);
    s.depth.push(depth);
    const inside = depth > ROWS ? 0 : Math.floor(roll() * 4);
    let t = t0;
    for (let k = 0; k < inside; k++) {
      t += (t1 - t) * roll() * 0.4;
      const w = (t1 - t) * roll() ** 3;
      call(t, t + w, depth + 1);
      t += w;
    }
    assert.ok(s.end[i] >= t);
  };
  let t = 0;
  const step = (duration / n) * 8;
  while (s.t.length < n && t < duration) {
    const w = step * roll() ** 4 * 3;
    call(t, Math.min(duration, t + w), 0);
    t += w + step * roll() ** 6;
  }
  return s;
}

const allOf = (s: Spans) => s.t.map((_, i) => i);
const chosen = (call: number) => call % 37 === 0;
const alphaOf = (depth: number) => 0.9 - depth * 0.1;

/**
 * The rows with a rectangle for every call, each over those before it, the chosen ones in white. Of narrow ones that
 * begin in the same pixel with nothing else called in between (a loop) there is the first alone, and where more than
 * four are left the white ones come last.
 */
function everyCall(s: Spans, scale: TimeScale, dpr: number): Pixels {
  const { pixels, context: c } = canvas(scale.width, ROWS * ROW, dpr);
  const draw = (i: number, white: boolean) => {
    const x = Math.max(NAME_W, scale.x(s.t[i]));
    c.fillStyle = css(white ? WHITE : BLUE);
    c.globalAlpha = white ? 1 : alphaOf(s.depth[i]);
    c.fillRect(x, s.depth[i] * ROW, Math.max(1, Math.min(scale.width - 8, scale.x(s.end[i])) - x), ROW - 1);
  };
  /** The narrow calls of a row that begin in one pixel, by the loop they are in. */
  const shared = new Map<string, Map<number, number[]>>();
  const groups: (() => void)[] = [];
  let run = 0;
  let before = -1;
  for (const i of allOf(s)) {
    const depth = s.depth[i];
    if (depth >= ROWS) continue;
    if (depth !== before) run++;
    before = depth;
    if (s.end[i] < scale.t0 || s.t[i] > scale.t1) continue;
    if ((s.end[i] - s.t[i]) / scale.perPx >= 1.5) {
      groups.push(() => draw(i, chosen(i)));
      continue;
    }
    const place = `${depth} ${Math.floor(Math.max(NAME_W, scale.x(s.t[i])))}`;
    let loops = shared.get(place);
    if (!loops) {
      const all = (loops = new Map<number, number[]>());
      shared.set(place, all);
      groups.push(() => {
        const firsts = [...all.values()].map(([first]) => first);
        for (const k of firsts) draw(k, firsts.length <= 4 && chosen(k));
        if (firsts.length > 4) for (const k of [...all.values()].flat().filter(chosen)) draw(k, true);
      });
    }
    loops.set(run, [...(loops.get(run) ?? []), i]);
  }
  for (const group of groups) group();
  return pixels;
}

/** The same calls as the lanes draw them. */
function asRows(s: Spans, scale: TimeScale, dpr: number, rows = new LaneRows()): Pixels {
  const { pixels, context } = canvas(scale.width, ROWS * ROW, dpr);
  rows.clear(scale.width, dpr);
  rowsOf(allOf(s), s).forEach((row, d) => putCalls(rows, rows.add(d * ROW, BLUE, WHITE), row, scale, alphaOf(d), { places: placesIn(row, chosen), alpha: 1 }));
  rows.drawOn(context);
  return pixels;
}

describe('swimlanes', () => {
  const g = globalThis as Record<string, unknown>;
  const was = { ImageData: g.ImageData, OffscreenCanvas: g.OffscreenCanvas };
  before(() => {
    g.ImageData = class {
      readonly data: Uint8ClampedArray;
      constructor(
        readonly width: number,
        readonly height: number,
      ) {
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    };
    g.OffscreenCanvas = class {
      image?: ImageData;
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return { putImageData: (image: ImageData) => (this.image = image) };
      }
    };
  });
  after(() => Object.assign(g, was));

  it('look as if every call were a rectangle of its own, at any zoom and on any screen', () => {
    const duration = 1e9;
    const rows = new LaneRows();
    // with 60,000 calls dozens begin in a pixel, and a few stand for them: where they end on a part of one, more of what
    // was there before is left
    for (const [n, seed, most, few] of [
      [40, 3, 0.5, 200],
      [3000, 5, 0.5, 200],
      [60_000, 7, 2, 30],
    ]) {
      const s = madeUpCalls(n, duration, seed);
      for (const dpr of [1, 1.25, 1.5, 2])
        for (const [from, to] of [
          [0, 1],
          [0.31, 0.42],
          [0.5, 0.5005],
        ]) {
          const scale = new TimeScale(duration * from, duration * to, 700);
          const middle = Array.from({ length: ROWS }, (_, d) => Math.floor((d * ROW + (ROW - 1) / 2) * dpr));
          const apart = asRows(s, scale, dpr, rows).from(everyCall(s, scale, dpr), middle);
          const what = `${n} calls, ${from} to ${to} of the run, ${dpr} pixels a px`;
          assert.ok(apart.reduce((sum, v) => sum + v) / apart.length < most, `${what}: ${apart.reduce((sum, v) => sum + v) / apart.length} of 255 apart`);
          assert.ok(apart.filter((v) => v > 25).length < apart.length / few, `${what}: ${apart.filter((v) => v > 25).length} of ${apart.length} pixels a tenth apart`);
        }
    }
  });

  it('have edges as sharp as a rectangle’s where a row ends between two pixels', () => {
    const s: Spans = { t: [100, 500], end: [102, 900], depth: [0, 1] };
    const scale = new TimeScale(0, 1000, 700);
    for (const dpr of [1, 1.1, 1.25, 1.5, 1.75, 2]) assert.ok(Math.max(...asRows(s, scale, dpr).from(everyCall(s, scale, dpr))) < 1, `${dpr} pixels a px`);
  });

  it('have a short call of the selected block under the call after it, however wide that is', () => {
    // call 37 is one of the chosen; it begins with a pixel, and the next one a tenth of a pixel later
    const scale = new TimeScale(0, 588, 700);
    for (const wide of [2, 5, 100]) {
      const s: Spans = { t: [...Array.from({ length: 37 }, (_, i) => i), 100, 100.1], end: [...Array.from({ length: 37 }, (_, i) => i + 0.5), 100.1, 100.1 + wide], depth: new Array<number>(39).fill(1) };
      const drawn = asRows(s, scale, 1);
      assert.ok(Math.max(...drawn.from(everyCall(s, scale, 1))) < 1, `${wide} px`);
    }
  });

  it('cost no more with a million calls than there are pixels for', () => {
    const scale = new TimeScale(0, 1e9, 1600);
    const s = madeUpCalls(1_000_000, 1e9, 11);
    let puts = 0;
    const counted = {
      put() {
        puts++;
      },
    };
    for (const row of rowsOf(allOf(s), s)) putCalls(counted, 0, row, scale, 1, { places: placesIn(row, chosen), alpha: 1 });
    // of those that begin in a pixel four, and one that goes on past it
    assert.ok(puts > 1600 && puts <= ROWS * 1600 * 5, `${puts} calls drawn`);
  });

  it('show nothing outside the stretch in view, and a call that goes on through it', () => {
    const s: Spans = { t: [0, 100, 300, 420, 800], end: [90, 280, 410, 700, 900], depth: [0, 0, 0, 0, 0] };
    const got: [number, number][] = [];
    const scale = new TimeScale(200, 600, NAME_W + 400 + 8);
    putCalls({ put: (_row, x0, x1) => void got.push([x0 - NAME_W, x1 - NAME_W]) }, 0, rowsOf(allOf(s), s)[0], scale, 1);
    assert.deepEqual(got, [[0, 80], [100, 210], [220, 400]]);
  });

  it('draw a live run’s samples until the next one, each depth in its row', () => {
    const got: string[] = [];
    const depths = [1, 0, 2];
    putSamples({ put: (row, x0, x1, alpha) => void got.push(`${row}: ${x0 - NAME_W} to ${x1 - NAME_W}, ${alpha}`) }, 6, { times: [0, 100, 200], depth: (k) => depths[k], last: 50 }, new TimeScale(0, 400, NAME_W + 400 + 8), [0.9, 0.8]);
    assert.deepEqual(got, ['6: 0 to 99.5, 0.9', '6: 200 to 249.5, 0.9', '7: 200 to 249.5, 0.8']);
  });

  it('draw what happened many times within a pixel once, in the lanes in view alone', () => {
    const moments = Array.from({ length: 10_000 }, (_, i) => ({ t: i / 10, th: i % 3 }));
    const places = [...placesOf(moments, new TimeScale(0, 1000, NAME_W + 100 + 8), new Map([[0, 14], [2, 46]]))];
    assert.deepEqual([...new Set(places.map(([, top]) => top))], [14, 46]);
    for (const top of [14, 46]) {
      const at = places.filter((p) => p[1] === top).map(([x]) => Math.floor(x));
      assert.equal(new Set(at).size, at.length, 'one for each pixel');
      assert.ok(at.length >= 100, 'and one for every pixel');
    }
  });

  it('find a time among those that go up, from anywhere before it', () => {
    const times = Array.from({ length: 1000 }, (_, i) => Math.floor(i / 3) * 2);
    for (const t of [-1, 0, 1, 2, 333, 334, 665, 666, 667, 9999]) {
      const first = times.findIndex((x) => x >= t);
      const want = first < 0 ? times.length : first;
      for (const from of [0, 1, want >> 1, want]) assert.equal(firstFrom(times, t, from), Math.max(from, want), `${t} from ${from}`);
    }
    assert.equal(firstFrom([], 5), 0);
  });

  it('leave the labels of the time axis room at any zoom', () => {
    for (const span of [2000, 10_000, 30_000, 120_000, 600_000, 1_200_000])
      for (const width of [400, 900, 1500, 2600]) {
        const step = axisStep(span / width);
        assert.ok((step / span) * width >= 72, `${span / 1000} s over ${width} px: a label every ${step / 1000} s`);
      }
  });
});
