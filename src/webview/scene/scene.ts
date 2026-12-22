/**
 * The circuit on the page: blocks, containers, wires and what a selection, a run or a hook marks on them. This class is
 * the view's handle on it: it is told what the picture shows, says what is under the pointer, and passes the rest on
 * to the engine (engine.ts), which draws, in a web worker where one can run.
 *
 * The engine draws on canvases that have some room around the screen (fronts.ts); a pan or zoom moves and scales them,
 * here, without a word from the engine: the picture follows the hand in the next frame, whatever it holds.
 *
 * What is told in one go (a new picture, its selection, its labels) reaches the engine as one message, so no frame
 * shows a part of it.
 */
import type { Measure } from '../layout/labels';
import type { PEdge } from '../projection';
import { OffPage } from '../offpage';
import { parseColor } from './color';
import { Engine, type Live, type Start } from './engine';
import { CANVASES, type Placed } from './fronts';
import { hookMarks, wireLabels, type Hooks } from './labels';
import { handle, type Camera, type SceneMessage } from './messages';
import { durationFor, type Fit } from './motion';
import { PLAIN, type Lit, type SceneState } from './paint';
import { pick, type Hit } from './pick';
import { pictureOf, type Picture, type PictureInput } from './picture';
import type { PinValues } from './pinned';
import { readTheme, type Theme } from './theme';
import { valueOf } from './values';
import SCENE_WORKER from './worker?worker';

export type { Hit } from './pick';
export type { Hooks } from './labels';
export type { PinValues } from './pinned';

export interface Highlight extends Omit<Lit, 'solo'> {
  /** A thread's path: its wires drawn in this colour (the thread's). */
  color?: string;
}

/** A value passed just now, shown by the block it goes into or comes out of (`up`: a value returned). */
export interface Passed {
  node: string;
  text: string;
  color: string;
  up?: boolean;
}

export class Scene {
  /** What is drawn, and what is lit and marked on it. */
  pic?: Picture;
  state: SceneState = PLAIN;
  camera: Camera = { x: 0, y: 0, k: 1 };
  /** The blocks on the threads' call stacks now. */
  live: Live[] = [];
  /** A replay's values on the pins of blocks. */
  pinned: (PinValues & { i: number })[] = [];
  /** How long the slide to the last picture takes (0: none). */
  slideMs = 0;
  private readonly off: OffPage<SceneMessage, Placed>;
  /** How many pictures there were: the number of the last. */
  private no = 0;
  /** The front and the map on the screen: where the engine drew them, and the camera they are shown at. */
  private front?: Placed;
  private map?: Placed;
  private readonly at = { block: new Map<string, number>(), wire: new Map<string, number>() };
  private theme: Theme;
  private slide?: Start;
  /** Told, but not passed on yet. */
  private due = new Set<'picture' | 'state' | 'camera'>();
  private pointer?: { x: number; y: number };
  private over = '';

  constructor(private stage: HTMLElement) {
    const canvases = Array.from({ length: CANVASES }, () => {
      const canvas = document.createElement('canvas');
      canvas.className = 'scene';
      return canvas;
    });
    stage.append(...canvases);
    this.theme = readTheme();
    this.off = new OffPage<SceneMessage, Placed>(canvases, {
      name: 'the circuit',
      script: SCENE_WORKER,
      onPage: (list, say) => {
        const engine = new Engine(list, say, true);
        return (m) => handle(engine, m);
      },
      recall: () => this.recall(),
      hear: (news) => this.hear(news),
    });
    this.off.tell({ t: 'theme', theme: this.theme });
    this.resize();
    this.watchTheme();
  }

  /** All an engine has to be told that knows nothing. */
  private recall(): SceneMessage[] {
    this.front = this.map = undefined;
    this.place();
    const out: SceneMessage[] = [{ t: 'theme', theme: this.theme }, this.size()];
    if (this.pic) out.push({ t: 'picture', pic: this.pic, no: this.no, state: this.state, camera: this.camera }, { t: 'live', list: this.live }, { t: 'pins', list: this.pinned });
    return out;
  }

