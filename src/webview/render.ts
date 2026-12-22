/**
 * SVG renderer: zones (expanded containers), wires, blocks, data labels.
 * Built as strings and swapped in one go — fast for thousands of elements.
 */
import { fmtBytes } from '../core/runtime/runio';
import type { HeatMark, HeatOverlay, Overlay } from './overlay';
import { PIN_ROW, PIN_HEAD, inputText, outputText, rowParts, rowText, typeClass, type BlockPins, type PinGeometry } from './pins';
import type { PEdge, PNode, Projection } from './projection';
import { threadColor, type RuntimeOverlay } from './traceview';
import { applyFit, play, type Fit } from './transition';
import { Obstacles } from './route';
import { FAR_SCALE, fillName, LINE, NAMES_SCALE, placeNames, type ZoneTitle } from './names';
import {
  clipLabel,
  HEADER_H,
  placeLabel,
  labelOf,
  roundedPath,
  arrowPath,
  smoothPath,
  splitPath,
  tagWidth,
  truncate,
  type Box,
  type FlowDir,
  type LayoutResult,
  type LayoutStyle,
  type Measure,
  type Pt,
} from './layout';

const NS = 'http://www.w3.org/2000/svg';
/** Height of a value label over a block (replay, live run), and how far a return value rises as it fades. */
const LABEL_H = 15;
const LABEL_RISE = 8;
/** Badge of a changed block: rewritten, new parameters or return type, new, removed (a what-if). */
const CHANGE_BADGE = { body: 'Δ', signature: 'Δ ( )', added: 'Δ +', removed: 'Δ −' } as const;

