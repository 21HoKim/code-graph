/**
 * What draws the charges of the flow layer (flow.ts): glowing charges travelling along wires. Forward charges =
 * arguments flowing caller → callee; amber charges travelling backwards = return values.
 *
 * It needs nothing from the page but a canvas, so it runs in a web worker on an OffscreenCanvas (flow-worker.ts), off
 * the thread that handles the pointer, or on the page when no worker can start. Cheap by design: pre-rendered glow
 * sprites + drawImage, viewport culling, a global particle budget, a frame rate cap, and the loop sleeps when nothing
 * is visible or the panel is hidden.
 */
import type { RelationKind } from '../core/analysis/model';
import { CUT, DASHED, DEAD, RETURNS, type Currents } from './currents';
import { newSurface, type Ctx, type Surface } from './scene/surface';
import { BREAK_AT, lineOf } from './scene/wire';

export type FlowMode = 'all' | 'focus' | 'off';

/** The next frame: the display's, in a worker too where it has one, else a timer. */
const nextFrame: (cb: (now: number) => void) => number =
  typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(() => cb(performance.now()), 16) as unknown as number;
const cancelFrame: (id: number) => void = typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : (id) => clearTimeout(id);

interface FlowPath {
  id: string;
  kind: RelationKind;
  pts: Float32Array; // x0,y0,x1,y1,…
  cum: Float32Array; // cumulative length at each point
  len: number;
  weight: number;
  returns: boolean;
  dashed: boolean;
  bbox: [number, number, number, number];
  phase: number;
  /** ok: current flows · cut: it sparks and dies at the break · dead: nothing flows */
  state: 'ok' | 'cut' | 'dead';
}

export interface FlowPalette {
  call: string;
  spawn: string;
  instantiate: string;
  inherit: string;
  include: string;
  ret: string;
  broken: string;
  net: string;
}

/** Optional live events (dynamic tracing): bright pulses fired on demand. */
interface Burst {
  path: FlowPath;
  t0: number;
  color: string;
  reverse: boolean;
  dur: number;
  /** the stretch of the wire it runs: the part in view when it was fired (world px from the wire's start) */
  from: number;
  to: number;
}

/** A pulse takes this long (ms), and longer on a long stretch: the eye follows none faster than PULSE_SPEED (screen px/s). */
const PULSE_MS = 700;
export const PULSE_SPEED = 500;
/**
 * Between two pulses of one colour on a wire (ms): a replay fires at every frame, and calls closer than this would run
 * together into a line.
 */
export const PULSE_GAP_MS = 150;
/** Charges stay on a wire this long after its call is over (ms), as between two updates of a live run: a call shorter than a frame is seen in a replay too. */
const LINGER_MS = 250;

const SPEED: Partial<Record<RelationKind, number>> = { call: 75, instantiate: 60, spawn: 120, net: 60 };
const SPACING = 60;
/** Time a frame's charges may take (ms): past it the layer draws fewer, so panning and clicks stay smooth. */
const FRAME_BUDGET_MS = 6;
/**
 * Canvas pixels per screen pixel, and per CSS pixel at least. Charges are soft glows: drawn at a lower resolution and
 * stretched by the browser they look the same, and each frame hands the compositor a half to a quarter of the pixels
 * (a canvas the size of a HiDPI panel costs more to hand over than to draw).
 */
export const CANVAS_SCALE = 0.5;
export const CANVAS_MIN = 0.75;
/** The fewest charges kept under load, as a share of `maxParticles`. */
const MIN_LOAD_SCALE = 0.1;
/** ambient (not highlighted) wires carry sparser, dimmer charges */
const AMBIENT = 2.4;

