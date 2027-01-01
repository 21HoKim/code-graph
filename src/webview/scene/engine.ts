/**
 * Draws the picture and keeps it up to date: what is selected, what a run lights up, the slide from one picture to the
 * next. Runs in a worker (worker.ts), or on the page where none can start; it knows nothing of the page but the
 * canvases it was given (fronts.ts), which the page moves as the view is panned and zoomed.
 *
 * The picture itself is drawn on sheets (sheets.ts), a few milliseconds at a time. A frame draws on top of the sheet
 * what changes from frame to frame: blocks called just now, the threads' call stacks, values passed, what is under
 * the pointer; and only the places where something of that changed.
 */
import { atOnce } from '../../shared/slices';
import { BLOCK_REACH, drawBlocks, type Shown } from './blocks';
import { css, parseColor, type Color } from './color';
import { Fronts, type Placed } from './fronts';
import { blinkPaint, type BlockState } from './looks';
import type { Camera } from './messages';
import { planMotion, type Fit } from './motion';
import { drawHooks, drawLabels } from './marks';
import { atRest, paint, PLAIN, restOf, worldOf, type Over, type SceneState } from './paint';
import type { Picture } from './picture';
import { RET, type PinValues } from './pinned';
import { Prepared } from './prepared';
import { goOn, screenOn, Sheets, type Sheet, type Wanted } from './sheets';
import { Slide, wiresOf, type Wires } from './slide';
import { place, unplace, type Rect, type Surface, type View } from './surface';
import type { Theme } from './theme';
import { Values, type Value } from './values';
import { HEADER_H } from '../layout/labels';

/** Time a frame may spend on a new sheet (ms): while something drawn on this thread moves, and while nothing does. */
const SLICE_MS = 7;
const SLICE_STILL_MS = 24;
/** How long the camera rests before a pan or zoom counts as over (ms). */
const REST_MS = 120;
/** How long nothing changes before the canvases kept for the next sheets are let go (ms). */
const IDLE_MS = 1500;
/** How long a block called just now blinks (ms). */
const BLINK_MS = 450;
/** How long a new value on a pin comes in (ms). */
const FLASH_MS = 600;
/** The outline of the block the editor's cursor is in swells and goes back, twice (ms each, widths). */
const CURSOR = { ms: 1200, times: 2, width: 2.2, swell: 1.8 } as const;
/** The glow of a stopped thread's block comes and goes (ms). */
const PAUSED_MS = 1600;
/** How far a glow reaches past its block (px of the world). */
const REACH = 26;
/** More changed places than this in one frame: the whole screen is drawn again. */
const MANY_PLACES = 80;

/** A block on a thread's call stack: `top`, the one whose own code runs. */
export interface Live {
  i: number;
  color: string;
  top: boolean;
}

/** The slide to a new picture: from the old one's world to the new one's, and the longest move shown (motion.ts). */
export interface Start {
  world: Fit;
  maxMove: number;
}

/** What was drawn so far, for tests. */
export interface Stats {
  frames: number;
  /** frames that drew all of the front again */
  full: number;
  frameMs: number;
  /** sheets (sheets.ts), the pixels drawn anew on them (not those copied from the one before), the time it took */
  sheets: number;
  painted: number;
  sheetMs: number;
  /** a run's values on the screen now */
  values: number;
}

const colors = new Map<string, Color>();
function colorOf(s: string): Color {
  let c = colors.get(s);
  if (!c) colors.set(s, (c = parseColor(s)));
  return c;
}

export class Engine {
  private readonly fronts: Fronts;
  private dpr = 1;
  /** The screen, in its own pixels, and where it shows the world. */
  private size = { w: 1, h: 1 };
  private camera: Camera = { x: 0, y: 0, k: 1 };
  private cam: View = this.camera;
  private theme?: Theme;
  private pic?: Picture;
  /** The page's number of the picture. */
  private no = 0;
  private c?: Prepared;
  private state: SceneState = PLAIN;
  /** Changes with the picture and its state: a sheet of another version is out of date. */
  private version = 0;
  private sheets = new Sheets();
  private asked = false;
  /** All of the front is to be drawn again; else only `damage` (its own pixels). */
  private all = true;
  private damage: Rect[] = [];
  private movedAt = 0;
  private zoomedAt = 0;
  /** Which way the screen moves over the picture, in a pan. */
  private toward = { x: 0, y: 0 };
  private restTimer = 0;
  private idleTimer = 0;
  private live = new Map<number, Live>();
  private blinks = new Map<number, { color: Color; t0: number }>();
  private over: Over = {};
  /** The selected block: marked at once, before the sheet that dims the rest is drawn. */
  private picked?: number;
  private cursor?: { i: number; t0: number };
  private pins = new Map<number, PinValues & { since: Map<string, number> }>();
  private values = new Values();
  private slide?: Slide;
  /** The wires alone, for the slide to the picture being laid out. */
  private wires?: Wires;
  readonly stats: Stats = { frames: 0, full: 0, frameMs: 0, sheets: 0, painted: 0, sheetMs: 0, values: 0 };
  /** Told once everything asked for is on the screen, and once the picture as it is now is, room around it or not (tests). */
  private waiting: (() => void)[] = [];
  private watching: (() => void)[] = [];

