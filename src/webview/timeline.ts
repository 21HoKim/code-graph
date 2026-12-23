/**
 * Thread swimlanes for a runtime trace: one lane per thread, calls drawn as a
 * small flame chart, a playhead to scrub, exceptions marked in red. Drives the
 * replay on the circuit (the app listens to seek / play / select).
 */
import { AXIS_H, axisColors, drawAxis } from './axis';
import { LaneRows, putCalls, rowsOf, some, type Row } from './lanerows';
import { END_W, firstFrom, LANE, LaneView, NAME_W, placesOf, ROW, ROWS, shortened, TimeScale, type Moment } from './lanes';
import { parseColor } from './scene/color';
import { timelineWheel } from './wheel';
import type { TraceModel } from './traceview';
import { endingOf } from '../core/runtime/ending';
import { endingFlag } from './endflag';
import { fmtNs, threadColor } from './traceview';

export interface TimelineHost {
  seek(t: number): void;
  togglePlay(): void;
  step(dir: 1 | -1): void;
  setSpeed(x: number): void;
  selectSpan(span: number): void;
  soloThread(th: number | null): void;
  close(): void;
  fnName(fn: number): string;
  /** Text in the view's language (a plain function: the timeline keeps it apart from the host). */
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Width of the canvas the playhead is on: its line, and room for where the line falls between two pixels. */
const HEAD_W = 4;

/** Replay speeds: program time per wall-clock time (1× is real time, below 1 slowed down). */
export const SPEEDS = [0.0001, 0.001, 0.01, 0.1, 0.25, 0.5, 1, 2, 4, 10, 100];

/** A replay at the speed it starts at lasts at least this long: a shorter run starts slowed down. */
const MIN_REPLAY_MS = 10_000;

/** The speed a replay starts at: real time, or for a run shorter than ten seconds the fastest that lasts ten. */
export function defaultSpeed(durationNs: number): number {
  let best = SPEEDS[0];
  for (const s of SPEEDS) if (s <= 1 && durationNs / 1e6 / s >= MIN_REPLAY_MS) best = s;
  return best;
}

/** Program time (ns) a replay goes through per millisecond of wall-clock time at `speed`. */
export function replayRate(speed: number): number {
  return 1e6 * speed;
}

export class Timeline {
  readonly el: HTMLElement;
  private head: HTMLElement;
  private lanes: LaneView;
  private canvas: HTMLCanvasElement;
  /** The playhead, alone on its canvas: a frame of a replay moves it, and nothing else is drawn. */
  private playhead: HTMLCanvasElement;
  private playheadAt = '';
  private timeLabel!: HTMLElement;
  private tip: HTMLElement;
  /** Horizontal scrollbar under the lanes: the thumb is the part of the run in view. */
  private bar: HTMLElement;
  private thumb: HTMLElement;
  private barKey = '';
  /**
   * Width of the scrollbar's track, kept by a ResizeObserver: reading it from the element in `draw` (every frame of a
   * replay) would make the browser lay the page out again after each frame's changes to the circuit.
   */
  private barW = 0;
  private v0 = 0;
  private v1: number;
  private now = 0;
  private dirty = true;
  private threads: number[];
  /** Each thread's calls by depth, made when its lane is first in view. */
  private calls = new Map<number, readonly Row[]>();
  /** The same with the calls of the selected block apart, for the lanes seen since it was selected. */
  private parts = new Map<number, { others: readonly Row[]; chosen: readonly Row[] }>();
  private readonly rows = new LaneRows();
  private highlightFns = new Set<number>();
  private marks: readonly Moment[] = [];
  private solo: number | null = null;
  /** The view keeps the playhead in sight while playing, until the user moves the view away. */
  private follow = true;
  playing = false;
  speed: number;