/** Wire `i` for the charges: its line measured. */
function pathOf(c: Currents, i: number): FlowPath {
  const id = c.ids[i];
  const traits = c.traits[i];
  const pts = lineOf(c, i, c.style);
  const n = pts.length / 2;
  const cum = new Float32Array(n);
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (let k = 0; k < n; k++) {
    const x = pts[k * 2];
    const y = pts[k * 2 + 1];
    if (k) cum[k] = cum[k - 1] + Math.hypot(x - pts[k * 2 - 2], y - pts[k * 2 - 1]);
    minx = Math.min(minx, x);
    miny = Math.min(miny, y);
    maxx = Math.max(maxx, x);
    maxy = Math.max(maxy, y);
  }
  let h = 0;
  for (let q = 0; q < id.length; q++) h = (h * 31 + id.charCodeAt(q)) >>> 0;
  return {
    id,
    kind: c.kinds[c.kind[i]],
    pts,
    cum,
    len: cum[n - 1] ?? 0,
    weight: c.weight[i],
    returns: !!(traits & RETURNS),
    dashed: !!(traits & DASHED),
    bbox: [minx, miny, maxx, maxy],
    phase: (h % 1000) / 1000,
    state: traits & CUT ? 'cut' : traits & DEAD ? 'dead' : 'ok',
  };
}

/** The stretch of a wire from where it first comes into view to where it last leaves it; none when it is out of view. */
function inView({ pts, cum }: FlowPath, x0: number, y0: number, x1: number, y1: number): { from: number; to: number } | undefined {
  let from = Infinity;
  let to = 0;
  for (let i = 1; i < cum.length; i++) {
    const [x, y] = [pts[2 * i - 2], pts[2 * i - 1]];
    const [dx, dy] = [pts[2 * i] - x, pts[2 * i + 1] - y];
    // the shares of this piece at which it crosses the sides
    let a = 0;
    let b = 1;
    for (const [at, d, lo, hi] of [[x, dx, x0, x1], [y, dy, y0, y1]]) {
      if (!d) {
        if (at < lo || at > hi) b = -1;
        continue;
      }
      a = Math.max(a, Math.min((lo - at) / d, (hi - at) / d));
      b = Math.min(b, Math.max((lo - at) / d, (hi - at) / d));
    }
    if (a > b) continue;
    const len = cum[i] - cum[i - 1];
    from = Math.min(from, cum[i - 1] + a * len);
    to = cum[i - 1] + b * len;
  }
  return from < to ? { from, to } : undefined;
}

/** Draws the charges on one canvas; told what to draw by flow.ts, on the page or in a worker. */
export class FlowEngine {
  private ctx: Ctx;
  private paths: FlowPath[] = [];
  private byId = new Map<string, FlowPath>();
  private focus: Set<string> | null = null;
  private mode: FlowMode = 'all';
  private tx = 0;
  private ty = 0;
  private k = 1;
  private raf = 0;
  private sprites = new Map<string, Surface>();
  private bursts: Burst[] = [];
  private dpr = 1;
  /** Blocks, x y w h each: charges pass under them, hidden like their wires (scene/picture.ts `coversOf`). */
  private covers: Float32Array = new Float32Array(0);
  maxParticles = 2500;
  speed = 1;
  /** Share of `maxParticles` drawn now: lowered while frames take too long, raised again when they are quick. */
  private loadScale = 1;
  /**
   * A run on the circuit (live, or a replay under way): the wires on the threads' call stacks at this moment. Charges
   * flow only there, so the flow means the same in a live run and in its replay. Null: every wire (no run).
   */
  private running: ReadonlySet<string> | null = null;
  /** Wires that were among them a moment ago, and until when charges stay on them. */
  private lingering = new Map<string, number>();
  /** When the last frame was drawn (rAF time), and the transform it was drawn with (see flow.ts `setTransform`). */
  private drawnAt = 0;
  drawnT = { x: 0, y: 0, k: 1 };
  /** Not drawing: the page moves the last frame with the circuit during a pan or zoom (flow.ts). */
  private moving = false;
  private hidden = false;
  /** Frames drawn so far (tests: nothing is drawn while nothing changes). */
  frames = 0;
  /** Waiting for the next slot of the frame rate (a timer, not frames: every frame asked for costs a commit). */
  private wait = 0;

  /** Told before the first wires (flow.ts). */
  private palette!: FlowPalette;

