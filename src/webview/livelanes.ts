/**
 * Swimlanes of a run followed live: every thread's call stack as sampled with each live update (about every
 * 250 ms), scrolling to the left as time goes on. The view follows the right end (now) until the user drags it or
 * moves it with Shift + wheel; *Now* (or a double-click) follows again. The wheel rules are the replay timeline's.
 * A click on a thread's name follows that thread in the circuit.
 */
import type { LiveUpdate } from '../core/runtime/live';
import { threadColor } from './traceview';
import { axisColors, axisStep, drawAxis } from './axis';
import { LaneRows, putSamples } from './lanerows';
import { END_W, firstFrom, LaneView, NAME_W, ROW, ROWS, shortened, TimeScale } from './lanes';
import { parseColor } from './scene/color';
import { timelineWheel } from './wheel';

/** Between two samples, ms, and the samples kept: 20 minutes. */
const EVERY = 250;
const KEEP = (20 * 60_000) / EVERY;
/** How strong the colour of each row is: the deeper the call, the paler. */
const ALPHAS = Array.from({ length: ROWS }, (_, d) => 0.9 - d * 0.1);

export interface LiveLanesHost {
  /** Short name of a graph entity, for the tooltip. */
  nameOf(entity: string): string;
  /** A thread's name was clicked: follow it (null: follow all again). */
  soloThread(th: number | null): void;
  t(key: string, vars?: Record<string, string | number>): string;
}

/**
 * The visible window [t0, t1] (ms): the last `span` up to now while following (from the start while the run is
 * shorter than that, so the lanes fill from the left), else up to `end`.
 */
export function liveWindow(follow: boolean, end: number, span: number, now: number, first: number): [number, number] {
  const t1 = Math.max(first + span, follow ? now : Math.min(now, end));
  return [t1 - span, t1];
}

export class LiveLanes {
  readonly el: HTMLElement;
  private view: LaneView;
  private canvas: HTMLCanvasElement;
  private readonly rows = new LaneRows();
  private nowBtn: HTMLButtonElement;
  private tip: HTMLElement;
  /** When each sample was taken, and what each thread was in then. */
  private times: number[] = [];
  private stacks: Map<number, string[]>[] = [];
  private threads: { id: number; name: string }[] = [];
  private only: ReadonlySet<number> | null = null;
  private solo: number | null = null;
  private follow = true;
  private end = 0;
  private span = 30_000;

  constructor(private host: LiveLanesHost) {
    this.el = document.createElement('div');
    this.el.className = 'live-lanes';
    this.nowBtn = document.createElement('button');
    this.nowBtn.className = 'btn ll-now';
    this.nowBtn.textContent = `⏭ ${host.t('liveNow')}`;
    this.nowBtn.title = host.t('liveNowHint');
    this.nowBtn.hidden = true;
    this.nowBtn.onclick = () => this.followNow();
    this.canvas = document.createElement('canvas');
    this.view = new LaneView(this.canvas, () => this.draw());
    this.tip = document.createElement('div');
    this.tip.className = 'tooltip';
    this.tip.hidden = true;
    this.el.append(this.view.el, this.nowBtn, this.tip);
    this.bind();
  }

  /** The button that brings the view back to now, for the live bar's head. */
  get nowButton(): HTMLElement {
    return this.nowBtn;
  }

  push(u: LiveUpdate): void {
    this.times.push(u.elapsedMs);
    this.stacks.push(new Map(u.stacks.map((x) => [x.th, x.fns])));
    if (this.times.length > KEEP) for (const kept of [this.times, this.stacks]) kept.splice(0, kept.length - KEEP);
    const known = new Map(this.threads.map((x) => [x.id, x]));
    for (const th of u.threads) {
      const k = known.get(th.id);
      const name = th.proc ? `${th.proc} · ${th.name}` : th.name;
      if (k) k.name = name;
      else this.threads.push({ id: th.id, name });
    }
    this.draw();
  }

  /** The thread followed in the circuit (dims the other lanes), or null. */
  setSolo(th: number | null): void {
    this.solo = th;
    this.draw();
  }

  /** Show only these threads (a container's), or all. */
  setFilter(ths: ReadonlySet<number> | null): void {
    this.only = ths;
    this.draw();
  }

  private followNow(): void {
    this.follow = true;
    this.nowBtn.hidden = true;
    this.draw();
  }

  private unfollow(end: number): void {
    this.follow = false;
    this.end = end;
    this.nowBtn.hidden = false;
  }

  private lanes(): { id: number; name: string }[] {
    return this.threads.filter((x) => !this.only || this.only.has(x.id));
  }

