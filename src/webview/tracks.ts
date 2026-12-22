/**
 * Wire tracks: every wire of the circuit style can be followed on its own. Wires that run side by side are kept
 * WIRE_GAP apart, and every wire is kept WIRE_GAP from the blocks it passes, at every level, in every language, with
 * the full wiring (ELK's routes) and the compact one (route.ts) alike.
 *
 * Two steps, run on orthogonal routes (layout.ts `runLayout`):
 *
 *   - `makeRoom`: where a channel between blocks holds more wires than fit, the picture is cut across that channel and
 *     the far side moved on (blocks past the cut move, containers across it grow). Wires and blocks keep their order and
 *     the routes stay orthogonal. Only the wires that place the blocks are counted, so the wires only a run found never
 *     move a block: the code alone, a live run and its replay show the circuit in the same place.
 *   - `spaceWires`: each straight stretch of a wire is moved across its own direction to a track: as near as it can stay
 *     to where it was drawn, never nearer than WIRE_GAP to another wire beside it or to a block. A wire's end slides
 *     along the side of its block when that side has room (not a pin, whose row is fixed).
 *
 * Both work one direction at a time (horizontal stretches, then vertical ones): the stretches and the block edges
 * beside them are ordered across that direction, and the neighbours in that order are kept apart (separation
 * constraints found by a sweep, as in Dwyer, Marriott and Stuckey, "Fast Node Overlap Removal", 2005). `makeRoom`
 * finds where those constraints cannot all hold (longest paths through them); `spaceWires` places the stretches with
 * the constraints held, each as near as it can to where it was (the same paper's `satisfy`).
 *
 * Wires that leave one block together (the same first point) are one cable there, and so are wires that come into one
 * block together (the same last point): such stretches on the same line move as one.
 */
import type { Box, Pt } from './layout';

/** Room between two wires that run side by side, and between a wire and a block it passes. */
export const WIRE_GAP = 6;
/** Times `makeRoom` looks again for channels short of room, after cutting some: each cut stretches other wires. */
const ROOM_ROUNDS = 4;
/** Straight stretches shorter than this beside each other are a crossing, not wires running side by side. */
const SIDE_BY_SIDE = 1;
/** Weight of what does not move (block edges, the ends of a side): ordinary stretches weigh 1. */
const FIXED = 1e6;

/** What the wires run among. */
export interface Scene {
  /** Every block of the picture by id, open containers included. `makeRoom` replaces the boxes it moves. */
  boxes: Map<string, Box>;
  /** The open containers: a cut across one makes it grow. The others are leaves, which keep their size. */
  containers: ReadonlySet<string>;
  /** The height of an open container's title bar, kept clear of the wires inside it. */
  title: number;
  /** Blocks left out when choosing where to cut (those laid out apart, see layout.ts `aside`). */
  apart?: ReadonlySet<string>;
}

/** A wire whose route is in the routes map under `id`, from block `src` to block `dst`. */
export interface Wire {
  id: string;
  src: string;
  dst: string;
  /** Whether it places the blocks (`makeRoom` counts only these). */
  placing: boolean;
  /** Its first or last point is fixed where it is on its block (a pin's row). */
  fixedStart?: boolean;
  fixedEnd?: boolean;
}

type Axis = 'x' | 'y';
type Size = 'w' | 'h';
/** One direction of stretches: horizontal ones lie at a `y` (their `pos`) and run along `x`. */
interface Dir {
  pos: Axis;
  along: Axis;
  posSize: Size;
  alongSize: Size;
  horizontal: boolean;
}
const H: Dir = { pos: 'y', along: 'x', posSize: 'h', alongSize: 'w', horizontal: true };
const V: Dir = { pos: 'x', along: 'y', posSize: 'w', alongSize: 'h', horizontal: false };

/** Where a bound comes from: an edge of a box, or the end of the side a wire's end slides along. */
interface Origin {
  pos: number;
  box: string;
  kind: 'start' | 'end' | 'title' | 'side';
}