  constructor(
    private m: TraceModel,
    private host: TimelineHost,
  ) {
    this.v1 = m.duration;
    this.speed = defaultSpeed(m.duration);
    this.threads = m.tr.threads.map((t) => t.id);
    this.el = document.createElement('div');
    this.el.className = 'timeline ui';
    this.head = document.createElement('div');
    this.head.className = 'tl-head';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'tl-over';
    this.playhead = document.createElement('canvas');
    this.playhead.className = 'tl-playhead';
    this.lanes = new LaneView(this.canvas, () => this.changed());
    this.lanes.overlay(this.playhead);
    this.tip = document.createElement('div');
    this.tip.className = 'tooltip';
    this.tip.hidden = true;
    this.bar = document.createElement('div');
    this.bar.className = 'tl-hbar';
    this.bar.style.marginLeft = `${NAME_W}px`;
    this.thumb = document.createElement('div');
    this.thumb.className = 'tl-thumb';
    this.bar.append(this.thumb);
    this.el.append(this.head, this.lanes.el, this.bar, this.tip);
    this.buildHead();
    this.lanes.setLanes(this.threads.length);
    new ResizeObserver((es) => {
      this.barW = es[es.length - 1].contentRect.width;
      this.barKey = '';
      this.syncBar();
    }).observe(this.bar);
    this.bind();
    this.bindBar();
  }

  private buildHead(): void {
    const t = this.host.t;
    const tr = this.m.tr;
    const exc = tr.exceptions.filter((x) => x.uncaught).length;
    const ex = tr.exit;
    const status = endingFlag(endingOf(ex), t, true);
    this.head.innerHTML =
      `<button class="btn" data-a="play" title="Space">▶</button>` +
      `<button class="btn" data-a="prev" title="←">⏮</button><button class="btn" data-a="next" title="→">⏭</button>` +
      `<select data-a="speed" title="${esc(t('speed'))}">${SPEEDS.map((s) => `<option value="${s}"${s === this.speed ? ' selected' : ''}>${s}×</option>`).join('')}</select>` +
      `<span class="tl-time mono"></span>` +
      status +
      (exc ? `<button class="chip bad" data-a="exc">✕ ${exc}</button>` : '') +
      `<span class="tl-threads">${tr.threads
        .map((th) => `<button class="chip th" data-th="${th.id}" title="${esc(th.name)}"><i style="background:${threadColor(th.id)}"></i>${esc(th.name)}</button>`)
        .join('')}</span>` +
      `<span class="spacer"></span>` +
      `<button class="btn" data-a="close" title="${esc(t('closeTrace'))}">✕</button>`;
    this.head.querySelector<HTMLElement>('[data-a=play]')!.onclick = () => this.host.togglePlay();
    this.head.querySelector<HTMLElement>('[data-a=prev]')!.onclick = () => this.host.step(-1);
    this.head.querySelector<HTMLElement>('[data-a=next]')!.onclick = () => this.host.step(1);
    this.head.querySelector<HTMLElement>('[data-a=close]')!.onclick = () => this.host.close();
    const sp = this.head.querySelector<HTMLSelectElement>('[data-a=speed]')!;
    sp.onchange = () => this.host.setSpeed(Number(sp.value));
    const excBtn = this.head.querySelector<HTMLElement>('[data-a=exc]');
    if (excBtn) {
      excBtn.onclick = () => {
        const x = tr.exceptions.find((e) => e.uncaught);
        if (x) this.host.seek(x.t);
      };
    }
    for (const b of this.head.querySelectorAll<HTMLElement>('[data-th]')) {
      b.onclick = () => {
        const th = Number(b.dataset.th);
        this.solo = this.solo === th ? null : th;
        for (const o of this.head.querySelectorAll<HTMLElement>('[data-th]')) o.classList.toggle('on', Number(o.dataset.th) === this.solo);
        this.host.soloThread(this.solo);
        this.changed();
      };
    }
    this.timeLabel = this.head.querySelector('.tl-time')!;
  }

  setPlaying(p: boolean): void {
    if (p && !this.playing) this.follow = true;
    this.playing = p;
    const b = this.head.querySelector<HTMLElement>('[data-a=play]');
    if (b) b.textContent = p ? '⏸' : '▶';
  }

  setSpeed(x: number): void {
    this.speed = x;
    const sp = this.head.querySelector<HTMLSelectElement>('[data-a=speed]');
    if (sp) sp.value = String(x);
  }