  private window(): [number, number] {
    return liveWindow(this.follow, this.end, this.span, this.times.at(-1) ?? 0, this.times[0] ?? 0);
  }

  private scale(): TimeScale {
    return new TimeScale(...this.window(), this.view.width);
  }

  draw(): void {
    const lanes = this.lanes();
    this.view.setLanes(lanes.length);
    const { width: W, height: H, dpr } = this.view;
    if (W <= 0) return;
    const c = this.canvas.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.body);
    const fg = css.getPropertyValue('--cc-fg').trim() || '#d5dde8';
    const muted = css.getPropertyValue('--cc-muted').trim() || '#8b98a9';
    const s = this.scale();
    c.font = '10px var(--vscode-font-family, sans-serif)';
    const { times, stacks, rows } = this;
    rows.clear(W, dpr);
    for (const [lane, y] of this.view.inView()) {
      const th = lanes[lane];
      const strength = this.solo !== null && this.solo !== th.id ? 0.3 : 1;
      const color = threadColor(th.id);
      c.globalAlpha = strength;
      c.fillStyle = color;
      c.fillRect(4, y + 4, 6, 6);
      c.fillStyle = fg;
      c.fillText(shortened(th.name, 15), 14, y + 11);
      const [first] = ALPHAS.map((_, d) => rows.add(y + 2 + d * ROW, parseColor(color)));
      putSamples(rows, first, { times, depth: (k) => stacks[k].get(th.id)?.length ?? 0, last: EVERY }, s, ALPHAS.map((a) => a * strength));
    }
    c.globalAlpha = 1;
    rows.drawOn(c);
    // the time axis at the top of the lanes in view, in seconds
    const { t0, t1 } = s;
    const step = axisStep(s.perPx);
    const ticks = [];
    for (let t = Math.max(0, Math.ceil(t0 / step) * step); t <= t1; t += step) ticks.push({ x: s.x(t), label: `${(t / 1000).toFixed(step < 1000 ? 2 : 0)} s` });
    const col = axisColors(this.el);
    drawAxis(c, W, ticks, col.bg, muted || col.ink, col.line);
  }

  private at(e: MouseEvent): { x: number; y: number; w: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
  }

  private bind(): void {
    let drag: { id: number; x: number; end: number; moved: boolean } | null = null;
    this.canvas.addEventListener('pointerdown', (e) => {
      const p = this.at(e);
      if (p.x < NAME_W) {
        // a thread's name: follow that thread (again: all)
        const at = this.view.at(p.y);
        const th = at && this.lanes()[at.lane];
        if (!th) return;
        this.solo = this.solo === th.id ? null : th.id;
        this.host.soloThread(this.solo);
        this.draw();
        return;
      }
      drag = { id: e.pointerId, x: e.clientX, end: this.window()[1], moved: false };
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (drag && drag.id === e.pointerId) {
        const dx = e.clientX - drag.x;
        if (!drag.moved && Math.abs(dx) < 3) return;
        drag.moved = true;
        const w = this.at(e).w;
        this.unfollow(drag.end - (dx / Math.max(1, w - NAME_W - END_W)) * this.span);
        this.draw();
        return;
      }
      const p = this.at(e);
      const at = this.view.at(p.y);
      const th = at && this.lanes()[at.lane];
      const d = at ? Math.floor((at.y - 2) / ROW) : -1;
      const stack = this.stacks[firstFrom(this.times, this.scale().tAt(p.x)) - 1];
      const fn = th && p.x >= NAME_W && d >= 0 && d < ROWS ? stack?.get(th.id)?.[d] : undefined;
      this.tip.hidden = !fn;
      if (fn) {
        this.tip.textContent = `${th!.name}: ${this.host.nameOf(fn)}`;
        this.tip.style.left = `${p.x + 12}px`;
        this.tip.style.top = `${p.y + 12}px`;
      }
    });
    const end = (e: PointerEvent) => {
      if (drag?.id === e.pointerId) drag = null;
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
    this.canvas.addEventListener('pointerleave', () => (this.tip.hidden = true));
    this.canvas.addEventListener('dblclick', () => this.followNow());
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        const act = timelineWheel(e);
        if (act === 'scroll') return;
        e.preventDefault();
        const w = this.at(e).w;
        const [, t1] = this.window();
        if ('pan' in act) {
          const moved = t1 + (act.pan / Math.max(1, w - NAME_W - END_W)) * this.span;
          if (moved >= (this.times.at(-1) ?? 0)) this.followNow();
          else this.unfollow(moved);
        } else this.span = Math.max(2000, Math.min(20 * 60_000, this.span * act.zoom));
        this.draw();
      },
      { passive: false },
    );
  }
}