/** A straight stretch of a wire: points k and k+1 of its route. */
interface Seg {
  wire: number;
  k: number;
}

/** What is ordered across the direction: stretches moving as one (`segs`), or a fixed block edge (`origin`). */
interface Item {
  pos: number;
  lo: number;
  hi: number;
  segs?: Seg[];
  origin?: Origin;
  /** how far the stretches may move (the side their end slides along) */
  min: number;
  max: number;
  minBy?: Origin;
  maxBy?: Origin;
  placing: boolean;
}

interface Constraint {
  l: number;
  r: number;
  gap: number;
}

/** Points that repeat, or carry on in the same direction, dropped. */
function tidy(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    const prev = out[out.length - 2];
    if (prev && last && ((Math.abs(prev.x - last.x) < 0.01 && Math.abs(last.x - p.x) < 0.01) || (Math.abs(prev.y - last.y) < 0.01 && Math.abs(last.y - p.y) < 0.01)))
      out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

/** A point to a tenth of a pixel, as one number (exact for pictures up to a million pixels each way). */
const key = (p: Pt) => Math.round(p.x * 10) * 1e7 + Math.round(p.y * 10);

/**
 * The range a wire's end may slide along the side of its block, when the stretch `d` leaves that side square: the side
 * less WIRE_GAP at each corner (or its middle, on a short side).
 */
function sideRange(b: Box | undefined, p: Pt, d: Dir): [number, number] | undefined {
  if (!b) return undefined;
  const onSide = Math.abs(p[d.along] - b[d.along]) < 0.5 || Math.abs(p[d.along] - (b[d.along] + b[d.alongSize])) < 0.5;
  if (!onSide || p[d.pos] < b[d.pos] - 0.5 || p[d.pos] > b[d.pos] + b[d.posSize] + 0.5) return undefined;
  const m = Math.min(WIRE_GAP, b[d.posSize] / 2);
  return [b[d.pos] + m, b[d.pos] + b[d.posSize] - m];
}

/**
 * The stretches of one direction (of the wires `use` lets in), grouped into what moves as one, and the block edges
 * beside them; then the constraints that keep neighbours apart.
 */
function build(d: Dir, scene: Scene, routes: Map<string, Pt[]>, wires: readonly Wire[], use: (w: Wire) => boolean): { items: Item[]; cons: Constraint[] } {
  type Raw = { seg: Seg; pos: number; lo: number; hi: number; min: number; max: number; minBy?: Origin; maxBy?: Origin; start: number; end: number; placing: boolean };
  const raws: Raw[] = [];
  wires.forEach((w, i) => {
    if (!use(w)) return;
    const pts = routes.get(w.id);
    if (!pts || pts.length < 2) return;
    const n = pts.length;
    const start = key(pts[0]);
    const end = key(pts[n - 1]);
    for (let k = 0; k < n - 1; k++) {
      const p = pts[k];
      const r = pts[k + 1];
      if (Math.abs(p[d.pos] - r[d.pos]) >= 0.01 || Math.abs(p[d.along] - r[d.along]) < 0.01) continue;
      const pos = p[d.pos];
      let min = -Infinity;
      let max = Infinity;
      let minBy: Origin | undefined;
      let maxBy: Origin | undefined;
      // an end of the wire: it slides along its block's side, or stays where it is
      const ends: [boolean, string, Pt, boolean | undefined][] = [
        [k === 0, w.src, pts[0], w.fixedStart],
        [k === n - 2, w.dst, pts[n - 1], w.fixedEnd],
      ];
      for (const [is, box, at, fixed] of ends) {
        if (!is) continue;
        const range = fixed ? undefined : sideRange(scene.boxes.get(box), at, d);
        const [a, b] = range ?? [pos, pos];
        if (a > min) [min, minBy] = [a, { pos: a, box, kind: 'side' }];
        if (b < max) [max, maxBy] = [b, { pos: b, box, kind: 'side' }];
      }
      // never further than it is from where it may be
      if (min > pos) [min, minBy] = [pos, minBy && { ...minBy, pos }];
      if (max < pos) [max, maxBy] = [pos, maxBy && { ...maxBy, pos }];
      raws.push({ seg: { wire: i, k }, pos, lo: Math.min(p[d.along], r[d.along]), hi: Math.max(p[d.along], r[d.along]), min, max, minBy, maxBy, start, end, placing: w.placing });
    }
  });
  const merge = (run: Raw[]): Item => {
    const it: Item = { pos: run[0].pos, lo: Infinity, hi: -Infinity, segs: [], min: -Infinity, max: Infinity, placing: false };
    for (const r of run) {
      it.segs!.push(r.seg);
      it.lo = Math.min(it.lo, r.lo);
      it.hi = Math.max(it.hi, r.hi);
      if (r.min > it.min) [it.min, it.minBy] = [r.min, r.minBy];
      if (r.max < it.max) [it.max, it.maxBy] = [r.max, r.maxBy];
      it.placing ||= r.placing;
    }
    // ends that cannot all slide the same way stay where they are
    if (it.min > it.max) [it.min, it.max] = [it.pos, it.pos];
    return it;
  };
  // stretches of one cable on one line move as one: those leaving a block together, or coming into one together. Two
  // groups are joined only when every stretch of one shares an end with every stretch of the other it runs beside.
  const items: Item[] = [];
  const lines = new Map<number, Raw[]>();
  for (const r of raws) {
    const at = Math.round(r.pos * 10);
    (lines.get(at) ?? lines.set(at, []).get(at)!).push(r);
  }
  const beside = (x: Raw, y: Raw) => Math.min(x.hi, y.hi) - Math.max(x.lo, y.lo) > SIDE_BY_SIDE;
  const cable = (x: Raw, y: Raw) => x.start === y.start || x.end === y.end;
  for (const line of lines.values()) {
    line.sort((a, b) => a.lo - b.lo);
    const group = line.map((_, i) => [i]);
    const of = line.map((_, i) => i);
    for (let i = 0; i < line.length; i++)
      for (let j = i + 1; j < line.length && line[j].lo < line[i].hi; j++) {
        const gi = of[i];
        const gj = of[j];
        if (gi === gj || !beside(line[i], line[j]) || !cable(line[i], line[j])) continue;
        if (!group[gi].every((x) => group[gj].every((y) => !beside(line[x], line[y]) || cable(line[x], line[y])))) continue;
        for (const y of group[gj]) {
          of[y] = gi;
          group[gi].push(y);
        }
        group[gj] = [];
      }
    for (const g of group) if (g.length) items.push(merge(g.map((i) => line[i])));
  }
  // the edges of every block across this direction, and the bottom of every open container's title bar
  for (const [id, b] of scene.boxes) {
    if (!(b.w > 0 && b.h > 0)) continue;
    const lo = b[d.along];
    const hi = b[d.along] + b[d.alongSize];
    const edge = (pos: number, kind: Origin['kind']) => items.push({ pos, lo, hi, origin: { pos, box: id, kind }, min: pos, max: pos, placing: true });
    edge(b[d.pos], 'start');
    edge(b[d.pos] + b[d.posSize], 'end');
    if (d.horizontal && scene.containers.has(id) && b.h > scene.title) edge(b.y + scene.title, 'title');
  }
  return { items, cons: separations(items) };
}

/**
 * Where an item stands in the order across the direction. A wire is inside a block only when it is more than half a
 * pixel past its edge (as route.ts `through` says), so a block's near edge counts half a pixel further on and its far
 * edge (or the bottom of its title bar) half a pixel sooner: a wire on an edge is outside the block.
 */
function rankKey(it: Item): number {
  if (!it.origin) return it.pos;
  return it.origin.kind === 'start' ? it.pos + 0.5 : it.pos - 0.5;
}

/** On the same place, a far edge comes first, then the wires, then a near edge (see `rankKey`). */
function side(it: Item): number {
  if (!it.origin) return 0;
  return it.origin.kind === 'start' ? 1 : -1;
}

/** Items in order across the direction (`rankKey`, `side`, then as listed): every constraint goes from earlier to later. */
function order(items: readonly Item[]): number[] {
  const at = items.map(rankKey);
  return items.map((_, i) => i).sort((a, b) => at[a] - at[b] || side(items[a]) - side(items[b]) || a - b);
}

/**
 * The constraints between items that face each other: a sweep along the direction keeps the items it is passing in
 * order across it; an item put in faces its two neighbours, and an item taken out leaves its two neighbours facing.
 * Any two items side by side are then joined by a chain of constraints. Two block edges need none (neither moves).
 */
function separations(items: readonly Item[]): Constraint[] {
  const rank = new Int32Array(items.length);
  order(items).forEach((i, r) => (rank[i] = r));
  type Ev = { at: number; open: boolean; i: number };
  const evs: Ev[] = [];
  items.forEach((it, i) => {
    if (it.hi - it.lo <= 2 * SIDE_BY_SIDE) return;
    evs.push({ at: it.lo + SIDE_BY_SIDE, open: true, i }, { at: it.hi - SIDE_BY_SIDE, open: false, i });
  });
  // what ends where something else begins does not run beside it
  evs.sort((a, b) => a.at - b.at || (a.open === b.open ? 0 : a.open ? 1 : -1));
  const active: number[] = [];
  const out: Constraint[] = [];
  const seen = new Set<number>();
  const n = items.length;
  const face = (a: number | undefined, b: number | undefined) => {
    if (a === undefined || b === undefined) return;
    const x = items[a];
    const y = items[b];
    if (x.origin && y.origin) return;
    const id = a * n + b;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ l: a, r: b, gap: WIRE_GAP });
  };
  const at = (i: number) => {
    let lo = 0;
    let hi = active.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rank[active[mid]] < rank[i]) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  for (const e of evs) {
    const k = at(e.i);
    if (e.open) {
      active.splice(k, 0, e.i);
      face(active[k - 1], e.i);
      face(e.i, active[k + 1]);
    } else {
      active.splice(k, 1);
      face(active[k - 1], active[k]);
    }
  }
  return out;
}

