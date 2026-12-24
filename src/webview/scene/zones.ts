/** Draws the containers: their bodies, title bars and buttons. */
import { HEADER_H } from '../layout/labels';
import { css } from './color';
import type { Act, Zone } from './picture';
import type { Prepared } from './prepared';
import { dashed, rounded, tooSmall, write, type Ctx } from './surface';

/** Room at the right of a title bar for the button that folds the container. */
const FOLD = { x: 26, y: 3, size: 22 } as const;

export function drawZone(ctx: Ctx, c: Prepared, i: number, k: number, dim: boolean, over: { act?: Act } | undefined): void {
  const z = c.pic.zones[i];
  const box = c.pic.zoneBoxes;
  const x = box[i * 4];
  const y = box[i * 4 + 1];
  const w = box[i * 4 + 2];
  const h = box[i * 4 + 3];
  const p = c.zone(i, dim, !!over);
  const was = ctx.globalAlpha;
  ctx.globalAlpha = was * p.opacity;
  rounded(ctx, x, y, w, h, 10);
  ctx.fillStyle = p.fill;
  ctx.fill();
  ctx.strokeStyle = p.stroke;
  ctx.lineWidth = p.width;
  dashed(ctx, p.dash, k, () => ctx.stroke());
  rounded(ctx, x, y, w, HEADER_H, [10, 10, 0, 0]);
  ctx.fillStyle = p.head;
  ctx.fill();
  rounded(ctx, x + 10, y + 7.5, z.tagW, 13, 3);
  ctx.fillStyle = p.tag;
  ctx.fill();
  ctx.textBaseline = 'alphabetic';
  ctx.font = c.fonts.tag;
  ctx.textAlign = 'center';
  ctx.fillStyle = p.tagInk;
  write(ctx, z.tag, x + 10 + z.tagW / 2, y + 17.2, 9, tooSmall(9, k));
  ctx.font = c.fonts.title;
  ctx.textAlign = 'left';
  ctx.fillStyle = p.title;
  write(ctx, z.title, x + 16 + z.tagW, y + 18.5, 12, tooSmall(12, k));
  if (z.note) {
    ctx.font = c.fonts.note;
    ctx.textAlign = 'right';
    ctx.fillStyle = p.note[z.note.kind];
    write(ctx, z.note.text, x + z.note.x, y + 18.5, 11, tooSmall(11, k));
  }
  buttons(ctx, c, z, x, y, w, k, over?.act);
  ctx.globalAlpha = was;
}

/** The buttons in a title bar: the calls inside the container, and the one that folds it. `over`: under the pointer. */
function buttons(ctx: Ctx, c: Prepared, z: Zone, x: number, y: number, w: number, k: number, over: Act | undefined): void {
  const { fg, muted } = c.theme.colors;
  const button = (act: Act, bx: number, by: number, bw: number, bh: number) => {
    rounded(ctx, bx, by, bw, bh, 5);
    ctx.fillStyle = css([fg[0], fg[1], fg[2], fg[3] * (over === act ? 0.18 : 0.07)]);
    ctx.fill();
    ctx.fillStyle = css(over === act ? fg : muted);
  };
  ctx.textAlign = 'center';
  if (z.inner) {
    button('internal', x + z.inner.x, y + 4, z.inner.w, 20);
    ctx.font = c.fonts.small;
    write(ctx, z.inner.text, x + z.inner.x + z.inner.w / 2, y + 18, 10, tooSmall(10, k));
  }
  button('collapse', x + w - FOLD.x, y + FOLD.y, FOLD.size, FOLD.size);
  ctx.font = c.fonts.fold;
  write(ctx, '−', x + w - FOLD.x + FOLD.size / 2, y + 19, 15, tooSmall(15, k));
}

/** The button of a container under a point of its title bar (from the container's top left corner). */
export function zoneButtonAt(z: Zone, w: number, x: number, y: number): Act | undefined {
  if (x >= w - FOLD.x && x <= w - FOLD.x + FOLD.size && y >= FOLD.y && y <= FOLD.y + FOLD.size) return 'collapse';
  if (z.inner && x >= z.inner.x && x <= z.inner.x + z.inner.w && y >= 4 && y <= 24) return 'internal';
  return undefined;
}
