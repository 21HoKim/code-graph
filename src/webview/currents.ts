/**
 * What flows along each wire of a picture, for the charges (flow.ts): worked out on the page, from the projection and
 * the overlays, and sent in columns beside the wires' lines, so that it takes the page next to nothing however many
 * wires there are. Whoever draws the charges makes a path of each (flow-engine.ts).
 */
import type { RelationKind } from '../core/analysis/model';
import type { LayoutStyle } from './layout/model';
import type { Overlay } from './overlay';
import type { Projection } from './projection';
import type { Picture } from './scene/picture';
import type { Wires } from './scene/wire';
import type { RuntimeOverlay } from './traceview';

/** What is particular to a wire (`Currents.traits`), as bits: something comes back along it, it is dashed, cut, or nothing flows. */
export const RETURNS = 1;
export const DASHED = 2;
export const CUT = 4;
export const DEAD = 8;

/** One entry per wire in every list, as in `Wires`. */
export interface Currents extends Pick<Wires, 'ids' | 'start' | 'points'> {
  style: LayoutStyle;
  /** the wire's kind, as its place in `kinds`: those there are */
  kind: Uint8Array;
  kinds: readonly RelationKind[];
  /** how much goes along it: its calls in the run, else its call sites */
  weight: Float64Array;
  traits: Uint8Array;
}

/** `wires`: those of a picture of the projection, in the order of its edges (scene/picture.ts). */
export function currentsOf(proj: Projection, { wires, style }: Pick<Picture, 'wires' | 'style'>, overlay?: Overlay, runtime?: RuntimeOverlay): Currents {
  const { ids, start, points } = wires;
  const kinds: RelationKind[] = [];
  const kind = new Uint8Array(ids.length);
  const weight = new Float64Array(ids.length);
  const traits = new Uint8Array(ids.length);
  let i = 0;
  for (const e of proj.edges) {
    // (one without a line is not drawn)
    if (ids[i] !== e.id) continue;
    const ran = runtime?.wires.get(e.id);
    const state = overlay?.wires.get(e.id);
    if (!kinds.includes(e.kind)) kinds.push(e.kind);
    kind[i] = kinds.indexOf(e.kind);
    weight[i] = ran?.n ?? e.count;
    if (e.returns) traits[i] |= RETURNS;
    if (e.conf === 'guess' || e.kind === 'include' || e.kind === 'import' || e.kind === 'inherit') traits[i] |= DASHED;
    if (state === 'cut') traits[i] |= CUT;
    // with a trace, current only flows where the program actually went
    else if (state === 'dead' || (runtime && !ran)) traits[i] |= DEAD;
    i++;
  }
  return { ids, start, points, style, kind, kinds, weight, traits };
}
