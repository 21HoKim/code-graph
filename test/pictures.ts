/**
 * Small pictures made by hand, for the tests of the layout: the blocks, where the test puts them for its wires or for the
 * layout to place, the wires between them, and what became of both. And what a wire costs at least, found another way
 * (`cheapest`), to hold the search to.
 */
import { HEADER_H } from '../src/webview/layout/labels';
import type { Box, FlowDir, LayoutStyle, Pt } from '../src/webview/layout/model';
import type { Obstacles } from '../src/webview/layout/obstacles';
import type { Places } from '../src/webview/layout/places';
import { ASIDE, AT_END, CONTAINER, RUN_ONLY, type Sheet } from '../src/webview/layout/sheet';
import { GAP } from '../src/webview/layout/ways';
import { holdingEnds, obstaclesOf, Wiring } from '../src/webview/layout/wires';
import { atOnce } from '../src/shared/slices';

/** A block: where it stands, what it holds when it is an open container, the row its title's pin is on. */
export interface Block extends Box {
  holds?: Blocks;
  entry?: number;
  /** Only a run found it. */
  aside?: boolean;
  /** What the program talks to outside itself. */
  outside?: boolean;
}
export type Blocks = Record<string, Block>;

/** A wire from a block to another; `row`: the pin it leaves from; `run`: only a run found it; `weight`: how much in the code it stands for. */
export interface Wire {
  from: string;
  to: string;
  row?: number;
  run?: boolean;
  weight?: number;
}

export const box = (x: number, y: number, w = 40, h = 20): Box => ({ x, y, w, h });
export const wire = (from: string, to: string, more: Partial<Wire> = {}): Wire => ({ from, to, ...more });

export interface Wired {
  sheet: Sheet;
  /** The way of each wire, in the order they were given. */
  routes: Pt[][];
  /** Where the blocks stand in the end. */
  boxes: Map<string, Box>;
  /** How much wider and taller the picture got. */
  grown: { w: number; h: number };
  /** The wires that pass through a block they should go round (`passes`): `from > to`. */
  through: string[];
}

/** Whether wire `e` passes a block: any that does not hold one of its ends, or the title bar of one that does other than straight down. */
export function passes(s: Sheet, obstacles: Obstacles, e: number, pts: readonly Pt[]): boolean {
  return pts.slice(1).some((p, k) => obstacles.crossings([pts[k], p], holdingEnds(s, e, p.x === pts[k].x), 0) > 0);
}

/** The sheet of a picture, and where its blocks stand. */
export function sheetOfPicture(blocks: Blocks, wires: readonly Wire[], style: LayoutStyle = 'circuit', dir: FlowDir = 'RIGHT') {
  const names: string[] = [];
  const all: Block[] = [];
  const parent: number[] = [];
  const add = (held: Blocks, holder: number) => {
    for (const [name, b] of Object.entries(held)) {
      parent.push(holder);
      all.push(b);
      const i = names.push(name) - 1;
      if (b.holds) add(b.holds, i);
    }
  };
  add(blocks, -1);
  const at = (name: string) => {
    const i = names.indexOf(name);
    if (i < 0) throw new Error(`no block ${name}`);
    return i;
  };
  const sheet: Sheet = {
    style,
    dir,
    parent: Int32Array.from(parent),
    kind: Uint8Array.from(all, (b) => (b.holds ? CONTAINER : 0) | (b.aside ? ASIDE : 0) | (b.outside ? AT_END : 0)),
    w: Float64Array.from(all, (b) => b.w),
    h: Float64Array.from(all, (b) => b.h),
    entry: Float64Array.from(all, (b) => b.entry ?? NaN),
    src: Int32Array.from(wires, (w) => at(w.from)),
    dst: Int32Array.from(wires, (w) => at(w.to)),
    host: Int32Array.from(wires, (w) => holderOf(parent, at(w.from), at(w.to))),
    weight: Uint32Array.from(wires, (w) => w.weight ?? 1),
    row: Float64Array.from(wires, (w) => w.row ?? NaN),
    way: Uint8Array.from(wires, (w) => (w.run ? RUN_ONLY : 0)),
  };
  return { sheet, names, boxes: Float64Array.from(all.flatMap((b) => [b.x, b.y, b.w, b.h])) };
}

/** The innermost container around both of two blocks; -1: none is. */
function holderOf(parent: readonly number[], a: number, b: number): number {
  const around = new Set<number>();
  for (let c = parent[a]; c >= 0; c = parent[c]) around.add(c);
  let c = parent[b];
  while (c >= 0 && !around.has(c)) c = parent[c];
  return c;
}

