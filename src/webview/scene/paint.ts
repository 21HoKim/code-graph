/**
 * Draws a part of the picture on a 2D canvas, at any scale: the same shapes in the same order as they lie on each
 * other (the grid of dots, containers, wires, blocks, labels and marks), what is outside the part left out.
 *
 * `paint` is a generator: it gives way every few shapes, so that whoever runs it can stop when a frame is due and go
 * on in the next one (engine.ts).
 */
import { paintBlocks, type BlockOver, type Shown } from './blocks';
import type { Color } from './color';
import type { BlockState } from './looks';
import { drawHooks, drawLabels, type HookDot, type Stop, type WireLabel } from './marks';
import { GRID, type Prepared } from './prepared';
import { meets, place, unplace, type Ctx, type Rect, type View } from './surface';
import { drawWires } from './wires';
import { drawZone } from './zones';

/** What is selected: the blocks, containers and wires lit, everything else dimmed. */
export interface Lit {
  /** the selected block, outlined */
  node?: string;
  nodes: ReadonlySet<string>;
  edges: ReadonlySet<string>;
  /** blocks that read / write a chosen member (class panel): outlined in their own colours */
  reads?: ReadonlySet<string>;
  writes?: ReadonlySet<string>;
  /** a thread's path: its wires drawn in this colour (the thread's) */
  solo?: Color;
}

/** What is drawn with the plain picture: the selection, the heat view, the labels and marks. */
export interface SceneState {
  lit: Lit | null;
  heat: boolean;
  labels: readonly WireLabel[];
  hooks: readonly HookDot[];
  stops: readonly Stop[];
}

export const PLAIN: SceneState = { lit: null, heat: false, labels: [], hooks: [], stops: [] };

/** What is under the pointer, by its place in the picture's lists. */
export interface Over extends BlockOver {
  block?: number;
  zone?: number;
}

/** Containers drawn between two chances to give way. */
const STEP = 24;

/** Room around the picture that wires may use: the dots go on under it. */
const MARGIN = 2000;
/** Dots closer than this many pixels are paler than one step of a colour. */
const GRID_MIN_PX = 3;

/** Goes on to the end with something drawn in slices, at once. */
export function atOnce(slices: Generator<void>): void {
  while (!slices.next().done);
}

/** The part of the world a canvas shows in `part` of it (its own pixels). */
export function worldOf(v: View, part: Rect): Rect {
  return { x: (part.x - v.x) / v.k, y: (part.y - v.y) / v.k, w: part.w / v.k, h: part.h / v.k };
}

/**
 * Everything in `part` (pixels of `ctx`, which shows the world as `view` says), on a canvas that is clear there.
 * `show`: how a block is drawn, when not as the selection alone says; `over`: under the pointer.
 */
export function* paint(ctx: Ctx, c: Prepared, view: View, part: Rect, s: SceneState, show?: (i: number) => Shown, over?: Over): Generator<void> {
  const world = worldOf(view, part);
  ctx.save();
  unplace(ctx);
  ctx.beginPath();
  ctx.rect(part.x, part.y, part.w, part.h);
  ctx.clip();
  drawGrid(ctx, c, view, world);
  yield* drawZones(ctx, c, view, world, s, over);
  yield* drawWires(ctx, c, view, part, world, { lit: s.lit && s.lit.edges, solo: s.lit?.solo, heat: s.heat });
  yield* paintBlocks(ctx, c, view, part, world, show ?? ((i) => atRest(c, i, s)));
  place(ctx, view);
  drawLabels(ctx, c, view.k, world, s.labels);
  drawHooks(ctx, c, view.k, world, s.hooks, s.stops);
  ctx.restore();
}

/** The dots under everything, as a pattern made once for each scale. The canvas is not placed in the world. */
export function drawGrid(ctx: Ctx, c: Prepared, v: View, world: Rect): void {
  if (GRID * v.k < GRID_MIN_PX) return;
  const x0 = Math.max(world.x, -MARGIN);
  const y0 = Math.max(world.y, -MARGIN);
  const x1 = Math.min(world.x + world.w, c.pic.width + MARGIN);
  const y1 = Math.min(world.y + world.h, c.pic.height + MARGIN);
  if (x1 <= x0 || y1 <= y0) return;
  ctx.fillStyle = c.grid(ctx, v);
  ctx.fillRect(x0 * v.k + v.x, y0 * v.k + v.y, (x1 - x0) * v.k, (y1 - y0) * v.k);
}

function* drawZones(ctx: Ctx, c: Prepared, v: View, world: Rect, { lit }: SceneState, over?: Over): Generator<void> {
  const { zones, zoneBoxes } = c.pic;
  place(ctx, v);
  let n = 0;
  for (let i = 0; i < zones.length; i++) {
    if (!meets(zoneBoxes, i, world, 2)) continue;
    drawZone(ctx, c, i, v.k, !!lit && !lit.nodes.has(zones[i].id), over?.zone === i ? over : undefined);
    if (++n % STEP === 0) yield;
  }
}

/** The state the selection and the hooks put a block in, and a name of that state (prepared.ts keeps its paint by it). */
export function restOf(c: Prepared, i: number, { lit, stops }: SceneState): { key: string; state: BlockState; offers: boolean } {
  const { id } = c.pic.blocks[i];
  const stop = stops.length ? stops.find((s) => s.i === i) : undefined;
  const state: BlockState = !stop ? {} : stop.paused ? { paused: 0 } : { held: true };
  let key = !stop ? '' : stop.paused ? 'P' : 'H';
  if (!lit) return { key, state, offers: false };
  const selected = lit.node === id;
  const reads = !!lit.reads?.has(id);
  const writes = !!lit.writes?.has(id);
  const dim = !selected && !reads && !writes && !lit.nodes.has(id);
  key += `${dim ? 'd' : ''}${selected ? 's' : ''}${reads ? 'r' : ''}${writes ? 'w' : ''}`;
  return { key, state: { ...state, dim, selected, reads, writes }, offers: selected };
}

/** A block as the selection alone has it: no run, no pointer. */
export function atRest(c: Prepared, i: number, s: SceneState): Shown {
  const { key, state, offers } = restOf(c, i, s);
  return { i, p: c.block(i, key, state), offers };
}
