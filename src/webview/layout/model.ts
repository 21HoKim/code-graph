/** What the layout is asked for and what it gives back, for the rest of the view. */

/**
 *   circuit – layered left→right, orthogonal "PCB trace" wires
 *   network – layered top→down, the same wires pulled taut, bent wide at their corners
 */
export type LayoutStyle = 'circuit' | 'network';
/** Main signal direction. Circuit flows left→right on wide screens, top→down on tall (phone) screens. */
export type FlowDir = 'RIGHT' | 'DOWN';

export interface Pt {
  x: number;
  y: number;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Lines of wires, by id: line i goes through the points from `first[i]` to before `first[i + 1]`; the x and y of point k are at 2 * k. */
export interface Lines {
  ids: readonly string[];
  first: Uint32Array;
  points: Float64Array;
}

/** Where every block and wire of a projection is. */
export interface LayoutResult {
  boxes: Map<string, Box>;
  /** Which column of its container each block stands in, counted the way the signal flows; one that no wire goes to is in none. */
  columns: Map<string, number>;
  /** The wires', in the order of the projection's; those of a layout that is kept, for all who ask for it: not to be written to. */
  lines: Lines;
  width: number;
  height: number;
  /** How long the view waited for it (ms): not at all for one laid out before or ahead. */
  ms: number;
}
