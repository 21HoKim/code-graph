/** Wires as data: their points one after another, how thick each is, their shape, and places along them. */
import type { LayoutStyle, Pt } from '../layout/model';

/** Wires in columns: one entry each in every list, their points one after another. */
export interface Wires {
  ids: string[];
  look: Uint16Array;
  width: Float32Array;
  /** where each wire's points start in `points` (x y each), and where the last one's end */
  start: Uint32Array;
  points: Float32Array;
}

/** Thinnest and thickest wire (px at 1:1). */
export const WIRE_MIN = 1.2;
export const WIRE_MAX = 2.6;

/**
 * Width of a wire that carried `v` (calls, call sites or bytes) when the busiest wire in view carried `top`: on a log
 * scale between WIRE_MIN and WIRE_MAX, so a run's thousands of calls draw no thicker than the code's few call sites,
 * and the picture keeps its look from the code to a live run to its replay.
 */
export function wireWidth(v: number, top: number): number {
  const span = Math.log1p(Math.max(top, 16));
  return WIRE_MIN + (WIRE_MAX - WIRE_MIN) * Math.min(1, Math.log1p(Math.max(0, v)) / span);
}

/** Where along a cut wire the break is drawn (and where its current dies). */
export const BREAK_AT = 0.8;

/** The place a share `at` of the way along a wire, and the direction it runs there. */
export function pointOn(w: Wires, i: number, at: number): { x: number; y: number; angle: number } {
  const p = w.points;
  const a = w.start[i] * 2;
  const z = w.start[i + 1] * 2;
  let total = 0;
  for (let q = a + 2; q < z; q += 2) total += Math.hypot(p[q] - p[q - 2], p[q + 1] - p[q - 1]);
  let left = total * at;
  for (let q = a + 2; q < z; q += 2) {
    const dx = p[q] - p[q - 2];
    const dy = p[q + 1] - p[q - 1];
    const len = Math.hypot(dx, dy);
    if (left <= len) {
      const u = left / (len || 1);
      return { x: p[q - 2] + dx * u, y: p[q - 1] + dy * u, angle: Math.atan2(dy, dx) };
    }
    left -= len;
  }
  return { x: p[z - 2], y: p[z - 1], angle: 0 };
}

/** How wide a wire bends in each style (px of the world), where the stretches on both sides leave room. */
export const BEND: Readonly<Record<LayoutStyle, number>> = { circuit: 7, network: 32 };

/** The bend at corner `p` of a wire (an index into its x, y pairs), `r` wide: where it starts and ends; none without room for one. */
export function bendAt(points: Float32Array, p: number, r: number): { ax: number; ay: number; bx: number; by: number } | undefined {
  const x = points[p];
  const y = points[p + 1];
  const dx1 = points[p - 2] - x;
  const dy1 = points[p - 1] - y;
  const dx2 = points[p + 2] - x;
  const dy2 = points[p + 3] - y;
  const l1 = Math.hypot(dx1, dy1);
  const l2 = Math.hypot(dx2, dy2);
  const rr = Math.min(r, l1 / 2, l2 / 2);
  if (rr < 0.5) return undefined;
  return { ax: x + (dx1 / l1) * rr, ay: y + (dy1 / l1) * rr, bx: x + (dx2 / l2) * rr, by: y + (dy2 / l2) * rr };
}

/** The corners of the arrowhead at a wire's end, its tip in the middle: slim, or the wide hollow one of an inheritance. */
export function arrowOf({ start, points }: Wires, i: number, wide: boolean): [Pt, Pt, Pt] {
  const z = start[i + 1] * 2 - 2;
  const tip = { x: points[z], y: points[z + 1] };
  let p = z - 2;
  while (p > start[i] * 2 && points[p] === tip.x && points[p + 1] === tip.y) p -= 2;
  const len = Math.hypot(tip.x - points[p], tip.y - points[p + 1]) || 1;
  const ux = (tip.x - points[p]) / len;
  const uy = (tip.y - points[p + 1]) / len;
  const { back, half } = wide ? { back: 9.2, half: 4.6 } : { back: 5.5, half: 2.5 };
  const x = tip.x - ux * back;
  const y = tip.y - uy * back;
  return [{ x: x - uy * half, y: y + ux * half }, tip, { x: x + uy * half, y: y - ux * half }];
}

/** Steps a wide bend is walked in. */
const BEND_STEPS = 6;

/** A wire's line as x, y pairs, for what travels along it: with its bends where they are wide enough to be seen. */
export function lineOf({ start, points }: Pick<Wires, 'start' | 'points'>, i: number, style: LayoutStyle): Float32Array {
  const a = start[i] * 2;
  const z = start[i + 1] * 2;
  if (style === 'circuit' || z - a < 6) return points.subarray(a, z);
  const out: number[] = [points[a], points[a + 1]];
  for (let p = a + 2; p < z - 2; p += 2) {
    const [x, y] = [points[p], points[p + 1]];
    const b = bendAt(points, p, BEND[style]);
    if (!b) {
      out.push(x, y);
      continue;
    }
    for (let s = 0; s <= BEND_STEPS; s++) {
      const t = s / BEND_STEPS;
      const u = 1 - t;
      out.push(u * u * b.ax + 2 * u * t * x + t * t * b.bx, u * u * b.ay + 2 * u * t * y + t * t * b.by);
    }
  }
  out.push(points[z - 2], points[z - 1]);
  return Float32Array.from(out);
}
