/**
 * The picture drawn in memory, before it goes on a canvas the page shows (fronts.ts). Drawing it (paint.ts) can take
 * longer than a frame, so it is done once for a scale, a few milliseconds at a time, and the frames go on meanwhile:
 *
 *   - a *sheet* holds the picture at one scale, a little larger than the screen: a pan shows another part of it, a
 *     zoom shows it scaled for the few frames it takes to draw the next one. What the screen shows is drawn first, the
 *     room around it once nothing moves; what a sheet has in common with the one before is copied. When the screen gets
 *     smaller, as when the details open beside it, the sheet stays: nothing else is on it now;
 *   - the *map* holds the whole picture, small: what a quick pan or zoom shows where the sheet does not reach.
 */
import { paint, type SceneState } from './paint';
import type { Prepared } from './prepared';
import { contextOf, newSurface, unplace, type Ctx, type Rect, type Surface, type View } from './surface';

/** Room around the screen on a sheet (CSS px): a pan shows it before another sheet is needed. */
const ROOM = 128;
/** How many times as large as the screen and its room a sheet may be that was made for a larger one. */
const SPARE = 2;
/** A sheet that takes less than this (ms) is drawn before the frame: every step of a zoom is sharp. */
const AT_ONCE_MS = 9;
/** Pixels of the map at most. */
const MAP_PX = 1_500_000;
/** Room around the picture on the map (px of the world): a wire may run there. */
const MAP_MARGIN = 40;

/** The picture, or a part of it, drawn at one scale. */
export interface Sheet {
  canvas: Surface;
  ctx: Ctx;
  view: View;
  /** what of it is drawn (its own pixels) */
  has: Rect;
  /** what it shows, and in which state (a number that changes with the state) */
  c: Prepared;
  version: number;
}

/** Work on a sheet: a new one, or more of the one shown. */
interface Job {
  sheet: Sheet;
  steps: Generator<void>;
  /** drawn by it, and what the sheet has once it is */
  parts: readonly Rect[];
  has: Rect;
  spent: number;
  done: boolean;
}

/** What the screen shows: the picture in a state, and where. */
export interface Wanted {
  c: Prepared;
  version: number;
  state: SceneState;
  cam: View;
  w: number;
  h: number;
  dpr: number;
  /** a zoom goes on; a pan: which way the screen moves over the picture (-1, 0, 1) */
  zooming: boolean;
  toward: { x: number; y: number };
}

export class Sheets {
  /** The one shown: of the picture and state wanted, or of the ones before while the next one is made. */
  sheet?: Sheet;
  private job?: Job;
  private spare: Sheet[] = [];
  private mapJob?: Job;
  /** The picture and state the map shows. */
  private mapOf?: { c: Prepared; version: number };
  /** What the last whole sheet took (ms), for each million pixels of it. */
  private cost = 20;
  /** Sheets made so far, the pixels drawn anew on them, the time that took (engine.ts `Stats`). */
  readonly done = { sheets: 0, painted: 0, sheetMs: 0 };

  /** A sheet is being drawn. */
  get busy(): boolean {
    return !!this.job && !this.job.done;
  }

  /** A sheet is done, and has not been taken yet. */
  get waiting(): boolean {
    return !!this.job?.done;
  }

  /** The sheet shows this picture (its state may be the one before). */
  has(c: Prepared): boolean {
    return this.sheet?.c === c;
  }

  /** Starts on another sheet when what is wanted needs one; a small one is drawn at once. */
  plan(q: Wanted): void {
    if (this.job && (this.job.sheet.c !== q.c || this.job.sheet.version !== q.version)) this.job = undefined;
    if (this.job || !this.needs(q)) return;
    this.job = this.start(q);
    if ((this.cost * area(this.job.parts)) / 1e6 < AT_ONCE_MS) this.work(Infinity);
  }

  /** Whether another sheet, or more of this one, is needed for what the screen shows. */
  needs(q: Wanted): boolean {
    const s = this.sheet;
    if (!s || s.c !== q.c || s.version !== q.version || s.view.k !== q.cam.k || !fits(s, q)) return true;
    const at = screenOn(s.view, q);
    const m = roomOf(q);
    // half of the room ahead, so that the next one is there before a pan has used it up; at rest some on every side
    const enough = (dir: number, before: number, after: number) => (dir ? (dir < 0 ? before : after) >= m / 2 : Math.min(before, after) >= m / 4);
    if (!inside(at, s.has, 0)) return true;
    return !q.zooming && !(enough(q.toward.x, at.x - s.has.x, s.has.x + s.has.w - at.x - at.w) && enough(q.toward.y, at.y - s.has.y, s.has.y + s.has.h - at.y - at.h));
  }