/** A share of the run as a badge: 4.2%, 42%, 0.4% under 1% (shown in lists, not on blocks). */
export function pctText(share: number): string {
  const p = share * 100;
  return p >= 9.95 ? `${Math.round(p)}%` : p >= 0.995 ? `${p.toFixed(1)}%` : `${p.toFixed(p >= 0.0995 ? 1 : 2)}%`;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export interface Highlight {
  node?: string;
  nodes: Set<string>;
  edges: Set<string>;
  /** Blocks that read / write a chosen member (class panel): outlined in their own colours. */
  reads?: Set<string>;
  writes?: Set<string>;
  /** A thread's path: its wires drawn in this colour (the thread's). */
  color?: string;
}

/** A function block drawn with its pins (see pins.ts), and the text of its last line. */
export interface PinnedBlock {
  pins: BlockPins;
  geo: PinGeometry;
  moreText: string;
}

/** Replay values on a block's pins: by parameter name (`this` / `self` included), and the value returned. */
export interface PinValues {
  args: ReadonlyMap<string, string>;
  ret?: string;
  color: string;
}

function svgElement(name: 'g' | 'rect' | 'text', attributes: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, typeof v === 'number' ? v.toFixed(1) : v);
  return el;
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

export function edgePath(pts: Pt[], style: LayoutStyle): string {
  return style === 'network' ? smoothPath(pts) : roundedPath(pts);
}

/** Wires drawn with dashes (style.css `stroke-dasharray`; view.spec.ts checks that the two agree). */
const DASHED: ReadonlySet<PEdge['kind']> = new Set(['spawn', 'include', 'import', 'net']);

/**
 * A wire and its arrowhead, in the form that costs least to draw again at a new scale:
 *
 *   - the arrowhead is an element of its own, not a marker: a see-through path with a marker is drawn into a layer the
 *     size of the wire's bounds, then blended — with a thousand wires, seconds for every step of a zoom;
 *   - a dashed wire is drawn in short parts and straight stretches: the browser works out every dash of a path for each
 *     tile it touches, but only the visible ones of a straight line.
 */
function wireSvg(e: PEdge, pts: Pt[], d: string, width: number, state: string, observed: boolean): string {
  const cls = `k-${e.kind} c-${e.conf}${state}`;
  const id = `data-id="${e.id}"`;
  const dashed = observed || e.conf === 'guess' || DASHED.has(e.kind);
  const line = (part: string, at: number) =>
    `<path class="e ${cls}" ${id} d="${part}" style="stroke-width:${width.toFixed(2)}${at ? `;stroke-dashoffset:${at.toFixed(1)}` : ''}"/>`;
  const lines = dashed ? splitPath(d).map((p) => line(p.d, p.at)).join('') : line(d, 0);
  return `${lines}<path class="ah mk mk-${e.kind} ${cls}" ${id} d="${arrowPath(pts, e.kind === 'inherit')}"/>`;
}

/**
 * What wires and the charges on them pass under, hidden, as a cable under a box: every block, and the title bar of
 * every open container. A block dimmed by a run or a selection is see-through, and no wire may show through it or
 * run across a name.
 */
export function coverBoxes(proj: Projection, layout: LayoutResult): Box[] {
  const out: Box[] = [];
  for (const n of proj.nodes.values()) {
    const b = layout.boxes.get(n.id);
    if (b) out.push(n.container ? { x: b.x, y: b.y, w: b.w, h: Math.min(b.h, HEADER_H) } : b);
  }
  return out;
}

/** Room around a picture that wires may use (loops, wires around the edge): the clip below keeps all of it. */
const MARGIN = 2000;

/**
 * The clip of the wire layers (even-odd): the picture and its margin, with a hole for every box. Bounded by the
 * picture on purpose: an outer rectangle millions of units wide loses the holes in Chromium's clipping.
 */
export function coverClip(boxes: readonly Box[], width: number, height: number): string {
  let d = `M${-MARGIN},${-MARGIN}H${Math.ceil(width) + MARGIN}V${Math.ceil(height) + MARGIN}H${-MARGIN}Z`;
  for (const b of boxes) d += `M${b.x.toFixed(1)},${b.y.toFixed(1)}h${b.w.toFixed(1)}v${b.h.toFixed(1)}h${(-b.w).toFixed(1)}Z`;
  return d;
}

/**
 * A move of the drawn picture in whole pixels of the screen: moved by a part of one (a display scaled to 125% or 150%,
 * a touchpad), every letter is smeared over two pixels, and stays so, since a pan never draws again.
 */
function wholePixels(v: number): number {
  const dpr = window.devicePixelRatio || 1;
  return Math.round(v * dpr) / dpr;
}

/** How long a pan or zoom pauses before the circuit is drawn again at its new place (ms). */
const SETTLE_MS = 140;

export class Renderer {
  readonly svg: SVGSVGElement;
  private world: SVGGElement;
  private gGrid: SVGGElement;
  private gZones: SVGGElement;
  private gEdges: SVGGElement;
  private gBreaks: SVGGElement;
  private gHits: SVGGElement;
  private gNodes: SVGGElement;
  private gNames: SVGGElement;
  private gLabels: SVGGElement;
  private gLive: SVGGElement;
  private gMarks: SVGGElement;
  private gGhosts: SVGGElement;
  /** The wire layers' clip: a hole for every block. */
  private cover: SVGPathElement;
  private els = new Map<string, Element[]>();
  /** Set by `transitionFrom`: the next `draw` animates from this picture. */
  private pending?: { boxes: Map<string, Box>; parent: (id: string) => string | null | undefined; world: Fit; maxMove: number };
  /** Blocks lit by `setActive`, with what they were lit with (`color|top`). */
  private activeIds = new Map<string, string>();
  private current?: { proj: Projection; layout: LayoutResult; style: LayoutStyle; measure: Measure };
  /** The open containers' titles, outer ones first (`drawNames`). */
  private titles: ZoneTitle[] = [];
  /** The blocks of the picture, which those names keep off. */
  private blocks = new Obstacles([]);

  constructor(stage: HTMLElement) {
    this.svg = document.createElementNS(NS, 'svg') as SVGSVGElement;
    this.svg.classList.add('cc-svg');
    this.svg.innerHTML = `
      <defs>
        <pattern id="cc-grid" width="24" height="24" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="1" class="grid-dot"/>
        </pattern>
        <clipPath id="cc-cover" clipPathUnits="userSpaceOnUse"><path clip-rule="evenodd" d="${coverClip([], 0, 0)}"/></clipPath>
      </defs>
      <g class="world">
        <g class="grid"></g><g class="zones"></g><g class="edges" clip-path="url(#cc-cover)"></g><g class="breaks" clip-path="url(#cc-cover)"></g><g class="hits"></g><g class="ghosts"></g><g class="nodes"></g><g class="names"></g><g class="labels"></g><g class="marks"></g><g class="live"></g>
      </g>`;
    // moved as a whole during a pan or zoom: an HTML box, whose transform the compositor changes on its own (an SVG
    // root's is laid out into layers again on every change, slower the more there is drawn)
    this.pan = document.createElement('div');
    this.pan.className = 'cc-pan';
    this.pan.appendChild(this.svg);
    stage.appendChild(this.pan);
    this.world = this.svg.querySelector('.world')!;
    this.gGrid = this.svg.querySelector('.grid')!;
    this.gZones = this.svg.querySelector('.zones')!;
    this.gEdges = this.svg.querySelector('.edges')!;
    this.gBreaks = this.svg.querySelector('.breaks')!;
    this.gHits = this.svg.querySelector('.hits')!;
    this.gNodes = this.svg.querySelector('.nodes')!;
    this.gNames = this.svg.querySelector('.names')!;
    this.gLabels = this.svg.querySelector('.labels')!;
    this.gLive = this.svg.querySelector('.live')!;
    this.gMarks = this.svg.querySelector('.marks')!;
    this.gGhosts = this.svg.querySelector('.ghosts')!;
    this.cover = this.svg.querySelector('#cc-cover path')!;
  }

  /**
   * Animate the next `draw` from the picture now on screen (see transition.ts). `world` maps the current
   * picture's world coordinates into the next one's (the viewport moves too); moves longer than `maxMove`
   * (next picture's world units) cross-fade instead.
   */
  transitionFrom(world: Fit, maxMove: number): void {
    const cur = this.current;
    if (!cur) return;
    const boxes = new Map<string, Box>();
    for (const [id, b] of cur.layout.boxes) boxes.set(id, applyFit(world, b));
    this.pending = { boxes, parent: (id) => cur.proj.nodes.get(id)?.parent, world, maxMove };
  }

  /** How long the transition started by the last `draw` runs (0: none). */
  transitionMs = 0;

  /**
   * Where the world is on screen. `moving`: a pan or zoom in progress — the picture already drawn is moved and
   * scaled as a whole by the compositor. Changing the SVG's own transform redraws every block and wire, too slow for
   * every frame of a large view: it is drawn again only for a new scale (text and lines sharp at the new size), once
   * the zoom pauses. A pan never draws again: the picture is the same, only moved — drawing it again whenever the
   * hand paused for a moment made a large, zoomed-in view lag behind the pointer.
   */
  setTransform(x: number, y: number, k: number, moving = false): void {
    if (!moving) {
      this.commitTransform(x, y, k);
      return;
    }
    const d = this.drawn;
    const r = k / d.k;
    this.pan.style.transform = r === 1 ? `translate(${wholePixels(x - d.x)}px, ${wholePixels(y - d.y)}px)` : `translate(${x - d.x * r}px, ${y - d.y * r}px) scale(${r})`;
    // a zoom (or a pan right after one, before it was drawn at its scale): drawn again once it pauses
    if (r === 1 && !this.settleTimer) return;
    clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => this.commitTransform(x, y, k), SETTLE_MS);
  }

  /** The transform the SVG is drawn with (see `setTransform`). */
  /** What the SVG sits in: moved and scaled during a pan or zoom (see `setTransform`). */
  private pan: HTMLDivElement;
  private drawn = { x: 0, y: 0, k: 1 };
  private settleTimer = 0;

  private commitTransform(x: number, y: number, k: number): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = 0;
    this.drawn = { x, y, k };
    this.pan.style.transform = '';
    this.world.setAttribute('transform', `translate(${x},${y}) scale(${k})`);
    this.svg.classList.toggle('far', k < FAR_SCALE);
    this.svg.classList.toggle('veryfar', k < 0.24);
    this.drawNames();
  }

  /** Zoomed out: the containers' names at one size on screen, over their headers (see names.ts). */
  private drawNames(): void {
    for (const el of this.gZones.querySelectorAll('.named')) el.classList.remove('named');
    const cur = this.current;
    const k = this.drawn.k;
    const placed = cur && k < NAMES_SCALE ? placeNames(this.titles, k, cur.measure, (x0, y0, x1, y1) => this.blocks.within(x0, y0, x1, y1)) : [];
    this.gNames.replaceChildren(
      ...placed.map(({ id, text, box, size }) => {
        for (const el of this.els.get(id) ?? []) if (el.classList.contains('z')) el.classList.add('named');
        const plate = svgElement('rect', { x: box.x, y: box.y, width: box.w, height: box.h, rx: size * 0.3 });
        const label = svgElement('text', { x: box.x + box.w / 2, y: box.y + box.h / 2 + size * 0.35, 'text-anchor': 'middle' });
        label.style.fontSize = `${size.toFixed(2)}px`;
        label.textContent = text;
        const g = svgElement('g', { class: `nm k-${cur!.proj.nodes.get(id)!.t.kind}`, 'data-id': id });
        g.append(plate, label);
        return g;
      }),
    );
  }

  draw(
    proj: Projection,
    layout: LayoutResult,
    style: LayoutStyle,
    dir: FlowDir,
    measure: Measure,
    counts: (n: PNode) => string,
    overlay?: Overlay,
    extraClass?: (e: PEdge) => string,
    runtime?: RuntimeOverlay,
    heat?: HeatOverlay,
    pinned?: ReadonlyMap<string, PinnedBlock>,
  ): void {
    const tr = this.pending;
    this.pending = undefined;
    this.svg.classList.toggle('impact', !!overlay?.impact);
    this.svg.classList.toggle('heat', !!heat);
    const oldEls = tr ? new Map(this.els) : undefined;
    for (const g of this.gGhosts.querySelectorAll('.ghost')) g.remove();
    this.current = { proj, layout, style, measure };
    this.titles = [];
    this.activeIds = new Map();
    this.gLive.innerHTML = '';
    this.labelsShown = false;
    this.gMarks.innerHTML = '';
    const zones: string[] = [];
    const nodes: string[] = [];
    const ordered = [...proj.nodes.values()].sort((a, b) => a.t.depth - b.t.depth);
    for (const n of ordered) {
      const b = layout.boxes.get(n.id);
      if (!b) continue;
      if (n.container) zones.push(this.zone(n, b, measure, overlay, heat?.zones.get(n.id)));
      else nodes.push(this.block(n, b, dir, measure, counts, overlay, runtime, heat?.blocks.get(n.id), pinned?.get(n.id)));
    }
    const edges: string[] = [];
    const hits: string[] = [];
    const breaks: string[] = [];
    // how much went along each wire: its calls in the run (bytes for a wire to the outside), else its call sites
    const amount = (e: PEdge): { v: number; bytes: boolean } => {
      const rw = runtime?.wires.get(e.id);
      return rw ? (rw.bytes ? { v: rw.bytes, bytes: true } : { v: rw.n, bytes: false }) : { v: e.count, bytes: false };
    };
    let topCalls = 0;
    let topBytes = 0;
    for (const e of proj.edges) {
      const a = amount(e);
      if (a.bytes) topBytes = Math.max(topBytes, a.v);
      else topCalls = Math.max(topCalls, a.v);
    }
    for (const e of proj.edges) {
      const pts = layout.routes.get(e.id);
      if (!pts || pts.length < 2) continue;
      const d = edgePath(pts, style);
      const rw = runtime?.wires.get(e.id);
      // as thick as what went along it, against the most on any wire in view: the same range with or without a run
      const a = amount(e);
      const w = wireWidth(a.v, a.bytes ? topBytes : topCalls);
      const st = overlay?.wires.get(e.id);
      let extra = extraClass?.(e) ?? '';
      if (runtime) extra += rw ? (rw.observed ? ' ran observed' : ' ran') : ' cold';
      const hw = heat?.wires.get(e.id);
      if (hw?.level) extra += ` hw hw-${hw.level}`;
      edges.push(wireSvg(e, pts, d, w, `${st ? ' ' + st : ''}${extra ? ' ' + extra : ''}`, !!rw?.observed));
      hits.push(`<path class="eh" data-id="${e.id}" data-edge="1" d="${d}"/>`);
      if (st === 'cut') {
        // the wire is severed just before it reaches the broken block
        const { p, angle } = pointAlong(pts, BREAK_AT);
        breaks.push(
          `<g class="brk" data-id="${e.id}" transform="translate(${p.x.toFixed(1)},${p.y.toFixed(1)}) rotate(${angle.toFixed(1)})">` +
            `<circle r="7"/><line x1="-3" y1="-6" x2="-1" y2="6"/><line x1="2" y1="-6" x2="4" y2="6"/></g>`,
        );
      }
    }
    const m = MARGIN;
    this.gGrid.innerHTML = `<rect x="${-m}" y="${-m}" width="${layout.width + 2 * m}" height="${layout.height + 2 * m}" fill="url(#cc-grid)"/>`;
    this.gZones.innerHTML = zones.join('');
    this.cover.setAttribute('d', coverClip(coverBoxes(proj, layout), layout.width, layout.height));
    this.gEdges.innerHTML = edges.join('');
    this.gBreaks.innerHTML = breaks.join('');
    this.gHits.innerHTML = hits.join('');
    this.gNodes.innerHTML = nodes.join('');
    this.gLabels.innerHTML = '';
    this.els.clear();
    for (const el of this.svg.querySelectorAll('[data-id]')) {
      const id = el.getAttribute('data-id')!;
      const list = this.els.get(id);
      if (list) list.push(el);
      else this.els.set(id, [el]);
    }
    this.blocks = new Obstacles([...layout.boxes].filter(([id]) => proj.nodes.get(id)?.container === false));
    this.drawNames();
    this.transitionMs = tr
      ? play(
          { boxes: tr.boxes, parent: tr.parent, elements: oldEls!, world: tr.world },
          {
            boxes: layout.boxes,
            parent: (id) => proj.nodes.get(id)?.parent,
            elements: this.els,
            ghosts: this.gGhosts,
            late: [this.gEdges, this.gBreaks, this.gNames, this.gLabels],
            maxMove: tr.maxMove,
          },
        )
      : 0;
  }

  private zone(n: PNode, b: { x: number; y: number; w: number; h: number }, measure: Measure, overlay?: Overlay, hz?: HeatMark): string {
    const t = n.t;
    const tw = tagWidth(t.tag, measure);
    const zs = overlay?.zones.get(n.id);
    const cls = `z k-${t.kind}${t.outside ? ' outside' : ''}${t.fragment ? ' fragment' : ''}${t.partial ? ' p-' + t.partial : ''}${zs?.self ? ' zs-broken' : ''}${hz?.level ? ` zh-${hz.level}${hz.waiting ? ' zwait' : ''}` : ''}`;
    const internalW = n.internal ? 7 * String(n.internal).length + 18 : 0;
    let errW = zs?.errors ? 7 * (2 + String(zs.errors).length) + 8 : 0;
    const room = (w: number) => Math.floor((b.w - tw - 50 - internalW - w) / 7);
    // narrow container: the title wins, the blocks inside carry their own error badges
    if (errW && room(errW) < 6) errW = 0;
    const title = truncate(t.label, Math.max(3, room(errW)));
    // ↻: calls that stay inside this block (click: list them)
    let badge = n.internal
      ? `<g class="zi" data-act="internal"><rect x="${b.x + b.w - 30 - internalW}" y="${b.y + 4}" width="${internalW}" height="20" rx="5"/>` +
        `<text x="${b.x + b.w - 30 - internalW / 2}" y="${b.y + 18}" text-anchor="middle">↻${n.internal}</text></g>`
      : '';
    if (errW) badge += `<text class="ze" x="${b.x + b.w - 34 - internalW}" y="${b.y + 18.5}" text-anchor="end">✕ ${zs!.errors}</text>`;
    else if (zs?.changed && room(7 * (2 + String(zs.changed).length) + 8) >= 6)
      badge += `<text class="zc" x="${b.x + b.w - 34 - internalW}" y="${b.y + 18.5}" text-anchor="end">Δ ${zs.changed}</text>`;
    else if (hz?.level && room(7 * (2 + pctText(hz.share).length) + 8) >= 6)
      badge += `<text class="zht" x="${b.x + b.w - 34 - internalW}" y="${b.y + 18.5}" text-anchor="end">♨ ${pctText(hz.share)}</text>`;
    this.titles.push({ id: n.id, name: t.label, box: b, before: 12 + tw, after: 30 + internalW + errW });
    return (
      `<g class="${cls}" data-id="${esc(n.id)}">` +
      `<rect class="zb" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="10"/>` +
      `<path class="zh" d="M${b.x},${b.y + HEADER_H}V${b.y + 10}q0,-10 10,-10H${b.x + b.w - 10}q10,0 10,10V${b.y + HEADER_H}z"/>` +
      `<rect class="tg" x="${b.x + 10}" y="${b.y + 7.5}" width="${tw}" height="13" rx="3"/>` +
      `<text class="tt" x="${b.x + 10 + tw / 2}" y="${b.y + 17.2}" text-anchor="middle">${esc(t.tag)}</text>` +
      `<text class="zt" x="${b.x + 16 + tw}" y="${b.y + 18.5}">${esc(title)}</text>` +
      badge +
      `<g class="zx" data-act="collapse"><rect x="${b.x + b.w - 26}" y="${b.y + 3}" width="22" height="22" rx="5"/>` +
      `<text x="${b.x + b.w - 15}" y="${b.y + 19}" text-anchor="middle">−</text></g>` +
      `</g>`
    );
  }

  private block(
    n: PNode,
    b: { x: number; y: number; w: number; h: number },
    dir: FlowDir,
    measure: Measure,
    counts: (n: PNode) => string,
    overlay?: Overlay,
    runtime?: RuntimeOverlay,
    hb?: HeatMark,
    pb?: PinnedBlock,
  ): string {
    const t = n.t;
    const lab = labelOf(n, counts);
    const rb = runtime?.blocks.get(n.id);
    const hot = hb && hb.level > 0 ? hb : undefined;
    const tw = tagWidth(t.tag, measure);
    const flags = t.entity?.flags ?? [];
    const thread = flags.includes('threadEntry');
    const st = overlay?.blocks.get(n.id);
    const cls = [
      'n',
      `k-${t.kind}`,
      st ? 'st-' + st.state : '',
      flags.includes('entry') ? 'entry' : '',
      thread ? 'thread' : '',
      flags.includes('decl') ? 'decl' : '',
      flags.includes('abstract') ? 'abstract' : '',
      t.children.length ? 'collapsed' : '',
      t.fragment ? 'fragment' : '',
      t.outside ? 'outside' : '',
      // a workspace analyzed in part: read only for what it declares, or not read
      t.partial ? 'p-' + t.partial : '',
      t.endpoint ? `endpoint ep-${t.endpoint.conf}${t.endpoint.run?.only ? ' ep-run' : ''}` : '',
      // blocks without functions (plain structs, empty headers) neither run nor sit idle; the outside was used or not
      runtime && t.outside ? (rb ? 'seen' : 'unseen') : runtime && t.fnCount > 0 ? (rb ? 'ran' : 'cold') : '',
      hot ? `ht ht-${hot.level}${hot.waiting ? ' hwait' : ''}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const h = b.h;
    const w = b.w;
    const y1 = pb ? PIN_HEAD / 2 + 4.2 : lab.sub ? 17.5 : h / 2 + 4.2;
    const pins =
      dir === 'RIGHT'
        ? `<circle class="pin" cx="0" cy="${h / 2}" r="2.6"/><circle class="pin" cx="${w}" cy="${h / 2}" r="2.6"/>`
        : `<circle class="pin" cx="${w / 2}" cy="0" r="2.6"/><circle class="pin" cx="${w / 2}" cy="${h}" r="2.6"/>`;
    let badges = '';
    let bx = w - 6;
    const badge = (txt: string, c: string, act?: string) => {
      const bw = Math.ceil(measure(txt, '600 9px var(--cc-font)')) + 8;
      bx -= bw;
      badges += `<g class="bd ${c}"${act ? ` data-act="${act}"` : ''}><rect x="${bx}" y="-7" width="${bw}" height="13" rx="6.5"/><text x="${bx + bw / 2}" y="2.6" text-anchor="middle">${esc(txt)}</text></g>`;
      bx -= 3;
    };
    if (st?.state === 'broken') badge(`✕ ${st.errors}`, 'bd-err');
    else if (st?.state === 'affected') badge(`⚠ +${st.dist}`, 'bd-imp');
    else if (st?.state === 'changed') badge(CHANGE_BADGE[st.change ?? 'body'], 'bd-chg');
    else if (st?.state === 'cut') badge(`✂ +${st.dist}`, 'bd-err');
    else if (st?.state === 'risk') badge(`⚠ +${st.dist}`, 'bd-imp');
    else if (st?.state === 'behavior') badge(`~ +${st.dist}`, 'bd-beh');
    if (hot) badge(pctText(hot.share), `bd-heat bh-${hot.level}${hot.waiting ? ' hwait' : ''}`);
    if (rb) badge(t.outside && rb.bytes ? fmtBytes(rb.bytes) : `×${rb.n > 9999 ? Math.round(rb.n / 1000) + 'k' : rb.n}`, 'bd-run');
    // which threads ran this block: one colour stripe each along the bottom edge
    let strip = '';
    if (rb?.threads.length) {
      const sw = (w - 12) / rb.threads.length;
      strip = rb.threads.map((th, i) => `<rect class="ts" x="${6 + i * sw}" y="${h - 3.2}" width="${Math.max(1, sw - 1)}" height="2.4" rx="1.2" fill="${threadColor(th)}"/>`).join('');
    }
    // a hot block's time along its top edge: on the CPU (solid) and waiting (pale)
    let heatBar = '';
    if (hot && hot.cpu !== undefined && hot.self > 0) {
      const bw = w - 12;
      const c = Math.max(0, Math.min(1, hot.cpu / hot.self));
      heatBar =
        `<g class="hbar"><rect class="hb-wait" x="6" y="2.2" width="${bw.toFixed(1)}" height="2.6" rx="1.3"/>` +
        (c > 0 ? `<rect class="hb-cpu" x="6" y="2.2" width="${Math.max(1.3, bw * c).toFixed(1)}" height="2.6" rx="1.3"/>` : '') +
        `</g>`;
    }
    if (thread) badge('⚡ thread', 'bd-thread');
    if (t.children.length) badge(`+${n.t.children.length}`, 'bd-more', 'expand');
    if (n.internal) badge(`↻${n.internal}`, 'bd-int', 'internal');
    // a function's pins: open (⊟ folds them), or offered when the pointer is on the block (⊞)
    if (t.kind === 'function' && t.entity && !t.children.length) badge(pb ? '⊟' : '⊞', pb ? 'bd-pins' : 'bd-pins bd-hover', 'pins');
    // zoomed far out: the name alone, filling the block
    const name = fillName(truncate(lab.title, 34), w - 13, h - 6, measure);
    const farName =
      `<text class="t1 tf" text-anchor="middle" style="font-size:${name.size.toFixed(1)}px">` +
      name.lines
        .map((l, i) => `<tspan x="${((w + 3.5) / 2).toFixed(1)}" y="${(h / 2 + name.size * (0.35 + (i - (name.lines.length - 1) / 2) * LINE)).toFixed(1)}">${esc(l)}</tspan>`)
        .join('') +
      `</text>`;
    if (pb) {
      return (
        `<g class="${cls} pinned" data-id="${esc(n.id)}" transform="translate(${b.x},${b.y})">` +
        `<rect class="nb" width="${w}" height="${h}" rx="6"/>` +
        (hot ? `<rect class="hf" width="${w}" height="${h}" rx="6"/>` : '') +
        `<rect class="na" width="3.5" height="${h}" rx="1.75"/>` +
        `<rect class="tg" x="10" y="${y1 - 9.8}" width="${tw}" height="13" rx="3"/>` +
        `<text class="tt" x="${10 + tw / 2}" y="${y1 - 0.4}" text-anchor="middle">${esc(t.tag)}</text>` +
        `<text class="t1" x="${16 + tw}" y="${y1}">${esc(truncate(lab.title, 34))}</text>` +
        pinContent(pb, w) +
        farName +
        badges +
        strip +
        heatBar +
        `</g>`
      );
    }
    return (
      `<g class="${cls}" data-id="${esc(n.id)}" transform="translate(${b.x},${b.y})">` +
      `<rect class="nb" width="${w}" height="${h}" rx="6"/>` +
      (hot ? `<rect class="hf" width="${w}" height="${h}" rx="6"/>` : '') +
      `<rect class="na" width="3.5" height="${h}" rx="1.75"/>` +
      pins +
      `<rect class="tg" x="10" y="${y1 - 9.8}" width="${tw}" height="13" rx="3"/>` +
      `<text class="tt" x="${10 + tw / 2}" y="${y1 - 0.4}" text-anchor="middle">${esc(t.tag)}</text>` +
      `<text class="t1" x="${16 + tw}" y="${y1}">${esc(truncate(lab.title, 34))}</text>` +
      (lab.sub ? `<text class="t2" x="10" y="${h - 9}">${esc(lab.sub)}</text>` : '') +
      farName +
      badges +
      strip +
      heatBar +
      `</g>`
    );
  }

  highlight(h: Highlight | null): void {
    this.svg.classList.toggle('has-sel', !!h);
    this.svg.classList.toggle('solo', !!h?.color);
    if (h?.color) this.svg.style.setProperty('--solo', h.color);
    for (const el of this.svg.querySelectorAll('.hl, .sel')) el.classList.remove('hl', 'sel', 'hl-r', 'hl-w');
    this.gLabels.innerHTML = '';
    if (!h) return;
    for (const id of h.nodes) for (const el of this.els.get(id) ?? []) el.classList.add('hl');
    for (const id of h.edges) for (const el of this.els.get(id) ?? []) el.classList.add('hl');
    for (const id of h.reads ?? []) for (const el of this.els.get(id) ?? []) el.classList.add('hl', 'hl-r');
    for (const id of h.writes ?? []) for (const el of this.els.get(id) ?? []) el.classList.add('hl', 'hl-w');
    if (h.node) for (const el of this.els.get(h.node) ?? []) el.classList.add('sel', 'hl');
  }

  /** Data labels on highlighted wires: what travels on them. */
  dataLabels(items: { edge: PEdge; text: string }[], measure: Measure): void {
    if (!this.current) return;
    const out: string[] = [];
    // labels keep off blocks and container titles: a label covering the block it points at hides its name
    const { boxes } = this.current.layout;
    const obstacles: Box[] = [];
    for (const [id, b] of boxes) {
      if (this.current.proj.nodes.get(id)?.container) obstacles.push({ x: b.x, y: b.y, w: b.w, h: HEADER_H });
      else obstacles.push(b);
    }
    const taken: Box[] = [];
    for (const { edge, text } of items.slice(0, 40)) {
      const pts = this.current.layout.routes.get(edge.id);
      if (!pts || pts.length < 2) continue;
      const shown = clipLabel(text);
      const w = Math.ceil(measure(shown, '10px var(--cc-mono)')) + 12;
      let spot = placeLabel(pts, w, 16, obstacles, taken);
      let label = shown;
      if (!spot) {
        // no room on this wire: a small marker on it; hovering it shows what travels
        const mid = midpoint(pts);
        label = '⋯';
        spot = { x: mid.x - 11, y: mid.y - 8, w: 22, h: 16 };
      }
      taken.push(spot);
      // hovering the label is hovering its wire: the tooltip has the whole text
      out.push(
        `<g class="dl k-${edge.kind}" data-id="${esc(edge.id)}" data-edge="1" transform="translate(${spot.x},${spot.y})"><rect width="${spot.w}" height="16" rx="8"/><text x="${spot.w / 2}" y="11.3" text-anchor="middle">${esc(label)}</text></g>`,
      );
    }
    this.gLabels.innerHTML = out.join('');
  }

  /** Replay: blocks on some thread's call stack glow in that thread's colour (top of stack brightest). */
  setActive(active: Map<string, { color: string; top: boolean }>): void {
    // only the blocks that change: a replay calls this every frame, and touching every lit block each time makes the
    // browser restyle them all
    const was = this.activeIds;
    for (const [id] of was) {
      if (active.has(id)) continue;
      for (const el of this.els.get(id) ?? []) el.classList.remove('live', 'live-top');
    }
    const now = new Map<string, string>();
    for (const [id, a] of active) {
      const key = `${a.color}|${a.top ? 1 : 0}`;
      now.set(id, key);
      if (was.get(id) === key) continue;
      for (const el of this.els.get(id) ?? []) {
        if (!el.classList.contains('n')) continue;
        el.classList.add('live');
        el.classList.toggle('live-top', a.top);
        (el as SVGElement).style.setProperty('--live', a.color);
      }
    }
    this.activeIds = now;
  }

  /**
   * A call into this block just now: it blinks once in the calling thread's colour. A block called again while it
   * still blinks keeps blinking, so a busy function blinks steadily and a rarely called one once per call.
   */
  blink(id: string, color: string): void {
    for (const el of this.els.get(id) ?? []) {
      if (!el.classList.contains('n') || el.classList.contains('blink')) continue;
      (el as SVGElement).style.setProperty('--blink', color);
      el.classList.add('blink');
      el.addEventListener('animationend', () => el.classList.remove('blink'), { once: true });
      // no animation to end it (reduced motion, hidden view): the next blink may come after a moment
      setTimeout(() => el.classList.remove('blink'), 600);
    }
  }

  /** Replay: values riding into blocks (arguments in, return values out). */
  liveLabels(items: { node: string; text: string; color: string; age: number; up?: boolean }[], measure: Measure): void {
    if (!this.current) return;
    if (!items.length && !this.labelsShown) return;
    this.labelsShown = items.length > 0;
    const out: string[] = [];
    const stack = new Map<string, number>();
    const taken: Box[] = [];
    // newest first, a few per block: values are read, not counted
    for (const it of [...items].reverse()) {
      if (out.length >= 10) break;
      const b = this.current.layout.boxes.get(it.node);
      if (!b) continue;
      const k = stack.get(it.node) ?? 0;
      stack.set(it.node, k + 1);
      if (k > 1) continue;
      const shown = clipLabel(it.text);
      const w = Math.ceil(measure(shown, '10px var(--cc-mono)')) + 12;
      const rise = it.up ? it.age * LABEL_RISE : 0;
      const spot = this.labelSpot(b, w, k, taken);
      if (!spot) continue;
      const { x, y } = spot;
      taken.push({ x, y: y - LABEL_RISE, w, h: LABEL_H + LABEL_RISE });
      out.push(
        `<g class="lv" style="opacity:${Math.max(0, 1 - it.age).toFixed(2)}" transform="translate(${x.toFixed(1)},${(y - rise).toFixed(1)})">` +
          (shown !== it.text ? `<title>${esc(it.text)}</title>` : '') +
          `<rect width="${w}" height="${LABEL_H}" rx="7.5" style="stroke:${it.color}"/><text x="${w / 2}" y="10.8" text-anchor="middle">${esc(shown)}</text></g>`,
      );
    }
    this.gLive.innerHTML = out.join('');
  }

  /** Values are on screen (`liveLabels`): an empty list clears them once, then costs nothing. */
  private labelsShown = false;

  /**
   * Where a value label of block `b` goes: above it (the `k`-th one higher up), else below it, else beside it, a row
   * further out each round — the first place covering no other block, no container title and no label placed before
   * (`taken`), with room for the label to rise as it fades. Undefined when there is none near the block: the value
   * is not shown rather than drawn over the circuit (the details panel and the pins keep it).
   */
  private labelSpot(b: Box, w: number, k: number, taken: readonly Box[]): { x: number; y: number } | undefined {
    const cx = b.x + b.w / 2 - w / 2;
    const step = LABEL_H + 2;
    const cover = this.coverOf();
    const clear = (x: number, y: number) => {
      const r = { x, y: y - LABEL_RISE, w, h: LABEL_H + LABEL_RISE };
      return (
        !taken.some((t) => r.x < t.x + t.w && t.x < r.x + r.w && r.y < t.y + t.h && t.y < r.y + r.h) &&
        !cover.within(r.x, r.y, r.x + r.w, r.y + r.h).some((o) => o !== b)
      );
    };
    for (let row = k; row < k + 4; row++) {
      const spots = [
        { x: cx, y: b.y - 20 - row * step },
        { x: cx, y: b.y + b.h + 5 + LABEL_RISE + row * step },
        { x: b.x + b.w + 6, y: b.y + (b.h - LABEL_H) / 2 + row * step },
        { x: b.x - w - 6, y: b.y + (b.h - LABEL_H) / 2 + row * step },
      ];
      const spot = spots.find((p) => clear(p.x, p.y));
      if (spot) return spot;
    }
    return undefined;
  }

  /** The blocks and container titles of the picture on screen, for placing labels (made once per picture). */
  private coverOf(): Obstacles {
    const cur = this.current!;
    if (this.cover_?.layout !== cur.layout) {
      const boxes = coverBoxes(cur.proj, cur.layout);
      this.cover_ = { layout: cur.layout, ob: new Obstacles(boxes.map((bx, i) => [String(i), bx] as [string, Box])) };
    }
    return this.cover_.ob;
  }
  private cover_?: { layout: LayoutResult; ob: Obstacles };

  /** Replay: the values on the pins of blocks with pins (blocks not in `values` are cleared); a new value flashes. */
  pinValues(values: ReadonlyMap<string, PinValues>): void {
    for (const g of this.gNodes.querySelectorAll<SVGGElement>('.n.pinned')) {
      const v = values.get(g.getAttribute('data-id') ?? '');
      for (const ts of g.querySelectorAll<SVGTSpanElement>('tspan.pv')) {
        const raw = !v ? '' : ts.classList.contains('pv-ret') ? (v.ret ?? '') : (v.args.get(ts.getAttribute('data-pin') ?? '') ?? '');
        const text = raw ? ` = ${clipLabel(raw, Number(ts.getAttribute('data-max') ?? 12))}` : '';
        if (ts.textContent === text) continue;
        ts.textContent = text;
        ts.style.setProperty('--pv', v?.color ?? '');
        // a new value flashes (an animation of its own: restarting a CSS one would make the browser lay out the page)
        if (text) ts.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 600, easing: 'ease-out' });
      }
    }
  }

  /**
   * Hooks: a dot on each block and wire a hook stops at (hollow when every hook there is switched off), and on the
   * block of each stopped thread a badge with the thread's name (`paused`: stopped by a hook or a step, glowing;
   * otherwise held while another thread is stopped).
   */
  hookMarks(blocks: ReadonlyMap<string, boolean>, wires: ReadonlyMap<string, boolean>, stopped: ReadonlyMap<string, { text: string; paused: boolean }>, measure: Measure): void {
    for (const el of this.svg.querySelectorAll('.n.paused, .n.held')) el.classList.remove('paused', 'held');
    const cur = this.current;
    if (!cur) return;
    const out: string[] = [];
    const dot = (id: string, x: number, y: number, on: boolean, edge: boolean) =>
      out.push(`<g class="hk${on ? '' : ' off'}" data-id="${esc(id)}"${edge ? ' data-edge="1"' : ''}><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.5"/></g>`);
    for (const [id, on] of blocks) {
      const b = cur.layout.boxes.get(id);
      if (b) dot(id, b.x + 5, b.y + 5, on, false);
    }
    for (const [id, on] of wires) {
      const pts = cur.layout.routes.get(id);
      if (!pts || pts.length < 2) continue;
      const m = midpoint(pts);
      dot(id, m.x, m.y, on, true);
    }
    for (const [id, s] of stopped) {
      const b = cur.layout.boxes.get(id);
      if (!b) continue;
      for (const el of this.els.get(id) ?? []) if (el.classList.contains('n')) el.classList.add(s.paused ? 'paused' : 'held');
      // a pause sign (two bars), then the threads
      const text = clipLabel(s.text, 28);
      const w = Math.ceil(measure(text, '600 10px var(--cc-font)')) + 22;
      out.push(
        `<g class="hk-stop${s.paused ? '' : ' held'}" data-id="${esc(id)}" transform="translate(${(b.x + b.w - w).toFixed(1)},${(b.y - 18).toFixed(1)})">` +
          `<rect width="${w}" height="15" rx="4"/><path class="ps" d="M6 4h2v7H6zM10 4h2v7h-2z"/><text x="${(w + 10) / 2}" y="10.8" text-anchor="middle">${esc(text)}</text></g>`,
      );
    }
    this.gMarks.innerHTML = out.join('');
  }

  pulseNode(id: string | null): void {
    for (const el of this.svg.querySelectorAll('.cursor')) el.classList.remove('cursor');
    if (id) for (const el of this.els.get(id) ?? []) el.classList.add('cursor');
  }

  elementsOf(id: string): Element[] {
    return this.els.get(id) ?? [];
  }
}