/** Where a channel is short of room: `amount` more is needed between `from` and `to`. */
interface Shortage {
  from: Origin;
  to: Origin;
  amount: number;
}

/**
 * The lowest place every item can take with every constraint held, from the lowest across the direction up (longest
 * paths): where that is past an item that cannot move there, the channel between is short of room.
 */
function shortages(items: readonly Item[], cons: readonly Constraint[]): Shortage[] {
  const ins: Constraint[][] = items.map(() => []);
  for (const c of cons) ins[c.r].push(c);
  const low = new Float64Array(items.length);
  const from = new Array<Origin | undefined>(items.length);
  const out: Shortage[] = [];
  for (const i of order(items)) {
    const it = items[i];
    let need = -Infinity;
    let by: Origin | undefined;
    for (const c of ins[i]) {
      const v = low[c.l] + c.gap;
      if (v > need) [need, by] = [v, from[c.l]];
    }
    if (it.origin) {
      if (by && need > it.pos + 0.5) out.push({ from: by, to: it.origin, amount: need - it.pos });
      low[i] = it.pos;
      from[i] = it.origin;
      continue;
    }
    if (it.min > need) [need, by] = [it.min, it.minBy];
    if (by && it.maxBy && need > it.max + 0.5) {
      out.push({ from: by, to: it.maxBy, amount: need - it.max });
      need = it.max;
    }
    low[i] = need;
    from[i] = by;
  }
  return out;
}

