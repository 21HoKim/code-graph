/**
 * What the picture is painted with: the colours and fonts of style.css (`--cc-…`, which follow the editor's theme),
 * read once per theme. The picture is drawn on a canvas, where no stylesheet reaches; how each kind of block and wire
 * uses these colours is in looks.ts.
 */
import { parseColor, type Color } from './color';

const COLORS = [
  'bg', 'fg', 'muted', 'faint', 'panel', 'border', 'block', 'accent',
  'dir', 'file', 'namespace', 'class', 'function',
  'call', 'spawn', 'instantiate', 'inherit', 'include', 'import', 'net', 'ret',
  'broken', 'affected', 'changed', 'behavior',
  'heat-1', 'heat-2', 'heat-3', 'heat-4', 'heat-5', 'wait', 'wait-ink',
  'hook', 'paused',
] as const;
export type ColorName = (typeof COLORS)[number];

export interface Theme {
  colors: Record<ColorName, Color>;
  light: boolean;
  /** Font families: of names and badges, and of code. */
  font: string;
  mono: string;
  /** `prefers-reduced-motion`: nothing slides, blinks or pulses. */
  still: boolean;
}

/** The theme the page shows now. */
export function readTheme(): Theme {
  const probe = document.createElement('div');
  probe.style.display = 'none';
  for (const name of COLORS) {
    const el = document.createElement('i');
    el.style.color = `var(--cc-${name})`;
    probe.appendChild(el);
  }
  const fonts = ['font', 'mono'].map((name) => {
    const el = document.createElement('i');
    el.style.fontFamily = `var(--cc-${name})`;
    probe.appendChild(el);
    return el;
  });
  document.body.appendChild(probe);
  const colors = {} as Record<ColorName, Color>;
  COLORS.forEach((name, i) => (colors[name] = parseColor(getComputedStyle(probe.children[i]).color)));
  const [font, mono] = fonts.map((el) => getComputedStyle(el).fontFamily);
  probe.remove();
  return { colors, font, mono, light: document.body.classList.contains('vscode-light'), still: matchMedia('(prefers-reduced-motion: reduce)').matches };
}
