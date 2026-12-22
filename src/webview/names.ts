/**
 * Names that can still be read when the circuit is zoomed out. Text drawn at the scale of the circuit is a smudge there,
 * so names make the most of the room they have instead: a block's name fills the block, a container's name keeps its
 * size on screen.
 */
import { FONT_TITLE, HEADER_H, truncate, type Box, type Measure } from './layout';

/** Below this scale a block shows its name alone, as large as fits: its smaller text would be under 5 px. */
export const FAR_SCALE = 0.45;
/** Below this scale the names of containers keep their size on screen (`placeNames`). */
export const NAMES_SCALE = 0.75;

/** Font size `measure(…, FONT_TITLE)` measures at. */
const MEASURED = 12;
/** Largest size of a name filling its block, in the circuit's units: short names no larger than their neighbours need. */
const FILL_MAX = 24;
/** Line height of a name on two lines, against its font size. */
export const LINE = 1.08;

export interface FilledName {
  lines: string[];
  size: number;
}

/** Where a name may break: after a separator, before a capital that starts a word. */
function breaks(name: string): number[] {
  const out: number[] = [];
  for (let i = 1; i < name.length; i++) {
    const [a, b] = [name[i - 1], name[i]];
    const separated = '_./-: '.includes(a) && a !== b;
    const word = a !== a.toUpperCase() && b !== b.toLowerCase();
    if (separated || word) out.push(i);
  }
  return out;
}

/** A name as large as fits a `w` × `h` room, on two lines when that makes it clearly larger. */
export function fillName(name: string, w: number, h: number, measure: Measure): FilledName {
  const sizeOf = (lines: string[]) => {
    const widest = Math.max(...lines.map((l) => measure(l, FONT_TITLE))) / MEASURED;
    return Math.min(FILL_MAX, w / Math.max(widest, 0.1), h / (lines.length * LINE));
  };
  let best: FilledName = { lines: [name], size: sizeOf([name]) };
  const oneLine = best.size;
  for (const i of breaks(name)) {
    const lines = [name.slice(0, i).trimEnd(), name.slice(i)];
    const size = sizeOf(lines);
    if (size > best.size && size > oneLine * 1.15) best = { lines, size };
  }
  return best;
}

/** An open container's title. */
export interface ZoneTitle {
  id: string;
  name: string;
  box: Box;
  /** Room in its header taken before the title (tag) and after it (counts, the close button). */
  before: number;
  after: number;
}

/** A container's name on its plate, in the circuit's units. */
export interface PlacedName {
  id: string;
  text: string;
  box: Box;
  size: number;
}

/** On screen, in px: the font (a name too long for its container goes down to the smaller one), the line's height, the
 *  room beside the text, and between two names. */
const FONT_PX = 10;
const FONT_MIN_PX = 8;
const PLATE_PX = 14;
const PAD_PX = 4;
const GAP_PX = 2;
/** Fewest letters worth showing of a longer name. */
const MIN_LETTERS = 4;

/** `x` moved right past everything in its way in a row of names, or undefined when that leaves no room before `right`. */
function clearOf(x: number, right: number, inRow: readonly Box[], gap: number): number | undefined {
  // from left to right: what is passed once is never met again
  for (const b of [...inRow].sort((p, q) => p.x - q.x)) if (b.x < right && x < b.x + b.w + gap) x = b.x + b.w + gap;
  return x < right ? x : undefined;
}

/**
 * Where the containers' names go at scale `k`, each at the top left of its container and at one size on screen.
 * `zones`: outer ones first. A name that would cover one placed before it (a container just inside another) or a block
 * (`blocksIn`) moves right of it; where that leaves no room it covers the block, whose name is the smaller print there.
 * One too long for its container is drawn a little smaller, then cut; one with no room at all is left out (its header
 * keeps it, small).
 */
export function placeNames(zones: readonly ZoneTitle[], k: number, measure: Measure, blocksIn: (x0: number, y0: number, x1: number, y1: number) => readonly Box[]): PlacedName[] {
  const out: PlacedName[] = [];
  const far = k < FAR_SCALE;
  const h = PLATE_PX / k;
  const pad = PAD_PX / k;
  const gap = GAP_PX / k;
  // never smaller than the header itself draws it
  const smallest = Math.max(FONT_MIN_PX, MEASURED * k) / k;
  const largest = Math.max(FONT_PX / k, smallest);
  for (const z of zones) {
    // zoomed far out the header shows nothing but the name
    const right = z.box.x + z.box.w - (far ? 0 : z.after);
    const left = z.box.x + (far ? 0 : z.before);
    const y = z.box.y + Math.max(0, (HEADER_H - h) / 2);
    const perUnit = measure(z.name, FONT_TITLE) / MEASURED;
    const fit = (x: number | undefined): PlacedName | undefined => {
      if (x === undefined) return undefined;
      const room = right - x - 2 * pad;
      const size = Math.min(largest, Math.max(smallest, room / perUnit));
      const letters = Math.floor((room / (perUnit * size)) * z.name.length + 1e-6);
      if (letters < Math.min(MIN_LETTERS, z.name.length)) return undefined;
      const text = truncate(z.name, letters);
      return { id: z.id, text, size, box: { x, y, w: (measure(text, FONT_TITLE) / MEASURED) * size + 2 * pad, h } };
    };
    const names = out.map((p) => p.box).filter((b) => b.y < y + h && y < b.y + b.h);
    const beside = fit(clearOf(left, right, [...names, ...blocksIn(left, y, right, y + h)], gap));
    // beside the blocks only when that keeps the whole name
    const name = beside?.text === z.name ? beside : (fit(clearOf(left, right, names, gap)) ?? beside);
    if (name) out.push(name);
  }
  return out;
}