  // --- the canvases ---------------------------------------------------------

  /** The engine has drawn the front to be shown from now on, or a map. */
  private hear(news: Placed): void {
    this[news.t] = news;
    this.place();
    if (news.t === 'map') return;
    // on the screen from the frame after the next: the other front is free then
    requestAnimationFrame(() => requestAnimationFrame(() => this.off.tell({ t: 'turned', i: news.i })));
  }

  /** Puts the front and the map where the camera sees them; those of the picture before stay where they were. */
  private place(): void {
    const { front, map } = this;
    const under = map && map.no === front?.no ? map : undefined;
    const [mapCanvas, ...fronts] = this.off.canvases;
    for (const [canvas, on] of [[mapCanvas, under], ...fronts.map((c, i) => [c, front?.i === i ? front : undefined] as const)] as const) {
      const shown = on ? 'visible' : 'hidden';
      if (canvas.style.visibility !== shown) canvas.style.visibility = shown;
      if (!on) continue;
      if (on.no === this.no) on.cam = this.camera;
      lay(canvas, on);
    }
  }

  /** The editor's theme changes the variables of the page's root and the classes of its body. */
  private watchTheme(): void {
    const look = new MutationObserver(() => this.readTheme());
    look.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
    look.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => this.readTheme());
  }

  private readTheme(): void {
    const theme = readTheme();
    if (JSON.stringify(theme) === JSON.stringify(this.theme)) return;
    this.theme = theme;
    this.off.tell({ t: 'theme', theme });
  }

  // --- the picture --------------------------------------------------------

  /** Another picture. After `slideFrom`, blocks move from their places in the one on the screen. */
  draw(input: PictureInput): Picture {
    const was = this.pic;
    const pic = pictureOf(input);
    this.pic = pic;
    this.at.block = new Map(pic.blocks.map((b, i) => [b.id, i]));
    this.at.wire = new Map(pic.wires.ids.map((id, i) => [id, i]));
    this.state = { ...PLAIN, heat: !!input.heat };
    this.live = [];
    this.pinned = [];
    this.over = '';
    if (!was || this.theme.still) this.slide = undefined;
    this.slideMs = this.slide ? durationFor(pic.blocks.length + pic.zones.length) : 0;
    this.pass('picture');
    return pic;
  }

  /** Another picture is being laid out: the engine gets ready to slide to it. */
  expect(): void {
    if (this.pic) this.tell({ t: 'expect' });
  }

  /**
   * The next `draw` slides from the picture on the screen (motion.ts). `world` maps that one's world into the next
   * one's (the viewport moves too); moves longer than `maxMove` (px of the next one's world) cross-fade instead.
   */
  slideFrom(world: Fit, maxMove: number): void {
    this.slide = { world, maxMove };
  }

  /** Where the world is on screen (CSS px). */
  setCamera(x: number, y: number, k: number): void {
    this.camera = { x, y, k };
    this.pass('camera');
  }

  resize(): void {
    this.off.tell(this.size());
  }

  private size(): SceneMessage {
    const { width, height } = this.stage.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    // another display, or the editor's zoom: told by no resize
    this.sharper?.abort();
    this.sharper = new AbortController();
    matchMedia(`(resolution: ${dpr}dppx)`).addEventListener('change', () => this.resize(), { signal: this.sharper.signal });
    return { t: 'size', w: width, h: height, dpr };
  }
  private sharper?: AbortController;

  // --- what is lit and marked ---------------------------------------------

  /** Lights these blocks and wires and dims the rest; null: nothing is selected. The labels on wires go. */
  highlight(h: Highlight | null): void {
    const lit: Lit | null = h && { node: h.node, nodes: h.nodes, edges: h.edges, reads: h.reads, writes: h.writes, solo: h.color ? parseColor(h.color) : undefined };
    if (sameLit(lit, this.state.lit) && !this.state.labels.length) return;
    this.change({ lit, labels: [] });
  }

  /** Data labels on the lit wires: what travels on them. */
  dataLabels(items: readonly { edge: PEdge; text: string }[], measure: Measure): void {
    if (this.pic) this.change({ labels: wireLabels(this.pic, this.at.wire, items, measure) });
  }

  /** Dots where hooks are, badges on the blocks of stopped threads. */
  hookMarks(h: Hooks, measure: Measure): void {
    if (!this.pic) return;
    const marks = hookMarks(this.pic, this.at.block, this.at.wire, h, measure);
    const { hooks, stops } = this.state;
    if (marks.hooks.length || marks.stops.length || hooks.length || stops.length) this.change(marks);
  }

  private change(s: Partial<SceneState>): void {
    this.state = { ...this.state, ...s };
    this.pass('state');
  }

  /** The block the editor's cursor is in, or a step went to (null: none here). */
  pulse(id: string | null): void {
    this.flush();
    this.off.tell({ t: 'cursor', i: id === null ? undefined : this.at.block.get(id) });
  }

  // --- a run --------------------------------------------------------------

  /** Blocks on some thread's call stack, in that thread's colour (`top`: running its own code). */
  setActive(active: ReadonlyMap<string, { color: string; top: boolean }>): void {
    const list: Live[] = [];
    for (const [id, { color, top }] of active) {
      const i = this.at.block.get(id);
      if (i !== undefined) list.push({ i, color, top });
    }
    const was = this.live;
    // a replay says this every frame: only what changed goes on
    if (list.length === was.length && list.every((l, k) => l.i === was[k].i && l.color === was[k].color && l.top === was[k].top)) return;
    this.live = list;
    this.tell({ t: 'live', list });
  }

  /** A call into this block just now: it blinks once in the calling thread's colour. */
  blink(id: string, color: string): void {
    const i = this.at.block.get(id);
    if (i !== undefined) this.tell({ t: 'blink', i, color });
  }

  /** Values passed just now, each shown by its block for a moment; `stay`: until they are cleared (a paused replay). */
  showValues(items: readonly Passed[], measure: Measure, stay = false): void {
    const list = items.flatMap((v) => {
      const i = this.at.block.get(v.node);
      return i === undefined ? [] : [valueOf(i, v, measure)];
    });
    if (list.length) this.tell({ t: 'values', list, stay });
  }

  /** The values shown go: the replay is at another moment. */
  clearValues(): void {
    this.tell({ t: 'clear' });
  }

  /** Replay: the values on the pins of blocks with pins (blocks not in `values` have none). */
  pinValues(values: ReadonlyMap<string, PinValues>): void {
    if (!values.size && !this.pinned.length) return;
    const list = [...values].flatMap(([id, v]) => {
      const i = this.at.block.get(id);
      return i === undefined ? [] : [{ ...v, i }];
    });
    if (samePins(list, this.pinned)) return;
    this.pinned = list;
    this.tell({ t: 'pins', list });
  }

  // --- the pointer --------------------------------------------------------

  /** What is at this place of the page. */
  pick(clientX: number, clientY: number): Hit | null {
    if (!this.pic) return null;
    const r = this.stage.getBoundingClientRect();
    const { x, y, k } = this.camera;
    return pick(this.pic, this.state, (clientX - r.left - x) / k, (clientY - r.top - y) / k);
  }

  /** The pointer is there now (null: it left): what is under it lights up. */
  hover(at: { clientX: number; clientY: number } | null): Hit | null {
    this.pointer = at ? { x: at.clientX, y: at.clientY } : undefined;
    const hit = at && this.pick(at.clientX, at.clientY);
    const over = hit?.body ? {} : (hit?.over ?? {});
    const key = JSON.stringify(over);
    if (key !== this.over) {
      this.over = key;
      this.tell({ t: 'over', over });
    }
    // style.css: the pointer's form
    const on = !hit || hit.body ? '' : hit.edge ? 'wire' : hit.over.zone !== undefined && !hit.act ? '' : 'block';
    if ((this.stage.dataset.over ?? '') !== on) this.stage.dataset.over = on;
    const tip = hit?.tip ?? '';
    if (this.stage.title !== tip) this.stage.title = tip;
    return hit;
  }

  // --- to the engine --------------------------------------------------------

  /** Something for the engine that belongs to the picture on its way to it: that goes first. */
  private tell(m: SceneMessage): void {
    this.flush();
    this.off.tell(m);
  }

  /** Passes on what changed, once everything now being told is. */
  private pass(what: 'picture' | 'state' | 'camera'): void {
    if (!this.due.size) queueMicrotask(() => this.flush());
    this.due.add(what);
  }

  private flush(): void {
    const { due } = this;
    if (!due.size) return;
    this.due = new Set();
    if (due.has('picture')) {
      // the front goes on showing the picture before, where it is, until the engine has drawn this one
      this.no++;
      this.off.tell({ t: 'picture', pic: this.pic!, no: this.no, state: this.state, camera: this.camera, start: this.slide });
      this.slide = undefined;
    } else {
      if (due.has('state')) this.off.tell({ t: 'state', state: this.state });
      if (due.has('camera')) {
        this.place();
        this.off.tell({ t: 'camera', camera: this.camera });
      }
    }
    // something else may be under the pointer now
    if (this.pointer && !due.has('state')) this.hover({ clientX: this.pointer.x, clientY: this.pointer.y });
  }

  // --- tests ----------------------------------------------------------------

  /** Whether a worker draws (else the page). */
  get inWorker(): boolean {
    return this.off.inWorker;
  }

  /** Resolves once all told so far is on the screen. */
  settled(): Promise<void | undefined> {
    this.flush();
    return this.off.ask<void>({ t: 'settled' });
  }

  /** Resolves once the screen shows the picture as it is now, sharp: when that was (ms since the epoch). */
  shown(): Promise<number | undefined> {
    this.flush();
    return this.off.ask<number>({ t: 'shown' });
  }

  /** What the screen shows, once settled. */
  pixels(): Promise<ImageData | undefined> {
    return this.off.ask<ImageData>({ t: 'pixels' });
  }

  /** Frames and sheets drawn so far, and the time they took. */
  stats(): Promise<Engine['stats'] | undefined> {
    return this.off.ask<Engine['stats']>({ t: 'stats' });
  }
}

