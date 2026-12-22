/**
 * Draws the inside of a block with pins (pins.ts): calls come in at the title and feed the input pins below it; the
 * output pin gives the return value back; each call row ends in the pin its wire leaves from (later calls to the same
 * block joined to it). A replay's values stand beside the labels of the pins.
 */
import { clipLabel } from '../layout/labels';
import { PIN_ROW, type RowPart } from '../pins';
import type { Shown } from './blocks';
import { css, fade, parseColor } from './color';
import { pinTypeColor } from './looks';
import type { Prepared } from './prepared';
import { dot, rounded, tooSmall, write, type Ctx } from './surface';

/** Replay values on a block's pins: by parameter name (`this` / `self` included), and the value returned. */
export interface PinValues {
  args: ReadonlyMap<string, string>;
  ret?: string;
  color: string;
  /** how far a value that just changed has come in (0–1), by parameter name; `ret`: the value returned */
  fresh?: ReadonlyMap<string, number>;
}

/** The name `PinValues.fresh` has the value returned under. */
export const RET = '\u0000ret';
/** Characters of a returned value beside the output pin. */
const RET_CHARS = 14;
/** Fewest characters a value is shown in. */
const FEWEST = 4;

export function drawPins(ctx: Ctx, c: Prepared, k: number, { i, p, over, values }: Shown): void {
  const pins = c.pic.blocks[i].pins!;
  const box = c.pic.blockBoxes;
  const w = box[i * 4 + 2];
  const t = c.theme.colors;
  const kind = t[c.pic.blockLooks[c.pic.blocks[i].look].kind];
  const bar = tooSmall(10.5, k);
  ctx.save();
  ctx.translate(box[i * 4], box[i * 4 + 1]);
  ctx.textAlign = 'left';
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = css(fade(kind, 0.55));
  ctx.beginPath();
  if (pins.inputs.length) {
    ctx.moveTo(0, pins.entryY);
    ctx.lineTo(0, pins.inputs[pins.inputs.length - 1].y);
  }
  for (const r of pins.rows)
    if (r.joined !== undefined) {
      ctx.moveTo(w, r.joined);
      ctx.lineTo(w, r.y);
    }
  ctx.stroke();
  if (pins.divY !== undefined) {
    ctx.strokeStyle = css(t.border);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(8, pins.divY);
    ctx.lineTo(w - 8, pins.divY);
    ctx.stroke();
  }
  const pin = (x: number, y: number, r: number, stroke: string) => {
    ctx.beginPath();
    dot(ctx, x, y, r);
    ctx.fillStyle = p.pinFill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();
  };
  pin(0, pins.entryY, 3, p.pin);
  const value = (raw: string | undefined, max: number, name: string): { text: string; seen: number } | undefined => {
    if (!raw || max < FEWEST) return undefined;
    // a new value comes in from faint
    const u = values?.fresh?.get(name) ?? 1;
    return { text: ` = ${clipLabel(raw, max)}`, seen: 0.2 + 0.8 * (1 - (1 - u) * (1 - u)) };
  };
  const say = (text: string, x: number, y: number, seen: number) => {
    ctx.font = c.fonts.strong;
    ctx.fillStyle = css(values?.color ? parseColor(values.color) : t.accent);
    ctx.globalAlpha *= seen;
    write(ctx, text, x, y, 10.5, bar);
    ctx.globalAlpha /= seen;
  };
  for (const inp of pins.inputs) {
    pin(0, inp.y, 3.2, pinTypeColor(inp.type, c.theme));
    ctx.font = c.fonts.sub;
    ctx.fillStyle = css(inp.self ? t.muted : t.fg);
    write(ctx, inp.label, 10, inp.y + 3.6, 10.5, bar);
    const v = value(values?.args.get(inp.name), inp.max, inp.name);
    if (v) say(v.text, 10 + ctx.measureText(inp.label).width, inp.y + 3.6, v.seen);
  }
  if (pins.output) {
    const y = pins.output.y;
    ctx.fillStyle = css(t.ret);
    ctx.beginPath();
    ctx.moveTo(w - 3.8, y);
    ctx.lineTo(w, y - 3.8);
    ctx.lineTo(w + 3.8, y);
    ctx.lineTo(w, y + 3.8);
    ctx.closePath();
    ctx.fill();
    let x = w - 10;
    const v = value(values?.ret, RET_CHARS, RET);
    if (v) {
      ctx.font = c.fonts.strong;
      x -= ctx.measureText(v.text).width;
      say(v.text, x, y + 3.6, v.seen);
      ctx.fillStyle = css(t.ret);
    }
    ctx.font = c.fonts.sub;
    x -= ctx.measureText(pins.output.label).width;
    write(ctx, pins.output.label, x, y + 3.6, 10.5, bar);
  }
  pins.rows.forEach((r, at) => {
    if (over?.row === at) {
      rounded(ctx, 5, r.y - PIN_ROW / 2, w - 10, PIN_ROW, 3);
      ctx.fillStyle = css(t.faint);
      ctx.fill();
    }
    row(ctx, c, r.parts, 10, r.y + 3.6, bar);
    pin(w, r.y, r.joined === undefined ? 3 : 2.2, css(r.kind === 'spawn' ? t.spawn : r.kind === 'instantiate' ? t.instantiate : t.call));
  });
  if (pins.more) {
    ctx.font = c.fonts.more;
    ctx.fillStyle = css(t.muted);
    write(ctx, pins.more.text, 10, pins.more.y + 3.6, 10, bar);
    if (pins.more.pin) pin(w, pins.more.y, 3, css(t.call));
  }
  ctx.restore();
}

/** A call row's text, each of its parts in its own colour. */
function row(ctx: Ctx, c: Prepared, parts: readonly RowPart[], x: number, y: number, bar: boolean): void {
  const t = c.theme.colors;
  const ink = { pn: t.fg, pp: t.muted, pa: t.fg, pt: t.ret, pto: t.accent, prun: t.muted };
  for (const { text, cls } of parts) {
    ctx.font = cls === 'pn' ? c.fonts.strong : cls === 'prun' ? c.fonts.said : c.fonts.sub;
    ctx.fillStyle = css(cls ? ink[cls] : t.muted);
    write(ctx, text, x, y, 10.5, bar);
    x += ctx.measureText(text).width;
  }
}
