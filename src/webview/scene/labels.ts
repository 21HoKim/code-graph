/** Where the labels on wires and the marks of hooks go, worked out on the page from the picture. */
import type { PEdge } from '../projection';
import { clipLabel, placeLabel, type Measure } from '../layout/labels';
import type { Box, Pt } from '../layout/model';
import { LABEL_H, type HookDot, type Stop, type WireLabel } from './marks';
import { coversOf, type Picture } from './picture';
import { pointOn } from './wire';

/** Labels at once, at most. */
const MOST = 40;
/** The marker on a wire with no room for its label. */
const MARKER = { text: '⋯', w: 22 } as const;

/**
 * What travels on the lit wires, a label on each. They keep off blocks and title bars: a label covering the block it
 * points at hides its name. Where there is no room, a small marker; hovering it shows what travels.
 */
export function wireLabels(p: Picture, at: ReadonlyMap<string, number>, items: readonly { edge: PEdge; text: string }[], measure: Measure): WireLabel[] {
  const covers = coversOf(p);
  const taken: Box[] = [];
  const out: WireLabel[] = [];
  for (const { edge, text } of items.slice(0, MOST)) {
    const i = at.get(edge.id);
    if (i === undefined) continue;
    const pts = pointsOf(p, i);
    const shown = clipLabel(text);
    const w = Math.ceil(measure(shown, '10px var(--cc-mono)')) + 12;
    const spot = placeLabel(pts, w, LABEL_H, near(covers, pts, w), taken);
    const mid = spot ? undefined : pointOn(p.wires, i, 0.5);
    const box = spot ?? { x: mid!.x - MARKER.w / 2, y: mid!.y - LABEL_H / 2, w: MARKER.w, h: LABEL_H };
    taken.push(box);
    out.push({ ...box, i, text: spot ? shown : MARKER.text, kind: edge.kind });
  }
  return out;
}

function pointsOf({ wires }: Picture, i: number): Pt[] {
  const out: Pt[] = [];
  for (let q = wires.start[i] * 2; q < wires.start[i + 1] * 2; q += 2) out.push({ x: wires.points[q], y: wires.points[q + 1] });
  return out;
}

/** The boxes a label `w` wide on this wire could cover. */
function near(covers: Float32Array, pts: readonly Pt[], w: number): Box[] {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y } of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  const rx = w + 8;
  const ry = LABEL_H + 8;
  const out: Box[] = [];
  for (let i = 0; i < covers.length; i += 4) {
    const [x, y, bw, h] = covers.subarray(i, i + 4);
    if (x < x1 + rx && x + bw > x0 - rx && y < y1 + ry && y + h > y0 - ry) out.push({ x, y, w: bw, h });
  }
  return out;
}

export interface Hooks {
  /** blocks and wires with a hook, and whether one of them is switched on */
  blocks: ReadonlyMap<string, boolean>;
  wires: ReadonlyMap<string, boolean>;
  /** blocks of stopped threads: the threads' names; `paused`: stopped by a hook or a step */
  stopped: ReadonlyMap<string, { text: string; paused: boolean }>;
}

/** A dot on each block and wire a hook stops at, a badge on the block of each stopped thread. */
export function hookMarks(p: Picture, blockAt: ReadonlyMap<string, number>, wireAt: ReadonlyMap<string, number>, h: Hooks, measure: Measure): { hooks: HookDot[]; stops: Stop[] } {
  const b = p.blockBoxes;
  const hooks: HookDot[] = [];
  const stops: Stop[] = [];
  for (const [id, on] of h.blocks) {
    const i = blockAt.get(id);
    if (i !== undefined) hooks.push({ x: b[i * 4] + 5, y: b[i * 4 + 1] + 5, on, block: i });
  }
  for (const [id, on] of h.wires) {
    const i = wireAt.get(id);
    if (i === undefined) continue;
    const { x, y } = pointOn(p.wires, i, 0.5);
    hooks.push({ x, y, on, wire: i });
  }
  for (const [id, s] of h.stopped) {
    const i = blockAt.get(id);
    if (i === undefined) continue;
    const text = clipLabel(s.text, 28);
    const w = Math.ceil(measure(text, '600 10px var(--cc-font)')) + 22;
    stops.push({ i, x: b[i * 4] + b[i * 4 + 2] - w, y: b[i * 4 + 1] - 18, w, text, paused: s.paused });
  }
  return { hooks, stops };
}
