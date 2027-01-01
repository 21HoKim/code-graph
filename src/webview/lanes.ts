/**
 * Swimlanes, one per thread: what the replay's timeline and the lanes of a live run have in common. What they cost
 * does not grow with the run: only the lanes in view are drawn, on a canvas as large as the view, and the rows of a
 * lane as pixels (lanerows.ts). A program with hundreds of threads, or one watched for hours, is as quick to look at
 * as a small one.
 */
import { AXIS_H } from './axis';

/** Width of the threads' names, px: the lanes start right of them, and end `END_W` before the edge. */
export const NAME_W = 104;
export const END_W = 8;
/** Height of a row (one depth of the call stack), and how many depths are shown. */
export const ROW = 4;
export const ROWS = 6;
export const LANE = ROWS * ROW + 8;
/** Lanes in view, at most: the others scroll. */
const SHOWN = 6;

/** The stretch of time in view, `t0` to `t1`, over a view `width` px wide. */
export class TimeScale {
  /** The time that a pixel stands for, and the pixels to a unit of time. */
  readonly perPx: number;
  private readonly px: number;

  constructor(
    readonly t0: number,
    readonly t1: number,
    readonly width: number,
  ) {
    this.perPx = (t1 - t0) / Math.max(1, width - NAME_W - END_W);
    this.px = 1 / this.perPx;
  }

  x(t: number): number {
    return NAME_W + (t - this.t0) * this.px;
  }

  tAt(x: number): number {
    return this.t0 + (x - NAME_W) * this.perPx;
  }
}

/** The scrolled list of lanes. Its canvas is as large as what is in view and stays there while the lanes scroll. */
export class LaneView {
  readonly el = box('tl-body');
  /** What stays where it is while the lanes scroll: as large as what is in view. */
  private readonly view = box('tl-view');
  /** As high as all lanes: what there is to scroll. */
  private readonly all = box('tl-all');
  private lanes = 0;
  /** Of the view, px. */
  width = 0;
  height = 0;
  dpr = 1;
  /** How far the lanes are scrolled, in whole pixels of the screen: kept, as asking the element makes the browser lay the page out. */
  top = 0;

  /** `changed`: another part of the lanes is in view, or the view has another size; `canvas` is to be drawn again. */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly changed: () => void,
  ) {
    this.view.append(canvas);
    this.el.append(this.view, this.all);
    new ResizeObserver(() => this.fit()).observe(this.el);
    this.el.addEventListener(
      'scroll',
      () => {
        this.scrolled();
        changed();
      },
      { passive: true },
    );
  }

  /** Puts something over the lanes, in the same place whatever is scrolled. */
  overlay(el: HTMLElement): void {
    this.view.append(el);
  }

  setLanes(n: number): void {
    if (n === this.lanes) return;
    this.lanes = n;
    this.all.style.height = `${n * LANE + AXIS_H + 4}px`;
    this.el.style.height = `${Math.max(1, Math.min(SHOWN, n)) * LANE + AXIS_H + 4}px`;
  }

  private scrolled(): void {
    this.top = Math.round(this.el.scrollTop * this.dpr) / this.dpr;
  }

  private fit(): void {
    const { width, height } = this.el.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = width;
    this.height = height;
    this.scrolled();
    this.canvas.width = Math.max(1, Math.round(width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(height * this.dpr));
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.changed();
  }

  /** The lanes in view: their number, and where each begins, px from the top of the view. */
  *inView(): Generator<[lane: number, y: number]> {
    for (let lane = Math.max(0, Math.floor((this.top - AXIS_H) / LANE)); lane < this.lanes; lane++) {
      const y = AXIS_H + lane * LANE - this.top;
      if (y >= this.height) return;
      yield [lane, y];
    }
  }

  /** The lane `y` px below the top of the view, and how far below the lane's own top that is; none under the axis. */
  at(y: number): { lane: number; y: number } | undefined {
    if (y < AXIS_H) return undefined;
    const down = y + this.top - AXIS_H;
    const lane = Math.floor(down / LANE);
    return lane < this.lanes ? { lane, y: down - lane * LANE } : undefined;
  }
}

/** The first of `times`, which go up, that is `t` or later: from `from` on, and looked for near it first. */
export function firstFrom(times: ArrayLike<number>, t: number, from = 0): number {
  let lo = from;
  let hi = from;
  for (let step = 1; hi < times.length && times[hi] < t; step *= 2) {
    lo = hi + 1;
    hi += step;
  }
  hi = Math.min(hi, times.length);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Something that happened at one moment, in one thread. */
export interface Moment {
  t: number;
  th: number;
}

/**
 * Where the `moments` in view are, px, and where their lanes begin (`tops`, by thread): one for each pixel of a lane,
 * however many fall on it.
 */
export function* placesOf(moments: readonly Moment[], s: TimeScale, tops: ReadonlyMap<number, number>): Generator<[x: number, top: number]> {
  const lanes = new Map([...tops].map(([th, top]) => [th, { top, taken: new Uint8Array(Math.ceil(s.width)) }]));
  for (const { t, th } of moments) {
    const lane = lanes.get(th);
    if (!lane || t < s.t0 || t > s.t1) continue;
    const x = s.x(t);
    const pixel = Math.floor(x);
    if (lane.taken[pixel]) continue;
    lane.taken[pixel] = 1;
    yield [x, lane.top];
  }
}

/** `s` in at most `n` characters. */
export function shortened(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function box(className: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  return el;
}
