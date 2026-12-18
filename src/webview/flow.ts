/**
 * Electric-flow layer: glowing charges travelling along wires on a canvas
 * overlay. Forward charges = arguments flowing caller → callee; amber
 * charges travelling backwards = return values.
 *
 * Cheap by design: pre-rendered glow sprites + drawImage, viewport culling,
 * a global particle budget, at most FRAME_RATE frames a second, no drawing
 * while the view is panned or zoomed (the last frame moves with it), and the
 * loop sleeps when nothing is visible or the panel is hidden.
 */
import type { RelationKind } from '../core/analysis/model';
import type { Pt } from './layout';

/** Must match render.ts BREAK_AT (kept local to avoid a render↔flow import cycle). */
const BREAK_AT = 0.8;

export type FlowMode = 'all' | 'focus' | 'off';

export interface FlowPath {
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
}

const SPEED: Partial<Record<RelationKind, number>> = { call: 75, instantiate: 60, spawn: 120, net: 60 };
const SPACING = 60;
/** Time a frame's charges may take (ms): past it the layer draws fewer, so panning and clicks stay smooth. */
const FRAME_BUDGET_MS = 6;
/**
 * Frames a second the charges are drawn at. Every frame hands the whole canvas to the compositor, which costs far more
 * than drawing the charges when there is no GPU (a remote desktop, WSL, a VM); charges moving a few pixels a frame
 * look as smooth at this rate.
 */
const FRAME_RATE = 30;
/**
 * Canvas pixels per screen pixel, and per CSS pixel at least. Charges are soft glows: drawn at a lower resolution and
 * stretched by the browser they look the same, and each frame hands the compositor a half to a quarter of the pixels
 * (a canvas the size of a HiDPI panel costs more to hand over than to draw).
 */
const CANVAS_SCALE = 0.5;
const CANVAS_MIN = 0.75;
const FRAME_MS = 1000 / FRAME_RATE;
/** How long a pan or zoom pauses before the charges are drawn again at the new place (render.ts SETTLE_MS). */
const SETTLE_MS = 140;
/** The fewest charges kept under load, as a share of `maxParticles`. */
const MIN_LOAD_SCALE = 0.1;
/** ambient (not highlighted) wires carry sparser, dimmer charges */
const AMBIENT = 2.4;

export function makePath(
  id: string,
  kind: RelationKind,
  pts: Pt[],
  weight: number,
  returns: boolean,
  dashed: boolean,
  state: 'ok' | 'cut' | 'dead' = 'ok',
): FlowPath {
  const n = pts.length;
  const arr = new Float32Array(n * 2);
  const cum = new Float32Array(n);
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    arr[i * 2] = p.x;
    arr[i * 2 + 1] = p.y;
    if (i) cum[i] = cum[i - 1] + Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
    minx = Math.min(minx, p.x);
    miny = Math.min(miny, p.y);
    maxx = Math.max(maxx, p.x);
    maxy = Math.max(maxy, p.y);
  }
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return { id, kind, pts: arr, cum, len: cum[n - 1] ?? 0, weight, returns, dashed, bbox: [minx, miny, maxx, maxy], phase: (h % 1000) / 1000, state };
}

