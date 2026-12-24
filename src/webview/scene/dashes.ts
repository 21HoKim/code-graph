/**
 * Dashed lines. A browser strokes one dash by dash, the outline of each worked out by itself, those no one sees counted
 * in: the files of a large program, with all their dashed includes, took five times as long to draw as its functions.
 * Here a line across or down, as nearly all are, is filled with a tile that has the dashes on it, which takes no longer
 * than a line without any. Only bends and lines aslant are stroked, and of these the part in sight.
 *
 * Every place and length is in pixels of the canvas.
 */
import type { Pt } from '../layout/model';
import { contextOf, newSurface, wholeSteps, type Ctx, type Rect } from './surface';

/** How a dashed line looks. */
export interface DashLook {
  /** how long a dash is, its round ends not counted, and how far it is from there to the next */
  dash: number;
  gap: number;
  width: number;
  color: string;
  opacity: number;
}

/** Where a line lies between two pixels is told in this many steps, each with a tile of its own. */
const PARTS = 4;
/** And where along it a dash starts. */
const STARTS = 8;
/** The dashes of a tile, a little longer or shorter than they should be, may get this far ahead or behind (px). */
const DRIFT = 0.25;

/** Draws the dashed lines of one look, on a canvas whose units are its pixels. Leaves the settings of the canvas changed. */
export class Dashes {
  /** From dash to dash, and the same on the tiles, which are a whole number of pixels long. */
  private readonly period: number;
  private readonly step: number;
  private readonly long: number;
  /** How much of a line may be filled in one go. */
  private readonly reach: number;
  /** For each part of a pixel, where on the tiles a dash starts as far from a whole one, or as near to that as any. */
  private readonly starts: number[];
  /** Made when first needed, by the part of a pixel a line's edge lies at: those for lines across, then those down. */
  private readonly tiles: (CanvasPattern | undefined)[] = [];

  constructor(private readonly look: DashLook) {
    this.period = look.dash + look.gap;
    const n = wholeSteps(this.period, Math.ceil(48 / this.period), Math.min(64, 1024 / this.period));
    this.long = Math.round(n * this.period);
    this.step = this.long / n;
    this.reach = Math.max(this.period, DRIFT / Math.abs(this.step / this.period - 1));
    this.starts = Array.from({ length: STARTS }, (_, q) => {
      let best = 0;
      const off = (at: number) => Math.abs(at - q / STARTS - Math.round(at - q / STARTS));
      for (let i = 1; i < n; i++) if (off(i * this.step) < off(best)) best = i * this.step;
      return best;
    });
  }

  /** Draws the straight line from `a` to `b` as far as `part` shows it; `done`: how far along its wire `a` is. */
  line(g: Ctx, a: Pt, b: Pt, done: number, part: Rect): void {
    const seen = within(a, b, part, this.look.width);
    if (!seen) return;
    const down = a.x === b.x;
    if (!down && a.y !== b.y) {
      this.stroke(g, done + Math.hypot(seen.a.x - a.x, seen.a.y - a.y), () => (g.moveTo(seen.a.x, seen.a.y), g.lineTo(seen.b.x, seen.b.y)));
      return;
    }
    const [from, to] = down ? [a.y, b.y] : [a.x, b.x];
    const [near, far] = down ? [seen.a.y, seen.b.y] : [seen.a.x, seen.b.x];
    // the round ends of the line's own first and last dash
    const round = this.look.width / 2;
    // (a dash looks the same from both its ends: on the way back it starts where it ends)
    this.fill(g, down, down ? a.x : a.y, Math.min(near, far) - round, Math.max(near, far) + round, to > from ? from - done : from + done - this.look.dash);
  }