/**
 * Blocks close together, few in line with the next, and many wires in every direction between them: room made for some
 * takes it from others, so it is made in rounds.
 */
export function crowded(seed: number) {
  const any = made(seed);
  const [columns, rows] = [6, 8];
  const name = () => `${any(0, columns - 1)}.${any(0, rows - 1)}`;
  const blocks: Blocks = {};
  for (let c = 0; c < columns; c++) for (let r = 0; r < rows; r++) blocks[`${c}.${r}`] = box(100 * c + 7 * any(0, 3), 40 * r + 5 * any(0, 3), 60 + 5 * any(0, 4), 24);
  const wires = Array.from({ length: 240 }, () => wire(name(), name())).filter(({ from, to }) => from !== to);
  return sheetOfPicture(blocks, wires);
}

/** Draws the wires of a picture. */
export function wired(blocks: Blocks, wires: readonly Wire[], style: LayoutStyle = 'circuit', dir: FlowDir = 'RIGHT'): Wired {
  const { sheet, names, boxes } = sheetOfPicture(blocks, wires, style, dir);
  const size = { width: 0, height: 0 };
  const routes = atOnce(new Wiring(sheet, boxes, size).draw());
  const obstacles = obstaclesOf(sheet, boxes);
  return {
    sheet,
    routes,
    boxes: new Map(names.map((name, i) => [name, box(boxes[4 * i], boxes[4 * i + 1], boxes[4 * i + 2], boxes[4 * i + 3])])),
    grown: { w: size.width, h: size.height },
    through: wires.filter((_, e) => passes(sheet, obstacles, e, routes[e])).map((w) => `${w.from} > ${w.to}`),
  };
}

/** Somewhere for every block of a sheet to stand, whatever its wires are: what a container holds is in rows, about as many as there are blocks in one. */
export function inRows(s: Sheet): Places {
  const n = s.parent.length;
  const boxes = new Float64Array(4 * n);
  const held = Array.from({ length: n + 1 }, (): number[] => []);
  s.parent.forEach((p, i) => held[p < 0 ? n : p].push(i));
  /** Puts `list` in rows from `left`, `top` on; returns how far they reach. */
  const place = (list: readonly number[], left: number, top: number): [number, number] => {
    const inRow = Math.ceil(Math.sqrt(list.length));
    let [x, y, far, low] = [left, top, left, top];
    list.forEach((i, k) => {
      if (k && k % inRow === 0) [x, y] = [left, low + 20];
      boxes.set([x, y], 4 * i);
      x += boxes[4 * i + 2] + 64;
      [far, low] = [Math.max(far, x - 64), Math.max(low, y + boxes[4 * i + 3])];
    });
    return [far, low];
  };
  // a container comes before what it holds: from the inside out for the sizes, from the outside in for the places
  for (let i = n - 1; i >= 0; i--) {
    const [w, h] = held[i].length ? place(held[i], 24, HEADER_H + 20) : [0, 0];
    boxes.set([Math.max(s.w[i], w + 24), Math.max(s.h[i], h + 20)], 4 * i + 2);
  }
  const [width, height] = place(held[n], 0, 0);
  for (let i = 0; i < n; i++) if (s.parent[i] >= 0) for (const q of [0, 1]) boxes[4 * i + q] += boxes[4 * s.parent[i] + q];
  return { boxes, column: new Int32Array(n).fill(-1), width, height };
}

/** What a turn counts as, in length, and how much more the way out of the box the two blocks span counts (src/webview/layout/nets.ts TURN_COST, OUT). */
export const TURN = 60;
export const OUT = 2;

/** The box that blocks span. */
export function around(...blocks: readonly Box[]): Box {
  const [x, y] = [Math.min(...blocks.map((b) => b.x)), Math.min(...blocks.map((b) => b.y))];
  return { x, y, w: Math.max(...blocks.map((b) => b.x + b.w)) - x, h: Math.max(...blocks.map((b) => b.y + b.h)) - y };
}

/** How far out of a box a place is. */
const outOf = (b: Box, p: Pt): number => Math.max(0, b.x - p.x, p.x - b.x - b.w) + Math.max(0, b.y - p.y, p.y - b.y - b.h);

/** What a way of square turns costs: its length, the turns, and how far it goes out of `span`, the box its two blocks span. */
export function costOf(pts: readonly Pt[], span: Box): number {
  const out = pts.slice(1).reduce((sum, p, k) => sum + Math.max(0, outOf(span, p) - outOf(span, pts[k])), 0);
  return lengthOf(pts) + TURN * (pts.length - 2) + OUT * out;
}

