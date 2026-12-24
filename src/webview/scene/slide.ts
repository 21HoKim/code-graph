/** Draws the slide from one picture to the next (motion.ts), mostly out of the sheets both were drawn on (sheets.ts). */
import { atOnce } from '../../shared/slices';
import type { Box } from '../layout/model';
import { drawBlocks } from './blocks';
import { css } from './color';
import { durationFor, momentAt, type Moment, type Motion, type Track } from './motion';
import { atRest, drawGrid, worldOf, type SceneState } from './paint';
import type { Prepared } from './prepared';
import type { Sheet } from './sheets';
import { contextOf, newSurface, unplace, type Ctx, type Rect, type Surface, type View } from './surface';
import { drawWires } from './wires';
import { drawZone } from './zones';

/** A picture as it was drawn: its sheet, and the state it was in. */
export interface Drawn {
  sheet: Sheet;
  state: SceneState;
}

/** The wires of a picture alone, as the screen showed them. */
export interface Wires {
  canvas: Surface;
  c: Prepared;
  steps: Generator<void>;
  done: boolean;
}

/** What is cut out of a sheet with a block (px of the world): badges over it, pins at its sides, its outline. */
const ROOM = { top: 8, side: 3.5, bottom: 2 } as const;

/** Starts drawing the wires on the screen alone: they fade out over the blocks that begin to move. */
export function wiresOf({ sheet, state }: Drawn, cam: View, w: number, h: number): Wires {
  const canvas = newSurface(w, h);
  const part = { x: 0, y: 0, w, h };
  const steps = drawWires(contextOf(canvas), sheet.c, cam, part, worldOf(cam, part), { lit: state.lit && state.lit.edges, solo: state.lit?.solo, heat: state.heat });
  return { canvas, c: sheet.c, steps, done: false };
}

export class Slide {
  private t0 = 0;
  private readonly ms: number;
  /** All of the new picture, on the ground. */
  private whole?: { canvas: Surface; of: Sheet };

  constructor(
    private was: Drawn,
    private motion: Motion,
    shapes: number,
    /** the wires of the picture before, and the camera they are shown at */
    private wires: Wires | undefined,
    private at: View,
  ) {
    this.ms = durationFor(shapes);
  }

