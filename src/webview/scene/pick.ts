/**
 * What is under a point of the picture, from the top down as it is drawn (paint.ts): marks and labels, blocks,
 * title bars, wires, containers. No DOM: the page asks for the pointer's place, tests ask what a click would meet.
 */
import { HEADER_H } from '../layout/labels';
import { PIN_ROW } from '../pins';
import { LABEL_H, STOP_H } from './marks';
import type { Over, SceneState } from './paint';
import type { Act, Picture } from './picture';
import { zoneButtonAt } from './zones';

export interface Hit {
  /** of the block, container or wire there */
  id: string;
  /** a wire (or its label, or the hook on it); else a block or container */
  edge: boolean;
  /** what lights up while the pointer is there */
  over: Over;
  /** on a button or badge that does something */
  act?: Act;
  /** on a call's row of a block with pins: its wire, and the row's whole text */
  wire?: string;
  tip?: string;
  /** the inside of an open container: background */
  body?: boolean;
}

/** How near a wire the pointer has to be (px of the world), and how far a badge or pin reaches past its block. */
const NEAR = 6;
const REACH = 4;
const BADGES = { top: -7, bottom: 6 } as const;

/** What is at (x, y) of the world; null: the background. */
export function pick(p: Picture, s: SceneState, x: number, y: number): Hit | null {
  return markAt(p, s, x, y) ?? blockAt(p, x, y) ?? inZone(p, x, y);
}

const block = (p: Picture, i: number, more?: Partial<Hit>): Hit => ({ id: p.blocks[i].id, edge: false, over: { block: i, act: more?.act }, ...more });
const wire = (p: Picture, i: number): Hit => ({ id: p.wires.ids[i], edge: true, over: {} });

function markAt(p: Picture, { hooks, stops, labels }: SceneState, x: number, y: number): Hit | undefined {
  const stop = stops.findLast((s) => x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + STOP_H);
  if (stop) return block(p, stop.i);
  const dot = hooks.findLast((d) => Math.hypot(d.x - x, d.y - y) <= 5.5);
  if (dot) return dot.block !== undefined ? block(p, dot.block) : wire(p, dot.wire!);
  const label = labels.findLast((l) => x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + LABEL_H);
  return label && wire(p, label.i);
}

function blockAt(p: Picture, x: number, y: number): Hit | undefined {
  const b = p.blockBoxes;
  for (let i = 0; i < p.blocks.length; i++) {
    const bx = x - b[i * 4];
    const by = y - b[i * 4 + 1];
    if (bx < -REACH || by < BADGES.top || bx > b[i * 4 + 2] + REACH || by > b[i * 4 + 3]) continue;
    const { badges, pins } = p.blocks[i];
    if (by <= BADGES.bottom) {
      const badge = badges.find((d) => bx >= d.x && bx <= d.x + d.w);
      if (badge) return block(p, i, { act: badge.act });
    }
    if (by < 0 || bx < 0 || bx > b[i * 4 + 2]) continue;
    const at = pins ? pins.rows.findIndex((r) => Math.abs(by - r.y) <= PIN_ROW / 2) : -1;
    if (at < 0) return block(p, i);
    const { edge, tip } = pins!.rows[at];
    return block(p, i, { wire: edge, tip, over: { block: i, row: at } });
  }
  return undefined;
}

/** A container's title bar, else the wire here, else the inside of the container. */
function inZone(p: Picture, x: number, y: number): Hit | null {
  const z = p.zoneBoxes;
  // the innermost one here: the last one drawn
  let i = p.zones.length - 1;
  while (i >= 0 && !(x >= z[i * 4] && y >= z[i * 4 + 1] && x <= z[i * 4] + z[i * 4 + 2] && y <= z[i * 4 + 1] + z[i * 4 + 3])) i--;
  const zy = i < 0 ? 0 : y - z[i * 4 + 1];
  if (i >= 0 && zy <= HEADER_H) {
    const act = zoneButtonAt(p.zones[i], z[i * 4 + 2], x - z[i * 4], zy);
    return { id: p.zones[i].id, edge: false, over: { zone: i, act }, act };
  }
  const near = wireNear(p, x, y);
  if (near >= 0) return wire(p, near);
  return i < 0 ? null : { id: p.zones[i].id, edge: false, over: { zone: i }, body: true };
}

/** The wire nearest to the point, of two as near the one drawn last; -1: none is near enough. */
function wireNear(p: Picture, x: number, y: number): number {
  const { ids, start, points } = p.wires;
  let best = -1;
  let near = NEAR;
  for (let i = ids.length - 1; i >= 0; i--) {
    for (let q = start[i] * 2 + 2; q < start[i + 1] * 2; q += 2) {
      const ax = points[q - 2];
      const ay = points[q - 1];
      const bx = points[q];
      const by = points[q + 1];
      if ((ax < bx ? ax : bx) - near > x || (ax > bx ? ax : bx) + near < x || (ay < by ? ay : by) - near > y || (ay > by ? ay : by) + near < y) continue;
      const dx = bx - ax;
      const dy = by - ay;
      const l = dx * dx + dy * dy;
      const u = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l)) : 0;
      const d = Math.hypot(ax + dx * u - x, ay + dy * u - y);
      if (d < near) [near, best] = [d, i];
    }
  }
  return best;
}
