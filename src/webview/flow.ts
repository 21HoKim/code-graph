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
import { OffPage } from './offpage';

export { makePath, type FlowMode, type FlowPalette, type FlowPath } from './flow-engine';

/**
 * Frames a second on the page: every frame hands the whole canvas to the compositor on the page's thread, which costs
 * far more than drawing the charges when there is no GPU (a remote desktop, WSL, a VM); charges moving a few pixels a
 * frame look as smooth at this rate.
 */
const PAGE_FRAME_MS = 1000 / 30;
/** On the page: how long a pan or zoom pauses before the charges are drawn again at the new place (ms). */
const SETTLE_MS = 140;

export class FlowLayer {
  private readonly off: OffPage<FlowMessage>;
  /** Where the page draws: its engine. */
  private engine?: FlowEngine;
  private mode: FlowMode = 'all';
  private running: ReadonlySet<string> | null = null;
  /** Wires drawn now: a pulse on another is not sent. */
  private wires = new Set<string>();
  private max = 2500;
  private rate = 1;
  /** What the engine was told last, to tell it again if the worker fails and the page takes over. */
  private told = new Map<FlowMessage['t'], FlowMessage>();
  private moving = false;
  private settleTimer = 0;

  constructor(canvas: HTMLCanvasElement, palette: FlowPalette) {
    this.off = new OffPage<FlowMessage>([canvas], {
      name: 'the charges',
      script: FLOW_WORKER,
      onPage: ([c]) => {
        const engine = new FlowEngine(c, PAGE_FRAME_MS);
        this.engine = engine;
        return (m) => handle(engine, m);
      },
      recall: () => [...this.told.values()],
    });
    this.setPalette(palette);
    document.addEventListener('visibilitychange', () => this.send({ t: 'hidden', hidden: document.hidden }));
  }

  /** On the page (another one once the page has taken over from a worker). */
  private get canvas(): HTMLCanvasElement {
    return this.off.canvases[0];
  }

  private send(m: FlowMessage): void {
    if (m.t !== 'pulse') this.told.set(m.t, m);
    this.off.tell(m);
  }

  /** Where the charges are drawn (tests): in a worker, or on the page. */
  get inWorker(): boolean {
    return this.off.inWorker;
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

  /** What the charges pass under, x y w h each (scene/picture.ts `coversOf`). */
  setCovers(covers: Float32Array): void {
    this.send({ t: 'covers', covers });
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
   * drawn again once the movement pauses.
   */
  setTransform(x: number, y: number, k: number, moving = false): void {
    this.send({ t: 'transform', x, y, k });
    const engine = this.engine;
    if (!engine) return;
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
    return this.off.ask({ t: 'pixels' });
  }

  /** Frames drawn so far (tests). */
  frames(): Promise<number | undefined> {
    return this.off.ask({ t: 'frames' });
  }
}