  constructor(
    private canvas: Surface,
    /** Time between two frames at most as often (ms). */
    private frameMs: number,
  ) {
    this.ctx = canvas.getContext('2d') as Ctx;
  }

  setPalette(p: FlowPalette): void {
    this.palette = p;
    this.sprites.clear();
  }

  setWires(wires: Currents): void {
    this.paths = wires.ids.map((_, i) => pathOf(wires, i));
    this.byId = new Map(this.paths.map((p) => [p.id, p]));
    this.bursts = []; // they ran on the lines before
    this.kick();
  }

  /** Blocks, x y w h each (flow.ts `setCovers`). */
  setCovers(c: Float32Array): void {
    this.covers = c;
    this.kick();
  }

  setFocus(ids: Set<string> | null): void {
    this.focus = ids;
    this.kick();
  }

  setMode(m: FlowMode): void {
    this.mode = m;
    this.kick();
  }

  /** Charges only on these wires (a run's call stacks now), or on every wire (null). */
  setRunning(ids: ReadonlySet<string> | null): void {
    const same = ids === this.running || (!!ids && !!this.running && ids.size === this.running.size && [...ids].every((id) => this.running!.has(id)));
    if (same) return;
    const now = performance.now();
    for (const [id, until] of this.lingering) if (!ids || until <= now) this.lingering.delete(id);
    if (ids) for (const id of this.running ?? []) if (!ids.has(id)) this.lingering.set(id, now + LINGER_MS);
    this.running = ids;
    this.kick();
  }

  /** Where the world is on screen. */
  setTransform(x: number, y: number, k: number): void {
    this.tx = x;
    this.ty = y;
    this.k = k;
    this.kick();
  }

  /** While the page moves the last frame with the circuit (a pan or zoom on the page itself): nothing is drawn. */
  freeze(on: boolean): void {
    if (on === this.moving) return;
    this.moving = on;
    if (on) this.stop();
    else {
      this.drawnAt = 0; // at once, not at the next slot of the frame rate
      this.kick();
    }
  }

  /** The canvas size in its own pixels, and its pixels per CSS pixel. */
  setSize(w: number, h: number, dpr: number): void {
    this.dpr = dpr;
    this.canvas.width = w;
    this.canvas.height = h;
    this.kick();
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (hidden) this.stop();
    else this.kick();
  }

  /** What is on the canvas now (tests). */
  pixels(): { width: number; height: number; data: Uint8ClampedArray } {
    const { width, height } = this.canvas;
    // oxlint-disable-next-line codegraph/redraw-cost -- asked by tests alone
    return { width, height, data: this.ctx.getImageData(0, 0, width, height).data };
  }

  /** The world in view. */
  private view(): [x0: number, y0: number, x1: number, y1: number] {
    const { tx, ty, k, dpr } = this;
    return [-tx / k, -ty / k, (this.canvas.width / dpr - tx) / k, (this.canvas.height / dpr - ty) / k];
  }

  /** Fire a single pulse along a wire (a call, live or in a replay). */
  pulse(edgeId: string, color: string, reverse = false): void {
    const path = this.byId.get(edgeId);
    const part = path && inView(path, ...this.view());
    if (!part) return;
    const t0 = performance.now();
    if (this.bursts.some((b) => b.path === path && b.color === color && b.reverse === reverse && t0 - b.t0 < PULSE_GAP_MS)) return;
    const dur = Math.max(PULSE_MS, (((part.to - part.from) * this.k) / PULSE_SPEED) * 1000);
    this.bursts.push({ path, t0, color, reverse, dur, ...part });
    this.kick(false);
  }

  /** Takes the pulses under way off the wires: the replay jumped to another moment. */
  clearPulses(): void {
    this.bursts = [];
    this.kick();
  }

  stop(): void {
    cancelFrame(this.raf);
    this.raf = 0;
    clearTimeout(this.wait);
    this.wait = 0;
  }

