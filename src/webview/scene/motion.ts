/**
 * Opening and closing blocks without a jump: every block and container slides and resizes from where it was to where
 * the new layout puts it, in the spirit of macOS window animations.
 *
 *   - what stays moves from its old box to its new one;
 *   - what appears (the contents of a block being opened) starts inside its nearest container's old box, grows with it
 *     and fades in a little later;
 *   - what disappears (the contents of a container being closed) shrinks into its nearest container's new box and
 *     fades out first;
 *   - a block that becomes a container (or the reverse) cross-fades between the two shapes while it resizes;
 *   - the wires of the picture before fade out first, those of the new one come in at the end.
 *
 * This file works out what moves where, and how far it is at a time; slide.ts draws it. Boxes are in the world of
 * the new picture: the old ones are taken through the change of view, so what keeps its place on screen does not move.
 */
import type { Box } from '../layout/model';
import type { Picture } from './picture';

/** The map that takes box `to` onto box `from`: p ↦ p·s + t. */
export interface Fit {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

export function fitOnto(to: Box, from: Box): Fit {
  const sx = from.w / Math.max(1, to.w);
  const sy = from.h / Math.max(1, to.h);
  return { sx, sy, tx: from.x - to.x * sx, ty: from.y - to.y * sy };
}

export function applyFit(f: Fit, b: Box): Box {
  return { x: b.x * f.sx + f.tx, y: b.y * f.sy + f.ty, w: b.w * f.sx, h: b.h * f.sy };
}

/** One block or container on its way. */
export interface Track {
  /** drawn as the picture before had it (it goes), or as the new one has it */
  old: boolean;
  /** its place in that picture's list */
  i: number;
  from: Box;
  to: Box;
  /** comes in or goes out; else it stays */
  fade?: 'in' | 'out';
  /** comes in a little after its container starts to grow */
  late?: boolean;
}

/** All that is on its way, in the order it is drawn: what goes under what stays, among the containers and the blocks. */
export interface Motion {
  zones: Track[];
  blocks: Track[];
}

/** About as long as a macOS window animation; a bigger change takes a little longer, up to a limit. */
export function durationFor(shapes: number): number {
  return Math.round(Math.min(340, 250 + shapes / 10));
}

/** How long what appears waits, and how long the new wires take to come in once everything is in its place (ms). */
const LATE_MS = 60;
export const WIRES_MS = 160;
/** How long the old wires take to go (ms). */
const OLD_WIRES_MS = 100;
/** Of the move, the part in which what disappears has faded. */
const GONE_BY = 0.6;
/** More blocks and containers than this: containers move, new blocks inside them only fade. */
const MANY = 400;

interface Side {
  pic: Picture;
  /** in the world of the new picture */
  at: Map<string, { zone: boolean; box: Box }>;
}

function sideOf(pic: Picture, world?: Fit): Side {
  const at: Side['at'] = new Map();
  const add = (list: readonly { id: string }[], boxes: Float32Array, zone: boolean) =>
    list.forEach(({ id }, i) => {
      const box = { x: boxes[i * 4], y: boxes[i * 4 + 1], w: boxes[i * 4 + 2], h: boxes[i * 4 + 3] };
      at.set(id, { zone, box: world ? applyFit(world, box) : box });
    });
  add(pic.zones, pic.zoneBoxes, true);
  add(pic.blocks, pic.blockBoxes, false);
  return { pic, at };
}

/** How the nearest container of a shape that both pictures have goes from `own` to `other`. */
function carrier(own: Side, other: Side): (zone: boolean, i: number) => Fit | undefined {
  const { zones, zoneIn, blockIn } = own.pic;
  const known = new Map<number, Fit | undefined>();
  const via = (z: number): Fit | undefined => {
    if (z < 0) return undefined;
    if (known.has(z)) return known.get(z);
    const there = other.at.get(zones[z].id);
    const fit = there ? fitOnto(own.at.get(zones[z].id)!.box, there.box) : via(zoneIn[z]);
    known.set(z, fit);
    return fit;
  };
  return (zone, i) => via((zone ? zoneIn : blockIn)[i]);
}

const same = (a: Box, b: Box) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5;

/**
 * What moves from picture `was` to picture `now`; undefined when nothing does. `world` takes the old picture's world
 * to the new one's; moves longer than `maxMove` cross-fade instead of crossing the screen.
 */
export function planMotion(was: Picture, now: Picture, world: Fit, maxMove: number): Motion | undefined {
  const before = sideOf(was, world);
  const after = sideOf(now);
  const into = carrier(after, before);
  const out = carrier(before, after);
  const many = after.at.size > MANY;
  const motion: Motion = { zones: [], blocks: [] };
  let moved = false;
  const appear = (zone: boolean, i: number, id: string) => {
    const to = after.at.get(id)!.box;
    const old = before.at.get(id);
    let from = old?.box;
    let fade = !old || old.zone !== zone;
    if (!from && (zone || !many)) {
      const fit = into(zone, i);
      if (fit) from = applyFit(fit, to);
    }
    if (from && Math.hypot(from.x - to.x, from.y - to.y) > maxMove) {
      from = undefined;
      fade = true;
    }
    if (!from || same(from, to)) from = to;
    if (fade || from !== to) moved = true;
    (zone ? motion.zones : motion.blocks).push({ old: false, i, from, to, ...(fade ? { fade: 'in' as const, late: !old } : {}) });
  };
  const vanish = (zone: boolean, i: number, id: string) => {
    const next = after.at.get(id);
    if (next?.zone === zone) return;
    const from = before.at.get(id)!.box;
    const fit = next ? undefined : out(zone, i);
    moved = true;
    (zone ? motion.zones : motion.blocks).push({ old: true, i, from, to: next?.box ?? (fit ? applyFit(fit, from) : from), fade: 'out' });
  };
  now.zones.forEach((z, i) => appear(true, i, z.id));
  was.zones.forEach((z, i) => vanish(true, i, z.id));
  was.blocks.forEach((b, i) => vanish(false, i, b.id));
  now.blocks.forEach((b, i) => appear(false, i, b.id));
  return moved ? motion : undefined;
}

/** Decelerating, no bounce: the curve `cubic-bezier(0.2, 0, 0, 1)`. */
export function ease(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  // x(s) = 0.6·s·(1−s)² + s³ rises with s: halved in on
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const s = (lo + hi) / 2;
    if (0.6 * s * (1 - s) * (1 - s) + s * s * s < t) lo = s;
    else hi = s;
  }
  const s = (lo + hi) / 2;
  return 3 * s * s * (1 - s) + s * s * s;
}

/** How far everything is `ms` into a move that takes `total` ms. */
export interface Moment {
  /** of what stays */
  move: number;
  /** of what appears: its place and how much of it is there */
  late: number;
  /** of what disappears: its place, and how much of it is still there */
  gone: number;
  /** of the old wires, still there; of the new ones, there already (0–1) */
  oldWires: number;
  newWires: number;
  over: boolean;
}

export function momentAt(ms: number, total: number): Moment {
  const move = ease(ms / total);
  const wires = Math.min(1, Math.max(0, (ms - total) / WIRES_MS));
  return {
    move,
    late: ease((ms - LATE_MS) / total),
    gone: Math.min(1, move / GONE_BY),
    oldWires: Math.max(0, 1 - ms / OLD_WIRES_MS),
    newWires: 1 - (1 - wires) * (1 - wires),
    over: ms >= total + WIRES_MS,
  };
}
