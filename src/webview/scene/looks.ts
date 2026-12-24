/**
 * How each kind of block, container and wire is painted, in every state it can be in: a look (picture.ts) and what
 * the pointer, the selection and a run add to it, turned into colours, widths and dashes of the theme.
 *
 * Each function starts from the plain form and lets one state after another change it, the later one winning: to
 * restyle something, change its line here.
 */
import { lookup, table } from '../../shared/table';
import { CLEAR, css, fade, mix, type Color } from './color';
import type { Badge, BlockLook, WireLook, ZoneLook } from './picture';
import type { ColorName, Theme } from './theme';

export interface Glow {
  color: string;
  blur: number;
}

export interface BlockPaint {
  opacity: number;
  fill: string;
  stroke: string;
  width: number;
  dash: readonly number[];
  glow?: Glow;
  /** the bar along its left edge */
  accent: string;
  /** the pins on its sides */
  pin: string;
  pinFill: string;
  tag: string;
  tagInk: string;
  title: string;
  /** the title in the code font (an address, a file) */
  mono: boolean;
  sub: string;
  /** a hot block's colour over all of it, and the bar of its time */
  heat?: { wash: string; cpu: string; wait: string };
}

/** What the selection, the pointer and a run do to a block now. */
export interface BlockState {
  /** something is selected, and this block is not part of it */
  dim?: boolean;
  selected?: boolean;
  /** reads / writes the member chosen in the panel */
  reads?: boolean;
  writes?: boolean;
  hover?: boolean;
  /** the editor's cursor is in it: the width its outline swells to now */
  cursor?: number;
  /** on a thread's call stack: the thread's colour; `top`: running its own code */
  live?: { color: Color; top: boolean };
  /** stopped by a hook (0–1: how bright its glow is now), or held while another thread is */
  paused?: number;
  held?: boolean;
}

const SOLID: readonly number[] = [];
const heatColor = (t: Theme, level: number, waiting?: boolean): Color => (waiting ? t.colors.wait : t.colors[`heat-${level}` as ColorName]);
/** How strongly a hot block's colour lies over it, by level. */
const HEAT_WASH = [0, 0.1, 0.16, 0.24, 0.32, 0.42];

/** What a health or change-impact state makes of a block. */
const HEALTH: Record<NonNullable<BlockLook['health']>, { color?: ColorName; width?: number; fill?: number; dash?: readonly number[] }> = {
  broken: { color: 'broken', width: 2.2, fill: 0.16, dash: SOLID },
  affected: { color: 'affected', width: 1.8, dash: [5, 3] },
  unpowered: {},
  changed: { color: 'changed', width: 2.4, fill: 0.14, dash: SOLID },
  cut: { color: 'broken', width: 2, fill: 0.1, dash: SOLID },
  risk: { color: 'affected', width: 1.8, dash: [5, 3] },
  behavior: { color: 'behavior', width: 1.6, dash: [2, 3] },
};
/** States change impact speaks of: every other block fades. */
const REACHED = new Set<BlockLook['health']>(['changed', 'cut', 'risk', 'behavior']);

