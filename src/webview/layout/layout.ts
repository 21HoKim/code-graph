/**
 * The layout: where every block and wire of a view stands. The blocks are placed first (place.ts), then every wire is
 * drawn around them (wires.ts). It works on plain lists of numbers (sheet.ts), away from the page: in a worker
 * (worker.ts), asked through `Layouts` (layouts.ts).
 */
import { atOnce } from '../../shared/slices';
import type { Projection } from '../projection';
import type { LayoutResult } from './model';
import { Placing } from './place';
import { PlacesKept, type Places } from './places';
import { resultOf, sheetOf, type Laid, type Sheet, type SheetOptions, type Standing } from './sheet';
import { Wiring } from './wires';

/** Lays out a sheet, giving way every few milliseconds. `standing`: how its blocks stand already; `kept`: the places found before. */
export function* layOut(s: Sheet, standing?: Standing, kept = new PlacesKept()): Generator<void, Laid> {
  const places = yield* new Placing(s, standing).place(kept.of(s));
  kept.keep(s, places);
  yield;
  return yield* wire(s, places);
}

/** Draws the wires of a sheet around its blocks, which move apart where the wires need more room. */
export function* wire(s: Sheet, places: Places): Generator<void, Laid> {
  const boxes = places.boxes.slice();
  const size = { width: places.width, height: places.height };
  s.parent.forEach((parent, i) => {
    if (parent >= 0) return;
    size.width = Math.max(size.width, boxes[4 * i] + boxes[4 * i + 2]);
    size.height = Math.max(size.height, boxes[4 * i + 1] + boxes[4 * i + 3]);
  });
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
  return { boxes, column: places.column, first, points, ...size };
}

/** The layout of a projection, at once and here (tests, tools). */
export function runLayout(p: Projection, o: SheetOptions): LayoutResult {
  const named = atOnce(sheetOf(p, o));
  return resultOf(named, atOnce(layOut(named.sheet, named.standing)));
}