/**
 * Places the items with every constraint held, each as near as it can be to where it is (weighted least squares; the
 * fixed ones barely move): items pushed together form blocks that move as one, at the weighted mean of where their
 * members would be. Dwyer, Marriott and Stuckey's `satisfy`.
 */
function satisfy(items: readonly Item[], cons: readonly Constraint[]): Float64Array {
  type Var = { want: number; weight: number; block: number; off: number };
  const vars: Var[] = items.map((it, i) => ({ want: it.pos, weight: it.origin || it.min === it.max ? FIXED : 1, block: i, off: 0 }));
  const ins: Constraint[][] = items.map(() => []);
  for (const c of cons) ins[c.r].push(c);
  // the bounds of a stretch, as fixed variables of their own: just before (a minimum) or after (a maximum) it in order
  const sequence: number[] = [];
  const bound = (want: number) => {
    ins.push([]);
    return vars.push({ want, weight: FIXED, block: vars.length, off: 0 }) - 1;
  };
  for (const i of order(items)) {
    const it = items[i];
    const free = !it.origin && it.min < it.max;
    if (free && it.min > -Infinity) {
      const b = bound(it.min);
      ins[i].push({ l: b, r: i, gap: 0 });
      sequence.push(b);
    }
    sequence.push(i);
    if (free && it.max < Infinity) {
      const b = bound(it.max);
      ins[b].push({ l: i, r: b, gap: 0 });
      sequence.push(b);
    }
  }
  type Block = { members: number[]; wsum: number; wd: number; posn: number };
  const blocks: Block[] = vars.map((v, i) => ({ members: [i], wsum: v.weight, wd: v.weight * v.want, posn: v.want }));
  const place = (i: number) => blocks[vars[i].block].posn + vars[i].off;
  for (const v of sequence) {
    let b = vars[v].block;
    for (;;) {
      // the most violated constraint coming into this block from another
      let worst: Constraint | undefined;
      let most = 1e-6;
      for (const m of blocks[b].members)
        for (const c of ins[m]) {
          if (vars[c.l].block === b) continue;
          const over = place(c.l) + c.gap - place(c.r);
          if (over > most) [most, worst] = [over, c];
        }
      if (!worst) break;
      // this block joins the block on the left of that constraint, the constraint just held
      const into = vars[worst.l].block;
      const shift = vars[worst.l].off + worst.gap - vars[worst.r].off;
      const left = blocks[into];
      for (const m of blocks[b].members) {
        vars[m].off += shift;
        vars[m].block = into;
        left.members.push(m);
        left.wsum += vars[m].weight;
        left.wd += vars[m].weight * (vars[m].want - vars[m].off);
      }
      blocks[b].members = [];
      left.posn = left.wd / left.wsum;
      b = into;
    }
  }
  const out = new Float64Array(items.length);
  for (let i = 0; i < items.length; i++) out[i] = place(i);
  return out;
}