  /**
   * `canvases`: as fronts.ts has them; `say`: tells the page what they show; `onPage`: drawn on the page's own
   * thread, which moves the fronts as well (no worker).
   */
  constructor(
    canvases: Surface[],
    private say: (news: Placed) => void,
    private onPage = false,
  ) {
    this.fronts = new Fronts(canvases);
    // the graphics driver started again: everything drawn is gone
    for (const c of canvases)
      (c as EventTarget).addEventListener('contextrestored', () => {
        this.sheets = new Sheets();
        this.fronts.lost();
        this.stale();
      });
  }

  setTheme(t: Theme): void {
    this.theme = t;
    if (!this.pic) return;
    this.c = new Prepared(this.pic, t);
    this.stale();
  }

  setSize(w: number, h: number, dpr: number): void {
    this.dpr = dpr;
    this.size = { w: Math.max(1, Math.round(w * dpr)), h: Math.max(1, Math.round(h * dpr)) };
    this.cam = this.inPixels(this.camera);
    this.kick();
  }

  private inPixels({ x, y, k }: Camera): View {
    const d = this.dpr;
    return { x: x * d, y: y * d, k: k * d };
  }

  /** Where the page shows the world now (CSS px): it has moved the front already. */
  setCamera(camera: Camera): void {
    const cam = this.inPixels(camera);
    const was = this.cam;
    if (was.x === cam.x && was.y === cam.y && was.k === cam.k) return;
    this.camera = camera;
    this.cam = cam;
    this.movedAt = performance.now();
    if (was.k !== cam.k) this.zoomedAt = this.movedAt;
    this.toward = { x: Math.sign(was.x - cam.x), y: Math.sign(was.y - cam.y) };
    clearTimeout(this.restTimer);
    // once it rests: room around the screen again
    this.restTimer = setTimeout(() => this.kick(), REST_MS + 10) as unknown as number;
    this.kick();
  }

  /** Another picture, the page's number `no`, shown at `camera`; `start`: slides there from the one on the screen. */
  setPicture(pic: Picture, no: number, state: SceneState, camera: Camera, start?: Start): void {
    const { sheet } = this.sheets;
    this.no = no;
    this.camera = camera;
    this.cam = this.inPixels(camera);
    const motion = start && sheet && this.pic && !this.theme?.still ? planMotion(this.pic, pic, start.world, start.maxMove) : undefined;
    const wires = this.wires?.c === sheet?.c ? this.wires : undefined;
    this.slide = motion && new Slide({ sheet: sheet!, state: this.state }, motion, pic.blocks.length + pic.zones.length, wires, this.cam);
    this.wires = undefined;
    this.pic = pic;
    this.c = this.theme && new Prepared(pic, this.theme);
    this.state = state;
    this.live.clear();
    this.blinks.clear();
    this.values.clear();
    this.pins.clear();
    this.over = {};
    this.picked = undefined;
    this.cursor = undefined;
    this.stale();
  }

  /** Another picture is being laid out: gets ready to slide to it from this one. */
  expect(): void {
    const { sheet } = this.sheets;
    if (!sheet || this.slide || this.theme?.still) return;
    this.wires = wiresOf({ sheet, state: this.state }, this.cam, this.size.w, this.size.h);
    this.kick();
  }

  setState(s: Partial<SceneState>): void {
    this.state = { ...this.state, ...s };
    const node = this.state.lit?.node;
    const i = node === undefined ? -1 : this.pic!.blocks.findIndex((b) => b.id === node);
    this.picked = i < 0 ? undefined : i;
    if (i >= 0) this.touch(i);
    this.stale();
  }

