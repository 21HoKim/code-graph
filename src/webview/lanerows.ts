/**
 * The rows of the swimlanes (lanes.ts), one for each depth of the call stack. They look as if each call were a
 * rectangle of its own on the canvas. Those with some room are; the narrow ones, of which there can be a million, are
 * added up pixel by pixel here and reach the canvas as one picture. So a row costs the pixels it is wide, and next to
 * nothing for a call more.
 */
import { END_W, firstFrom, NAME_W, ROW, ROWS, type TimeScale } from './lanes';
import { css, type Color } from './scene/color';

/** A call narrower than this, px, shares its pixel with others. */
const THIN = 1.5;
/** Narrow calls put on one pixel of a row, at most: where there are more, each stands for its share of them. */
const PER_PIXEL = 4;
/** What is at least this wide, px, is a rectangle: a row has no room for many. */
const WIDE = 8;
/** Between two samples, px. */
const GAP = 0.5;
/** How high a row is drawn, px. */
const HIGH = ROW - 1;

interface Line {
  /** The row's top on the canvas, px. */
  y: number;
  color: Color;
  /** Its wide calls, px. */
  wide: { x: number; w: number; alpha: number }[];
  /**
   * Its narrow calls, a line of pixels: where that begins among those of all rows, and which of its own something is
   * on: the first, and the one after the last.
   */
  start: number;
  from: number;
  to: number;
}

export class LaneRows {
  /** How much of each pixel is covered (0 to 1), the lines one after the other. */
  private cover = new Float32Array(0);
  private readonly lines: Line[] = [];
  private across = 0;
  private dpr = 1;
  private sheet?: OffscreenCanvas;

  /** Empties them, for a canvas `width` px wide with `dpr` pixels a px. */
  clear(width: number, dpr: number): void {
    this.across = Math.max(1, Math.round(width * dpr));
    this.dpr = dpr;
    this.lines.length = 0;
  }

  /** One more row, `y` px from the top of the canvas, over those there are: its number. */
  add(y: number, color: Color): number {
    return this.lines.push({ y, color, wide: [], start: this.lines.length * this.across, from: this.across, to: 0 }) - 1;
  }

  /** Puts a call on a row from `x0` to `x1`, px, over what is on it: `alpha` of the row's colour. */
  put(row: number, x0: number, x1: number, alpha: number): void {
    const line = this.lines[row];
    if (x1 - x0 >= WIDE) line.wide.push({ x: x0, w: x1 - x0, alpha });
    else this.addUp(line, x0 * this.dpr, Math.min(this.across, x1 * this.dpr), alpha);
  }

  /** Covers a line's pixels from `from` to `to`; one that is covered in part shows what was there in the rest. */
  private addUp(line: Line, from: number, to: number, alpha: number): void {
    if (line.to === 0) this.wipe(line.start);
    const { cover } = this;
    const first = Math.floor(from);
    for (let p = first; p < to; p++) {
      const share = p >= from && p + 1 <= to ? alpha : alpha * (Math.min(to, p + 1) - Math.max(from, p));
      cover[line.start + p] += share * (1 - cover[line.start + p]);
    }
    line.from = Math.min(line.from, first);
    line.to = Math.max(line.to, Math.ceil(to));
  }

  /** Makes the line of pixels that begins at `start` an empty one. */
  private wipe(start: number): void {
    const end = start + this.across;
    if (this.cover.length < end) {
      const larger = new Float32Array(end * 2);
      larger.set(this.cover);
      this.cover = larger;
    }
    this.cover.fill(0, start, end);
  }

  /** Draws the rows on the canvas, in its own pixels. */
  drawOn(c: CanvasRenderingContext2D): void {
    const { dpr } = this;
    const lines = this.lines.filter((line) => line.to > 0);
    const sheet = lines.length ? this.sheetOf(lines) : undefined;
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    // the lines of the sheet as they are, not mixed with those above and below
    c.imageSmoothingEnabled = false;
    for (const line of this.lines) {
      const [top, bottom] = [line.y * dpr, (line.y + HIGH) * dpr];
      c.fillStyle = css(line.color);
      for (const { x, w, alpha } of line.wide) {
        c.globalAlpha = alpha;
        c.fillRect(x * dpr, top, w * dpr, bottom - top);
      }
      if (!sheet || line.to === 0) continue;
      const { from, to } = line;
      for (const { y, h, share } of pixelsHigh(top, bottom)) {
        c.globalAlpha = share;
        c.drawImage(sheet, from, lines.indexOf(line), to - from, 1, from, y, to - from, h);
      }
    }
    c.restore();
  }

  /** The lines of pixels as a picture, one under the other. */
  private sheetOf(lines: readonly Line[]): OffscreenCanvas {
    const { across, cover } = this;
    const image = new ImageData(across, lines.length);
    lines.forEach(({ color: [r, g, b], start, from, to }, i) => {
      const line = image.data.subarray(i * across * 4);
      for (let p = from; p < to; p++) {
        line[p * 4] = r;
        line[p * 4 + 1] = g;
        line[p * 4 + 2] = b;
        line[p * 4 + 3] = cover[start + p] * 255;
      }
    });
    const sheet = (this.sheet ??= new OffscreenCanvas(1, 1));
    if (sheet.width !== across || sheet.height < lines.length) {
      sheet.width = across;
      sheet.height = lines.length;
    }
    sheet.getContext('2d')!.putImageData(image, 0, 0);
    return sheet;
  }
}