  /**
   * Draws the frame of this moment in `part` of a canvas that shows the world as the new picture's sheet does; false
   * once everything is in its place.
   */
  draw(ctx: Ctx, now: Drawn, part: Rect, time: number): boolean {
    this.t0 ||= time;
    const t = momentAt(time - this.t0, this.ms);
    if (t.over) return false;
    const { c, view: cam } = now.sheet;
    const seen = worldOf(cam, part);
    unplace(ctx);
    ctx.save();
    ctx.beginPath();
    ctx.rect(part.x, part.y, part.w, part.h);
    ctx.clip();
    ctx.fillStyle = css(c.theme.colors.bg);
    ctx.fillRect(part.x, part.y, part.w, part.h);
    drawGrid(ctx, c, cam, seen);
    const each = (tracks: readonly Track[], draw: (from: Drawn, i: number, box: Box) => void) => {
      for (const track of tracks) {
        const { box, alpha } = placeOf(track, t);
        if (alpha <= 0 || box.x > seen.x + seen.w || box.y > seen.y + seen.h || box.x + box.w < seen.x || box.y + box.h < seen.y) continue;
        ctx.globalAlpha = alpha;
        draw(track.old ? this.was : now, track.i, box);
      }
      ctx.globalAlpha = 1;
    };
    each(this.motion.zones, (from, i, box) => container(ctx, from, i, box, cam));
    if (this.wires?.done && t.oldWires > 0) {
      // where they were on the screen, also when it is zoomed meanwhile
      const { canvas } = this.wires;
      const r = cam.k / this.at.k;
      ctx.globalAlpha = t.oldWires;
      ctx.drawImage(canvas, cam.x - this.at.x * r, cam.y - this.at.y * r, canvas.width * r, canvas.height * r);
      ctx.globalAlpha = 1;
    }
    each(this.motion.blocks, (from, i, box) => block(ctx, from, i, box, cam));
    if (t.newWires > 0) {
      // the whole new picture over the one that has arrived: its wires, labels and marks come in, the rest stays
      if (this.whole?.of !== now.sheet) this.whole = { canvas: grounded(now.sheet), of: now.sheet };
      ctx.globalAlpha = t.newWires;
      ctx.drawImage(this.whole.canvas, 0, 0);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
    return true;
  }
}

/** A sheet on the ground's colour: it is see-through between the blocks. */
function grounded({ canvas: from, c }: Sheet): Surface {
  const canvas = newSurface(from.width, from.height);
  const ctx = contextOf(canvas);
  ctx.fillStyle = css(c.theme.colors.bg);
  ctx.fillRect(0, 0, from.width, from.height);
  ctx.drawImage(from, 0, 0);
  return canvas;
}

/** Where a track is at a moment, and how much of it is there. */
function placeOf(t: Track, at: Moment): { box: Box; alpha: number } {
  const u = t.fade === 'out' ? at.gone : t.late ? at.late : at.move;
  const { from, to } = t;
  const box = u >= 1 ? to : { x: from.x + (to.x - from.x) * u, y: from.y + (to.y - from.y) * u, w: from.w + (to.w - from.w) * u, h: from.h + (to.h - from.h) * u };
  return { box, alpha: t.fade === 'out' ? 1 - u : t.fade === 'in' ? u : 1 };
}

function boxOf(boxes: Float32Array, i: number): Box {
  return { x: boxes[i * 4], y: boxes[i * 4 + 1], w: boxes[i * 4 + 2], h: boxes[i * 4 + 3] };
}

/** The canvas in the world so that what is laid out at `own` comes out at `box`. */
function stretch(ctx: Ctx, own: Box, box: Box, cam: View): void {
  const sx = box.w / Math.max(1, own.w);
  const sy = box.h / Math.max(1, own.h);
  ctx.setTransform(cam.k * sx, 0, 0, cam.k * sy, cam.x + (box.x - own.x * sx) * cam.k, cam.y + (box.y - own.y * sy) * cam.k);
}

/** A container is see-through: drawn anew, not cut out of a sheet with what is in it. */
function container(ctx: Ctx, { sheet: { c }, state }: Drawn, i: number, box: Box, cam: View): void {
  stretch(ctx, boxOf(c.pic.zoneBoxes, i), box, cam);
  drawZone(ctx, c, i, cam.k, !!state.lit && !state.lit.nodes.has(c.pic.zones[i].id), undefined);
  unplace(ctx);
}

/** A block, cut out of the sheet it was drawn on; drawn anew when it is not all on it. */
function block(ctx: Ctx, { sheet: { canvas, view, c }, state }: Drawn, i: number, box: Box, cam: View): void {
  const own = boxOf(c.pic.blockBoxes, i);
  // whole pixels of the sheet, so that a block in its place looks as it will
  const x0 = Math.floor((own.x - ROOM.side) * view.k + view.x);
  const y0 = Math.floor((own.y - ROOM.top) * view.k + view.y);
  const x1 = Math.ceil((own.x + own.w + ROOM.side) * view.k + view.x);
  const y1 = Math.ceil((own.y + own.h + ROOM.bottom) * view.k + view.y);
  if (x0 < 0 || y0 < 0 || x1 > canvas.width || y1 > canvas.height) {
    const s = atRest(c, i, state);
    stretch(ctx, own, box, cam);
    ctx.globalAlpha *= s.p.opacity;
    atOnce(drawBlocks(ctx, c, cam.k, [s]));
    unplace(ctx);
    return;
  }
  // from pixels of the sheet to pixels of the screen
  const sx = (box.w * cam.k) / (Math.max(1, own.w) * view.k);
  const sy = (box.h * cam.k) / (Math.max(1, own.h) * view.k);
  const left = box.x * cam.k + cam.x + (x0 - (own.x * view.k + view.x)) * sx;
  const top = box.y * cam.k + cam.y + (y0 - (own.y * view.k + view.y)) * sy;
  ctx.drawImage(canvas, x0, y0, x1 - x0, y1 - y0, left, top, (x1 - x0) * sx, (y1 - y0) * sy);
}
