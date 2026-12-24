/** Values passed during a run (an argument in, a return value out): each shown by its block for a moment. */
import { clipLabel, type Measure } from '../layout/labels';
import { css, fade } from './color';
import type { Prepared } from './prepared';
import { rounded, tooSmall, write, type Ctx, type Rect, type View } from './surface';

export interface Value {
  /** the block it goes into or comes out of */
  i: number;
  text: string;
  color: string;
  /** a value coming back: rises as it fades */
  up: boolean;
  w: number;
}

/** How long one is shown (ms), how high it is, and how far one that rises goes (px of the world). */
const SHOWN_MS = 1500;
const HEIGHT = 15;
const RISE = 8;
/** Shown at once, and by one block: they are read, not counted. */
const MOST = 10;
const EACH = 2;

/** The value as it is drawn by block `i`: its text cut to fit, and how wide that is. */
export function valueOf(i: number, v: { text: string; color: string; up?: boolean }, measure: Measure): Value {
  const text = clipLabel(v.text);
  return { i, text, color: v.color, up: !!v.up, w: Math.ceil(measure(text, '10px var(--cc-mono)')) + 12 };
}

/** A value on the screen; `t0`: when it was passed — none while it stays (a replay paused at this moment). */
interface Seen extends Value {
  x: number;
  y: number;
  t0?: number;
}

export class Values {
  private list: Seen[] = [];

  get size(): number {
    return this.list.length;
  }

  clear(): void {
    this.list = [];
  }

  /** Whether one of them fades or rises. */
  get moving(): boolean {
    return this.list.some((v) => v.t0 !== undefined);
  }

  /** Shows new values; the oldest go when there are too many. `t0`: now, or none for values that stay until cleared. */
  add(c: Prepared, values: readonly Value[], t0: number | undefined): void {
    for (const v of values) {
      const mine = this.list.filter((o) => o.i === v.i);
      if (mine.length >= EACH) this.list.splice(this.list.indexOf(mine[0]), 1);
      const spot = this.spotFor(c, v);
      if (spot) this.list.push({ ...v, ...spot, t0 });
    }
    if (this.list.length > MOST) this.list.splice(0, this.list.length - MOST);
  }

  /** Those shown long enough go. */
  age(now: number): void {
    this.list = this.list.filter((v) => v.t0 === undefined || now - v.t0 < SHOWN_MS);
  }

  /** Where they are on the screen, with the room they rise into. */
  places({ k, x, y }: View): Rect[] {
    return this.list.map((v) => ({ x: (v.x - 1) * k + x - 1, y: (v.y - RISE - 1) * k + y - 1, w: (v.w + 2) * k + 2, h: (HEIGHT + RISE + 2) * k + 2 }));
  }

  draw(ctx: Ctx, c: Prepared, k: number, now: number): void {
    if (!this.list.length) return;
    const { panel, fg } = c.theme.colors;
    ctx.font = c.fonts.small;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center';
    ctx.lineWidth = 1.2;
    for (const v of this.list) {
      const age = v.t0 === undefined ? 0 : Math.min(1, (now - v.t0) / SHOWN_MS);
      const y = v.y - (v.up ? age * RISE : 0);
      ctx.globalAlpha = 1 - age;
      rounded(ctx, v.x, y, v.w, HEIGHT, HEIGHT / 2);
      ctx.fillStyle = css(fade(panel, 0.94));
      ctx.fill();
      ctx.strokeStyle = v.color;
      ctx.stroke();
      ctx.fillStyle = css(fg);
      write(ctx, v.text, v.x + v.w / 2, y + 10.8, 10, tooSmall(10, k));
    }
    ctx.globalAlpha = 1;
  }

  /**
   * Where the value of a block goes: above it, else below it, else beside it, a row further out each round — the first
   * place covering no block, no title bar and no value shown already, with room to rise. None near the block: it is
   * not shown rather than drawn over the circuit (the details panel and the pins keep it).
   */
  private spotFor(c: Prepared, v: Value): { x: number; y: number } | undefined {
    const [bx, by, bw, bh] = c.pic.blockBoxes.subarray(v.i * 4, v.i * 4 + 4);
    const step = HEIGHT + 2;
    for (let row = 0; row < 4; row++) {
      const spots = [
        { x: bx + bw / 2 - v.w / 2, y: by - 20 - row * step },
        { x: bx + bw / 2 - v.w / 2, y: by + bh + 5 + RISE + row * step },
        { x: bx + bw + 6, y: by + (bh - HEIGHT) / 2 + row * step },
        { x: bx - v.w - 6, y: by + (bh - HEIGHT) / 2 + row * step },
      ];
      const spot = spots.find((p) => this.free(c, p.x, p.y - RISE, v.w, HEIGHT + RISE, v.i));
      if (spot) return spot;
    }
    return undefined;
  }

  private free(c: Prepared, x: number, y: number, w: number, h: number, own: number): boolean {
    if (this.list.some((o) => x < o.x + o.w && o.x < x + w && y < o.y + HEIGHT && o.y - RISE < y + h)) return false;
    const b = c.covers;
    for (let i = 0; i < b.length; i += 4) if (i !== own * 4 && b[i] < x + w && b[i] + b[i + 2] > x && b[i + 1] < y + h && b[i + 1] + b[i + 3] > y) return false;
    return true;
  }
}