  /** Draws the bend from `a` to `b` around a corner, if `part` shows any of it; `done`: how far along its wire `a` is. */
  bend(g: Ctx, a: Pt, corner: Pt, b: Pt, done: number, part: Rect): void {
    const pad = this.look.width;
    if (Math.min(a.x, corner.x, b.x) - pad > part.x + part.w || Math.max(a.x, corner.x, b.x) + pad < part.x) return;
    if (Math.min(a.y, corner.y, b.y) - pad > part.y + part.h || Math.max(a.y, corner.y, b.y) + pad < part.y) return;
    this.stroke(g, done, () => (g.moveTo(a.x, a.y), g.quadraticCurveTo(corner.x, corner.y, b.x, b.y)));
  }

  private stroke(g: Ctx, done: number, path: () => void): void {
    const { dash, gap, width, color, opacity } = this.look;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = opacity;
    g.strokeStyle = color;
    g.lineWidth = width;
    g.setLineDash([dash, gap]);
    g.lineDashOffset = done;
    g.beginPath();
    path();
    g.stroke();
  }

  /** Fills from `from` to `to`, across or `down`, a line that lies at `at`; `dash`: where along it any dash starts. */
  private fill(g: Ctx, down: boolean, at: number, from: number, to: number, dash: number): void {
    const { width } = this.look;
    const edge = Math.round((at - width / 2) * PARTS);
    const side = Math.floor(edge / PARTS);
    const part = edge - side * PARTS;
    const wide = Math.ceil(part / PARTS + width);
    g.globalAlpha = 1;
    g.fillStyle = this.tiles[down ? PARTS + part : part] ??= this.tile(g, down, part / PARTS, wide);
    for (let x = from; x < to; x += this.reach) {
      // the last dash that starts before here, and the one on the tile that lies as it does between two pixels
      const start = dash + Math.floor((x - dash) / this.period) * this.period;
      const origin = Math.round(start - this.starts[Math.round((start - Math.floor(start)) * STARTS) % STARTS]);
      const a = Math.round(x) - origin;
      const long = Math.round(Math.min(to, x + this.reach)) - Math.round(x);
      if (down) {
        g.setTransform(1, 0, 0, 1, side, origin);
        g.fillRect(0, a, wide, long);
      } else {
        g.setTransform(1, 0, 0, 1, origin, side);
        g.fillRect(a, 0, long, wide);
      }
    }
  }

  /** The tile for a line across or `down` whose edge lies `edge` of a pixel from that of the tile. */
  private tile(g: Ctx, down: boolean, edge: number, wide: number): CanvasPattern {
    const { dash, width, color, opacity } = this.look;
    const canvas = down ? newSurface(wide, this.long) : newSurface(this.long, wide);
    const t = contextOf(canvas);
    const at = edge + width / 2;
    t.lineCap = 'round';
    t.lineWidth = width;
    t.strokeStyle = color;
    t.globalAlpha = opacity;
    t.beginPath();
    for (let x = -this.step; x < this.long + this.step; x += this.step) {
      t.moveTo(down ? at : x, down ? x : at);
      t.lineTo(down ? at : x + dash, down ? x + dash : at);
    }
    t.stroke();
    return g.createPattern(canvas, 'repeat')!;
  }
}

/** What of the line from `a` to `b` lies in `r`, `pad` around it counted in. */
function within(a: Pt, b: Pt, r: Rect, pad: number): { a: Pt; b: Pt } | undefined {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let from = 0;
  let to = 1;
  for (const [at, d, lo, hi] of [
    [a.x, dx, r.x - pad, r.x + r.w + pad],
    [a.y, dy, r.y - pad, r.y + r.h + pad],
  ]) {
    if (d) {
      from = Math.max(from, Math.min((lo - at) / d, (hi - at) / d));
      to = Math.min(to, Math.max((lo - at) / d, (hi - at) / d));
    } else if (at < lo || at > hi) return undefined;
  }
  if (from >= to || (!dx && !dy)) return undefined;
  return { a: { x: a.x + dx * from, y: a.y + dy * from }, b: { x: a.x + dx * to, y: a.y + dy * to } };
}
