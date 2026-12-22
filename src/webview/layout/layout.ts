/**
 * The layout: where every block and wire of a view stands. ELK places the blocks (place.ts), then every wire is drawn
 * around them (wires.ts). It works on plain lists of numbers (sheet.ts), away from the page: in a worker (worker.ts),
 * asked through `Layouts` (layouts.ts).
 */
import type { Projection } from '../projection';
import { atOnce } from '../slices';
import type { LayoutResult } from './model';
import { Placer, type Elk } from './place';
import { resultOf, sheetOf, type Laid, type Sheet, type SheetOptions } from './sheet';
import { Wiring, type WireWork } from './wires';

/** What layouts cost, counted: the same for the same views on any machine. */
export const newWork = (): WireWork => ({ steps: 0, searches: 0, ordered: 0 });

/** Lays out a sheet, giving way every few milliseconds. */
export function* layOut(s: Sheet, placer: Placer, work = newWork()): Generator<void, Laid> {
  const t0 = performance.now();
  const boxes = new Float64Array(4 * s.parent.length);
  const size = yield* placer.place(s, boxes);
  yield;
  const wiring = new Wiring(s, boxes, size, work);
  yield* wiring.draw();
  const first = new Uint32Array(s.src.length + 1);
  wiring.routes.forEach((pts, e) => (first[e + 1] = first[e] + (pts?.length ?? 0)));
  const points = new Float64Array(2 * first[s.src.length]);
  let k = 0;
  for (const pts of wiring.routes)
    for (const p of pts ?? []) {
      points[k++] = p.x;
      points[k++] = p.y;
    }
  return { boxes, first, points, width: size.width, height: size.height, ms: performance.now() - t0 };
}

/** The layout of a projection, at once and here (tests, tools). */
export function runLayout(elk: Elk, p: Projection, o: SheetOptions): LayoutResult {
  const named = sheetOf(p, o);
  return resultOf(named, atOnce(layOut(named.sheet, new Placer(elk))));
}