  /** Draws again: at the next frame (`soon`: what is drawn changed), or at the next slot of the frame rate. */
  private kick(soon = true): void {
    if (this.wait) {
      if (!soon) return;
      clearTimeout(this.wait);
      this.wait = 0;
      this.drawnAt = 0;
    }
    if (!this.raf && !this.moving && !this.hidden) this.raf = nextFrame(this.frame);
  }

  /** The next frame, at the next slot of the frame rate. */
  private later(now: number): void {
    const due = Math.max(0, this.frameMs - (performance.now() - now) - 1);
    this.wait = setTimeout(() => {
      this.wait = 0;
      if (!this.raf && !this.moving && !this.hidden) this.raf = nextFrame(this.frame);
    }, due) as unknown as number;
  }

  private sprite(color: string, size: number): Surface {
    const key = color + size;
    let s = this.sprites.get(key);
    if (s) return s;
    s = newSurface(size, size);
    const c = s.getContext('2d') as Ctx;
    const g = c.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.22, color);
    g.addColorStop(0.55, withAlpha(color, 0.35));
    g.addColorStop(1, withAlpha(color, 0));
    c.fillStyle = g;
    c.fillRect(0, 0, size, size);
    this.sprites.set(key, s);
    return s;
  }

  private frame = (now: number): void => {
    this.raf = 0;
    if (this.moving) return;
    const animating = this.mode !== 'off' || this.bursts.length > 0;
    // between two slots of the frame rate: nothing drawn (a still picture is drawn at once)
    if (animating && this.paths.length && this.drawnAt && now - this.drawnAt < this.frameMs - 2) {
      this.later(this.drawnAt);
      return;
    }
    const gap = this.drawnAt ? now - this.drawnAt : 0;
    this.drawnAt = now;
    this.drawnT = { x: this.tx, y: this.ty, k: this.k };
    this.frames++;
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!animating || !this.paths.length) {
      this.drawnAt = 0;
      return;
    }

    const d = this.dpr;
    const k = this.k;
    // visible world rectangle
    const [vx0, vy0, vx1, vy1] = this.view();
    const t = (now / 1000) * this.speed;
    const size = Math.round(Math.max(5, Math.min(16, 11 * Math.sqrt(k))) * d);
    const half = size / 2;
    ctx.globalCompositeOperation = 'lighter';

    // particle budget → spacing multiplier
    const started = performance.now();
    let total = 0;
    const visible: FlowPath[] = [];
    if (this.mode !== 'off') {
      for (const p of this.paths) {
        if (p.state === 'dead' || (p.dashed && p.state !== 'cut') || !SPEED[p.kind]) continue;
        if (this.running && !this.running.has(p.id) && !((this.lingering.get(p.id) ?? 0) > started)) continue;
        const b = p.bbox;
        if (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1) continue;
        const hot = !this.focus || this.focus.has(p.id);
        if (this.mode === 'focus' && !hot) continue;
        visible.push(p);
        total += p.len / SPACING;
      }
    }
    const budget = Math.max(1, total / (this.maxParticles * this.loadScale));

    for (const p of visible) {
      const hot = !this.focus || this.focus.has(p.id);
      if (p.state === 'cut') {
        this.drawCut(ctx, p, t, size, half, hot, budget);
        continue;
      }
      const color = (this.palette as unknown as Record<string, string>)[p.kind] ?? this.palette.call;
      const spr = this.sprite(color, size);
      const lit = hot && !!this.focus;
      const spacing = (SPACING * budget * (lit ? 1 : AMBIENT)) / Math.min(2.2, 1 + Math.log2(p.weight) * 0.35);
      const v = SPEED[p.kind]!;
      ctx.globalAlpha = lit ? 1 : this.focus ? 0.22 : 0.55;
      const off = (t * v + p.phase * spacing) % spacing;
      for (let s = off; s < p.len; s += spacing) this.draw(ctx, p, s, spr, half);
      if (p.returns && lit) {
        const rs = this.sprite(this.palette.ret, Math.round(size * 0.8));
        const rsp = spacing * 1.9;
        const roff = (t * v * 0.75 + p.phase * rsp * 0.5) % rsp;
        for (let s = roff; s < p.len; s += rsp) this.draw(ctx, p, p.len - s, rs, half * 0.8);
      }
    }

    // trace bursts
    if (this.bursts.length) {
      const nowMs = performance.now();
      this.bursts = this.bursts.filter((b) => nowMs - b.t0 < b.dur);
      // one over the other: added up, those that share a stretch would turn white and lose their threads' colours
      ctx.globalCompositeOperation = 'source-over';
      for (const b of this.bursts) {
        const u = (nowMs - b.t0) / b.dur;
        const s = b.from + (b.reverse ? 1 - u : u) * (b.to - b.from);
        const spr = this.sprite(b.color, Math.round(size * 1.4));
        for (let tail = 0; tail < 4; tail++) {
          ctx.globalAlpha = 1 - tail * 0.24;
          this.draw(ctx, b.path, s - (b.reverse ? -1 : 1) * tail * 7, spr, half * 1.4);
        }
      }
    }
    this.cover(ctx, vx0, vy0, vx1, vy1);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    this.adapt(performance.now() - started, gap);
    this.later(now);
  };

  /**
   * Many wires in view (a large workspace at a coarse level) mean thousands of charges a frame: when drawing them
   * takes longer than its share of a frame, fewer are drawn, and more again once it is cheap. A small view never
   * reaches the limit and looks the same.
   */
  private adapt(ms: number, gap: number): void {
    // frames coming much later than the rate asks: the page as a whole is too slow (painting, the compositor), not
    // only the charges — fewer of them too
    const late = gap > 2.5 * this.frameMs && gap < 1000;
    if (ms > FRAME_BUDGET_MS) this.loadScale = Math.max(MIN_LOAD_SCALE, this.loadScale * Math.max(0.5, FRAME_BUDGET_MS / ms));
    else if (late) this.loadScale = Math.max(MIN_LOAD_SCALE, this.loadScale * 0.85);
    else if (ms < FRAME_BUDGET_MS / 2 && this.loadScale < 1) this.loadScale = Math.min(1, this.loadScale * 1.05);
  }

  /** Erases what was drawn over the blocks in view: the charges go under them. */
  private cover(ctx: Ctx, vx0: number, vy0: number, vx1: number, vy1: number): void {
    const c = this.covers;
    if (!c.length) return;
    const d = this.dpr;
    const k = this.k;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.globalAlpha = 1;
    ctx.beginPath();
    for (let i = 0; i < c.length; i += 4) {
      const x = c[i];
      const y = c[i + 1];
      const w = c[i + 2];
      const h = c[i + 3];
      if (x > vx1 || y > vy1 || x + w < vx0 || y + h < vy0) continue;
      ctx.rect((x * k + this.tx) * d, (y * k + this.ty) * d, w * k * d, h * k * d);
    }
    ctx.fill();
  }

  /**
   * Current runs up to the break, then sparks and dies. Under the same particle budget as the other wires
   * (`budget` ≥ 1 spreads the charges out): a view with thousands of cut wires would otherwise draw them all.
   */
  private drawCut(ctx: Ctx, p: FlowPath, t: number, size: number, half: number, hot: boolean, budget: number): void {
    const end = p.len * BREAK_AT;
    const spr = this.sprite(this.palette.broken, size);
    ctx.globalAlpha = hot ? 1 : 0.45;
    const spacing = SPACING * 1.4 * budget;
    const off = (t * 55 + p.phase * spacing) % spacing;
    for (let s = off; s < end; s += spacing) {
      ctx.globalAlpha = (hot ? 1 : 0.45) * Math.min(1, (end - s) / 30 + 0.15);
      this.draw(ctx, p, s, spr, half);
    }
    // sparks at the break: on one wire in `budget`, picked by the wire's phase so the same ones keep sparking
    if (p.phase * budget > 1) return;
    const spark = this.sprite('#ffffff', Math.round(size * 0.7));
    for (let i = 0; i < 3; i++) {
      const j = Math.sin(t * 23 + i * 2.1 + p.phase * 9);
      if (j < 0.2) continue;
      ctx.globalAlpha = j * (hot ? 0.9 : 0.4);
      this.draw(ctx, p, end + (j - 0.6) * 6, spark, half * 0.7);
    }
  }

  private draw(ctx: Ctx, p: FlowPath, s: number, spr: Surface, half: number): void {
    if (s < 0 || s > p.len) return;
    const cum = p.cum;
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    const seg = cum[hi] - cum[lo] || 1;
    const u = (s - cum[lo]) / seg;
    const x = p.pts[lo * 2] + (p.pts[hi * 2] - p.pts[lo * 2]) * u;
    const y = p.pts[lo * 2 + 1] + (p.pts[hi * 2 + 1] - p.pts[lo * 2 + 1]) * u;
    const d = this.dpr;
    const sx = (x * this.k + this.tx) * d - half;
    const sy = (y * this.k + this.ty) * d - half;
    // a wire in view can run far outside it: only the charges on screen are drawn
    if (sx > this.canvas.width || sy > this.canvas.height || sx < -2 * half || sy < -2 * half) return;
    ctx.drawImage(spr, sx, sy);
  }
}

