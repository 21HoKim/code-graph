/**
 * Draws blocks: their boxes, tags, titles, badges, and the stripes of the threads that ran them. Blocks never overlap
 * each other, so one kind of thing is drawn on all of them before the next (all boxes, all titles, …): changing the
 * font or the colour for each block costs more than drawing.
 */
import { threadColor } from '../traceview';
import type { BlockPaint } from './looks';
import type { Act, Badge } from './picture';
import { drawPins, type PinValues } from './pinned';
import type { Prepared } from './prepared';
import { dashed, dot, meets, place, rounded, tooSmall, unplace, write, type Ctx, type Rect, type View } from './surface';

/** What the pointer is on in a block: a button of it, a row of its pins. */
export interface BlockOver {
  act?: Act;
  row?: number;
}

/** A block to draw, and how. */
export interface Shown {
  i: number;
  p: BlockPaint;
  over?: BlockOver;
  /** its badge that offers the pins shows without the pointer (the selected block) */
  offers?: boolean;
  /** a replay's values on its pins */
  values?: PinValues;
}

/** Shapes drawn between two chances to give way (paint.ts). */
const STEP = 24;

/** How far a block reaches past its box: badges over its top edge, pins on its sides. */
export const BLOCK_REACH = 8;

/** The blocks of `world`; `show`: how each is drawn. Those of one opacity together. */
export function* paintBlocks(ctx: Ctx, c: Prepared, v: View, part: Rect, world: Rect, show: (i: number) => Shown): Generator<void> {
  const box = c.pic.blockBoxes;
  const groups = new Map<number, Shown[]>();
  for (let i = 0; i < c.pic.blocks.length; i++) {
    if (!meets(box, i, world, BLOCK_REACH + 6)) continue;
    const s = show(i);
    const group = groups.get(s.p.opacity);
    if (group) group.push(s);
    else groups.set(s.p.opacity, [s]);
  }
  yield;
  for (const [opacity, group] of groups) {
    // blocks of one look after another: fewer changes of colour
    group.sort((a, b) => c.pic.blocks[a.i].look - c.pic.blocks[b.i].look);
    if (opacity === 1) {
      place(ctx, v);
      yield* drawBlocks(ctx, c, v.k, group);
      continue;
    }
    // a see-through block is one see-through thing, not a pile of them: drawn apart, then laid on the picture
    const w = Math.ceil(part.w);
    const h = Math.ceil(part.h);
    const layer = c.borrow(w, h);
    place(layer.ctx, { k: v.k, x: v.x - part.x, y: v.y - part.y });
    yield* drawBlocks(layer.ctx, c, v.k, group);
    unplace(ctx);
    ctx.globalAlpha = opacity;
    ctx.drawImage(layer.canvas, 0, 0, w, h, part.x, part.y, w, h);
    ctx.globalAlpha = 1;
    c.giveBack(layer);
  }
}

/** Blocks at full opacity, on a canvas in world units. */
export function* drawBlocks(ctx: Ctx, c: Prepared, k: number, group: readonly Shown[]): Generator<void> {
  let n = 0;
  const pause = () => ++n % STEP === 0;
  for (const s of group) {
    drawBox(ctx, c, k, s);
    if (pause()) yield;
  }
  for (const s of group) {
    drawPills(ctx, c, s);
    if (pause()) yield;
  }
  ctx.textBaseline = 'alphabetic';
  yield* texts(ctx, c, k, group);
  for (const s of group) {
    if (!c.pic.blocks[s.i].pins) continue;
    drawPins(ctx, c, k, s);
    yield;
  }
  ctx.lineWidth = 1;
  ctx.textAlign = 'center';
  for (const { i, over, offers } of group) {
    const x = c.pic.blockBoxes[i * 4];
    const y = c.pic.blockBoxes[i * 4 + 1];
    for (const b of c.pic.blocks[i].badges) {
      if (b.kind === 'hover' && !over && !offers) continue;
      drawBadge(ctx, c, b, x, y, k, !!b.act && over?.act === b.act);
      if (pause()) yield;
    }
  }
  for (const s of group) {
    drawRun(ctx, c, s);
    if (pause()) yield;
  }
}