  setTime(t: number): void {
    this.now = t;
    // keep the playhead in view while playing
    if (this.playing && this.follow && (t > this.v1 || t < this.v0)) {
      const w = this.v1 - this.v0;
      this.v0 = Math.max(0, Math.min(this.m.duration - w, t - w * 0.1));
      this.v1 = this.v0 + w;
      this.dirty = true;
    }
    this.timeLabel.textContent = `${fmtNs(t)} / ${fmtNs(this.m.duration)}`;
    this.draw();
  }

  /** Calls of these functions are drawn white (the selected block). */
  setHighlight(fns: Set<number>): void {
    if (fns.size === this.highlightFns.size && [...fns].every((f) => this.highlightFns.has(f))) return;
    this.highlightFns = fns;
    this.parts.clear();
    this.changed();
  }

  /** Small diamonds: where a followed object appeared. */
  setMarks(marks: readonly Moment[]): void {
    this.marks = marks;
    this.changed();
  }

  /** The part of the run in view, on the lanes as wide as they are now. */
  private scale(): TimeScale {
    return new TimeScale(this.v0, this.v1, this.lanes.width);
  }

  /** What the lanes show is another now: they are drawn again. */
  private changed(): void {
    this.dirty = true;
    this.draw();
  }

  draw(): void {
    if (this.lanes.width <= 0) return;
    const s = this.scale();
    if (this.dirty) {
      this.dirty = false;
      this.syncBar();
      this.drawLanes(s);
    }
    this.drawPlayhead(s);
  }

  /** A line over the lanes, drawn between two pixels where it falls between them; not over the threads' names. */
  private drawPlayhead(s: TimeScale): void {
    const { height: H, dpr } = this.lanes;
    const x = s.x(this.now);
    const left = Math.floor(x) - 1;
    const at = x < NAME_W ? '' : `${x} ${H} ${dpr}`;
    if (at === this.playheadAt) return;
    this.playheadAt = at;
    this.playhead.hidden = !at;
    if (!at) return;
    const [w, h] = [HEAD_W * dpr, Math.max(1, Math.round(H * dpr))];
    if (this.playhead.width !== w || this.playhead.height !== h) {
      this.playhead.width = w;
      this.playhead.height = h;
      this.playhead.style.width = `${HEAD_W}px`;
      this.playhead.style.height = `${H}px`;
    }
    this.playhead.style.transform = `translateX(${left}px)`;
    const c = this.playhead.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, HEAD_W, H);
    c.strokeStyle = 'rgba(255,255,255,0.9)';
    c.lineWidth = 1.2;
    c.beginPath();
    c.moveTo(x - left, 0);
    c.lineTo(x - left, H);
    c.stroke();
  }

  private drawLanes(s: TimeScale): void {
    const { width: W, height: H, dpr } = this.lanes;
    const c = this.canvas.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const cs = getComputedStyle(document.body);
    const fg = cs.getPropertyValue('--cc-fg').trim() || '#ddd';
    const border = cs.getPropertyValue('--cc-border').trim() || '#333';
    c.font = `11px ${cs.getPropertyValue('--cc-font').trim() || 'sans-serif'}`;
    const n = Math.max(2, Math.min(6, Math.floor((W - NAME_W) / 120)));
    const ticks = Array.from({ length: n + 1 }, (_, i) => this.v0 + ((this.v1 - this.v0) * i) / n);
    // grid lines under the lanes; their labels are on the axis, over them
    c.strokeStyle = border;
    c.lineWidth = 1;
    c.globalAlpha = 0.35;
    for (const t of ticks) line(c, s.x(t), 0, s.x(t), H);
    c.globalAlpha = 1;
    /** Where the lane of each thread in view begins. */
    const tops = new Map<number, number>();
    this.rows.clear(W, dpr);
    for (const [lane, y] of this.lanes.inView()) {
      const th = this.threads[lane];
      tops.set(th, y);
      this.drawLane(c, s, th, y, fg, border);
    }
    this.rows.drawOn(c);
    this.drawExceptions(c, s, tops);
    this.drawMarks(c, s, tops);
    const col = axisColors(this.el);
    drawAxis(c, W, ticks.map((t) => ({ x: s.x(t), label: fmtNs(t) })), col.bg, col.ink, col.line);
  }