/** Moves every stretch of `it` to `to` across the direction: its two points, and so its ends along their sides. */
function moveTo(d: Dir, it: Item, to: number, routes: Map<string, Pt[]>, wires: readonly Wire[]): void {
  for (const s of it.segs ?? []) {
    const pts = routes.get(wires[s.wire].id)!;
    for (const j of [s.k, s.k + 1]) pts[j] = d.horizontal ? { x: pts[j].x, y: to } : { x: to, y: pts[j].y };
  }
}

/** What the layout lends the two steps. */
export interface Hooks {
  /** Draws again the wires a cut left broken (their routes are deleted). */
  redraw(ids: ReadonlySet<string>): void;
  /** How many blocks a route passes through, apart from those holding its ends (a plain function, kept apart). */
  crossings?: (id: string, pts: readonly Pt[]) => number;
  /** Blocks moved: whatever was worked out from where they stood (`crossings`) is to be worked out again. */
  moved?(): void;
}

/** A copy of every route, its points that repeat or carry on in the same direction dropped. */
function tidyAll(routes: Map<string, Pt[]>, wires: readonly Wire[]): void {
  for (const w of wires) {
    const pts = routes.get(w.id);
    if (pts) routes.set(w.id, tidy(pts.map((p) => ({ x: p.x, y: p.y }))));
  }
}

/**
 * The stretches of one direction (of the wires `use` lets in) to their tracks. A move that would take a wire through
 * more blocks is not made: where there is no room for all (wires only a run found), a wire stays nearer than WIRE_GAP.
 */
