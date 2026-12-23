/**
 * Where the blocks stand. The picture is a circuit the signal flows through, from the left to the right (from the top
 * down on a tall screen), and so is what each container in it holds. The wires are drawn afterwards, around the blocks
 * (wires.ts): here they only count for where these should stand.
 *
 * Container by container (frames.ts), in three steps:
 *
 *   - layers.ts: which blocks come before which, so that most wires lead on the way the signal flows;
 *   - columns.ts: how the layers are set side by side, so that the picture fits its place;
 *   - rows.ts: in which order the blocks of a column stand and how far down, so that few wires cross and most run
 *     straight.
 *
 * What a container holds and what is around it depend on each other: how large it is and where wires leave it on the one
 * side, where these want to go on the other. So the rows are gone over from the inside out, each container then being a
 * block with a size in the one around it, and from the outside in, each being told where its wires go on, in turn.
 * Blocks that no wire goes to stand in rows of their own, below the others.
 */
import { columnsOf, type Columns, type Spacing } from './columns';
import { framesOf, NONE, type Frame, type Ports } from './frames';
import { HEADER_H } from './labels';
import { WIRE_GAP } from './lanes';
import { layersOf } from './layers';
import type { FlowDir, LayoutStyle } from './model';
import { Rows } from './rows';
import { ASIDE, AT_END, type Sheet } from './sheet';
import { GAP } from './ways';

/** Room around what a container holds, beside and below; above it, under the title bar. */
const PAD = 14;
const PAD_TOP = HEADER_H + 10;
/** Room between the circuit and the blocks only a run found. */
const APART_GAP = 36;
/** Times the rows are gone over from the outside in and back out: more changes little. */
const ROUNDS = 2;
/** How wide what a container holds should be for its height: a little less than the screen is, title bars and wires take their room. */
const SHAPE: Record<FlowDir, number> = { RIGHT: 1.3, DOWN: 0.7 };
/** Up to which size its shape does not matter: the whole picture is seen at once then, and a container is small beside others. */
const ROOM = { picture: 800, container: 200 };

/** Room between the blocks. Two that stand one below the other have one line for wires between them, in the middle (ways.ts). */
const SPACING: Record<LayoutStyle, Spacing> = {
  circuit: { columns: 48, blocks: 2 * GAP, beside: GAP, rows: WIRE_GAP },
  network: { columns: 56, blocks: 28, beside: GAP, rows: WIRE_GAP },
};

/** A frame as it is being placed. */
interface Placed {
  frame: Frame;
  columns: Columns;
  rows: Rows;
  /** The blocks in no net. */
  loose: number[];
}

/** Places the blocks of a sheet, with a chance to give way after every container. */
export class Placing {
  private readonly frames: Frame[];
  private readonly ports: Ports;
  /** The size of every block so far, and the same along the flow and across it. */
  private readonly w: Float64Array;
  private readonly h: Float64Array;
  private readonly along: Float64Array;
  private readonly across: Float64Array;
  private readonly spacing: Spacing;
  /** By frame, those that hold anything. */
  private readonly placed = new Map<number, Placed>();

  constructor(private readonly s: Sheet) {
    ({ frames: this.frames, ports: this.ports } = framesOf(s));
    [this.w, this.h] = [s.w.slice(), s.h.slice()];
    [this.along, this.across] = s.dir === 'RIGHT' ? [this.w, this.h] : [this.h, this.w];
    this.spacing = SPACING[s.style];
  }

  /** The place of every block into `boxes` (x, y, width and height of block i from 4 * i on); returns the size of the picture. */
  *place(boxes: Float64Array): Generator<void, { width: number; height: number }> {
    const { s, w, h } = this;
    yield* this.arrange();
    const [x, y] = [new Float64Array(w.length), new Float64Array(w.length)];
    let size = { width: 0, height: 0 };
    for (const [f, p] of this.placed) {
      const found = this.put(p, x, y);
      if (!f) size = found;
    }
    // what only a run found stands at the end the signal flows to, one after the other: the circuit is the same without
    s.parent.forEach((parent, i) => {
      if (parent !== NONE || !(s.kind[i] & ASIDE)) return;
      const right = s.dir === 'RIGHT';
      if (right) x[i] = size.width + APART_GAP;
      else y[i] = size.height + APART_GAP;
      size = { width: Math.max(size.width, x[i] + w[i]), height: Math.max(size.height, y[i] + h[i]) };
    });
    // (what holds a block comes before it)
    s.parent.forEach((parent, i) => {
      if (parent !== NONE) {
        x[i] += x[parent];
        y[i] += y[parent];
      }
      boxes.set([x[i], y[i], w[i], h[i]], 4 * i);
    });
    return size;
  }