  /** Goes on with the sheet being drawn, for `ms` at most. */
  work(ms: number): void {
    const { job } = this;
    if (job && !job.done) job.done = run(job, ms);
  }

  /** The sheet drawn last, once it is done: the one shown from now on. `grown`: the same one, with these parts drawn too. */
  take(): { sheet: Sheet; before?: Sheet; grown?: readonly Rect[] } | undefined {
    const { job, sheet: before } = this;
    if (!job?.done) return undefined;
    this.job = undefined;
    const { sheet, parts } = job;
    const grown = sheet === before;
    this.done.sheets += grown ? 0 : 1;
    this.done.painted += area(parts);
    this.done.sheetMs += job.spent;
    if (!grown) this.cost = Math.max(0.5, (job.spent / area(parts)) * 1e6);
    sheet.has = job.has;
    if (grown) return { sheet, grown: parts };
    // (a slide goes on drawing from the sheet of the picture before)
    if (before?.c === sheet.c) this.spare.push(before);
    this.sheet = sheet;
    return { sheet, before };
  }

  /** Draws the map of the sheet's picture, `ms` at a time: true while there is more to do, the map once it is done. */
  workOnMap(ms: number, state: SceneState): boolean | Sheet {
    const s = this.sheet;
    if (!s || this.job) return false;
    if (!this.mapJob) {
      if ((this.mapOf?.c === s.c && this.mapOf.version === s.version) || holdsAll(s)) return false;
      const map = emptyMap(s);
      const has = { x: 0, y: 0, w: map.canvas.width, h: map.canvas.height };
      this.mapJob = jobOf(map, [has], has, state);
    }
    const { sheet: map } = this.mapJob;
    if (map.version !== s.version || map.c !== s.c) {
      this.mapJob = undefined;
      return true;
    }
    if (!run(this.mapJob, ms)) return true;
    this.mapJob = undefined;
    this.mapOf = { c: map.c, version: map.version };
    return map;
  }

  /** The map as a smaller copy of a sheet that shows the whole picture, when the next sheet does not and there is none. */
  mapFrom(before: Sheet | undefined): Sheet | undefined {
    const s = this.sheet!;
    if (!before || before.c !== s.c || this.mapOf?.c === s.c || holdsAll(s) || !holdsAll(before)) return undefined;
    const map = emptyMap(before);
    const r = map.view.k / before.view.k;
    map.ctx.drawImage(before.canvas, map.view.x - before.view.x * r, map.view.y - before.view.y * r, before.canvas.width * r, before.canvas.height * r);
    this.mapOf = { c: s.c, version: before.version };
    return map;
  }

  /** Nothing moves: lets go of the canvases kept for the next sheets. */
  rest(): void {
    this.spare = [];
    this.sheet?.c.drop();
  }

  private start(q: Wanted): Job {
    const { c, version, state, cam, w, h } = q;
    const m = roomOf(q);
    const all = { x: 0, y: 0, w: w + 2 * m, h: h + 2 * m };
    const s = this.sheet;
    if (s?.c === c && s.view.k === cam.k) {
      const at = screenOn(s.view, q);
      const whole = { x: 0, y: 0, w: s.canvas.width, h: s.canvas.height };
      if (s.version !== version) {
        // another state of the picture, all that the screen shows drawn anew: in the same place, where that will do
        if (fits(s, q) && inside(at, whole, 0)) return jobOf(this.empty(whole, s.view, c, version), [at], at, state);
      } else {
        // more of the one shown
        if (fits(s, q) && area(around(s.has, whole)) > 0 && inside(at, whole, m / 4)) return jobOf(s, around(s.has, whole), whole, state);
        // moved by whole pixels, so that what is copied stays sharp; while a pan goes on, most of the room is ahead
        const dx = Math.round(m * (1 - 0.75 * q.toward.x)) - at.x;
        const dy = Math.round(m * (1 - 0.75 * q.toward.y)) - at.y;
        const sheet = this.empty(all, { k: cam.k, x: s.view.x + dx, y: s.view.y + dy }, c, version);
        const kept = clip({ x: s.has.x + dx, y: s.has.y + dy, w: s.has.w, h: s.has.h }, all);
        if (kept.w > 0 && kept.h > 0) {
          sheet.ctx.drawImage(s.canvas, kept.x - dx, kept.y - dy, kept.w, kept.h, kept.x, kept.y, kept.w, kept.h);
          return jobOf(sheet, around(kept, all), all, state);
        }
        return jobOf(sheet, [all], all, state);
      }
    }
    const has = { x: m, y: m, w, h };
    return jobOf(this.empty(all, { k: cam.k, x: cam.x + m, y: cam.y + m }, c, version), [has], has, state);
  }