function spacePass(
  d: Dir,
  scene: Scene,
  routes: Map<string, Pt[]>,
  wires: readonly Wire[],
  use: (w: Wire) => boolean,
  hooks?: Hooks,
  built = build(d, scene, routes, wires, use),
): void {
  const { items, cons } = built;
  const at = satisfy(items, cons);
  const crossings = hooks?.crossings;
  // the blocks passed by the stretches that move and those either side of them (which grow or shrink)
  const passed = (it: Item) => {
    let n = 0;
    for (const s of it.segs!) {
      const id = wires[s.wire].id;
      const pts = routes.get(id)!;
      n += crossings!(id, pts.slice(Math.max(0, s.k - 1), s.k + 3));
    }
    return n;
  };
  items.forEach((it, i) => {
    if (!it.segs || Math.abs(at[i] - it.pos) <= 0.01) return;
    const was = crossings ? passed(it) : 0;
    moveTo(d, it, Math.round(at[i] * 10) / 10, routes, wires);
    if (crossings && passed(it) > was) moveTo(d, it, it.pos, routes, wires);
  });
}

/**
 * Every stretch of every wire to a track: WIRE_GAP from the wires beside it and from the blocks it passes, as near as
 * it can be to where it was drawn. Horizontal stretches first, then vertical ones, twice: moving one direction
 * lengthens or shortens the other. `routes` is changed in place.
 */
export function spaceWires(scene: Scene, routes: Map<string, Pt[]>, wires: readonly Wire[], hooks?: Hooks): void {
  tidyAll(routes, wires);
  for (const d of [H, V, H, V]) spacePass(d, scene, routes, wires, () => true, hooks);
  for (const w of wires) {
    const pts = routes.get(w.id);
    if (pts) routes.set(w.id, tidy(pts));
  }
}

/**
 * Where a cut at `c` across the direction moves an edge or side bound: a leaf moves whole when its middle is past the
 * cut, a container moves when it starts past the cut and grows when it is across it. True when it moves.
 */
function moves(o: Origin, c: number, scene: Scene, d: Dir): boolean {
  const b = scene.boxes.get(o.box);
  if (!b) return o.pos >= c;
  if (!scene.containers.has(o.box)) return b[d.pos] + b[d.posSize] / 2 >= c;
  return o.kind === 'end' ? b[d.pos] + b[d.posSize] >= c : b[d.pos] >= c;
}

/** The last place a cut may go and still move `o` (it moves for every cut at or before this). */
function movesUntil(o: Origin, scene: Scene, d: Dir): number {
  const b = scene.boxes.get(o.box);
  if (!b) return o.pos;
  if (!scene.containers.has(o.box)) return b[d.pos] + b[d.posSize] / 2;
  return o.kind === 'end' ? b[d.pos] + b[d.posSize] : b[d.pos];
}

/**
 * Cuts the picture across the direction at each of `cuts` and moves what is past a cut on by its `by`: blocks and
 * containers as `moves` says, route points past it, and a wire's end with its leaf. Returns the wires whose route no
 * longer holds (a straight wire between a leaf that moved and one that did not): they are drawn again.
 */