export function blockPaint(l: BlockLook, s: BlockState, impact: boolean, t: Theme): BlockPaint {
  const c = t.colors;
  const k = c[l.kind];
  let fill: Color = c.block;
  let stroke: Color = fade(k, 0.42);
  let width = 1.1;
  let dash = SOLID;
  let glow: Glow | undefined;
  let accent: Color = k;
  let pin: Color = k;
  let pinFill: Color = c.bg;
  let tag: Color = fade(k, 0.2);
  let tagInk: Color = k;
  let title: Color = c.fg;
  let opacity = 1;

  if (s.hover) stroke = k;
  if (l.collapsed) width = 1.6;
  if (l.hollow) dash = [4, 3];
  if (l.thread) stroke = accent = c.spawn;
  if (l.fragment) dash = [5, 4];
  if (l.partial) dash = [2, 3];
  if (l.partial === 'skipped') {
    fill = CLEAR;
    accent = fade(c.muted, 0.5);
    title = tagInk = c.muted;
    tag = fade(c.muted, 0.18);
  }
  if (s.selected) {
    stroke = c.accent;
    width = 2.2;
    glow = { color: css(fade(c.accent, 0.6)), blur: 6 };
  }
  if (s.reads) [stroke, width] = [c.call, 2];
  if (s.writes) [stroke, width] = [c.ret, 2.4];
  if (s.cursor) [stroke, width] = [c.ret, s.cursor];
  if (l.health) {
    const h = HEALTH[l.health];
    const color = h.color && c[h.color];
    if (color) stroke = accent = color;
    if (h.width) width = h.width;
    if (h.dash) dash = h.dash;
    if (h.fill && color) fill = mix(color, h.fill, c.block);
    if (l.health === 'broken') title = mix(c.broken, 0.35, c.fg);
    if (l.health === 'unpowered') {
      opacity = 0.32;
      accent = pin = pinFill = c.muted;
    }
  }
  if (l.entry) accent = c.instantiate;
  if (l.run === 'cold') opacity = 0.42;
  if (s.dim) opacity = 0.18;
  if (l.run === 'ran') width = 1.5;
  // a run, each with one meaning (legend: runLegend): outline = a thread is in it now, filled = running its own code
  if (s.live) {
    stroke = s.live.color;
    width = s.live.top ? 3 : 2.2;
    if (s.live.top) fill = mix(s.live.color, 0.18, c.block);
  }
  let heat: BlockPaint['heat'];
  if (l.heat) {
    const hc = heatColor(t, l.heat, l.waiting);
    stroke = hc;
    if (l.heat >= 4) width = 2;
    if (l.heat === 5) glow = { color: css(fade(hc, 0.7)), blur: 5 };
    heat = { wash: css(fade(hc, HEAT_WASH[l.heat])), cpu: css(hc), wait: css(fade(c.wait, 0.55)) };
  }
  if (l.outside) {
    tag = fade(c.net, 0.3);
    accent = c.net;
    stroke = fade(c.net, 0.75);
    if (l.endpoint === 'unknown') dash = [4, 3];
    if (l.run === 'seen') [stroke, width, dash] = [c.net, 2, SOLID];
    if (l.run === 'unseen') opacity = 0.42;
    if (l.runOnly) dash = [2, 3];
  }
  if (l.pinned) width = 1.5;
  if (s.held) [stroke, width, dash] = [fade(c.paused, 0.55), 2, [4, 3]];
  if (s.paused !== undefined) {
    [stroke, width] = [c.paused, 3];
    if (s.paused > 0) glow = { color: css(fade(c.paused, s.paused)), blur: 7 * s.paused };
  }
  if (impact && !REACHED.has(l.health)) opacity = 0.3;
  return {
    opacity,
    fill: css(fill),
    stroke: css(stroke),
    width,
    dash,
    glow,
    accent: css(accent),
    pin: css(pin),
    pinFill: css(pinFill),
    tag: css(tag),
    tagInk: css(tagInk),
    title: css(title),
    mono: !!l.endpoint,
    sub: css(c.muted),
    heat,
  };
}

/** Part of a blink at full strength; then it fades back. */
const BLINK_HOLD = 0.35;

/**
 * A block called just now, `u` (0–1) into its blink: filled and outlined in the calling thread's colour, then back to
 * how it is painted at `rest`.
 */
export function blinkPaint(rest: BlockPaint, color: Color, u: number, t: Theme): BlockPaint {
  const { block } = t.colors;
  const lit = mix(color, 0.55, block);
  if (u <= BLINK_HOLD) return { ...rest, fill: css(lit), stroke: css(color), width: 3.2, glow: { color: css(color), blur: 8 } };
  const v = 1 - (u - BLINK_HOLD) / (1 - BLINK_HOLD);
  const left = v * v;
  return {
    ...rest,
    fill: css(mix(lit, left, block)),
    stroke: left > 0.5 ? css(color) : rest.stroke,
    width: rest.width + (3.2 - rest.width) * left,
    glow: { color: css(fade(color, left)), blur: 8 * left },
  };
}

/** The pins inside a block (pins.ts): one colour for each family of types. */
const PIN_TYPES = table<{ dark: string; light: string }>({
  bool: { dark: '#ff6b6b', light: '#c62828' },
  num: { dark: '#7ee787', light: '#1a7f37' },
  str: { dark: '#f778ba', light: '#bf3989' },
  list: { dark: '#ffd166', light: '#9a6700' },
  obj: { dark: '#79c0ff', light: '#0969da' },
});
export const pinTypeColor = (type: string, t: Theme): string => lookup(PIN_TYPES, type)?.[t.light ? 'light' : 'dark'] ?? css(t.colors.muted);

export interface BadgePaint {
  fill: string;
  stroke?: string;
  ink: string;
  bold: boolean;
}

export function badgePaint(b: Pick<Badge, 'kind' | 'level' | 'waiting'>, hover: boolean, t: Theme): BadgePaint {
  const c = t.colors;
  const outlined = (color: Color, stroke = color): BadgePaint => ({ fill: css(c.panel), stroke: css(hover ? c.fg : stroke), ink: css(color), bold: false });
  const filled = (fill: Color, ink: string, bold = false): BadgePaint => ({ fill: css(fill), ink, bold, ...(hover ? { stroke: css(c.fg) } : {}) });
  switch (b.kind) {
    case 'thread':
      return outlined(c.spawn);
    case 'err':
      return filled(c.broken, '#fff');
    case 'chg':
      return filled(c.changed, '#fff');
    case 'imp':
      return outlined(c.affected);
    case 'beh':
      return outlined(c.behavior);
    case 'run':
      return outlined(c.call, fade(c.call, 0.6));
    case 'heat':
      return filled(heatColor(t, b.level ?? 3, b.waiting), b.waiting ? css(c['wait-ink']) : (b.level ?? 3) >= 4 ? '#fff' : '#1a0f05', true);
    case 'plain':
    case 'hover':
      return outlined(c.muted, c.border);
  }
}

