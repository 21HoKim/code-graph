/** Draws what lies over the picture: labels on the lit wires, dots where hooks are, badges on stopped threads. */
import type { RelationKind } from '../../core/analysis/model';
import { css, fade, mix } from './color';
import type { Prepared } from './prepared';
import { dot, rounded, tooSmall, write, type Ctx, type Rect } from './surface';

/** What travels along a lit wire, in a label on it. */
export interface WireLabel extends Rect {
  /** the wire's place in the picture's list */
  i: number;
  text: string;
  kind: RelationKind;
}

/** A dot where a hook stops the program: on a block's corner or on a wire. Hollow when every hook there is off. */
export interface HookDot {
  x: number;
  y: number;
  on: boolean;
  block?: number;
  wire?: number;
}

/** The block of a stopped thread, with a badge of the thread's name. `paused`: stopped by a hook or a step. */
export interface Stop {
  i: number;
  x: number;
  y: number;
  w: number;
  text: string;
  paused: boolean;
}

export const LABEL_H = 16;
export const STOP_H = 15;
/** The dark ink of the badge of a stopped thread, on its bright ground. */
const STOP_INK = '#1b1400';

const outside = (r: Rect, world: Rect) => r.x > world.x + world.w || r.x + r.w < world.x || r.y > world.y + world.h || r.y + r.h < world.y;

export function drawLabels(ctx: Ctx, c: Prepared, k: number, world: Rect, list: readonly WireLabel[]): void {
  const { bg, fg } = c.theme.colors;
  ctx.font = c.fonts.small;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  ctx.lineWidth = 1;
  for (const l of list) {
    if (outside(l, world)) continue;
    rounded(ctx, l.x, l.y, l.w, LABEL_H, LABEL_H / 2);
    ctx.fillStyle = css(fade(bg, 0.9));
    ctx.fill();
    ctx.strokeStyle = css(c.theme.colors[l.kind]);
    ctx.stroke();
    ctx.fillStyle = css(fg);
    write(ctx, l.text, l.x + l.w / 2, l.y + 11.3, 10, tooSmall(10, k));
  }
}

export function drawHooks(ctx: Ctx, c: Prepared, k: number, world: Rect, dots: readonly HookDot[], stops: readonly Stop[]): void {
  const { bg, fg, hook, panel, paused } = c.theme.colors;
  for (const d of dots) {
    if (outside({ x: d.x - 6, y: d.y - 6, w: 12, h: 12 }, world)) continue;
    ctx.beginPath();
    dot(ctx, d.x, d.y, 4.5);
    ctx.fillStyle = css(d.on ? hook : bg);
    ctx.fill();
    ctx.strokeStyle = css(d.on ? bg : hook);
    ctx.lineWidth = d.on ? 1.6 : 1.4;
    ctx.stroke();
  }
  ctx.font = c.fonts.stop;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  for (const s of stops) {
    if (outside({ x: s.x, y: s.y, w: s.w, h: STOP_H }, world)) continue;
    rounded(ctx, s.x, s.y, s.w, STOP_H, 4);
    ctx.fillStyle = css(s.paused ? paused : mix(paused, 0.35, panel));
    ctx.fill();
    // a pause sign (two bars), then the threads
    ctx.fillStyle = s.paused ? STOP_INK : css(paused);
    ctx.fillRect(s.x + 6, s.y + 4, 2, 7);
    ctx.fillRect(s.x + 10, s.y + 4, 2, 7);
    ctx.fillStyle = s.paused ? STOP_INK : css(fg);
    write(ctx, s.text, s.x + (s.w + 10) / 2, s.y + 10.8, 10, tooSmall(10, k));
  }
}
