/**
 * The canvases the page shows, drawn on by the engine and moved by the page (scene.ts):
 *
 *   - two *fronts* that take turns. One is on the screen: the sheet (sheets.ts), and over it what a run and the
 *     pointer change from frame to frame. The page moves and scales it as the view is panned and zoomed, which takes no
 *     drawing at all. A sheet of another place or scale is drawn on the other front, and the page shows that one
 *     instead in the same frame that puts it in its place: a front is never seen half drawn or where it does not belong;
 *   - the *map* under them, for where a quick pan or zoom goes past the front.
 */
import type { Camera } from './messages';
import type { Sheet } from './sheets';
import { contextOf, unplace, type Ctx, type Surface, type View } from './surface';

/** What the engine tells the page: a canvas that shows picture `no` from now on, where, and its size (its own pixels). */
export interface Placed {
  t: 'front' | 'map';
  /** which of the two fronts */
  i: number;
  no: number;
  view: View;
  w: number;
  h: number;
  dpr: number;
  /** the camera it was drawn for */
  cam: Camera;
}

/** How many canvases an engine draws on: the map, and the fronts. */
export const CANVASES = 3;

export class Fronts {
  private readonly map: Surface;
  private readonly fronts: { canvas: Surface; ctx: Ctx }[];
  /** The front drawn on: the one on the screen, or about to be. */
  private at = 1;
  private no = -1;
  private sheet?: Sheet;
  /** The page does not show the front drawn on yet: the other one, still on the screen, has to stay as it is. */
  turning = false;

  constructor([map, ...fronts]: Surface[]) {
    this.map = map;
    this.fronts = fronts.map((canvas) => ({ canvas, ctx: contextOf(canvas) }));
  }

  get ctx(): Ctx {
    return this.fronts[this.at].ctx;
  }

  get canvas(): Surface {
    return this.fronts[this.at].canvas;
  }

  /** Brings a new sheet of picture `no`: true when it takes the other front, whose place the page has to be told. */
  bring(sheet: Sheet, no: number): boolean {
    const was = this.sheet;
    this.sheet = sheet;
    const { width, height } = sheet.canvas;
    // another state of the picture in the same place: drawn over the one on the screen
    if (was && this.no === no && was.view.k === sheet.view.k && was.view.x === sheet.view.x && was.view.y === sheet.view.y && this.canvas.width === width && this.canvas.height === height) return false;
    this.at = 1 - this.at;
    this.no = no;
    this.turning = true;
    const { canvas, ctx } = this;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      // a new size clears it, and how it draws
      contextOf(canvas);
    } else {
      unplace(ctx);
      ctx.clearRect(0, 0, width, height);
    }
    return true;
  }

  /** What was on the canvases is gone: the next sheet takes the other front, whatever its place. */
  lost(): void {
    this.sheet = undefined;
  }

  /** The page shows front `i` now; true when that is the one drawn last. */
  shown(i: number): boolean {
    if (i !== this.at || !this.turning) return false;
    this.turning = false;
    return true;
  }

  /** The place of the front drawn on, for the page. */
  placed(dpr: number, cam: Camera): Placed {
    const { width: w, height: h } = this.canvas;
    return { t: 'front', i: this.at, no: this.no, view: this.sheet!.view, w, h, dpr, cam };
  }

  /** Puts a map on its canvas. */
  putMap(from: Sheet, dpr: number, cam: Camera): Placed {
    const { map } = this;
    const { width: w, height: h } = from.canvas;
    // (this clears it as well)
    map.width = w;
    map.height = h;
    const ctx = map.getContext('2d') as Ctx;
    unplace(ctx);
    ctx.drawImage(from.canvas, 0, 0);
    return { t: 'map', i: 0, no: this.no, view: from.view, w, h, dpr, cam };
  }

  /** Nothing moves: lets go of what the front that is not shown holds. */
  rest(): void {
    if (this.turning) return;
    const { canvas } = this.fronts[1 - this.at];
    if (canvas.width > 1) canvas.width = canvas.height = 1;
  }
}