  /** What is written and ruled in a thread's lane; its calls are put on `rows`. */
  private drawLane(c: CanvasRenderingContext2D, s: TimeScale, th: number, y: number, fg: string, border: string): void {
    const { threads } = this.m.tr;
    const dim = this.solo !== null && this.solo !== th;
    const color = threadColor(th);
    c.globalAlpha = dim ? 0.3 : 1;
    c.fillStyle = color;
    c.fillRect(6, y + 4, 3, LANE - 12);
    c.fillStyle = fg;
    c.fillText(shortened(threads.find((x) => x.id === th)?.name ?? `thread ${th}`, 14), 13, y + 13);
    c.globalAlpha = 1;
    c.strokeStyle = border;
    line(c, 0, y + LANE - 0.5, s.width, y + LANE - 0.5);
    const strength = dim ? 0.25 : 1;
    const { others, chosen } = this.partsOf(th);
    const put = (row: Row, d: number, ink: string, alpha: number) => putCalls(this.rows, this.rows.add(y + 6 + d * ROW, parseColor(ink)), row, s, alpha);
    others.forEach((row, d) => put(row, d, color, strength * Math.max(0.35, 0.9 - d * 0.1)));
    // over the others, so that they are seen where many calls share a pixel
    chosen.forEach((row, d) => put(row, d, '#ffffff', strength));
  }

  private callsOf(th: number): readonly Row[] {
    let calls = this.calls.get(th);
    if (!calls) this.calls.set(th, (calls = rowsOf(this.m.byThread.get(th) ?? [], this.m.tr.spans)));
    return calls;
  }

  private partsOf(th: number): { others: readonly Row[]; chosen: readonly Row[] } {
    if (!this.highlightFns.size) return { others: this.callsOf(th), chosen: [] };
    let parts = this.parts.get(th);
    if (!parts) {
      const { fn } = this.m.tr.spans;
      const of = (selected: boolean) => this.callsOf(th).map((row) => some(row, (call) => this.highlightFns.has(fn[call]) === selected));
      this.parts.set(th, (parts = { others: of(false), chosen: of(true) }));
    }
    return parts;
  }

  private drawExceptions(c: CanvasRenderingContext2D, s: TimeScale, tops: ReadonlyMap<number, number>): void {
    c.fillStyle = '#ff4d5e';
    c.beginPath();
    for (const [x, y] of placesOf(this.m.tr.exceptions, s, tops)) {
      c.moveTo(x - 5, y - 1);
      c.lineTo(x + 5, y - 1);
      c.lineTo(x, y + 7);
    }
    c.fill();
  }

  /** Where the followed object was: diamonds, or thin ticks when there are many. */
  private drawMarks(c: CanvasRenderingContext2D, s: TimeScale, tops: ReadonlyMap<number, number>): void {
    c.fillStyle = '#ffffff';
    c.beginPath();
    for (const [x, top] of placesOf(this.marks, s, tops)) {
      const y = top + LANE - 6;
      if (this.marks.length > 200) c.rect(x, y - 3, 1, 6);
      else {
        c.moveTo(x, y - 4);
        c.lineTo(x + 4, y);
        c.lineTo(x, y + 4);
        c.lineTo(x - 4, y);
      }
    }
    c.fill();
  }

