import { shiftPan } from './wheel';

/** The smallest scale, where the whole picture is in view at it. A larger one is zoomed out until it is. */
const MIN_K = 0.05;
const MAX_K = 4;
/** The whole picture in view: the room around it, and the largest scale. */
const ALL = { pad: 30, k: 1.1 };

/** Pan / zoom / pinch for the stage. World -> screen: s = w * k + (x, y). */
export interface ViewportEvents<Hit extends { id: string }> {
  onChange(): void;
  /** What is at this place of the page: two quick taps on one thing are a double tap. */
  pick(clientX: number, clientY: number): Hit | null;
  /** Tap/click without drag. */
  onTap(hit: Hit | null, ev: PointerEvent): void;
  onDoubleTap(hit: Hit | null, ev: PointerEvent): void;
}

export class Viewport<Hit extends { id: string }> {
  x = 0;
  y = 0;
  k = 1;
  /** How large the picture is. */
  world = { width: 0, height: 0 };
  private pointers = new Map<number, { x: number; y: number }>();
  private dragStart: { x: number; y: number; vx: number; vy: number } | null = null;
  private pinch: { d: number; k: number; cx: number; cy: number; vx: number; vy: number } | null = null;
  private moved = 0;
  private lastTap = { t: -Infinity, id: undefined as string | undefined };
  private anim = 0;

  constructor(
    private el: HTMLElement,
    private ev: ViewportEvents<Hit>,
  ) {
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointercancel', this.onUp);
    el.addEventListener('dblclick', (e) => e.preventDefault());
  }

  set(x: number, y: number, k: number): void {
    this.x = x;
    this.y = y;
    this.k = this.within(k);
    this.ev.onChange();
  }

  zoomAt(px: number, py: number, factor: number): void {
    const k = this.within(this.k * factor);
    const f = k / this.k;
    this.set(px - (px - this.x) * f, py - (py - this.y) * f, k);
  }

  /** A scale between the smallest and the largest. */
  private within(k: number): number {
    if (k >= MIN_K) return Math.min(MAX_K, k);
    // (a view without room for a picture, such as a hidden one, says nothing)
    const all = this.scaleFor(this.world.width, this.world.height, ALL.pad);
    return all > 0 ? Math.max(k, Math.min(MIN_K, all)) : MIN_K;
  }

  /** The largest scale at which a part of the picture is all in view, with `pad` pixels around it. */
  private scaleFor(width: number, height: number, pad: number): number {
    const r = this.el.getBoundingClientRect();
    return Math.min((r.width - pad * 2) / Math.max(width, 1), (r.height - pad * 2) / Math.max(height, 1));
  }

  /** The whole picture into view. */
  fitAll(animate = false): void {
    this.fit(0, 0, this.world.width, this.world.height, ALL.pad, ALL.k, animate);
  }

  /** Fit world rect into the element. */
  fit(wx: number, wy: number, ww: number, wh: number, pad = 40, maxK = 1.2, animate = false): void {
    const r = this.el.getBoundingClientRect();
    const k = this.within(Math.min(maxK, this.scaleFor(ww, wh, pad)));
    const x = (r.width - ww * k) / 2 - wx * k;
    const y = (r.height - wh * k) / 2 - wy * k;
    if (animate) this.animateTo(x, y, k);
    else this.set(x, y, k);
  }

  centerOn(wx: number, wy: number, k = this.k, animate = true): void {
    const r = this.el.getBoundingClientRect();
    const x = r.width / 2 - wx * k;
    const y = r.height / 2 - wy * k;
    if (animate) this.animateTo(x, y, k);
    else this.set(x, y, k);
  }

  animateTo(x: number, y: number, k: number, ms = 280): void {
    cancelAnimationFrame(this.anim);
    const from = { x: this.x, y: this.y, k: this.k };
    const t0 = performance.now();
    const step = (now: number) => {
      const u = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - u, 3);
      this.set(from.x + (x - from.x) * e, from.y + (y - from.y) * e, from.k + (k - from.k) * e);
      if (u < 1) this.anim = requestAnimationFrame(step);
    };
    this.anim = requestAnimationFrame(step);
  }

  toWorld(px: number, py: number): { x: number; y: number } {
    return { x: (px - this.x) / this.k, y: (py - this.y) / this.k };
  }

  private local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private onWheel = (e: WheelEvent): void => {
    // over a panel on the circuit (legend, container cards) the wheel scrolls that panel
    if ((e.target as Element)?.closest?.('.ui')) return;
    e.preventDefault();
    // Shift + wheel: sideways, down = right, like the timeline
    const shift = shiftPan(e);
    if (shift !== null) {
      this.set(this.x - shift, this.y, this.k);
      return;
    }
    const p = this.local(e);
    // trackpad pan (pixel deltas, no ctrl) vs. zoom (mouse wheel, ctrl/pinch)
    if (!e.ctrlKey && e.deltaMode === 0 && Math.abs(e.deltaX) > 0.5) {
      this.set(this.x - e.deltaX, this.y - e.deltaY, this.k);
      return;
    }
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.zoomAt(p.x, p.y, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)));
  };

  private onDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if ((e.target as Element)?.closest?.('.ui')) return;
    cancelAnimationFrame(this.anim);
    this.el.setPointerCapture(e.pointerId);
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    this.moved = 0;
    if (this.pointers.size === 1) this.dragStart = { x: p.x, y: p.y, vx: this.x, vy: this.y };
    else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: this.k, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, vx: this.x, vy: this.y };
      this.dragStart = null;
    }
  };

  private onMove = (e: PointerEvent): void => {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const k = this.within((this.pinch.k * d) / Math.max(1, this.pinch.d));
      const f = k / this.pinch.k;
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      this.moved += 10;
      this.set(cx - (this.pinch.cx - this.pinch.vx) * f, cy - (this.pinch.cy - this.pinch.vy) * f, k);
      return;
    }
    if (this.dragStart) {
      const dx = p.x - this.dragStart.x;
      const dy = p.y - this.dragStart.y;
      this.moved = Math.max(this.moved, Math.hypot(dx, dy));
      if (this.moved > 3) {
        this.el.classList.add('panning');
        this.set(this.dragStart.vx + dx, this.dragStart.vy + dy, this.k);
      }
    }
  };

  private onUp = (e: PointerEvent): void => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    this.el.classList.remove('panning');
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 0) {
      const wasTap = this.moved <= 4 && e.type === 'pointerup';
      this.dragStart = null;
      if (!wasTap) return;
      const hit = this.ev.pick(e.clientX, e.clientY);
      const now = performance.now();
      if (now - this.lastTap.t < 320 && hit?.id === this.lastTap.id) {
        this.lastTap = { t: -Infinity, id: undefined };
        this.ev.onDoubleTap(hit, e);
      } else {
        this.lastTap = { t: now, id: hit?.id };
        this.ev.onTap(hit, e);
      }
    } else if (this.pointers.size === 1) {
      const [p] = [...this.pointers.values()];
      this.dragStart = { x: p.x, y: p.y, vx: this.x, vy: this.y };
    }
  };
}
