/**
 * Where the blocks of a sheet stand, and what was found for the sheets of late. What a run finds besides the code moves
 * no block: a sheet that differs from an earlier one by nothing else has them in the same places, whatever pictures
 * these were come to by (`Standing`).
 */
import { ASIDE, RUN_ONLY, type Sheet } from './sheet';

export interface Places {
  /** x, y, width and height of block i, from 4 * i on. */
  boxes: Float64Array;
  /** The column of its container each block stands in; -1: in none. */
  column: Int32Array;
  /** How large the circuit is: what only a run found stands beside it. */
  width: number;
  height: number;
}

/** How many are kept. */
const KEPT = 16;

export class PlacesKept {
  /** The last one found or used at the end. */
  private readonly kept: { sheet: Sheet; places: Places }[] = [];

  /** The places of the blocks of a sheet, those only a run found left out, if they are known. */
  of(s: Sheet): Places | undefined {
    const q = this.kept.findLastIndex((k) => sameCircuit(k.sheet, s));
    if (q < 0) return undefined;
    const [found] = this.kept.splice(q, 1);
    this.kept.push(found);
    return found.places;
  }

  keep(sheet: Sheet, places: Places): void {
    this.kept.push({ sheet, places });
    if (this.kept.length > KEPT) this.kept.shift();
  }
}

/** How many blocks of a sheet the code has: those only a run found come after them. */
export function inCircuit({ kind }: Sheet): number {
  const at = kind.findIndex((k) => (k & ASIDE) !== 0);
  return at < 0 ? kind.length : at;
}

/** Whether two sheets are the same but for what only a run found. */
function sameCircuit(a: Sheet, b: Sheet): boolean {
  const n = inCircuit(a);
  if (a.style !== b.style || a.dir !== b.dir || n !== inCircuit(b)) return false;
  for (const name of ['parent', 'kind', 'w', 'h', 'entry'] as const) {
    const [x, y] = [a[name], b[name]];
    for (let i = 0; i < n; i++) if (!Object.is(x[i], y[i])) return false;
  }
  const code = ({ way }: Sheet) => Int32Array.from(way.keys()).filter((e) => !(way[e] & RUN_ONLY));
  const [p, q] = [code(a), code(b)];
  return p.length === q.length && (['src', 'dst', 'weight', 'row', 'way'] as const).every((name) => p.every((e, i) => Object.is(a[name][e], b[name][q[i]])));
}
