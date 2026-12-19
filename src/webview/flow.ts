/**
 * Electric-flow layer: glowing charges travelling along wires on a canvas over the circuit (drawn by flow-engine.ts).
 *
 * The charges are drawn in a web worker (flow-worker.ts) on the canvas handed over to it, at the display's frame
 * rate: the page's thread, which handles the pointer and lays out the view, does no drawing for them, and they keep
 * flowing while the view is panned or zoomed. Where no worker can draw (no OffscreenCanvas, a worker refused), the
 * same engine draws on the page instead, at a lower frame rate, and stops while the view moves (the last frame moves
 * with it). Either way this class is the view's one handle on the charges.
 */
import { CANVAS_MIN, CANVAS_SCALE, FlowEngine, handle, type FlowMessage, type FlowMode, type FlowPalette, type FlowPath } from './flow-engine';
import FLOW_WORKER from './flow-worker?worker';

export { makePath, type FlowMode, type FlowPalette, type FlowPath } from './flow-engine';

/** Frames a second: in the worker, the display's own rate at most. */
const WORKER_FRAME_MS = 1000 / 60;
/**
 * On the page: every frame hands the whole canvas to the compositor on the page's thread, which costs far more than
 * drawing the charges when there is no GPU (a remote desktop, WSL, a VM); charges moving a few pixels a frame look as
 * smooth at this rate.
 */
const PAGE_FRAME_MS = 1000 / 30;
/** On the page: how long a pan or zoom pauses before the charges are drawn again at the new place (render.ts SETTLE_MS). */
const SETTLE_MS = 140;

type Box = { x: number; y: number; w: number; h: number };