export function lengthOf(pts: readonly Pt[]): number {
  return pts.slice(1).reduce((sum, p, k) => sum + Math.abs(p.x - pts[k].x) + Math.abs(p.y - pts[k].y), 0);
}

/**
 * The cheapest way there is for one wire, from `from` (out of a right side) to `to` (into a left one) round `blocks`:
 * Dijkstra's search over every line along a side of a block, as simple as it gets. `span`: the box the two blocks span;
 * `through`: the containers among them it may pass, their title bars straight down alone. Undefined: there is no way.
 */
export function cheapest(from: Pt, to: Pt, span: Box, blocks: readonly Box[], through: ReadonlySet<Box> = new Set()): Pt[] | undefined {
  const closed = blocks.filter((b) => !through.has(b));
  const walls = { down: closed, across: [...closed, ...[...through].map(titleOf)] };
  const lines = (places: number[]) => [...new Set(places)].sort((a, b) => a - b);
  const xs = lines([from.x + GAP, to.x - GAP, ...blocks.flatMap((b) => [b.x - GAP, b.x + b.w + GAP])]);
  const ys = lines([from.y, to.y, ...[...blocks, ...walls.across].flatMap((b) => [b.y - GAP, b.y + b.h + GAP])]);
  const free = (a: Pt, b: Pt) =>
    !walls[a.x === b.x ? 'down' : 'across'].some((w) => Math.max(a.x, b.x) > w.x + 0.5 && Math.min(a.x, b.x) < w.x + w.w - 0.5 && Math.max(a.y, b.y) > w.y + 0.5 && Math.min(a.y, b.y) < w.y + w.h - 0.5);
  // a state: a crossing of two lines, come to along the one across (0) or down (1)
  const state = (i: number, j: number, down: number) => 2 * (i * ys.length + j) + down;
  const placeOf = (s: number): [i: number, j: number, down: number] => [Math.floor((s >> 1) / ys.length), (s >> 1) % ys.length, s & 1];
  const cost = new Float64Array(2 * xs.length * ys.length).fill(Infinity);
  const done = new Uint8Array(cost.length);
  const back = new Int32Array(cost.length).fill(-1);
  const start = state(xs.indexOf(from.x + GAP), ys.indexOf(from.y), 0);
  const end = state(xs.indexOf(to.x - GAP), ys.indexOf(to.y), 0);
  if (!free(from, { x: from.x + GAP, y: from.y }) || !free({ x: to.x - GAP, y: to.y }, to)) return undefined;
  cost[start] = 0;
  const open = new Set([start]);
  while (open.size) {
    const s = [...open].reduce((a, b) => (cost[b] < cost[a] ? b : a));
    open.delete(s);
    done[s] = 1;
    if (s === end) break;
    const [i, j, down] = placeOf(s);
    const go = (to: number, more: number) => {
      if (done[to] || cost[s] + more >= cost[to]) return;
      cost[to] = cost[s] + more;
      back[to] = s;
      open.add(to);
    };
    go(state(i, j, 1 - down), TURN);
    for (const way of [-1, 1]) {
      const [p, q] = down ? [i, j + way] : [i + way, j];
      if (p < 0 || q < 0 || p >= xs.length || q >= ys.length || !free({ x: xs[i], y: ys[j] }, { x: xs[p], y: ys[q] })) continue;
      // out of a block a wire goes on, and into the other it comes from in front of it
      if ((s === start && way < 0) || (state(p, q, down) === end && way < 0)) continue;
      const [here, there] = [{ x: xs[i], y: ys[j] }, { x: xs[p], y: ys[q] }];
      go(state(p, q, down), lengthOf([here, there]) + OUT * Math.max(0, outOf(span, there) - outOf(span, here)));
    }
  }
  if (!done[end]) return undefined;
  // the corners alone: where it changes from one line to the other
  const corners: Pt[] = [];
  for (let s = end; back[s] >= 0; s = back[s]) {
    const [i, j, down] = placeOf(s);
    if (placeOf(back[s])[2] !== down) corners.unshift({ x: xs[i], y: ys[j] });
  }
  return [from, ...corners, to];
}

/** Numbers that look random and are the same each time. */
export function made(seed: number): (from: number, to: number) => number {
  let s = seed;
  return (from, to) => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) & 0x7fffffff;
    return from + Math.floor((s / 0x80000000) * (to - from + 1));
  };
}

/** The title bar of an open container, which wires pass straight down alone. */
export const titleOf = (b: Box): Box => ({ ...b, h: Math.min(b.h, HEADER_H) });