  /** The blocks on the threads' call stacks now. */
  setLive(list: readonly Live[]): void {
    const now = new Map(list.map((l) => [l.i, l]));
    for (const [i, l] of this.live) {
      const n = now.get(i);
      if (n?.color !== l.color || n.top !== l.top) this.touch(i);
    }
    for (const i of now.keys()) if (!this.live.has(i)) this.touch(i);
    this.live = now;
  }

  /**
   * A call into this block just now: it blinks once in the calling thread's colour. A block called again while it
   * still blinks keeps blinking, so a busy function blinks steadily and a rarely called one once per call.
   */
  blink(i: number, color: string): void {
    if (this.blinks.has(i) || this.theme?.still) return;
    this.blinks.set(i, { color: colorOf(color), t0: performance.now() });
    this.kick();
  }

  /** What is under the pointer. */
  setOver(o: Over): void {
    if (this.over.block !== undefined) this.touch(this.over.block);
    if (this.over.zone !== undefined) this.touchTitle(this.over.zone);
    this.over = o;
    if (o.block !== undefined) this.touch(o.block);
    if (o.zone !== undefined) this.touchTitle(o.zone);
  }

  /** The block the editor's cursor is in, or that a step went to. */
  setCursor(i: number | undefined): void {
    if (this.cursor) this.touch(this.cursor.i);
    this.cursor = i === undefined ? undefined : { i, t0: performance.now() };
    if (i !== undefined) this.touch(i);
  }

  /** Values passed just now; `stay`: shown until cleared (a replay paused at this moment), not for a moment. */
  addValues(list: readonly Value[], stay: boolean): void {
    if (!this.c) return;
    this.values.add(this.c, list, stay ? undefined : performance.now());
    this.touchValues();
  }

  /** The values shown go (a jump to another moment). */
  clearValues(): void {
    this.touchValues();
    this.values.clear();
  }

  private touchValues(): void {
    const { sheet } = this.sheets;
    if (sheet) this.damage.push(...this.values.places(sheet.view));
    this.kick();
  }

  /** A replay's values on the pins of the blocks that have them; blocks not named have none. */
  setPinValues(list: readonly (PinValues & { i: number })[]): void {
    const now = performance.now();
    const next = new Map<number, PinValues & { since: Map<string, number> }>();
    for (const { i, ...v } of list) {
      const was = this.pins.get(i);
      const since = new Map<string, number>();
      const fresh = (name: string, value: string | undefined, before: string | undefined) => {
        const t = value !== before ? now : was?.since.get(name);
        if (t !== undefined && now - t < FLASH_MS && !this.theme?.still) since.set(name, t);
      };
      for (const [name, value] of v.args) fresh(name, value, was?.args.get(name));
      fresh(RET, v.ret, was?.ret);
      next.set(i, { ...v, since });
      this.touch(i);
    }
    for (const i of this.pins.keys()) if (!next.has(i)) this.touch(i);
    this.pins = next;
  }

  /** What was drawn no longer shows the picture as it is. */
  private stale(): void {
    this.version++;
    this.kick();
  }

  /** The place of a block is to be drawn again. */
  private touch(i: number): void {
    this.touchBox(this.pic!.blockBoxes, i, REACH, Infinity);
  }

  private touchTitle(zone: number): void {
    this.touchBox(this.pic!.zoneBoxes, zone, 1, HEADER_H);
  }

  private touchBox(boxes: Float32Array, i: number, reach: number, most: number): void {
    const { sheet } = this.sheets;
    if (sheet) this.damage.push(around(sheet.view, boxes, i, reach, most));
    this.kick();
  }

  private kick(): void {
    if (this.asked) return;
    this.asked = true;
    clearTimeout(this.idleTimer);
    requestAnimationFrame(this.frame);
  }