  private bind(): void {
    // Press and drag: on the playhead or the time axis it scrubs; anywhere else in the lanes it pans the view
    // (once the pointer has moved a few pixels). A press without a move seeks there and picks the call under it.
    type Drag = { mode: 'scrub' | 'pan' | 'press'; x0: number; v0: number; id: number };
    let drag: Drag | null = null;
    const at = (e: PointerEvent | MouseEvent) => {
      const r = this.canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    /** The time that a pixel of the lanes stands for. */
    const perPx = () => (this.v1 - this.v0) / Math.max(1, this.lanes.width - NAME_W - END_W);
    const seekTo = (x: number) => {
      this.follow = true;
      this.host.seek(Math.max(0, Math.min(this.m.duration, this.scale().tAt(x))));
    };
    const onPlayhead = (x: number, y: number) => y < AXIS_H || Math.abs(x - this.scale().x(this.now)) <= 5;
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const p = at(e);
      if (p.x < NAME_W) return;
      this.canvas.setPointerCapture(e.pointerId);
      this.tip.hidden = true;
      if (onPlayhead(p.x, p.y)) {
        drag = { mode: 'scrub', x0: p.x, v0: this.v0, id: e.pointerId };
        seekTo(p.x);
      } else drag = { mode: 'press', x0: p.x, v0: this.v0, id: e.pointerId };
      this.canvas.classList.toggle('scrub', drag.mode === 'scrub');
    });
    this.canvas.addEventListener('pointermove', (e) => {
      const p = at(e);
      if (drag) {
        if (drag.mode === 'press' && Math.abs(p.x - drag.x0) > 4) {
          drag.mode = 'pan';
          this.canvas.classList.add('panning');
        }
        if (drag.mode === 'scrub') seekTo(p.x);
        // the time under the pointer stays under the pointer
        else if (drag.mode === 'pan') this.setView(drag.v0 - (p.x - drag.x0) * perPx());
        return;
      }
      this.canvas.classList.toggle('scrub', onPlayhead(p.x, p.y) && p.x >= NAME_W);
      const span = this.spanAt(p.x, p.y);
      if (span < 0) {
        this.tip.hidden = true;
        return;
      }
      const s = this.m.tr.spans;
      this.tip.innerHTML = `<b>${esc(this.host.fnName(s.fn[span]))}</b><div class="mono">${fmtNs(s.end[span] - s.t[span])} @ ${fmtNs(s.t[span])}</div>`;
      this.tip.hidden = false;
      const r = this.el.getBoundingClientRect();
      const o = this.canvas.getBoundingClientRect();
      this.tip.style.left = `${Math.min(p.x + 12, r.width - 220)}px`;
      this.tip.style.top = `${o.top - r.top + p.y - 34}px`;
    });
    const end = (e: PointerEvent) => {
      if (!drag || drag.id !== e.pointerId) return;
      const was = drag.mode;
      drag = null;
      this.canvas.classList.remove('panning');
      if (was !== 'press' || e.type === 'pointercancel') return;
      const p = at(e);
      seekTo(p.x);
      const span = this.spanAt(p.x, p.y);
      if (span >= 0) this.host.selectSpan(span);
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
    this.canvas.addEventListener('pointerleave', () => (this.tip.hidden = true));
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        const act = timelineWheel(e);
        if (act === 'scroll') return; // the lanes scroll
        e.preventDefault();
        if ('pan' in act) {
          this.setView(this.v0 + act.pan * perPx());
          return;
        }
        const tc = this.scale().tAt(Math.max(NAME_W, at(e).x));
        const f = act.zoom;
        const w = Math.max(this.m.duration / 5e5, Math.min(this.m.duration, (this.v1 - this.v0) * f));
        const u = (tc - this.v0) / (this.v1 - this.v0);
        this.v0 = Math.max(0, tc - u * w);
        this.v1 = Math.min(this.m.duration, this.v0 + w);
        this.v0 = Math.max(0, this.v1 - w);
        this.changed();
      },
      { passive: false },
    );
    this.canvas.addEventListener('dblclick', () => {
      this.follow = true;
      this.v0 = 0;
      this.v1 = this.m.duration;
      this.changed();
    });
  }

  /** Thumb position and length from the view; the bar keeps its place (hidden) when the whole run is in view. */
  private syncBar(): void {
    const track = this.barW;
    const th = scrollThumb(this.v0, this.v1, this.m.duration, track);
    const key = th ? `${th.x.toFixed(1)}|${th.w.toFixed(1)}` : '-';
    if (key === this.barKey) return;
    this.barKey = key;
    this.bar.classList.toggle('off', !th);
    if (th) {
      this.thumb.style.left = `${th.x}px`;
      this.thumb.style.width = `${th.w}px`;
    }
  }

  private bindBar(): void {
    let drag: { id: number; x0: number; left: number } | null = null;
    this.thumb.addEventListener('pointerdown', (e) => {
      const th = scrollThumb(this.v0, this.v1, this.m.duration, this.bar.clientWidth);
      if (!th) return;
      e.preventDefault();
      e.stopPropagation();
      drag = { id: e.pointerId, x0: e.clientX, left: th.x };
      this.thumb.setPointerCapture(e.pointerId);
      this.thumb.classList.add('active');
    });
    this.thumb.addEventListener('pointermove', (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const track = this.bar.clientWidth;
      const th = scrollThumb(this.v0, this.v1, this.m.duration, track)!;
      this.setView(thumbToView(drag.left + e.clientX - drag.x0, track, th.w, this.v1 - this.v0, this.m.duration));
    });
    const end = (e: PointerEvent) => {
      if (!drag || drag.id !== e.pointerId) return;
      drag = null;
      this.thumb.classList.remove('active');
    };
    this.thumb.addEventListener('pointerup', end);
    this.thumb.addEventListener('pointercancel', end);
    // a click beside the thumb moves one view's width that way
    this.bar.addEventListener('pointerdown', (e) => {
      if (e.target !== this.bar) return;
      const th = scrollThumb(this.v0, this.v1, this.m.duration, this.bar.clientWidth);
      if (!th) return;
      const x = e.clientX - this.bar.getBoundingClientRect().left;
      const w = this.v1 - this.v0;
      this.setView(this.v0 + (x < th.x ? -w : w));
    });
  }

  /** Show only these threads' lanes (a container's), or every thread. */
  setLanes(only: ReadonlySet<number> | null): void {
    this.threads = this.m.tr.threads.map((t) => t.id).filter((id) => !only || only.has(id));
    for (const b of this.head.querySelectorAll<HTMLElement>('[data-th]')) b.hidden = !!only && !only.has(Number(b.dataset.th));
    if (this.solo !== null && only && !only.has(this.solo)) {
      this.solo = null;
      for (const o of this.head.querySelectorAll<HTMLElement>('[data-th]')) o.classList.remove('on');
    }
    this.lanes.setLanes(this.threads.length);
    this.changed();
  }

  /** Show the same span of time from `v0` on, kept inside the run. */
  private setView(v0: number): void {
    this.follow = false;
    [this.v0, this.v1] = panView(v0, this.v1 - this.v0, this.m.duration);
    this.changed();
  }

  /** The call drawn at a place of the view, or a very short one beside it; -1 when there is none. */
  private spanAt(x: number, y: number): number {
    const at = x < NAME_W ? undefined : this.lanes.at(y);
    if (!at) return -1;
    const th = this.threads[at.lane];
    const depth = Math.floor((at.y - 6) / ROW);
    if (depth < 0 || depth >= ROWS) return -1;
    const t = this.scale().tAt(x);
    const running = this.m.activeAt(t).get(th);
    if (running !== undefined) return this.m.stackOf(running)[depth] ?? -1;
    const near = ((this.v1 - this.v0) / this.lanes.width) * 2;
    const { calls, begins, ends } = this.callsOf(th)[depth];
    // the first that had not ended by then: the calls of a row end in the order they begin
    const k = firstFrom(ends, t - near);
    return begins[k] <= t + near ? calls[k] : -1;
  }
}

