/**
 * The picture as its blocks are placed: a frame for every container, and one for the picture itself. A frame has the
 * blocks the container holds, as plain boxes, and the nets between them. The wires that leave a block at one place are
 * a net: they share a trunk, so the room kept for one of them serves them all.
 *
 * A net that goes on from one container into another crosses their sides, at ports. A port belongs to two frames: to
 * the one its block stands in and to the one of what that block holds. That is how both come to know where the other
 * wants the net.
 */
import { ASIDE, INWARD, RUN_ONLY, type Sheet } from './sheet';

/** No block, or no port. */
export const NONE = -1;

/** What a net has in one frame. Its blocks are known by their place in the frame. */
export interface Net {
  /** The block it comes out of and its port there; NONE: it comes into the frame from outside. */
  from: number;
  leaves: number;
  /** The blocks it goes to, its port at each, and how much there is of it there (`Sheet.weight`). */
  to: number[];
  enters: number[];
  weight: number[];
  /** The ports of the container it comes in by and goes out by (NONE: it does not), and how much of it goes out. */
  comesIn: number;
  goesOut: number;
  outside: number;
}

export interface Frame {
  /** The container; NONE: the picture itself. */
  container: number;
  /** The frame the container stands in, and its place there; NONE: it stands in none. */
  around: number;
  place: number;
  /** The blocks in it, in order. */
  held: number[];
  nets: Net[];
}

/** Where nets cross the sides of blocks. */
export interface Ports {
  /** How far along the side of its block each is, across the flow. */
  at: Float64Array;
  /** Where on that side the rest of its net would have it, as those around the block tell those in it; NaN: unknown. */
  wish: Float64Array;
  /** Whether the rest of its net lies on the side of the block it is on: after what the net leaves, before what it goes to. */
  faces: Uint8Array;
  /** The ports in the middle of each open container that is itself the end of wires: they move as it gets its size. */
  middle: Map<number, number[]>;
}

/** The frames of a sheet, a container's before those of what it holds, the picture's own first. Wires only a run found are in no net. */
export function framesOf(s: Sheet): { frames: Frame[]; ports: Ports } {
  const n = s.parent.length;
  const frames = Array.from({ length: n + 1 }, (_, f): Frame => ({ container: f - 1, around: NONE, place: NONE, held: [], nets: [] }));
  for (let i = 0; i < n; i++) {
    // what only a run found stands beside the circuit, in no frame but its own
    if (s.parent[i] < 0 && s.kind[i] & ASIDE) continue;
    const around = s.parent[i] + 1;
    frames[i + 1].around = around;
    frames[i + 1].place = frames[around].held.push(i) - 1;
  }

  const right = s.dir === 'RIGHT';
  const across = right ? s.h : s.w;
  const at: number[] = [];
  const middle = new Map<number, number[]>();
  const portOn = (block: number, along: number): number => {
    const port = at.push(along) - 1;
    if (Number.isNaN(along)) (middle.get(block) ?? middle.set(block, []).get(block)!).push(port);
    return port;
  };
  /** Where a wire has its end on a block. One with pins has them on its left and right whichever way the picture flows. */
  const endAt = (block: number, pin: number, out: boolean): number => {
    if (!Number.isNaN(pin)) return right ? pin : out ? across[block] : 0;
    return frames[block + 1].held.length ? NaN : across[block] / 2;
  };

  // what the net in hand has already: in each frame, and at each block it leaves or comes to
  const there = { of: new Int32Array(n + 1), net: new Array<Net>(n + 1) };
  const left = { of: new Int32Array(n), port: new Int32Array(n) };
  const met = { of: new Int32Array(n), port: new Int32Array(n), place: new Int32Array(n) };
  let hand = 0;
  for (const wires of netsOf(s)) {
    hand++;
    /** What it has in the frame of a container. */
    const within = (container: number): Net => {
      const f = container + 1;
      if (there.of[f] !== hand) {
        there.of[f] = hand;
        there.net[f] = { from: NONE, leaves: NONE, to: [], enters: [], weight: [], comesIn: NONE, goesOut: NONE, outside: 0 };
        frames[f].nets.push(there.net[f]);
      }
      return there.net[f];
    };
    for (const e of wires) {
      const back = (s.way[e] & INWARD) !== 0;
      const [from, to] = back ? [s.dst[e], s.src[e]] : [s.src[e], s.dst[e]];
      // out of the block it leaves, and of every container around that, as far as the one that holds both ends
      for (let x = from; x !== s.host[e]; x = s.parent[x]) {
        if (left.of[x] !== hand) {
          left.of[x] = hand;
          left.port[x] = portOn(x, x === from ? endAt(from, back ? NaN : s.row[e], true) : 0);
          const around = within(s.parent[x]);
          around.from = frames[x + 1].place;
          around.leaves = left.port[x];
        }
        if (x === from) continue;
        const inside = within(x);
        inside.goesOut = left.port[x];
        inside.outside += s.weight[e];
      }
      // and into those around the block it goes to
      for (let x = to; x !== s.host[e]; x = s.parent[x]) {
        const around = within(s.parent[x]);
        if (met.of[x] !== hand) {
          met.of[x] = hand;
          met.port[x] = portOn(x, x === to ? endAt(to, back ? NaN : s.entry[to], false) : 0);
          met.place[x] = around.to.push(frames[x + 1].place) - 1;
          around.enters.push(met.port[x]);
          around.weight.push(0);
        }
        around.weight[met.place[x]] += s.weight[e];
        if (x !== to) within(x).comesIn = met.port[x];
      }
    }
  }
  const ports: Ports = { at: Float64Array.from(at), wish: new Float64Array(at.length).fill(NaN), faces: new Uint8Array(at.length), middle };
  return { frames, ports };
}

/** The wires that place the blocks, by net: those that leave a block at the same place, the way they are drawn (`INWARD`). */
function netsOf(s: Sheet): Iterable<number[]> {
  const nets = new Map<string, number[]>();
  for (let e = 0; e < s.src.length; e++) {
    if (s.way[e] & RUN_ONLY || (s.kind[s.src[e]] | s.kind[s.dst[e]]) & ASIDE) continue;
    const key = s.way[e] & INWARD ? `${s.dst[e]}` : `${s.src[e]} ${s.row[e]}`;
    (nets.get(key) ?? nets.set(key, []).get(key)!).push(e);
  }
  return nets.values();
}