  /** The columns and rows of every frame, and by that the size of every container. */
  private *arrange(): Generator<void> {
    const { s, frames, ports } = this;
    const last = (block: number) => (s.kind[block] & AT_END) !== 0;
    // a container comes before what it holds: from the first on is from the outside in
    const inward = [...frames.keys()].filter((f) => frames[f].held.length);
    const outward = inward.toReversed();
    const layers = new Map(inward.map((f) => [f, layersOf(frames[f], ports, last)]));
    yield;
    for (const f of outward) {
      const frame = frames[f];
      const place = { shape: s.dir === 'RIGHT' ? SHAPE.RIGHT : 1 / SHAPE.DOWN, room: frame.container === NONE ? ROOM.picture : ROOM.container };
      const columns = columnsOf(frame, layers.get(f)!, this.along, this.across, this.spacing, place, last);
      const rows = new Rows(frame, columns, ports, this.spacing, this.inset(frame), this.across);
      const loose = frame.held.filter((_, k) => columns.of[k] === NONE);
      const p: Placed = { frame, columns, rows, loose };
      this.placed.set(f, p);
      rows.arrange(this.across);
      this.grow(p);
      yield;
    }
    for (let round = 1; round <= ROUNDS; round++) {
      for (const f of inward) {
        const { frame, rows } = this.placed.get(f)!;
        // by how those beside it stand that were arranged before it: told at the same time, two that are wired to each
        // other would both turn round
        if (frame.around !== NONE) this.placed.get(frame.around)!.rows.tell(frame.place);
        rows.arrange(this.across);
        rows.report();
        yield;
      }
      for (const f of outward) {
        const p = this.placed.get(f)!;
        if (round < ROUNDS) p.rows.arrange(this.across);
        else p.rows.straighten(this.across);
        this.grow(p);
        yield;
      }
    }
  }

  /** How far across the flow what a frame holds begins in its container. */
  private inset({ container }: Frame): number {
    return container === NONE ? 0 : this.s.dir === 'RIGHT' ? PAD_TOP : PAD;
  }

  /** How large the columns of a frame are: one after the other, each as wide as its widest block. */
  private circuitOf(p: Placed): { width: number; height: number } {
    const { count } = p.columns;
    const length = count ? this.starts(p)[count] - this.spacing.columns : 0;
    return this.s.dir === 'RIGHT' ? { width: length, height: p.rows.height } : { width: p.rows.height, height: length };
  }

  /** Where each column begins, along the flow; last where one more would. */
  private starts({ frame: { held }, columns: { of, count } }: Placed): Float64Array {
    const widest = new Float64Array(count);
    of.forEach((c, k) => {
      if (c !== NONE) widest[c] = Math.max(widest[c], this.along[held[k]]);
    });
    const starts = new Float64Array(count + 1);
    for (let c = 0; c < count; c++) starts[c + 1] = starts[c] + widest[c] + this.spacing.columns;
    return starts;
  }

  /** The rows of a frame are in their places by now: its container has its size by that, and wires cross its sides where they say. */
  private grow(p: Placed): void {
    const { s, w, h, across, ports } = this;
    const { container } = p.frame;
    if (container === NONE) return;
    const size = this.sizeOf(p);
    // never less than its title takes
    w[container] = Math.max(s.w[container], size.width + 2 * PAD);
    h[container] = Math.max(s.h[container], size.height + PAD_TOP + PAD);
    p.rows.report();
    for (const port of ports.middle.get(container) ?? []) ports.at[port] = across[container] / 2;
  }

  /** How large what a frame holds is: the circuit, and the blocks in no net below it. */
  private sizeOf(p: Placed): { width: number; height: number } {
    const { width, height } = this.circuitOf(p);
    if (!p.loose.length) return { width, height };
    const shelves = this.shelve(p.loose, width);
    return { width: Math.max(width, shelves.width), height: this.below(height) + shelves.height };
  }

  /** Where what stands below a circuit begins. */
  private below(height: number): number {
    return height ? height + this.spacing.blocks : 0;
  }

  /** Blocks that no wire goes to, side by side in rows as wide as the circuit above them, or as they need for a good shape of their own. */
  private shelve(blocks: readonly number[], wide: number): { width: number; height: number; x: number[]; y: number[] } {
    const { s, w, h } = this;
    const room = this.spacing.blocks;
    const area = blocks.reduce((sum, i) => sum + (w[i] + room) * (h[i] + room), 0);
    const widest = blocks.reduce((most, i) => Math.max(most, w[i]), Math.max(wide, Math.sqrt(area * SHAPE[s.dir])));
    const out = { width: 0, height: 0, x: [] as number[], y: [] as number[] };
    let [x, y] = [0, 0];
    for (const i of blocks) {
      if (x + w[i] > widest) [x, y] = [0, out.height + room];
      out.x.push(x);
      out.y.push(y);
      out.width = Math.max(out.width, x + w[i]);
      out.height = Math.max(out.height, y + h[i]);
      x += w[i] + room;
    }
    return out;
  }

  /** Puts what a frame holds in its places in the container, into `x` and `y`. Returns how large it all is. */
  private put(p: Placed, x: Float64Array, y: Float64Array): { width: number; height: number } {
    const { frame, columns, rows, loose } = p;
    const size = this.sizeOf(p);
    const starts = this.starts(p);
    const [along, across] = this.s.dir === 'RIGHT' ? [x, y] : [y, x];
    frame.held.forEach((i, k) => {
      if (columns.of[k] === NONE) return;
      along[i] = starts[columns.of[k]];
      across[i] = rows.placeOf(k);
    });
    if (loose.length) {
      const { width, height } = this.circuitOf(p);
      const shelves = this.shelve(loose, width);
      loose.forEach((i, q) => ([x[i], y[i]] = [shelves.x[q], this.below(height) + shelves.y[q]]));
    }
    if (frame.container !== NONE)
      for (const i of frame.held) {
        x[i] += PAD;
        y[i] += PAD_TOP;
      }
    return size;
  }
}