/** A canvas on the page so that it shows the world where the camera sees it. */
function lay(canvas: HTMLCanvasElement, { view, w, h, dpr, cam }: Placed): void {
  const { style } = canvas;
  const [width, height] = [`${w / dpr}px`, `${h / dpr}px`];
  if (style.width !== width) style.width = width;
  if (style.height !== height) style.height = height;
  // 1: at the scale it was drawn at. In whole pixels of the screen then: moved by a part of one, every letter would be
  // smeared over two
  const r = (cam.k * dpr) / view.k;
  const at = (v: number, c: number) => (r === 1 ? -Math.round(v - c * dpr) / dpr : c - (v * r) / dpr);
  style.transform = `translate(${at(view.x, cam.x)}px, ${at(view.y, cam.y)}px) scale(${r})`;
}

const sameSet = (a?: ReadonlySet<string>, b?: ReadonlySet<string>) => a === b || (!!a && !!b && a.size === b.size && [...a].every((x) => b.has(x)));

function sameLit(a: Lit | null, b: Lit | null): boolean {
  if (!a || !b) return a === b;
  return a.node === b.node && String(a.solo) === String(b.solo) && sameSet(a.nodes, b.nodes) && sameSet(a.edges, b.edges) && sameSet(a.reads, b.reads) && sameSet(a.writes, b.writes);
}

function samePins(a: readonly (PinValues & { i: number })[], b: readonly (PinValues & { i: number })[]): boolean {
  return a.length === b.length && a.every((v, k) => v.i === b[k].i && v.color === b[k].color && v.ret === b[k].ret && v.args.size === b[k].args.size && [...v.args].every(([name, x]) => b[k].args.get(name) === x));
}