/** The box, its outline and the bar along its left edge. */
function drawBox(ctx: Ctx, c: Prepared, k: number, { i, p }: Shown): void {
  const box = c.pic.blockBoxes;
  const x = box[i * 4];
  const y = box[i * 4 + 1];
  const w = box[i * 4 + 2];
  const h = box[i * 4 + 3];
  rounded(ctx, x, y, w, h, 6);
  ctx.strokeStyle = p.stroke;
  ctx.lineWidth = p.width;
  if (p.glow) {
    // the light around the outline: under it, where the shape itself is drawn next
    ctx.save();
    ctx.shadowColor = p.glow.color;
    // a canvas shadow is not scaled with the drawing, and its blur is twice that of a style's drop-shadow
    // oxlint-disable-next-line codegraph/redraw-cost -- the few blocks a run or its heat lights up
    ctx.shadowBlur = p.glow.blur * 2 * k;
    ctx.fillStyle = p.stroke;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  ctx.fillStyle = p.fill;
  ctx.fill();
  dashed(ctx, p.dash, k, () => ctx.stroke());
  if (p.heat) {
    ctx.fillStyle = p.heat.wash;
    ctx.fill();
  }
  rounded(ctx, x, y, 3.5, h, 1.75);
  ctx.fillStyle = p.accent;
  ctx.fill();
}

/** The pins on its sides and the pill of its tag. */
function drawPills(ctx: Ctx, c: Prepared, { i, p }: Shown): void {
  const b = c.pic.blocks[i];
  const box = c.pic.blockBoxes;
  const x = box[i * 4];
  const y = box[i * 4 + 1];
  const w = box[i * 4 + 2];
  const h = box[i * 4 + 3];
  if (!b.pins) {
    ctx.beginPath();
    if (c.pic.dir === 'RIGHT') {
      dot(ctx, x, y + h / 2, 2.6);
      dot(ctx, x + w, y + h / 2, 2.6);
    } else {
      dot(ctx, x + w / 2, y, 2.6);
      dot(ctx, x + w / 2, y + h, 2.6);
    }
    ctx.fillStyle = p.pinFill;
    ctx.fill();
    ctx.strokeStyle = p.pin;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  rounded(ctx, x + 10, y + b.titleY - 9.8, b.tagW, 13, 3);
  ctx.fillStyle = p.tag;
  ctx.fill();
}

/** Tags, titles and second lines, one font after another. */
function* texts(ctx: Ctx, c: Prepared, k: number, group: readonly Shown[]): Generator<void> {
  const { blocks, blockBoxes: box } = c.pic;
  let n = 0;
  const pause = () => ++n % STEP === 0;
  ctx.textAlign = 'center';
  ctx.font = c.fonts.tag;
  let bar = tooSmall(9, k);
  for (const { i, p } of group) {
    const b = blocks[i];
    ctx.fillStyle = p.tagInk;
    write(ctx, b.tag, box[i * 4] + 10 + b.tagW / 2, box[i * 4 + 1] + b.titleY - 0.4, 9, bar);
    if (pause()) yield;
  }
  ctx.textAlign = 'left';
  bar = tooSmall(12, k);
  for (const mono of [false, true]) {
    ctx.font = mono ? c.fonts.address : c.fonts.title;
    for (const { i, p } of group) {
      if (p.mono !== mono) continue;
      const b = blocks[i];
      ctx.fillStyle = p.title;
      write(ctx, b.title, box[i * 4] + 16 + b.tagW, box[i * 4 + 1] + b.titleY, 12, bar);
      if (pause()) yield;
    }
  }
  ctx.font = c.fonts.sub;
  bar = tooSmall(10.5, k);
  for (const { i, p } of group) {
    const b = blocks[i];
    if (!b.sub) continue;
    ctx.fillStyle = p.sub;
    write(ctx, b.sub, box[i * 4] + 10, box[i * 4 + 1] + box[i * 4 + 3] - 9, 10.5, bar);
    if (pause()) yield;
  }
}

function drawBadge(ctx: Ctx, c: Prepared, b: Badge, x: number, y: number, k: number, over: boolean): void {
  const p = c.badge(b, over);
  rounded(ctx, x + b.x, y - 7, b.w, 13, 6.5);
  ctx.fillStyle = p.fill;
  ctx.fill();
  if (p.stroke) {
    ctx.strokeStyle = p.stroke;
    ctx.stroke();
  }
  ctx.font = p.bold ? c.fonts.heat : c.fonts.badge;
  ctx.fillStyle = p.ink;
  write(ctx, b.text, x + b.x + b.w / 2, y + 2.6, 9, tooSmall(9, k));
}

/** What the run did: a stripe for each thread along the bottom, the bar of a hot block's time along the top. */
function drawRun(ctx: Ctx, c: Prepared, { i, p }: Shown): void {
  const b = c.pic.blocks[i];
  const box = c.pic.blockBoxes;
  const x = box[i * 4] + 6;
  const y = box[i * 4 + 1];
  const w = box[i * 4 + 2] - 12;
  if (b.threads.length) {
    const each = w / b.threads.length;
    ctx.globalAlpha = 0.95;
    for (let t = 0; t < b.threads.length; t++) {
      rounded(ctx, x + t * each, y + box[i * 4 + 3] - 3.2, Math.max(1, each - 1), 2.4, 1.2);
      ctx.fillStyle = threadColor(b.threads[t]);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  if (!p.heat || b.cpu === undefined) return;
  // on the CPU (solid) and waiting (pale)
  rounded(ctx, x, y + 2.2, w, 2.6, 1.3);
  ctx.fillStyle = p.heat.wait;
  ctx.fill();
  if (b.cpu <= 0) return;
  rounded(ctx, x, y + 2.2, Math.max(1.3, w * b.cpu), 2.6, 1.3);
  ctx.fillStyle = p.heat.cpu;
  ctx.fill();
}