/**
 * Inside a block with pins: calls come in at the title and feed the input pins below it; the output pin gives the
 * return value back; each call row ends in the pin its wire leaves from (later calls to the same block joined to it).
 * Values of a replay go into the empty `pv` spans (`Renderer.pinValues`).
 */
function pinContent(pb: PinnedBlock, w: number): string {
  const { pins, geo } = pb;
  const base = (cy: number) => (cy + 3.6).toFixed(1);
  let out = `<circle class="pin pin-entry" cx="0" cy="${geo.entryY}" r="3"/>`;
  if (geo.inY.length) out += `<path class="pbus" d="M0,${geo.entryY} V${geo.inY[geo.inY.length - 1]}"/>`;
  pins.inputs.forEach((inp, i) => {
    const cy = geo.inY[i];
    const room = i === 0 ? geo.firstInChars : geo.rowChars;
    const label = truncate(inputText(inp), room);
    const max = room - label.length - 3;
    out +=
      `<circle class="pin pi ty-${typeClass(inp.type)}" cx="0" cy="${cy}" r="3.2"/>` +
      `<text class="pl${inp.self ? ' pself' : ''}" x="10" y="${base(cy)}">${esc(label)}` +
      (max >= 4 ? `<tspan class="pv" data-pin="${esc(inp.name ?? '')}" data-max="${max}"></tspan>` : '') +
      `</text>`;
  });
  if (pins.output !== undefined && geo.outY !== undefined) {
    const cy = geo.outY;
    out +=
      `<path class="po ty-${typeClass(pins.output)}" d="M${w - 3.8},${cy} L${w},${cy - 3.8} L${w + 3.8},${cy} L${w},${cy + 3.8} Z"/>` +
      `<text class="pl pout" x="${w - 10}" y="${base(cy)}" text-anchor="end">${esc(outputText(pins.output))}<tspan class="pv pv-ret" data-max="14"></tspan></text>`;
  }
  if (geo.divY !== undefined) out += `<line class="pdiv" x1="8" x2="${w - 8}" y1="${geo.divY}" y2="${geo.divY}"/>`;
  let prev: { edge: string; y: number } | undefined;
  pins.rows.forEach((r, i) => {
    const cy = geo.rowY[i];
    const tip = `${rowText(r)}${r.qname ? `\n${r.qname}` : ''}${r.site ? `\n${r.site.file}:${r.site.line}` : ''}`;
    const parts = rowParts(r, geo.rowChars)
      .map((p) => (p.cls ? `<tspan class="${p.cls}">${esc(p.text)}</tspan>` : esc(p.text)))
      .join('');
    const same = prev?.edge === r.edge;
    out +=
      `<g class="prow k-${r.kind}" data-wire="${esc(r.edge)}"><title>${esc(tip)}</title>` +
      `<rect class="prh" x="5" y="${cy - PIN_ROW / 2}" width="${w - 10}" height="${PIN_ROW}" rx="3"/>` +
      `<text class="pr" x="10" y="${base(cy)}">${parts}</text>` +
      (same ? `<line class="pjoin" x1="${w}" x2="${w}" y1="${prev!.y}" y2="${cy}"/>` : '') +
      `<circle class="pin pc${same ? ' dup' : ''}" cx="${w}" cy="${cy}" r="${same ? 2.2 : 3}"/></g>`;
    prev = { edge: r.edge, y: cy };
  });
  if (geo.moreY !== undefined) {
    out += `<text class="pmore" x="10" y="${base(geo.moreY)}">${esc(pb.moreText)}</text>`;
    if (pins.hidden.length) out += `<circle class="pin pc" cx="${w}" cy="${geo.moreY}" r="3"/>`;
  }
  return out;
}

/** Where along a cut wire the break is drawn (and where its current dies). */
export const BREAK_AT = 0.8;

export function pointAlong(pts: Pt[], frac: number): { p: Pt; angle: number } {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x;
    const dy = pts[i].y - pts[i - 1].y;
    const l = Math.hypot(dx, dy);
    if (acc + l >= total * frac) {
      const u = (total * frac - acc) / (l || 1);
      return { p: { x: pts[i - 1].x + dx * u, y: pts[i - 1].y + dy * u }, angle: (Math.atan2(dy, dx) * 180) / Math.PI };
    }
    acc += l;
  }
  return { p: pts[pts.length - 1], angle: 0 };
}

export function midpoint(pts: Pt[]): Pt {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (acc + l >= total / 2) {
      const u = (total / 2 - acc) / (l || 1);
      return { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * u, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * u };
    }
    acc += l;
  }
  return pts[0];
}