export class FlowLayer {
  private ctx: CanvasRenderingContext2D;
  private paths: FlowPath[] = [];
  private byId = new Map<string, FlowPath>();
  private focus: Set<string> | null = null;
  private mode: FlowMode = 'all';
  private tx = 0;
  private ty = 0;
  private k = 1;
  private raf = 0;
  private sprites = new Map<string, HTMLCanvasElement>();
  private bursts: Burst[] = [];
  private dpr = 1;
  /** Blocks, x y w h each: charges pass under them, hidden like their wires (see render.ts coverBoxes). */
  private covers = new Float32Array(0);
  maxParticles = 2500;
  speed = 1;
  /** Share of `maxParticles` drawn now: lowered while frames take too long, raised again when they are quick. */
  private loadScale = 1;
  /**
   * A run on the circuit (live, or a replay under way): the wires on the threads' call stacks at this moment. Charges
   * flow only there, so the flow means the same in a live run and in its replay. Null: every wire (no run).
   */
  private running: ReadonlySet<string> | null = null;
  /** When the last frame was drawn (rAF time), and the transform it was drawn with (see `setTransform`). */
  private drawnAt = 0;
  private drawnT = { x: 0, y: 0, k: 1 };
  private moving = false;
  private settleTimer = 0;
  /** Waiting for the next slot of the frame rate (a timer, not frames: every frame asked for costs a commit). */
  private wait = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private palette: FlowPalette,
  ) {
    this.ctx = canvas.getContext('2d')!;
    document.addEventListener('visibilitychange', () => (document.hidden ? this.stop() : this.start()));
  }

  /** Hidden while blocks slide into a new layout, then faded in on the new wires. */
  fadeIn(ms: number): void {
    this.canvas.animate([{ opacity: 0 }, { opacity: 0, offset: ms / (ms + 160) }, { opacity: 1 }], { duration: ms + 160, easing: 'ease-out' });
  }

  setPalette(p: FlowPalette): void {
    this.palette = p;
    this.sprites.clear();
  }

  setPaths(paths: FlowPath[]): void {
    this.paths = paths;
    this.byId = new Map(paths.map((p) => [p.id, p]));
    this.kick();
  }

  setCovers(boxes: readonly { x: number; y: number; w: number; h: number }[]): void {
    const c = new Float32Array(boxes.length * 4);
    boxes.forEach((b, i) => c.set([b.x, b.y, b.w, b.h], i * 4));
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

  /** The mode charges are drawn in now, for tests. */
  get currentMode(): FlowMode {
    return this.mode;
  }

  /** Charges only on these wires (a run's call stacks now), or on every wire (null). */
  setRunning(ids: ReadonlySet<string> | null): void {
    const same = ids === this.running || (!!ids && !!this.running && ids.size === this.running.size && [...ids].every((id) => this.running!.has(id)));
    if (same) return;
    this.running = ids;
    this.kick();
  }

  /** The wires charges flow on now (null: all), for tests and the details panel. */
  get runningWires(): ReadonlySet<string> | null {
    return this.running;
  }

  /**
   * Where the world is on screen. `moving`: a pan or zoom in progress — the last frame is moved and scaled with the
   * circuit by the compositor, and charges are drawn again once the movement pauses (as the SVG, render.ts).
   */
  setTransform(x: number, y: number, k: number, moving = false): void {
    this.tx = x;
    this.ty = y;
    this.k = k;
    clearTimeout(this.settleTimer);
    if (!moving) {
      this.settle();
      return;
    }
    if (!this.moving) {
      this.moving = true;
      this.stop();
    }
    const d = this.drawnT;
    const r = k / d.k;
    this.canvas.style.transform = `translate(${x - d.x * r}px, ${y - d.y * r}px) scale(${r})`;
    this.settleTimer = window.setTimeout(() => this.settle(), SETTLE_MS);
  }

  private settle(): void {
    clearTimeout(this.settleTimer);
    this.moving = false;
    this.canvas.style.transform = '';
    this.drawnAt = 0; // at once, not at the next slot of the frame rate
    this.kick();
  }

  resize(): void {
    this.dpr = Math.max(CANVAS_MIN, Math.min(2, window.devicePixelRatio || 1) * CANVAS_SCALE);
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.kick();
  }

  /** Fire a single pulse along a wire (used by trace replay). */
  pulse(edgeId: string, color: string, reverse = false, dur = 700): void {
    const p = this.byId.get(edgeId);
    if (!p) return;
    this.bursts.push({ path: p, t0: performance.now(), color, reverse, dur });
    this.kick(false);
  }

  start(): void {
    this.kick();
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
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
    if (!this.raf && !this.moving && !document.hidden) this.raf = requestAnimationFrame(this.frame);
  }

  /** The next frame, at the next slot of the frame rate. */
  private later(now: number): void {
    const due = Math.max(0, FRAME_MS - (performance.now() - now) - 1);
    this.wait = window.setTimeout(() => {
      this.wait = 0;
      if (!this.raf && !this.moving && !document.hidden) this.raf = requestAnimationFrame(this.frame);
    }, due);
  }

  private sprite(color: string, size: number): HTMLCanvasElement {
    const key = color + size;
    let s = this.sprites.get(key);
    if (s) return s;
    s = document.createElement('canvas');
    s.width = s.height = size;
    const c = s.getContext('2d')!;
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
    if (animating && this.paths.length && this.drawnAt && now - this.drawnAt < FRAME_MS - 2) {
      this.later(this.drawnAt);
      return;
    }
    const gap = this.drawnAt ? now - this.drawnAt : 0;
    this.drawnAt = now;
    this.drawnT = { x: this.tx, y: this.ty, k: this.k };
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
    const vx0 = -this.tx / k;
    const vy0 = -this.ty / k;
    const vx1 = vx0 + W / d / k;
    const vy1 = vy0 + H / d / k;
    const t = (now / 1000) * this.speed;
    const size = Math.round(Math.max(5, Math.min(16, 11 * Math.sqrt(k))) * d);
    const half = size / 2;
    ctx.globalCompositeOperation = 'lighter';

    // particle budget → spacing multiplier
    let total = 0;
    const visible: FlowPath[] = [];
    if (this.mode !== 'off') {
      for (const p of this.paths) {
        if (p.state === 'dead' || (p.dashed && p.state !== 'cut') || !SPEED[p.kind]) continue;
        if (this.running && !this.running.has(p.id)) continue;
        const b = p.bbox;
        if (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1) continue;
        const hot = !this.focus || this.focus.has(p.id);
        if (this.mode === 'focus' && !hot) continue;
        visible.push(p);
        total += p.len / SPACING;
      }
    }
    const budget = Math.max(1, total / (this.maxParticles * this.loadScale));
    const started = performance.now();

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
      ctx.globalAlpha = 1;
      // many simultaneous pulses would add up to white: dim them as they crowd
      const crowd = Math.min(1, 14 / Math.max(14, this.bursts.length));
      for (const b of this.bursts) {
        const u = (nowMs - b.t0) / b.dur;
        const s = (b.reverse ? 1 - u : u) * b.path.len;
        const spr = this.sprite(b.color, Math.round(size * 1.4));
        for (let tail = 0; tail < 4; tail++) {
          ctx.globalAlpha = (1 - tail * 0.24) * (0.35 + 0.65 * crowd);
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
    const late = gap > 2.5 * FRAME_MS && gap < 1000;
    if (ms > FRAME_BUDGET_MS) this.loadScale = Math.max(MIN_LOAD_SCALE, this.loadScale * Math.max(0.5, FRAME_BUDGET_MS / ms));
    else if (late) this.loadScale = Math.max(MIN_LOAD_SCALE, this.loadScale * 0.85);
    else if (ms < FRAME_BUDGET_MS / 2 && this.loadScale < 1) this.loadScale = Math.min(1, this.loadScale * 1.05);
  }

  /** Erases what was drawn over the blocks in view: the charges go under them. */
  private cover(ctx: CanvasRenderingContext2D, vx0: number, vy0: number, vx1: number, vy1: number): void {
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
  private drawCut(ctx: CanvasRenderingContext2D, p: FlowPath, t: number, size: number, half: number, hot: boolean, budget: number): void {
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

  private draw(ctx: CanvasRenderingContext2D, p: FlowPath, s: number, spr: HTMLCanvasElement, half: number): void {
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