  private frame = (now: number): void => {
    this.asked = false;
    const c = this.c;
    if (!c) return;
    const t0 = performance.now();
    this.stats.frames++;
    const { sheets, fronts } = this;
    const moving = t0 - this.movedAt < REST_MS;
    const wanted: Wanted = { c, version: this.version, state: this.state, cam: this.cam, ...this.size, dpr: this.dpr, zooming: t0 - this.zoomedAt < REST_MS, toward: moving ? this.toward : { x: 0, y: 0 } };
    sheets.plan(wanted);
    const still = !this.slide && !this.changing() && !(this.onPage && moving);
    if (still) sheets.work(SLICE_STILL_MS);
    if (!fronts.turning) this.bring();
    // (a new picture: the front shows the one before until all that the screen shows of the new one is drawn)
    if (sheets.has(c)) this.draw(c, sheets.sheet!, now, t0);
    const lively = !!this.slide || this.changing();
    if (!still) sheets.work(SLICE_MS);
    if (this.wires && !this.wires.done && !sheets.busy) this.wires.done = goOn(this.wires.steps, SLICE_MS);
    // a sheet that is done waits until the page has turned to the front drawn last (`turned` goes on with it)
    const due = this.all || sheets.busy || this.wires?.done === false || (sheets.waiting ? !fronts.turning : sheets.needs(wanted));
    // while a pan or zoom goes on, the map waits: `restTimer` comes back for it
    const more = due || (!moving && !lively && !fronts.turning && !sheets.waiting && this.drawMap());
    Object.assign(this.stats, sheets.done, { frameMs: this.stats.frameMs + performance.now() - t0, values: this.values.size });
    this.answer(c, !more && !moving && !this.slide);
    if (more || lively) this.kick();
    else this.idleTimer = setTimeout(() => (sheets.rest(), fronts.rest()), IDLE_MS) as unknown as number;
  };

  /** Puts the next sheet on the screen, once it is done. */
  private bring(): void {
    const next = this.sheets.take();
    if (!next) return;
    if (next.grown) {
      this.damage.push(...next.grown);
      return;
    }
    this.all = true;
    if (this.fronts.bring(next.sheet, this.no)) this.tell(this.fronts.placed(this.dpr, this.camera));
    const map = this.sheets.mapFrom(next.before);
    if (map) this.tell(this.fronts.putMap(map, this.dpr, this.camera));
  }

  /** Tells the page what is drawn in this frame: in the next one, when it is there to be shown. */
  private tell(news: Placed): void {
    requestAnimationFrame(() => this.say(news));
  }

  /** The page shows this front now: the other one is free. */
  turned(i: number): void {
    if (this.fronts.shown(i)) this.kick();
  }

  /** Goes on with the map; true while there is more to do. */
  private drawMap(): boolean {
    const map = this.sheets.workOnMap(SLICE_MS, this.state);
    if (typeof map === 'boolean') return map;
    this.tell(this.fronts.putMap(map, this.dpr, this.camera));
    return false;
  }

  /** Draws the frame: a moment of a slide, or what changed. */
  private draw(c: Prepared, sheet: Sheet, now: number, t0: number): void {
    if (this.slide && !this.slide.draw(this.fronts.ctx, { sheet, state: this.state }, this.seen(sheet), now)) {
      this.slide = undefined;
      this.all = true;
    }
    if (!this.slide) this.show(c, sheet, t0);
  }

  /** The part of the front that is on the screen (its own pixels). */
  private seen({ view, canvas }: Sheet): Rect {
    const { cam, size } = this;
    const r = view.k / cam.k;
    return clipTo({ x: view.x - cam.x * r, y: view.y - cam.y * r, w: size.w * r, h: size.h * r }, { x: 0, y: 0, w: canvas.width, h: canvas.height });
  }

  /** Answers who waits; `rest`: nothing more is to be drawn (tests). */
  private answer(c: Prepared, rest: boolean): void {
    if (this.fronts.turning || this.sheets.waiting) return;
    const { sheet } = this.sheets;
    if (sheet?.c === c && sheet.version === this.version && sheet.view.k === this.cam.k && !this.all) for (const done of this.watching.splice(0)) requestAnimationFrame(done);
    if (rest) for (const done of this.waiting.splice(0)) done();
  }

  /** Resolves once everything asked for is on the screen; what blinks or glows may go on (tests). */
  settled(): Promise<void> {
    return new Promise((done) => {
      this.waiting.push(done);
      this.kick();
    });
  }

  /** Resolves in the frame after the one that shows the picture as it is now, sharp: the time then (ms since the epoch; tests). */
  shown(): Promise<number> {
    return new Promise((done) => {
      this.watching.push(() => done(performance.timeOrigin + performance.now()));
      this.kick();
    });
  }

