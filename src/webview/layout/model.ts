/** What the layout is asked for and what it gives back, for the rest of the view. */

/**
 *   circuit – layered left→right, orthogonal "PCB trace" wires
 *   network – layered top→down, the same wires pulled taut, bent wide at their corners
 */
export type LayoutStyle = 'circuit' | 'network';
/** Main signal direction. Circuit flows left→right on wide screens, top→down on tall (phone) screens. */
export type FlowDir = 'RIGHT' | 'DOWN';

/**
 * How ELK places the blocks: `whole` in one go, every wire counted, the best order; `compact` one container at a time,
 * 3-5x denser and much faster. A larger view (`auto`) is compact: in one go it sprawls (blocks cover about 2% of the
 * picture) and takes tens of seconds at a thousand blocks. How the wires are drawn does not depend on it.
 */
export type Placement = 'auto' | 'whole' | 'compact';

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

/** Where every block and wire of a projection is. */
export interface LayoutResult {
  boxes: Map<string, Box>;
  routes: Map<string, Pt[]>;
  width: number;
  height: number;
  /** How long the view waited for it (ms): not at all for one laid out before or ahead. */
  ms: number;
}
