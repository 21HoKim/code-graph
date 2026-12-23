/**
 * A stand-in for the browser's canvases, frames and clock, in Node: it draws nothing and counts what it is asked to
 * draw. The circuit's engine (src/webview/scene/engine.ts) runs on it as it does in a browser, and how much work a
 * frame is comes out the same on every machine: for test/engine.test.ts, and for what `npm run lint` holds the view
 * to (test/work.ts).
 *
 * Time is made up too: it goes on by a frame when `frame` is called and by a little with everything drawn, so the
 * engine divides its work among frames as in a browser, and the same way every time.
 */
import { Engine } from '../src/webview/scene/engine';
import type { Color } from '../src/webview/scene/color';
import { CANVASES, type Placed } from '../src/webview/scene/fronts';
import type { Camera } from '../src/webview/scene/messages';
import { PLAIN } from '../src/webview/scene/paint';
import type { Picture } from '../src/webview/scene/picture';
import type { ColorName, Theme } from '../src/webview/scene/theme';

/** The size of the made-up screen (px). */
export const SCREEN = { w: 1600, h: 1000 };
/** Every colour of the page the same: what is counted does not depend on them. */
export const theme: Theme = { colors: new Proxy({} as Record<ColorName, Color>, { get: () => [90, 120, 150, 1] }), light: false, font: 'sans-serif', mono: 'monospace', still: false };

/** The camera that shows all of the picture. */
export function fit(p: Picture): Camera {
  const k = Math.min(1.2, (SCREEN.w - 80) / p.width, (SCREEN.h - 80) / p.height);
  return { k, x: (SCREEN.w - p.width * k) / 2, y: (SCREEN.h - p.height * k) / 2 };
}
/** The camera that shows block `i` in the middle of the screen, at the size it is made for. */
export function on(p: Picture, i: number): Camera {
  return { k: 1, x: SCREEN.w / 2 - p.blockBoxes[i * 4] - 60, y: SCREEN.h / 2 - p.blockBoxes[i * 4 + 1] - 20 };
}

/** What was asked of the canvases since `take` was last called. */
export interface Work {
  /** shapes, texts and images drawn */
  draws: number;
  /** all calls, those that only prepare a drawing counted in (a path's points, a font) */
  calls: number;
  /** images copied: how many canvas pixels were written by them, in millions */
  copied: number;
  /** the dashes of the lines stroked with dashes, those out of sight counted in: a browser outlines them one by one */
  dashes: number;
}
const nothing = (): Work => ({ draws: 0, calls: 0, copied: 0, dashes: 0 });

/** How long a path is: that of a bend as if it were cut short. */
class Length {
  px = 0;
  private x = 0;
  private y = 0;
  /** What a call to a path (`name`) adds to it. */
  add(name: string, args: readonly number[]): void {
    if (name === 'roundRect') this.px += 2 * (args[2] + args[3]);
    if (name !== 'moveTo' && name !== 'lineTo' && name !== 'quadraticCurveTo') return;
    const [x, y] = args.slice(-2);
    if (name !== 'moveTo') this.px += Math.hypot(x - this.x, y - this.y);
    [this.x, this.y] = [x, y];
  }
}

/** Calls that put something on the canvas. */
const DRAWS = new Set(['fill', 'stroke', 'fillText', 'fillRect', 'clearRect', 'drawImage']);
/** What a call takes, in milliseconds of the made-up clock: about as long as in a browser without a graphics card. */
const DRAW_MS = 0.004;
const CALL_MS = 0.0001;
const FRAME_MS = 1000 / 60;

export class Screen {
  now = 1000;
  private work = nothing();
  private due: ((now: number) => void)[] = [];
  private timers = new Map<number, { at: number; run: () => void }>();
  private ids = 0;

