/**
 * Draws the wires, their arrowheads and the breaks of the cut ones. They go to a canvas of their own first: what
 * passes under a block or a title bar is cut out of it, and the rest is laid on the picture.
 */
import { css, fade, type Color } from './color';
import type { Prepared } from './prepared';
import { dashed, dashesShow, dot, meets, place, unplace, type Ctx, type Rect, type View } from './surface';
import { bendAt, BREAK_AT, pointOn } from './wire';

export interface WireState {
  /** the wires that are part of what is selected; null: nothing is selected */
  lit: ReadonlySet<string> | null;
  /** a chosen thread's colour, for the lit ones */
  solo?: Color;
  /** in the colours of the heat view */
  heat: boolean;
}

/** Wires drawn between two chances to give way (paint.ts). */
const STEP = 24;

export function* drawWires(ctx: Ctx, c: Prepared, v: View, part: Rect, world: Rect, s: WireState): Generator<void> {
  const { wires } = c.pic;
  const seen = wiresIn(c, world);
  if (!seen.length) return;
  const w = Math.ceil(part.w);
  const h = Math.ceil(part.h);
  const layer = c.borrow(w, h);
  const g = layer.ctx;
  const at: View = { k: v.k, x: v.x - part.x, y: v.y - part.y };
  place(g, at);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  let n = 0;
  for (const i of seen) {
    const lit = !!s.lit?.has(wires.ids[i]);
    const p = c.wire(i, !s.lit ? '' : lit ? `l${s.solo ? css(s.solo) : ''}` : 'r', { lit, rest: !!s.lit && !lit, solo: s.solo }, s.heat);
    const width = wires.width[i];
    g.globalAlpha = p.opacity;
    g.strokeStyle = p.stroke;
    g.lineWidth = width;
    // the round ends of a dash that cannot be seen make its line darker by this much
    if (dashesShow(p.dash, v.k)) dashedLine(g, c, i, p.dash, world);
    else dashed(g, p.dash, v.k, () => g.stroke(c.line(i)), width * 0.785);
    const head = c.head(i, p.wide);
    g.fillStyle = p.head;
    g.fill(head);
    if (p.headLine) {
      g.strokeStyle = p.headLine;
      g.lineWidth = 1.4;
      g.stroke(head);
    }
    if (++n % STEP === 0) yield;
  }
  breaks(g, c, seen, s);
  cutCovers(g, c, world);
  yield;
  unplace(ctx);
  ctx.drawImage(layer.canvas, 0, 0, w, h, part.x, part.y, w, h);
  c.giveBack(layer);
}

/** The wires that reach into a part of the world. */
function wiresIn(c: Prepared, world: Rect): number[] {
  const b = c.wireBounds;
  const out: number[] = [];
  const x1 = world.x + world.w + 6;
  const y1 = world.y + world.h + 6;
  for (let i = 0, p = 0; p < b.length; i++, p += 4) if (b[p] < x1 && b[p + 2] > world.x - 6 && b[p + 1] < y1 && b[p + 3] > world.y - 6) out.push(i);
  return out;
}

/** Clears the blocks and title bars out of the wires' canvas. */
function cutCovers(g: Ctx, c: Prepared, world: Rect): void {
  const box = c.covers;
  g.globalAlpha = 1;
  g.fillStyle = '#000';
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i * 4 < box.length; i++) if (meets(box, i, world, 0)) g.fillRect(box[i * 4], box[i * 4 + 1], box[i * 4 + 2], box[i * 4 + 3]);
  g.globalCompositeOperation = 'source-over';
}

/**
 * A dashed wire stretch by stretch, only those in view: a browser works out every dash of a line, also of the parts
 * no one sees. The dashes of each stretch go on where the one before left off.
 */
function dashedLine(g: Ctx, c: Prepared, i: number, dash: readonly number[], world: Rect): void {
  const { start, points } = c.pic.wires;
  const x1 = world.x + world.w + 3;
  const y1 = world.y + world.h + 3;
  const a = start[i] * 2;
  const z = start[i + 1] * 2 - 2;
  let x = points[a];
  let y = points[a + 1];
  let done = 0;
  const lineTo = (tx: number, ty: number) => {
    const len = Math.hypot(tx - x, ty - y);
    if (len > 0 && Math.min(x, tx) < x1 && Math.max(x, tx) > world.x - 3 && Math.min(y, ty) < y1 && Math.max(y, ty) > world.y - 3) {
      g.lineDashOffset = done;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(tx, ty);
      g.stroke();
    }
    done += len;
    x = tx;
    y = ty;
  };
  g.setLineDash(dash as number[]);
  for (let p = a + 2; p < z; p += 2) {
    const px = points[p];
    const py = points[p + 1];
    const b = bendAt(points, p, c.bend);
    if (!b) {
      lineTo(px, py);
      continue;
    }
    lineTo(b.ax, b.ay);
    if (px > world.x - c.bend && px < x1 + c.bend && py > world.y - c.bend && py < y1 + c.bend) {
      g.lineDashOffset = done;
      g.beginPath();
      g.moveTo(b.ax, b.ay);
      g.quadraticCurveTo(px, py, b.bx, b.by);
      g.stroke();
    }
    // the length of the bend, close enough: between the straight way and the way around the corner
    done += (2 * Math.hypot(b.bx - b.ax, b.by - b.ay) + Math.hypot(px - b.ax, py - b.ay) + Math.hypot(b.bx - px, b.by - py)) / 3;
    x = b.bx;
    y = b.by;
  }
  lineTo(points[z], points[z + 1]);
  g.setLineDash([]);
  g.lineDashOffset = 0;
}

/** A cut wire is severed just before it reaches the broken block. */
function breaks(g: Ctx, c: Prepared, seen: readonly number[], s: WireState): void {
  const { wires, wireLooks } = c.pic;
  if (!wireLooks.some((l) => l.state === 'cut')) return;
  const { broken } = c.theme.colors;
  for (const i of seen) {
    if (wireLooks[wires.look[i]].state !== 'cut') continue;
    const { x, y, angle } = pointOn(wires, i, BREAK_AT);
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.globalAlpha = s.lit ? 0.25 : 1;
    g.fillStyle = css(fade(broken, 0.28));
    g.beginPath();
    dot(g, 0, 0, 7);
    g.fill();
    g.strokeStyle = css(broken);
    g.lineWidth = 2.4;
    g.beginPath();
    g.moveTo(-3, -6);
    g.lineTo(-1, 6);
    g.moveTo(2, -6);
    g.lineTo(4, 6);
    g.stroke();
    g.restore();
  }
}