function cutAcross(d: Dir, cuts: readonly { at: number; by: number }[], scene: Scene, routes: Map<string, Pt[]>, wires: readonly Wire[]): Set<string> {
  const at = cuts.map((c) => c.at).sort((a, b) => a - b);
  const sum = [0];
  for (const c of [...cuts].sort((a, b) => a.at - b.at)) sum.push(sum[sum.length - 1] + c.by);
  /** How far a point at `v` moves: the cuts at or before it. */
  const shift = (v: number) => {
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid] <= v) lo = mid + 1;
      else hi = mid;
    }
    return sum[lo];
  };
  const leafShift = new Map<string, number>();
  for (const [id, b] of scene.boxes) {
    const start = b[d.pos];
    const end = start + b[d.posSize];
    if (scene.containers.has(id)) {
      const s0 = shift(start);
      const grow = shift(end) - s0;
      if (s0 || grow) scene.boxes.set(id, { ...b, [d.pos]: start + s0, [d.posSize]: b[d.posSize] + grow });
    } else {
      const s0 = shift(start + b[d.posSize] / 2);
      leafShift.set(id, s0);
      if (s0) scene.boxes.set(id, { ...b, [d.pos]: start + s0 });
    }
  }
  const broken = new Set<string>();
  for (const w of wires) {
    const pts = routes.get(w.id);
    if (!pts || pts.length < 2) continue;
    const n = pts.length;
    const was = pts.map((p) => p[d.pos]);
    for (let k = 0; k < n; k++) {
      const by = shift(was[k]);
      if (by) pts[k] = { ...pts[k], [d.pos]: was[k] + by };
    }
    // a wire's end goes with its leaf, and the stretch leaving it square goes along
    const follow = (end: number, next: number, box: string) => {
      const leaf = leafShift.get(box);
      if (leaf === undefined) return;
      const diff = leaf - shift(was[end]);
      if (!diff) return;
      pts[end] = { ...pts[end], [d.pos]: pts[end][d.pos] + diff };
      if (Math.abs(was[end] - was[next]) > 0.01) return;
      // a straight wire between two blocks: its other end cannot follow
      if (n === 2) broken.add(w.id);
      else pts[next] = { ...pts[next], [d.pos]: pts[end][d.pos] };
    };
    follow(0, 1, w.src);
    follow(n - 1, n - 2, w.dst);
  }
  return broken;
}

/** Places across the direction that leaves straddle, sorted by where they start and where they end. */
interface Straddle {
  starts: number[];
  ends: number[];
}

