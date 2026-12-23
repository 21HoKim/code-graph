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
import { Wiring } from './wires';

/** Lays out a sheet, giving way every few milliseconds. */
export function* layOut(s: Sheet, placer: Placer): Generator<void, Laid> {
  const boxes = new Float64Array(4 * s.parent.length);
  const size = yield* placer.place(s, boxes);
  yield;
  const routes = yield* new Wiring(s, boxes, size).draw();
  const first = new Uint32Array(s.src.length + 1);
  routes.forEach((pts, e) => (first[e + 1] = first[e] + pts.length));
  const points = new Float64Array(2 * first[s.src.length]);
  let k = 0;
  for (const pts of routes)
    for (const p of pts) {
      points[k++] = p.x;
      points[k++] = p.y;
    }
  return { boxes, first, points, width: size.width, height: size.height };
}

/** The layout of a projection, at once and here (tests, tools). */
export function runLayout(elk: Elk, p: Projection, o: SheetOptions): LayoutResult {
  const named = sheetOf(p, o);
  return resultOf(named, atOnce(layOut(named.sheet, new Placer(elk))));
}