function withAlpha(color: string, a: number): string {
  const c = color.trim();
  if (c.startsWith('#')) {
    const hex = c.length === 4 ? c.slice(1).split('').map((h) => h + h).join('') : c.slice(1, 7);
    const n = parseInt(hex, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  const m = /rgba?\(([^)]+)\)/.exec(c);
  if (m) {
    const [r, g, b] = m[1].split(',').map((s) => s.trim());
    return `rgba(${r},${g},${b},${a})`;
  }
  return c;
}

/** What the page tells the engine (flow.ts), in a worker or not; `pixels` and `frames` are answered. */
export type FlowMessage =
  | { t: 'wires'; wires: Currents }
  | { t: 'covers'; covers: Float32Array }
  | { t: 'focus'; ids: string[] | null }
  | { t: 'mode'; mode: FlowMode }
  | { t: 'running'; ids: string[] | null }
  | { t: 'palette'; palette: FlowPalette }
  | { t: 'transform'; x: number; y: number; k: number }
  | { t: 'size'; w: number; h: number; dpr: number }
  | { t: 'hidden'; hidden: boolean }
  | { t: 'pulse'; edge: string; color: string; reverse: boolean }
  | { t: 'clearPulses' }
  | { t: 'budget'; maxParticles: number; speed: number }
  | { t: 'pixels'; id?: number }
  | { t: 'frames'; id?: number };

/** Applies a message to an engine; the answer to one that asks (`pixels`, `frames`). */
export function handle(engine: FlowEngine, m: FlowMessage): unknown {
  switch (m.t) {
    case 'wires':
      engine.setWires(m.wires);
      return undefined;
    case 'covers':
      engine.setCovers(m.covers);
      return undefined;
    case 'focus':
      engine.setFocus(m.ids && new Set(m.ids));
      return undefined;
    case 'mode':
      engine.setMode(m.mode);
      return undefined;
    case 'running':
      engine.setRunning(m.ids && new Set(m.ids));
      return undefined;
    case 'palette':
      engine.setPalette(m.palette);
      return undefined;
    case 'transform':
      engine.setTransform(m.x, m.y, m.k);
      return undefined;
    case 'size':
      engine.setSize(m.w, m.h, m.dpr);
      return undefined;
    case 'hidden':
      engine.setHidden(m.hidden);
      return undefined;
    case 'pulse':
      engine.pulse(m.edge, m.color, m.reverse);
      return undefined;
    case 'clearPulses':
      engine.clearPulses();
      return undefined;
    case 'budget':
      engine.maxParticles = m.maxParticles;
      engine.speed = m.speed;
      return undefined;
    case 'pixels':
      return engine.pixels();
    case 'frames':
      return engine.frames;
  }
}