/**
 * The scrollbar thumb for a view `v0` … `v1` of a run of `duration`, on a track `track` pixels wide: its left edge
 * and width (at least `min`), or null when the whole run is in view.
 */
export function scrollThumb(v0: number, v1: number, duration: number, track: number, min = 24): { x: number; w: number } | null {
  if (duration <= 0 || track <= 0 || v1 - v0 >= duration * 0.999) return null;
  const w = Math.min(track, Math.max(min, ((v1 - v0) / duration) * track));
  const room = duration - (v1 - v0);
  return { x: room > 0 ? (v0 / room) * (track - w) : 0, w };
}

/** The inverse: where the view starts when the thumb's left edge is at `x`. */
export function thumbToView(x: number, track: number, thumbW: number, viewW: number, duration: number): number {
  const free = track - thumbW;
  return free > 0 ? (Math.max(0, Math.min(free, x)) / free) * (duration - viewW) : 0;
}

/** A view of `width` starting at `v0`, moved back inside 0 … `duration`. */
export function panView(v0: number, width: number, duration: number): [number, number] {
  const w = Math.min(width, duration);
  const a = Math.max(0, Math.min(duration - w, v0));
  return [a, a + w];
}

function line(c: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  c.beginPath();
  c.moveTo(x0, y0);
  c.lineTo(x1, y1);
  c.stroke();
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