/** What is covered from `top` to `bottom`, in pixels: the whole ones together, and one in part above and below them. */
function pixelsHigh(top: number, bottom: number): { y: number; h: number; share: number }[] {
  const [first, last] = [Math.ceil(top), Math.floor(bottom)];
  return [
    { y: first - 1, h: 1, share: first - top },
    { y: first, h: last - first, share: 1 },
    { y: last, h: 1, share: bottom - last },
  ].filter(({ h, share }) => h > 0 && share > 0.001);
}

/** The calls at one depth of a thread's stack, in the order they began: each has ended before the next begins. */
export interface Row {
  /** Which they are, and when each began and ended. */
  calls: Int32Array;
  begins: Float64Array;
  ends: Float64Array;
  /** Which run of calls each is in, counted from 0: nothing else that is shown was called between those of one (a loop). */
  runs: Uint32Array;
}

function emptyRow(n: number): Row {
  return { calls: new Int32Array(n), begins: new Float64Array(n), ends: new Float64Array(n), runs: new Uint32Array(n) };
}

/** A thread's `calls` by depth, as many as are shown. */
export function rowsOf(calls: readonly number[], spans: { t: ArrayLike<number>; end: ArrayLike<number>; depth: ArrayLike<number> }): readonly Row[] {
  const sizes = new Uint32Array(ROWS);
  for (const i of calls) if (spans.depth[i] < ROWS) sizes[spans.depth[i]]++;
  const rows = Array.from(sizes, emptyRow);
  const filled = new Uint32Array(ROWS);
  let before = -1;
  for (const i of calls) {
    const d = spans.depth[i];
    if (d >= ROWS) continue;
    const row = rows[d];
    const k = filled[d]++;
    row.calls[k] = i;
    row.begins[k] = spans.t[i];
    row.ends[k] = spans.end[i];
    row.runs[k] = k === 0 ? 0 : row.runs[k - 1] + (d === before ? 0 : 1);
    before = d;
  }
  return rows;
}

/** The calls of a row that are `wanted`. */
export function some(row: Row, wanted: (call: number) => boolean): Row {
  const kept = Array.from(row.calls.keys()).filter((k) => wanted(row.calls[k]));
  const part = emptyRow(kept.length);
  kept.forEach((k, i) => {
    part.calls[i] = row.calls[k];
    part.begins[i] = row.begins[k];
    part.ends[i] = row.ends[k];
    part.runs[i] = i === 0 ? 0 : part.runs[i - 1] + (row.runs[k] === row.runs[kept[i - 1]] ? 0 : 1);
  });
  return part;
}

/** Puts the calls of a `row` on row `at`, `alpha` of its colour: of a run of narrow ones within a pixel, the first. */
export function putCalls(rows: Pick<LaneRows, 'put'>, at: number, { begins, ends, runs }: Row, s: TimeScale, alpha: number): void {
  const n = begins.length;
  const right = s.width - END_W;
  const put = (k: number, share: number) => {
    const x = Math.max(NAME_W, s.x(begins[k]));
    rows.put(at, x, Math.max(x + 1, Math.min(right, s.x(ends[k]))), share);
  };
  const narrow = (k: number) => (ends[k] - begins[k]) / s.perPx < THIN;
  // the one before the first that begins in view may still run in it
  let k = Math.max(0, firstFrom(begins, s.t0) - 1);
  if (k < n && ends[k] < s.t0) k++;
  while (k < n && begins[k] <= s.t1) {
    if (!narrow(k)) {
      put(k++, alpha);
      continue;
    }
    // the narrow ones that begin in this pixel: of all that do, only the last can be a wide one
    const pixel = Math.floor(Math.max(NAME_W, s.x(begins[k])));
    let next = firstFrom(begins, s.tAt(pixel + 1), k + 1);
    if (next > k + 1 && !narrow(next - 1)) next--;
    const seen = runs[next - 1] - runs[k] + 1;
    const few = Math.min(seen, PER_PIXEL);
    const share = few < seen ? 1 - (1 - alpha) ** (seen / few) : alpha;
    for (let i = 0; i < few; i++) {
      const run = Math.round((i * (seen - 1)) / Math.max(1, few - 1));
      put(seen === next - k ? k + run : firstFrom(runs, runs[k] + run, k), share);
    }
    k = next;
  }
}

/** A thread sampled over time: when, and how deep its stack was. A sample holds until the next, the last one for `last`. */
export interface Samples {
  times: ArrayLike<number>;
  depth: (k: number) => number;
  last: number;
}

/** Puts a sampled thread on the rows from `first` on, one for each depth, each with its own alpha. */
export function putSamples(rows: Pick<LaneRows, 'put'>, first: number, { times, depth, last }: Samples, s: TimeScale, alphas: readonly number[]): void {
  const n = times.length;
  const right = s.width - END_W;
  for (let k = Math.max(0, firstFrom(times, s.t0) - 1); k < n && times[k] <= s.t1; k++) {
    const x0 = Math.max(NAME_W, s.x(times[k]));
    const x1 = Math.min(right, s.x(k + 1 < n ? times[k + 1] : times[k] + last));
    if (x1 <= x0) continue;
    const deep = Math.min(alphas.length, depth(k));
    for (let d = 0; d < deep; d++) rows.put(first + d, x0, x0 + Math.max(1, x1 - x0 - GAP), alphas[d]);
  }
}