export class FlowLayer {
  private worker?: Worker;
  private engine?: FlowEngine;
  private mode: FlowMode = 'all';
  private running: ReadonlySet<string> | null = null;
  /** Wires drawn now: a pulse on another is not sent. */
  private wires = new Set<string>();
  private max = 2500;
  private rate = 1;
  /** What the engine was told last, to tell it again if the worker fails and the page takes over. */
  private told = new Map<FlowMessage['t'], FlowMessage>();
  private asked = new Map<number, (answer: unknown) => void>();
  private asks = 0;
  private moving = false;
  private settleTimer = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    palette: FlowPalette,
  ) {
    this.told.set('palette', { t: 'palette', palette });
    this.worker = this.startWorker(palette);
    if (!this.worker) this.engine = new FlowEngine(canvas, palette, PAGE_FRAME_MS);
    document.addEventListener('visibilitychange', () => this.send({ t: 'hidden', hidden: document.hidden }));
  }

  /** The charges' worker, with the canvas handed over to it; undefined where it cannot run. */
  private startWorker(palette: FlowPalette): Worker | undefined {
    if (typeof FLOW_WORKER !== 'string' || !FLOW_WORKER || typeof Worker !== 'function' || typeof this.canvas.transferControlToOffscreen !== 'function') return undefined;
    // tests of the way without a worker
    if ((window as unknown as { CODE_GRAPH_FLOW_ON_PAGE?: boolean }).CODE_GRAPH_FLOW_ON_PAGE) return undefined;
    let worker: Worker;
    try {
      worker = new Worker(URL.createObjectURL(new Blob([FLOW_WORKER], { type: 'application/javascript' })));
    } catch (err) {
      console.warn('[CodeGraph] charges drawn on the page: no worker', err);
      return undefined;
    }
    worker.onmessage = (e: MessageEvent<{ id: number; answer: unknown }>) => {
      this.asked.get(e.data.id)?.(e.data.answer);
      this.asked.delete(e.data.id);
    };
    worker.onerror = (e) => this.takeOver(e);
    try {
      const off = this.canvas.transferControlToOffscreen();
      worker.postMessage({ t: 'init', canvas: off, palette, frameMs: WORKER_FRAME_MS } satisfies FlowMessage, [off]);
    } catch (err) {
      worker.terminate();
      // the canvas may be handed over already: the page draws on a new one
      queueMicrotask(() => this.takeOver(err));
      return worker;
    }
    return worker;
  }

  /** The worker failed: the page draws the charges on a new canvas, told all the worker was told. */
  private takeOver(err: unknown): void {
    if (!this.worker) return;
    console.warn('[CodeGraph] charges drawn on the page: the worker failed', err);
    this.worker.terminate();
    this.worker = undefined;
    for (const [, answer] of this.asked) answer(undefined);
    this.asked.clear();
    const fresh = this.canvas.cloneNode(false) as HTMLCanvasElement;
    this.canvas.replaceWith(fresh);
    this.canvas = fresh;
    const palette = (this.told.get('palette') as Extract<FlowMessage, { t: 'palette' }>).palette;
    this.engine = new FlowEngine(fresh, palette, PAGE_FRAME_MS);
    for (const m of this.told.values()) handle(this.engine, m);
    this.resize();
  }

  private send(m: FlowMessage): void {
    if (m.t !== 'pulse') this.told.set(m.t, m);
    if (this.worker) this.worker.postMessage(m);
    else if (this.engine) handle(this.engine, m);
  }

  private ask<T>(m: FlowMessage & { id: number }): Promise<T | undefined> {
    if (!this.worker) return Promise.resolve(this.engine ? (handle(this.engine, m) as T) : undefined);
    return new Promise((done) => {
      this.asked.set(m.id, done as (a: unknown) => void);
      this.worker!.postMessage(m);
    });
  }

  /** Where the charges are drawn (tests): in a worker, or on the page. */
  get inWorker(): boolean {
    return !!this.worker;
  }

  /** Hidden while blocks slide into a new layout, then faded in on the new wires. */
  fadeIn(ms: number): void {
    this.canvas.animate([{ opacity: 0 }, { opacity: 0, offset: ms / (ms + 160) }, { opacity: 1 }], { duration: ms + 160, easing: 'ease-out' });
  }

  setPalette(p: FlowPalette): void {
    this.send({ t: 'palette', palette: p });
  }

  setPaths(paths: FlowPath[]): void {
    this.wires = new Set(paths.map((p) => p.id));
    this.send({ t: 'paths', paths });
  }

  /** Blocks the charges pass under (render.ts coverBoxes). */
  setCovers(boxes: readonly Box[]): void {
    const c = new Float32Array(boxes.length * 4);
    boxes.forEach((b, i) => c.set([b.x, b.y, b.w, b.h], i * 4));
    this.send({ t: 'covers', covers: c });
  }

  setFocus(ids: Set<string> | null): void {
    this.send({ t: 'focus', ids: ids && [...ids] });
  }

  setMode(m: FlowMode): void {
    if (m === this.mode && this.told.has('mode')) return;
    this.mode = m;
    this.send({ t: 'mode', mode: m });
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
    this.send({ t: 'running', ids: ids && [...ids] });
  }

  /** The wires charges flow on now (null: all), for tests and the details panel. */
  get runningWires(): ReadonlySet<string> | null {
    return this.running;
  }

  get maxParticles(): number {
    return this.max;
  }
  set maxParticles(n: number) {
    this.max = n;
    this.send({ t: 'budget', maxParticles: n, speed: this.rate });
  }

  get speed(): number {
    return this.rate;
  }
  set speed(v: number) {
    this.rate = v;
    this.send({ t: 'budget', maxParticles: this.max, speed: v });
  }

  /**
   * Where the world is on screen. `moving`: a pan or zoom in progress. The worker keeps drawing the charges where the
   * wires are; on the page, the last frame is moved and scaled with the circuit by the compositor, and charges are
   * drawn again once the movement pauses (as the SVG, render.ts).
   */
  setTransform(x: number, y: number, k: number, moving = false): void {
    this.send({ t: 'transform', x, y, k });
    const engine = this.engine;
    if (this.worker || !engine) return;
    clearTimeout(this.settleTimer);
    if (!moving) {
      this.settle();
      return;
    }
    if (!this.moving) {
      this.moving = true;
      engine.freeze(true);
    }
    const d = engine.drawnT;
    const r = k / d.k;
    this.canvas.style.transform = `translate(${x - d.x * r}px, ${y - d.y * r}px) scale(${r})`;
    this.settleTimer = window.setTimeout(() => this.settle(), SETTLE_MS);
  }

  private settle(): void {
    clearTimeout(this.settleTimer);
    this.moving = false;
    this.canvas.style.transform = '';
    this.engine?.freeze(false);
  }

  resize(): void {
    const dpr = Math.max(CANVAS_MIN, Math.min(2, window.devicePixelRatio || 1) * CANVAS_SCALE);
    const r = this.canvas.getBoundingClientRect();
    this.send({ t: 'size', w: Math.max(1, Math.round(r.width * dpr)), h: Math.max(1, Math.round(r.height * dpr)), dpr });
  }

  /** Fire a single pulse along a wire (used by trace replay). */
  pulse(edgeId: string, color: string, reverse = false, dur = 700): void {
    if (this.wires.has(edgeId)) this.send({ t: 'pulse', edge: edgeId, color, reverse, dur });
  }

  /** What is on the canvas now (tests). */
  pixels(): Promise<{ width: number; height: number; data: Uint8ClampedArray } | undefined> {
    return this.ask({ t: 'pixels', id: ++this.asks });
  }

  /** Frames drawn so far (tests). */
  frames(): Promise<number | undefined> {
    return this.ask({ t: 'frames', id: ++this.asks });
  }
}