  /** A sheet with nothing on it: a kept one, or a new one. */
  private empty({ w, h }: Rect, view: View, c: Prepared, version: number): Sheet {
    const at = this.spare.findIndex((s) => s.canvas.width === w && s.canvas.height === h);
    const has = { x: 0, y: 0, w: 0, h: 0 };
    if (at < 0) {
      this.spare = [];
      const canvas = newSurface(w, h);
      return { canvas, ctx: contextOf(canvas), view, has, c, version };
    }
    const { canvas, ctx } = this.spare.splice(at, 1)[0];
    unplace(ctx);
    ctx.clearRect(0, 0, w, h);
    return { canvas, ctx, view, has, c, version };
  }
}

/** The room around the screen, in pixels of the sheet. */
const roomOf = ({ dpr }: { dpr: number }): number => Math.round(ROOM * dpr);

/** The sheet is large enough for the screen with its room, and not much too large. */
function fits({ canvas }: Sheet, q: Wanted): boolean {
  const w = q.w + 2 * roomOf(q);
  const h = q.h + 2 * roomOf(q);
  return canvas.width >= w && canvas.height >= h && canvas.width * canvas.height <= SPARE * w * h;
}

/** Where the screen is on a sheet drawn at the camera's scale. */
export function screenOn(view: View, { cam, w, h }: { cam: View; w: number; h: number }): Rect {
  return { x: Math.round(view.x - cam.x), y: Math.round(view.y - cam.y), w, h };
}

/** `r` with `room` around it lies in `of`. */
const inside = (r: Rect, of: Rect, room: number): boolean => r.x - room >= of.x && r.y - room >= of.y && r.x + r.w + room <= of.x + of.w && r.y + r.h + room <= of.y + of.h;

function clip(r: Rect, to: Rect): Rect {
  const x = Math.max(r.x, to.x);
  const y = Math.max(r.y, to.y);
  return { x, y, w: Math.min(r.x + r.w, to.x + to.w) - x, h: Math.min(r.y + r.h, to.y + to.h) - y };
}

/** What of `all` is not in `r`, which lies in it. */
function around(r: Rect, all: Rect): Rect[] {
  const x1 = r.x + r.w;
  const y1 = r.y + r.h;
  return [
    { x: all.x, y: all.y, w: all.w, h: r.y - all.y },
    { x: all.x, y: y1, w: all.w, h: all.y + all.h - y1 },
    { x: all.x, y: r.y, w: r.x - all.x, h: r.h },
    { x: x1, y: r.y, w: all.x + all.w - x1, h: r.h },
  ].filter((p) => p.w > 0 && p.h > 0);
}

const area = (parts: readonly Rect[]): number => parts.reduce((n, p) => n + p.w * p.h, 0);

/** All of the picture is on the sheet. */
function holdsAll({ view: { k, x, y }, has, c }: Sheet): boolean {
  const m = MAP_MARGIN * k;
  return x - m >= has.x && y - m >= has.y && x + c.pic.width * k + m <= has.x + has.w && y + c.pic.height * k + m <= has.y + has.h;
}

/** A map of the picture of `s`, with nothing on it. */
function emptyMap({ c, version }: Sheet): Sheet {
  const w = c.pic.width + 2 * MAP_MARGIN;
  const h = c.pic.height + 2 * MAP_MARGIN;
  const k = Math.min(1, Math.sqrt(MAP_PX / (w * h)));
  const canvas = newSurface(Math.ceil(w * k), Math.ceil(h * k));
  return { canvas, ctx: contextOf(canvas), view: { k, x: MAP_MARGIN * k, y: MAP_MARGIN * k }, has: { x: 0, y: 0, w: canvas.width, h: canvas.height }, c, version };
}

function jobOf(sheet: Sheet, parts: readonly Rect[], has: Rect, state: SceneState): Job {
  return { sheet, steps: all(sheet, parts, state), parts, has, spent: 0, done: false };
}

function* all(s: Sheet, parts: readonly Rect[], state: SceneState): Generator<void> {
  for (const part of parts) yield* paint(s.ctx, s.c, s.view, part, state);
}

/** Goes on with a job for `ms` at most; true once it is done. */
function run(job: Job, ms: number): boolean {
  const t0 = performance.now();
  const done = goOn(job.steps, ms);
  job.spent += performance.now() - t0;
  return done;
}

/** Takes the steps of a drawing for `ms` at most; true once it is done. */
export function goOn(steps: Generator<void>, ms: number): boolean {
  const t0 = performance.now();
  let done: boolean;
  do done = !!steps.next().done;
  while (!done && performance.now() - t0 < ms);
  return done;
}