export interface ZonePaint {
  opacity: number;
  fill: string;
  stroke: string;
  width: number;
  dash: readonly number[];
  head: string;
  tag: string;
  tagInk: string;
  title: string;
  note: { err: string; chg: string; heat: string };
}

export function zonePaint(l: ZoneLook, s: { dim?: boolean; hover?: boolean }, t: Theme): ZonePaint {
  const c = t.colors;
  const k = c[l.kind];
  const hc = l.heat ? heatColor(t, l.heat, l.waiting) : c.fg;
  let fill: Color = fade(k, 0.05);
  let stroke: Color = fade(k, 0.36);
  let width = 1.2;
  let dash = SOLID;
  // the pointer lights the title bar, not the outline
  let head: Color = fade(k, s.hover ? 0.22 : 0.13);
  let tag: Color = fade(k, 0.2);
  let tagInk: Color = k;
  let title: Color = c.fg;
  if (l.fragment) dash = [5, 4];
  if (l.partial) dash = [2, 3];
  if (l.partial === 'skipped') {
    fill = CLEAR;
    title = tagInk = c.muted;
    tag = fade(c.muted, 0.18);
  }
  if (l.broken) {
    stroke = c.broken;
    width = 2;
    fill = fade(c.broken, 0.07);
    head = fade(c.broken, 0.3);
  }
  if ((l.heat ?? 0) >= 4) stroke = fade(hc, 0.7);
  if (l.outside) {
    stroke = fade(c.net, 0.7);
    dash = [5, 3];
    fill = fade(c.net, 0.04);
    head = mix(c.net, 0.14, c.block);
    tag = fade(c.net, 0.3);
  }
  return {
    opacity: s.dim ? 0.45 : 1,
    fill: css(fill),
    stroke: css(stroke),
    width,
    dash,
    head: css(head),
    tag: css(tag),
    tagInk: css(tagInk),
    title: css(title),
    note: { err: css(c.broken), chg: css(c.changed), heat: css(hc) },
  };
}

export interface WirePaint {
  opacity: number;
  stroke: string;
  dash: readonly number[];
  /** the arrowhead: filled in the kind's colour, or hollow and outlined (an inheritance) */
  head: string;
  headLine?: string;
  /** a wide hollow head */
  wide: boolean;
}

const WIRE: Record<WireLook['kind'], { color: ColorName; opacity: number; dash: readonly number[] }> = {
  call: { color: 'call', opacity: 0.5, dash: SOLID },
  spawn: { color: 'spawn', opacity: 0.7, dash: [7, 4] },
  instantiate: { color: 'instantiate', opacity: 0.5, dash: SOLID },
  inherit: { color: 'inherit', opacity: 0.5, dash: SOLID },
  include: { color: 'include', opacity: 0.55, dash: [2, 4] },
  import: { color: 'include', opacity: 0.55, dash: [2, 4] },
  net: { color: 'net', opacity: 0.5, dash: [7, 3] },
};

/** `lit`: part of what is selected; `rest`: something is selected, and not this; `solo`: the chosen thread's colour. */
export function wirePaint(l: WireLook, s: { lit?: boolean; rest?: boolean; solo?: Color }, impact: boolean, heatOn: boolean, t: Theme): WirePaint {
  const c = t.colors;
  const base = WIRE[l.kind];
  let stroke: Color = c[base.color];
  let { opacity, dash } = base;
  if (l.guess) {
    opacity = 0.3;
    if (l.kind !== 'net') dash = [3, 5];
  }
  if (s.lit) opacity = 1;
  if (l.state === 'cut') {
    opacity = 0.95;
    if (l.kind !== 'net') [stroke, dash] = [c.broken, SOLID];
  }
  if (l.state === 'dead') opacity = 0.12;
  if (l.run === 'cold') opacity = 0.12;
  if (l.run === 'ran') opacity = 0.85;
  if (l.run === 'observed') [opacity, dash] = [1, [2, 3]];
  if (heatOn && l.heat) {
    opacity = 0.95;
    stroke = c[`heat-${l.heat}` as ColorName];
  }
  if (impact && l.state !== 'cut') opacity = 0.35;
  if (s.rest) opacity = l.run === 'cold' ? 0.05 : 0.12;
  if (s.lit && s.solo) stroke = s.solo;
  const inherit = l.kind === 'inherit';
  return {
    opacity,
    stroke: css(stroke),
    dash,
    head: css(inherit ? c.bg : c[base.color]),
    headLine: inherit ? css(c.inherit) : undefined,
    wide: inherit,
  };
}