/** How many leaves straddle `c` (start before it, end after it). */
function straddling(s: Straddle, c: number): number {
  const below = (list: number[], v: number, inclusive: boolean) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (inclusive ? list[mid] <= v : list[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return below(s.starts, c, false) - below(s.ends, c, true);
}

/** The place in (lo, hi] that the fewest leaves straddle (their wires' ends need care there), nearest the middle. */
function quietest(lo: number, hi: number, s: Straddle): number {
  const marks = [hi];
  for (const list of [s.starts, s.ends])
    for (const v of list) {
      if (v > hi) break;
      if (v > lo) marks.push(v);
    }
  marks.sort((a, b) => a - b);
  const middle = (lo + hi) / 2;
  let best = hi;
  let fewest = straddling(s, hi);
  let prev = lo;
  for (const m of marks) {
    // just at a mark, or halfway to the mark before
    for (const c of [m, (prev + m) / 2]) {
      const n = straddling(s, c);
      if (n < fewest || (n === fewest && Math.abs(c - middle) < Math.abs(best - middle))) [best, fewest] = [c, n];
    }
    prev = m;
  }
  return best;
}

/**
 * Wires' ends that cannot all have a place of their own on a side of a leaf (more of them than the side has room for
 * at WIRE_GAP) are joined there: those leaving it become one cable, and those coming into it another, beside it.
 */
function joinEnds(d: Dir, box: string, scene: Scene, routes: Map<string, Pt[]>, wires: readonly Wire[]): void {
  const b = scene.boxes.get(box);
  if (!b) return;
  type End = { pts: Pt[]; end: number; next: number; out: boolean };
  const sides = new Map<number, End[]>();
  for (const w of wires) {
    const pts = routes.get(w.id);
    if (!pts || pts.length < 2 || w.src === w.dst) continue;
    const n = pts.length;
    for (const e of [
      { end: 0, next: 1, out: true, owner: w.src, fixed: w.fixedStart },
      { end: n - 1, next: n - 2, out: false, owner: w.dst, fixed: w.fixedEnd },
    ]) {
      // an end that leaves its side square, and may move along it
      if (e.owner !== box || e.fixed || !sideRange(b, pts[e.end], d) || Math.abs(pts[e.end][d.pos] - pts[e.next][d.pos]) > 0.01) continue;
      const side = Math.round(pts[e.end][d.along]);
      (sides.get(side) ?? sides.set(side, []).get(side)!).push({ pts, end: e.end, next: e.next, out: e.out });
    }
  }
  const mid = b[d.pos] + b[d.posSize] / 2;
  for (const ends of sides.values()) {
    const both = ends.some((e) => e.out) && ends.some((e) => !e.out);
    for (const e of ends) {
      const to = mid + (both ? (e.out ? -WIRE_GAP / 2 : WIRE_GAP / 2) : 0);
      for (const j of [e.end, e.next]) e.pts[j] = { ...e.pts[j], [d.pos]: to };
    }
  }
}

/**
 * Room where `short` says it lacks, across direction `d`: cuts widening the channels (see `cutAcross`), and the ends
 * on a side of a leaf short of room joined (see `joinEnds`). Adds what the picture grew by to `grown`; true when
 * anything changed.
 */
function widen(d: Dir, short: Shortage[], scene: Scene, routes: Map<string, Pt[]>, wires: readonly Wire[], hooks: Hooks, grown: { w: number; h: number }): boolean {
  const leaves: Straddle = { starts: [], ends: [] };
  for (const [id, b] of scene.boxes)
    if (!scene.containers.has(id) && !scene.apart?.has(id)) {
      leaves.starts.push(b[d.pos]);
      leaves.ends.push(b[d.pos] + b[d.posSize]);
    }
  leaves.starts.sort((a, b) => a - b);
  leaves.ends.sort((a, b) => a - b);
  const cuts: { at: number; by: number }[] = [];
  const joined = new Set<string>();
  for (const s of [...short].sort((a, b) => b.amount - a.amount)) {
    // a cut between the two that keeps `from` where it is and moves `to` on
    const lo = Math.max(s.from.pos, movesUntil(s.from, scene, d));
    const hi = Math.min(s.to.pos, movesUntil(s.to, scene, d));
    const by = Math.ceil(s.amount);
    const fits = (c: number) => c > lo && c <= hi && !moves(s.from, c, scene, d) && moves(s.to, c, scene, d);
    const shared = cuts.find((x) => fits(x.at));
    if (shared) shared.by = Math.max(shared.by, by);
    else if (hi > lo) {
      const at = quietest(lo, hi, leaves);
      if (fits(at)) cuts.push({ at, by });
    } else if (s.from.box === s.to.box && s.from.kind === 'side' && s.to.kind === 'side') joined.add(s.from.box);
  }
  for (const box of joined) joinEnds(d, box, scene, routes, wires);
  if (cuts.length) {
    const broken = cutAcross(d, cuts, scene, routes, wires);
    for (const c of cuts) grown[d.horizontal ? 'h' : 'w'] += c.by;
    hooks.moved?.();
    if (broken.size) hooks.redraw(broken);
    tidyAll(routes, wires);
  }
  return cuts.length > 0 || joined.size > 0;
}

/**
 * Room for every wire that places the blocks: where a channel or the side of a leaf is short of room, it is widened
 * (see `widen`). The wires that place the blocks are put on their tracks as it goes (`spacePass`), since moving the
 * stretches of one direction lengthens those of the other; a few rounds, until every channel has room. Returns how
 * much wider and taller the picture got.
 */
export function makeRoom(scene: Scene, routes: Map<string, Pt[]>, wires: readonly Wire[], hooks: Hooks): { w: number; h: number } {
  const grown = { w: 0, h: 0 };
  const placing = (w: Wire) => w.placing;
  tidyAll(routes, wires);
  for (let round = 0; round < ROOM_ROUNDS; round++) {
    let changed = false;
    for (const d of [H, V]) {
      const built = build(d, scene, routes, wires, placing);
      const short = shortages(built.items, built.cons);
      const widened = short.length > 0 && widen(d, short, scene, routes, wires, hooks, grown);
      changed ||= widened;
      spacePass(d, scene, routes, wires, placing, hooks, widened ? undefined : built);
    }
    if (!changed) break;
  }
  return grown;
}
