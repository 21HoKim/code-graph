/** What the picture is drawn on: a 2D canvas, on the page or in a worker, and where it shows the world. */

export type Surface = OffscreenCanvas | HTMLCanvasElement;
export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** A canvas in memory, of the kind there is where this runs. */
export function newSurface(w: number, h: number): Surface {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function contextOf(s: Surface): Ctx {
  const ctx = s.getContext('2d') as Ctx;
  // letters as they are drawn, not fitted to whole pixels: a name keeps its width at every scale
  ctx.textRendering = 'geometricPrecision';
  return ctx;
}

/** A rectangle: of the world, or of a canvas in its own pixels. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a canvas shows the world: `px = world * k + (x, y)`, in the canvas's own pixels. */
export interface View {
  k: number;
  x: number;
  y: number;
}

/** The world as `v` shows it: drawing goes on in world units. */
export function place(ctx: Ctx, v: View): void {
  ctx.setTransform(v.k, 0, 0, v.k, v.x, v.y);
}

/** Drawing goes on in the canvas's own pixels. */
export function unplace(ctx: Ctx): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/** Box `i` of a list of x y w h meets `r`, `pad` around it counted in. */
export function meets(b: Float32Array, i: number, r: Rect, pad: number): boolean {
  const at = i * 4;
  return b[at] < r.x + r.w + pad && b[at] + b[at + 2] > r.x - pad && b[at + 1] < r.y + r.h + pad && b[at + 1] + b[at + 3] > r.y - pad;
}

/** Text lower than this many pixels is drawn as the bar it looks like. */
const TEXT_MIN_PX = 1.6;

/** Whether text of this size (world units) is too small to be told from a bar at scale `k`. */
export function tooSmall(size: number, k: number): boolean {
  return size * k < TEXT_MIN_PX;
}

/** Draws text in the font set, or (`bar`) the bar it looks like where no letter can be told. */
export function write(ctx: Ctx, s: string, x: number, y: number, size: number, bar: boolean): void {
  if (!bar) {
    ctx.fillText(s, x, y);
    return;
  }
  const w = s.length * size * 0.56;
  const left = ctx.textAlign === 'center' ? x - w / 2 : ctx.textAlign === 'right' ? x - w : x;
  const was = ctx.globalAlpha;
  ctx.globalAlpha = was * 0.36;
  ctx.fillRect(left, y - size * 0.68, w, size * 0.72);
  ctx.globalAlpha = was;
}

/** A dash and the gap after it shorter than this many pixels are drawn as a paler line: they cannot be told apart. */
const DASH_MIN_PX = 2;
const SOLID: number[] = [];

/** Whether each dash can be seen at scale `k`. */
export function dashesShow(dash: readonly number[], k: number): boolean {
  return dash.length > 0 && (dash[0] + dash[1]) * k >= DASH_MIN_PX;
}

/**
 * Strokes with dashes; those too fine to be seen apart at this scale as a line that much paler. `round`: how much a
 * dash's round ends add to it.
 */
export function dashed(ctx: Ctx, dash: readonly number[], k: number, stroke: () => void, round = 0): void {
  if (!dash.length) {
    stroke();
    return;
  }
  if (dashesShow(dash, k)) {
    ctx.setLineDash(dash as number[]);
    stroke();
    ctx.setLineDash(SOLID);
    return;
  }
  const was = ctx.globalAlpha;
  ctx.globalAlpha = was * Math.min(1, (dash[0] + round) / (dash[0] + dash[1]));
  stroke();
  ctx.globalAlpha = was;
}

const TAU = Math.PI * 2;

/** Adds a dot to the path. */
export function dot(ctx: Ctx, x: number, y: number, r: number): void {
  ctx.moveTo(x + r, y);
  ctx.arc(x, y, r, 0, TAU);
}

/** The path is a box with round corners. */
export function rounded(ctx: Ctx, x: number, y: number, w: number, h: number, r: number | number[]): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** How many steps of `step` pixels, `least` to `most` of them, come out closest to whole pixels: a tile that repeats is made of so many. */
export function wholeSteps(step: number, least: number, most: number): number {
  let n = least;
  let off = Infinity;
  for (let i = least; i <= most; i++) {
    const miss = Math.abs(i * step - Math.round(i * step)) / i;
    if (miss < off) [n, off] = [i, miss];
  }
  return n;
}
