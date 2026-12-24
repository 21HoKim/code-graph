/**
 * Wire tracks: every wire of the circuit style can be followed on its own. Wires that run side by side are kept
 * WIRE_GAP apart, and every wire is kept WIRE_GAP from the blocks it passes, at every level, in every language and
 * at every size of the view.
 *
 * Two steps, run on the cables of the wires (cables.ts), as they were drawn along the free lines of the picture:
 *
 *   - `makeRoom`: where a channel between blocks holds more cables than fit, what is past it moves on, by no more than
 *     the longest chain of short channels needs: the blocks of a container that stand in one row or column by as much,
 *     so that they stay in line (moves.ts). Containers grow with it. Only the wires that place the blocks are counted,
 *     so the wires only a run found never move a block: the code alone, a live run and its replay show the circuit in
 *     the same place. Those are laid where there is room for them, as far as there is any (`tightOf`).
 *   - `spaceWires`: each cable is moved across its own direction to a track: as near as it can stay to where it was
 *     drawn, never nearer than WIRE_GAP to another beside it or to a block. A wire's end slides along the side of its
 *     block when that side has room (not a pin, whose row is fixed).
 *
 * Both work one direction at a time (the cables across, then those down): the cables and the block edges beside them
 * are ordered across that direction, and the neighbours in that order are kept apart (lanes.ts). Moving a cable
 * lengthens or shortens those it meets, so the two directions are gone over in turn.
 */
import type { Cables } from './cables';
import { lanesOf, narrow, settle, shortages, type Lanes, type Scene } from './lanes';
import { moveOn } from './moves';
import type { Stretches } from './stretches';
import { ACROSS, DOWN, type Axis } from './ways';

export { WIRE_GAP, type Scene } from './lanes';

/** Times `makeRoom` goes over the picture at most: room made one way stretches cables of the other. */
const ROOM_ROUNDS = 8;
/** Moves smaller than this are none. */
const STILL = 0.05;

/** The cables of one direction to their tracks. Returns whether any moved. */
function place(lanes: Lanes, c: Cables): boolean {
  const places = settle(lanes);
  let moved = false;
  for (let k = 0; k < lanes.cables; k++) {
    const to = Math.round(places[k] * 10) / 10;
    if (Math.abs(to - c.at[lanes.item[k]]) > STILL) moved = true;
    c.at[lanes.item[k]] = to;
  }
  return moved;
}

/** The far end of the blocks, both ways. */
function farEnd({ boxes }: Scene): [number, number] {
  let [x, y] = [0, 0];
  for (let i = 0; i < boxes.length; i += 4) [x, y] = [Math.max(x, boxes[i] + boxes[i + 2]), Math.max(y, boxes[i + 1] + boxes[i + 3])];
  return [x, y];
}

/**
 * Room for every wire that places the blocks: where a channel is short of it, what is past it moves on (`moveOn`). The
 * cables are put on their tracks as it goes, since moving those of one direction lengthens those of the other: until
 * every channel has room and nothing moves, with a chance to give way between the steps. Returns how much wider and
 * taller the picture got.
 */
export function* makeRoom(scene: Scene, st: Stretches, c: Cables): Generator<void, { w: number; h: number }> {
  const [w, h] = farEnd(scene);
  // done once neither direction finds anything to move any more
  for (let pass = 0, still = 0; still < 2 && pass < 2 * ROOM_ROUNDS; pass++) {
    const axis: Axis = pass % 2 ? DOWN : ACROSS;
    const lanes = lanesOf(axis, scene, st, c, true);
    const wider = moveOn(axis, lanes, scene, st, c);
    still = place(lanes, c) || wider ? 0 : still + 1;
    yield;
  }
  const [x, y] = farEnd(scene);
  return { w: x - w, h: y - h };
}

/** A place with too little room for the cables along it: between `from` and `to` across their direction, from `lo` to `hi` along it. */
export interface Tight {
  axis: Axis;
  from: number;
  to: number;
  lo: number;
  hi: number;
}

/** Where the cables marked in `loose`, which no room is made for, find too little, and how much is missing in all. */
export function tightOf(scene: Scene, st: Stretches, c: Cables, loose: Uint8Array): { missing: number; places: Tight[] } {
  const places: Tight[] = [];
  let missing = 0;
  for (const axis of [ACROSS, DOWN] as const) {
    const lanes = lanesOf(axis, scene, st, c, false);
    for (const { from, to, amount, cables } of shortages(lanes)) {
      const those = cables.filter((k) => loose[lanes.item[k]]);
      if (those.length) missing += amount;
      for (const k of those) places.push({ axis, from, to, lo: lanes.lo[k], hi: lanes.hi[k] });
    }
  }
  return { missing, places };
}

/**
 * Every cable to a track: WIRE_GAP from those beside it and from the blocks it passes, as near as it can be to where it
 * was drawn; where the blocks leave less room (for wires only a run found, which move none), all in a channel share it.
 * A chance to give way between the steps.
 */
export function* spaceWires(scene: Scene, st: Stretches, c: Cables): Generator<void> {
  for (const axis of [ACROSS, DOWN, ACROSS, DOWN] as const) {
    const lanes = lanesOf(axis, scene, st, c, false);
    narrow(lanes);
    place(lanes, c);
    yield;
  }
}