  /** Puts itself in the place of the browser's globals; the returned function puts back what was there. */
  install(): () => void {
    const g = globalThis as unknown as Record<string, unknown>;
    const context = () => this.context();
    const count = (name: string) => this.count(name);
    class OffscreenCanvas {
      private ctx?: object;
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext(): object {
        return (this.ctx ??= context());
      }
      addEventListener(): void {}
    }
    class Path2D {
      readonly length = new Length();
      moveTo(...to: number[]): void {
        this.add('moveTo', to);
      }
      lineTo(...to: number[]): void {
        this.add('lineTo', to);
      }
      quadraticCurveTo(...to: number[]): void {
        this.add('quadraticCurveTo', to);
      }
      closePath(): void {
        this.add('closePath', []);
      }
      private add(name: string, to: number[]): void {
        count(name);
        this.length.add(name, to);
      }
    }
    const put: Record<string, unknown> = {
      OffscreenCanvas,
      Path2D,
      DOMMatrix: class {},
      requestAnimationFrame: (run: (now: number) => void) => this.due.push(run),
      cancelAnimationFrame: () => (this.due = []),
      setTimeout: (run: () => void, ms = 0) => {
        this.timers.set(++this.ids, { at: this.now + ms, run });
        return this.ids;
      },
      clearTimeout: (id: number) => this.timers.delete(id),
      performance: { now: () => this.now },
    };
    const was = Object.fromEntries(Object.keys(put).map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]));
    for (const [k, value] of Object.entries(put)) Object.defineProperty(g, k, { value, configurable: true, writable: true });
    return () => {
      for (const [k, d] of Object.entries(was)) {
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
    };
  }

  /** A canvas of this size. */
  canvas(w: number, h: number): OffscreenCanvas {
    return new OffscreenCanvas(w, h);
  }

  private count(name: string): void {
    this.work.calls++;
    this.now += CALL_MS;
    if (!DRAWS.has(name)) return;
    this.work.draws++;
    this.now += DRAW_MS;
  }

  private context(): object {
    /** what is set on the context, and read again as it was set */
    const kept = new Map<string, unknown>([
      ['globalAlpha', 1],
      ['textAlign', 'start'],
    ]);
    // the rectangles of the path, and what a clip to them leaves of an image copied (px)
    let rects = 0;
    let clip = Infinity;
    // the path itself, and the dashes it is stroked with
    let path = new Length();
    let dash: number[] = [];
    const saved: { clip: number; dash: number[] }[] = [];
    const answers = new Map<string, (...a: unknown[]) => unknown>([
      ['measureText', (s) => ({ width: (s as string).length * 6.5 })],
      ['createPattern', () => ({ setTransform: () => undefined })],
      ['getImageData', (_x, _y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(0) })],
      ['save', () => void saved.push({ clip, dash })],
      ['restore', () => void ({ clip, dash } = saved.pop() ?? { clip: Infinity, dash: [] })],
      ['beginPath', () => void ([rects, path] = [0, new Length()])],
      ['setLineDash', (d) => void (dash = d as number[])],
      ['stroke', (of) => void (this.work.dashes += dash.length ? ((of as { length: Length } | undefined)?.length ?? path).px / dash.reduce((a, b) => a + b) : 0)],
      ['rect', (_x, _y, w, h) => void (rects += (w as number) * (h as number))],
      ['clip', () => void (clip = Math.min(clip, rects))],
      [
        'drawImage',
        (image, ...at) => {
          const [w, h] = at.length > 2 ? (at.slice(-2) as number[]) : [(image as OffscreenCanvas).width, (image as OffscreenCanvas).height];
          this.work.copied += Math.min(clip, Math.abs(w * h)) / 1e6;
        },
      ],
    ]);
    const calls = new Map<string, (...a: unknown[]) => unknown>();
    const callOf = (name: string) => {
      const answer = answers.get(name);
      return (...args: unknown[]) => {
        this.count(name);
        path.add(name, args as number[]);
        return answer?.(...args);
      };
    };
    return new Proxy(kept, {
      get: (_, name: string) => {
        if (kept.has(name)) return kept.get(name);
        let call = calls.get(name);
        if (!call) calls.set(name, (call = callOf(name)));
        return call;
      },
      set: (_, name: string, value) => {
        kept.set(name, value);
        return true;
      },
    });
  }

  /** Whether another frame was asked for. */
  get waiting(): boolean {
    return this.due.length > 0;
  }

  /** The next frame: time goes on to it, what is due runs. How long it took (ms of the made-up clock). */
  frame(): number {
    this.now = Math.ceil((this.now + 1e-6) / FRAME_MS) * FRAME_MS;
    // (a timer set by one that runs here, at least a moment later, waits for a later frame)
    const dueTimers = [...this.timers].filter(([, t]) => t.at <= this.now);
    for (const [id, t] of dueTimers) if (this.timers.delete(id)) t.run();
    const t0 = this.now;
    for (const run of this.due.splice(0)) run(t0);
    return this.now - t0;
  }

  /** Frames until none is asked for and no timer runs (`most`: gives up). How many, and the longest (ms). */
  still(most = 2000): { frames: number; longest: number } {
    let frames = 0;
    let longest = 0;
    while (this.due.length || this.timers.size) {
      if (frames++ > most) throw new Error(`still drawing after ${most} frames`);
      longest = Math.max(longest, this.frame());
    }
    return { frames, longest };
  }

  /** An engine that shows `pic`, with nothing left to do; `told`: what it has said to the page, which does its part. */
  showing(pic: Picture, camera = fit(pic), t = theme): Engine & { told: Placed[] } {
    const told: Placed[] = [];
    const canvases = Array.from({ length: CANVASES }, () => this.canvas(1, 1));
    const e = new Engine(canvases, (news) => {
      told.push(news);
      if (news.t === 'front') requestAnimationFrame(() => requestAnimationFrame(() => e.turned(news.i)));
    });
    e.setTheme(t);
    e.setSize(SCREEN.w, SCREEN.h, 1);
    e.setPicture(pic, 1, PLAIN, camera);
    this.still();
    this.take();
    return Object.assign(e, { told });
  }

  /** The work since this was last called. */
  take(): Work {
    const { work } = this;
    this.work = nothing();
    return work;
  }
}
