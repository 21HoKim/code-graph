/** Colours of the picture: read from the page's styles, mixed as CSS mixes them, written as canvas styles; and those of threads. */

/** Red, green, blue (0–255) and alpha (0–1). */
export type Color = readonly [number, number, number, number];

export const CLEAR: Color = [0, 0, 0, 0];

/** `color-mix(in srgb, a share, b)`: mixed with the alpha multiplied in, as CSS does. */
export function mix(a: Color, share: number, b: Color): Color {
  const wa = a[3] * share;
  const wb = b[3] * (1 - share);
  const alpha = wa + wb;
  if (alpha <= 0) return CLEAR;
  return [(a[0] * wa + b[0] * wb) / alpha, (a[1] * wa + b[1] * wb) / alpha, (a[2] * wa + b[2] * wb) / alpha, alpha];
}

/** `color-mix(in srgb, c share, transparent)`: the same colour, more see-through. */
export function fade(c: Color, share: number): Color {
  return [c[0], c[1], c[2], c[3] * share];
}

const written = new WeakMap<Color, string>();

/** The colour as a canvas style. */
export function css(c: Color): string {
  let s = written.get(c);
  if (s === undefined) written.set(c, (s = `rgba(${round(c[0])},${round(c[1])},${round(c[2])},${Math.round(c[3] * 1000) / 1000})`));
  return s;
}

const round = (v: number) => Math.round(v * 10) / 10;

/** A computed colour of the page: `rgb(…)`, `rgba(…)`, `color(srgb …)` or a hex colour. */
export function parseColor(s: string): Color {
  const text = s.trim();
  if (text.startsWith('#')) {
    const hex = text.length <= 5 ? text.slice(1).replace(/./g, '$&$&') : text.slice(1);
    const at = (i: number) => parseInt(hex.slice(i, i + 2), 16);
    return [at(0), at(2), at(4), hex.length === 8 ? at(6) / 255 : 1];
  }
  const m = /^(rgba?|color)\(([^)]*)\)$/.exec(text);
  if (!m) return CLEAR;
  const parts = m[2].split(/[\s,/]+/).filter((v) => v && v !== 'srgb');
  const n = parts.map((v) => (v === 'none' ? 0 : v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v)));
  const unit = m[1] === 'color' ? 255 : 1;
  return [n[0] * unit, n[1] * unit, n[2] * unit, n[3] ?? 1];
}

/** Distinct, readable on dark and light themes; thread 1 (main) gets the first. */
const THREAD_COLORS = ['#5ce1ff', '#ff9f43', '#7ee787', '#f778ba', '#d2a8ff', '#ffd166', '#4dd4ac', '#ff7b72', '#79c0ff', '#e3b341', '#a5d6ff', '#56d364'];

/** The colour of a thread, on the circuit and in every panel. */
export function threadColor(th: number): string {
  return THREAD_COLORS[(th - 1 + THREAD_COLORS.length) % THREAD_COLORS.length];
}