  /** Something on the screen changes by itself. */
  private changing(): boolean {
    if (this.blinks.size || this.values.moving) return true;
    if (this.theme?.still) return false;
    if (this.cursor && performance.now() - this.cursor.t0 < CURSOR.ms * CURSOR.times) return true;
    if (this.state.stops.some((s) => s.paused)) return true;
    for (const p of this.pins.values()) if (p.since.size) return true;
    return false;
  }

  /** Draws the sheet, and over it what changes from frame to frame: all of the front, or the places where something did. */
  private show(c: Prepared, { canvas, has, view }: Sheet, now: number): void {
    for (const i of this.blinks.keys()) this.touch(i);
    if (this.values.moving) this.damage.push(...this.values.places(view));
    this.values.age(now);
    if (!this.theme?.still) {
      if (this.cursor && now - this.cursor.t0 < CURSOR.ms * CURSOR.times + 50) this.touch(this.cursor.i);
      for (const s of this.state.stops) if (s.paused) this.touch(s.i);
    }
    for (const [i, p] of this.pins) if (p.since.size) this.touch(i);
    const { ctx } = this.fronts;
    const parts = this.all || this.damage.length > MANY_PLACES ? undefined : this.damage.map((r) => clipTo(r, has)).filter((r) => r.w > 0 && r.h > 0);
    this.all = false;
    this.damage = [];
    if (parts?.length !== 0) {
      unplace(ctx);
      if (!parts) {
        this.stats.full++;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      ctx.save();
      ctx.beginPath();
      for (const r of parts ?? [has]) ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      ctx.fillStyle = css(c.theme.colors.bg);
      ctx.fillRect(has.x, has.y, has.w, has.h);
      ctx.drawImage(canvas, 0, 0);
      this.lively(c, now, parts);
      ctx.restore();
    }
    for (const [i, b] of this.blinks)
      if (now - b.t0 >= BLINK_MS) {
        this.blinks.delete(i);
        this.touch(i);
      }
    for (const p of this.pins.values()) for (const [name, t] of p.since) if (now - t >= FLASH_MS) p.since.delete(name);
  }

  /** What is drawn over the sheet; `parts`: only there. */
  private lively(c: Prepared, now: number, parts: readonly Rect[] | undefined): void {
    const { ctx } = this.fronts;
    const { view } = this.sheets.sheet!;
    const zone = this.over.zone;
    if (zone !== undefined) this.repaint(c, now, around(view, c.pic.zoneBoxes, zone, 1, HEADER_H), parts);
    const solid: Shown[] = [];
    for (const i of this.changed()) {
      const at = around(view, c.pic.blockBoxes, i, REACH, Infinity);
      if (!this.visible(at, parts)) continue;
      const s = this.now(c, i, now);
      // a see-through block shows what is under it: its place is drawn anew, not over the one on the sheet
      if (s.p.opacity === 1) solid.push(s);
      else this.repaint(c, now, at, parts);
    }
    place(ctx, view);
    if (solid.length) {
      atOnce(drawBlocks(ctx, c, view.k, solid));
      this.marksOver(c, solid);
    }
    this.values.draw(ctx, c, view.k, now);
    unplace(ctx);
  }

  /** The labels and marks that lie on blocks just drawn, over them again. */
  private marksOver(c: Prepared, blocks: readonly Shown[]): void {
    const { state } = this;
    if (!state.labels.length && !state.hooks.length && !state.stops.length) return;
    const { ctx } = this.fronts;
    const { view, has } = this.sheets.sheet!;
    const b = c.pic.blockBoxes;
    ctx.save();
    ctx.beginPath();
    for (const { i } of blocks) ctx.rect(b[i * 4] - BLOCK_REACH, b[i * 4 + 1] - BLOCK_REACH, b[i * 4 + 2] + 2 * BLOCK_REACH, b[i * 4 + 3] + 2 * BLOCK_REACH);
    ctx.clip();
    const seen = worldOf(view, has);
    drawLabels(ctx, c, view.k, seen, state.labels);
    drawHooks(ctx, c, view.k, seen, state.hooks, state.stops);
    ctx.restore();
  }

  /** The blocks not drawn as they are on the sheet. */
  private changed(): Set<number> {
    const out = new Set<number>([...this.live.keys(), ...this.blinks.keys(), ...this.pins.keys()]);
    if (this.over.block !== undefined) out.add(this.over.block);
    if (this.picked !== undefined && this.sheets.sheet!.version !== this.version) out.add(this.picked);
    if (this.cursor) out.add(this.cursor.i);
    if (!this.theme?.still) for (const s of this.state.stops) if (s.paused) out.add(s.i);
    return out;
  }

  /** How a block is drawn at this moment. */
  private now(c: Prepared, i: number, now: number): Shown {
    const rest = restOf(c, i, this.state);
    const l = this.live.get(i);
    const over = this.over.block === i ? this.over : undefined;
    const swell = this.cursor?.i === i ? this.swell(now) : undefined;
    const glow = this.theme?.still ? undefined : this.state.stops.find((s) => s.i === i && s.paused) && wave(now, PAUSED_MS);
    const extra: BlockState = { ...rest.state };
    let { key } = rest;
    if (l) {
      extra.live = { color: colorOf(l.color), top: l.top };
      key += `|${l.color}${l.top ? 1 : 0}`;
    }
    if (over) {
      extra.hover = true;
      key += '|h';
    }
    if (swell !== undefined) {
      extra.cursor = Math.round(swell * 20) / 20;
      key += `|c${extra.cursor}`;
    }
    if (glow !== undefined) {
      extra.paused = Math.round(glow * 20) / 20;
      key += `|p${extra.paused}`;
    }
    let p = c.block(i, key, extra);
    const b = this.blinks.get(i);
    if (b) p = blinkPaint(p, b.color, Math.min(1, (now - b.t0) / BLINK_MS), c.theme);
    const pin = this.pins.get(i);
    const values = pin && { ...pin, fresh: new Map([...pin.since].map(([name, t]) => [name, Math.min(1, (now - t) / FLASH_MS)])) };
    return { i, p, over, offers: rest.offers, values };
  }

  private swell(now: number): number {
    const t = now - this.cursor!.t0;
    return CURSOR.width + (this.theme?.still || t >= CURSOR.ms * CURSOR.times ? 0 : CURSOR.swell * wave(t, CURSOR.ms));
  }

  /** Draws a place of the front anew, with every block in it as it is at this moment. */
  private repaint(c: Prepared, now: number, at: Rect, parts: readonly Rect[] | undefined): void {
    const { ctx } = this.fronts;
    const { view, has } = this.sheets.sheet!;
    const r = clipTo(at, has);
    if (r.w <= 0 || r.h <= 0 || !this.visible(r, parts)) return;
    const changed = this.changed();
    unplace(ctx);
    ctx.fillStyle = css(c.theme.colors.bg);
    ctx.fillRect(r.x, r.y, r.w, r.h);
    atOnce(paint(ctx, c, view, r, this.state, (i) => (changed.has(i) ? this.now(c, i, now) : atRest(c, i, this.state)), this.over));
  }

  private visible(r: Rect, parts: readonly Rect[] | undefined): boolean {
    const meets = (q: Rect) => r.x < q.x + q.w && q.x < r.x + r.w && r.y < q.y + q.h && q.y < r.y + r.h;
    return parts ? parts.some(meets) : meets(this.sheets.sheet!.has);
  }

  /** What the screen shows, once settled (tests). */
  pixels(): ImageData {
    const { x, y, w, h } = screenOn(this.sheets.sheet!.view, { cam: this.cam, ...this.size });
    // oxlint-disable-next-line codegraph/redraw-cost -- asked by tests alone
    return this.fronts.ctx.getImageData(x, y, w, h);
  }
}

/** Where box `i` of a list is on a canvas, with `reach` around it (px of the world); `most`: only this much of its height. */
function around({ k, x, y }: View, boxes: Float32Array, i: number, reach: number, most: number): Rect {
  const r = reach * k + 2;
  return { x: boxes[i * 4] * k + x - r, y: boxes[i * 4 + 1] * k + y - r, w: boxes[i * 4 + 2] * k + 2 * r, h: Math.min(most, boxes[i * 4 + 3]) * k + 2 * r };
}

/** Up and down once every `ms`, slower at both ends (0–1). */
function wave(t: number, ms: number): number {
  return (1 - Math.cos((t / ms) * Math.PI * 2)) / 2;
}

/** A rectangle in whole pixels, inside another one. */
function clipTo(r: Rect, to: Rect): Rect {
  const x = Math.max(to.x, Math.floor(r.x));
  const y = Math.max(to.y, Math.floor(r.y));
  return { x, y, w: Math.min(to.x + to.w, Math.ceil(r.x + r.w)) - x, h: Math.min(to.y + to.h, Math.ceil(r.y + r.h)) - y };
}
