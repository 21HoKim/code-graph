/** What is written on a block, an open container and a wire, and the room it takes. */
import type { PNode } from '../projection';
import type { Box, Pt } from './model';

export type Measure = (text: string, font: string) => number;

export const FONT_TITLE = '600 12px var(--cc-font)';
/** An endpoint's address or path (style.css `.n.endpoint .t1`). */
const FONT_ADDRESS = '600 12px var(--cc-mono)';
export const FONT_SUB = '10.5px var(--cc-mono)';
export const FONT_HEAD = '600 12px var(--cc-font)';
export const FONT_TAG = '600 9px var(--cc-mono)';
/** Height of an open container's title bar. */
export const HEADER_H = 28;

export interface NodeLabel {
  title: string;
  sub?: string;
}

export function signature(n: PNode): string | undefined {
  const e = n.t.entity;
  if (!e || e.kind !== 'function') return undefined;
  const ps = (e.params ?? []).map((p) => (p.type ? p.type : p.name ?? '?')).join(', ');
  const ret = e.returns ? ` → ${e.returns}` : '';
  return `(${ps})${ret}`;
}

export function labelOf(n: PNode, counts: (n: PNode) => string): NodeLabel {
  const t = n.t;
  if (t.widest) return { title: truncate(t.label, t.widest.length), sub: counts(n) };
  if (n.container) return { title: t.label };
  if (t.kind === 'function' && !t.children.length) return { title: t.label, sub: truncate(signature(n) ?? '', 38) };
  return { title: t.label, sub: counts(n) };
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function overlaps(a: Box, b: Box, pad = 2): boolean {
  return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
}

/**
 * Where a w×h label goes on a wire: centred on it, or just above / below it, along its longest segments
 * first, wherever it covers no block (`obstacles`) and no label placed before (`taken`). Null when the
 * wire is too short for it anywhere — between two blocks standing close together.
 */
export function placeLabel(pts: Pt[], w: number, h: number, obstacles: Box[], taken: Box[]): Box | null {
  const segs: { a: Pt; b: Pt; len: number }[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    segs.push({ a, b, len: Math.hypot(b.x - a.x, b.y - a.y) });
  }
  segs.sort((x, y) => y.len - x.len);
  for (const { a, b, len } of segs) {
    if (len < 8) continue;
    const horizontal = Math.abs(b.y - a.y) <= Math.abs(b.x - a.x);
    for (const u of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      const cx = a.x + (b.x - a.x) * u;
      const cy = a.y + (b.y - a.y) * u;
      const spots = horizontal
        ? [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx - w / 2, y: cy - h - 3 }, { x: cx - w / 2, y: cy + 3 }]
        : [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx + 4, y: cy - h / 2 }, { x: cx - w - 4, y: cy - h / 2 }];
      for (const sp of spots) {
        const r = { x: sp.x, y: sp.y, w, h };
        if (!obstacles.some((o) => overlaps(r, o)) && !taken.some((o) => overlaps(r, o, 1))) return r;
      }
    }
  }
  return null;
}

/** Longest text drawn on a wire or above a block; the tooltip has the rest. */
export const LABEL_MAX = 32;

/** Addresses, hashes and long numbers: their ends tell them apart, so they lose their middle. */
const LONG_TOKEN = /\b(?:0x[0-9a-f]{10,}|[0-9a-f]{17,}|\d{13,})\b/gi;

/**
 * A label short enough not to cover the circuit: long hex / number tokens are cut in the middle first
 * (`0x7f3a1c2e9b40` → `0x7f3a…9b40`), then the end goes.
 */
export function clipLabel(s: string, max = LABEL_MAX): string {
  if (s.length <= max) return s;
  const mid = s.replace(LONG_TOKEN, (tok) => {
    const head = tok.startsWith('0x') || tok.startsWith('0X') ? 6 : 4;
    return `${tok.slice(0, head)}…${tok.slice(-4)}`;
  });
  return truncate(mid, max);
}

export function tagWidth(tag: string, measure: Measure): number {
  return Math.ceil(measure(tag, FONT_TAG)) + 8;
}

export function leafSize(n: PNode, label: NodeLabel, measure: Measure): { w: number; h: number } {
  const title = truncate(n.t.widest ?? label.title, 34);
  const tw = measure(title, n.t.endpoint ? FONT_ADDRESS : FONT_TITLE);
  const sw = label.sub ? measure(label.sub, FONT_SUB) : 0;
  const w = Math.ceil(Math.max(tw + tagWidth(n.t.tag, measure) + 6, sw) + 26);
  return { w: Math.max(96, Math.min(300, w)), h: label.sub ? 42 : 30 };
}
