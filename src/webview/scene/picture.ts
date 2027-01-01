/**
 * The picture as plain data: every block, container and wire with its place, its texts already cut to fit, and its
 * look (what it is and the state it is in, as numbers into tables). Made on the page from the projection, the layout
 * and the overlays; drawn by paint.ts, in a worker or not; asked by pick.ts what is under the pointer. No DOM: the
 * same in Node.
 */
import { fmtBytes } from '../../core/runtime/runio';
import { HEADER_H, labelOf, tagWidth, truncate, type Measure } from '../layout/labels';
import type { Box, FlowDir, LayoutResult, LayoutStyle } from '../layout/model';
import type { HeatOverlay, Overlay } from '../overlay';
import { inputText, outputText, rowParts, rowText, typeClass, PIN_HEAD, type BlockPins, type PinGeometry, type RowPart } from '../pins';
import type { PEdge, PNode, Projection } from '../projection';
import type { RuntimeOverlay } from '../traceview';
import type { ViewKind } from '../tree';
import { wireWidth, type Wires } from './wire';

/** What a button or badge of a block or container does. */
export type Act = 'expand' | 'collapse' | 'internal' | 'pins';
export type BadgeKind = 'err' | 'imp' | 'chg' | 'beh' | 'heat' | 'run' | 'thread' | 'plain' | 'hover';

export interface Badge {
  text: string;
  /** `hover`: shown while the pointer is on the block */
  kind: BadgeKind;
  x: number;
  w: number;
  act?: Act;
  /** kind 'heat': its level (1–5), and mostly waiting */
  level?: number;
  waiting?: boolean;
}

/** What a block is and the state it is in: all that decides its colours (looks.ts). */
export interface BlockLook {
  kind: ViewKind;
  health?: 'broken' | 'affected' | 'unpowered' | 'changed' | 'cut' | 'risk' | 'behavior';
  entry?: boolean;
  thread?: boolean;
  /** a declaration only, or abstract */
  hollow?: boolean;
  collapsed?: boolean;
  fragment?: boolean;
  partial?: 'dependency' | 'skipped';
  outside?: boolean;
  /** an address or file outside the program: how sure it is */
  endpoint?: 'known' | 'likely' | 'unknown';
  /** found only by the run */
  runOnly?: boolean;
  /** with a run: it ran, it did not, the outside was used or not */
  run?: 'ran' | 'cold' | 'seen' | 'unseen';
  heat?: number;
  waiting?: boolean;
  pinned?: boolean;
}

export interface ZoneLook {
  kind: ViewKind;
  outside?: boolean;
  fragment?: boolean;
  partial?: 'dependency' | 'skipped';
  broken?: boolean;
  heat?: number;
  waiting?: boolean;
}

export interface WireLook {
  kind: PEdge['kind'];
  guess?: boolean;
  state?: 'cut' | 'dead';
  run?: 'ran' | 'observed' | 'cold';
  heat?: number;
}

export interface Block {
  id: string;
  look: number;
  tag: string;
  tagW: number;
  title: string;
  /** the title's baseline, from the block's top */
  titleY: number;
  sub: string;
  badges: Badge[];
  /** the threads that ran it: a stripe of each one's colour along its bottom edge */
  threads: readonly number[];
  /** a hot block: the share of its time on the CPU, a bar along its top edge */
  cpu?: number;
  pins?: Pins;
}

export interface Zone {
  id: string;
  look: number;
  tag: string;
  tagW: number;
  title: string;
  /** calls that stay inside: the button's text, its place from the container's left edge */
  inner?: { text: string; x: number; w: number };
  /** a count beside it: problems, changed blocks, share of the run */
  note?: { text: string; x: number; kind: 'err' | 'chg' | 'heat' };
}

/** The inside of a block with pins (pins.ts), in the block's own coordinates. */
export interface Pins {
  entryY: number;
  /** `max`: characters a replay's value may take beside the label (under 4: none is shown) */
  inputs: { y: number; type: string; label: string; self: boolean; name: string; max: number }[];
  output?: { y: number; label: string };
  divY?: number;
  /** a row for each call: the wire it leaves by; `joined`: the height of the row its pin is joined to */
  rows: { y: number; edge: string; kind: PEdge['kind']; parts: RowPart[]; joined?: number; tip: string }[];
  more?: { y: number; text: string; pin: boolean };
}

export interface Picture {
  width: number;
  height: number;
  style: LayoutStyle;
  dir: FlowDir;
  /** change impact: what it does not reach fades */
  impact: boolean;
  blockLooks: BlockLook[];
  zoneLooks: ZoneLook[];
  wireLooks: WireLook[];
  blocks: Block[];
  /** x y w h of each block, of each container */
  blockBoxes: Float32Array;
  /** outermost first */
  zones: Zone[];
  zoneBoxes: Float32Array;
  /** the container each block and container is in, as its place in `zones`; -1 for none */
  blockIn: Int32Array;
  zoneIn: Int32Array;
  wires: Wires;
}

/** A function block drawn with its pins (see pins.ts), and the text of its last line. */
export interface PinnedBlock {
  pins: BlockPins;
  geo: PinGeometry;
  moreText: string;
}

export interface PictureInput {
  proj: Projection;
  layout: LayoutResult;
  style: LayoutStyle;
  dir: FlowDir;
  measure: Measure;
  counts: (n: PNode) => string;
  overlay?: Overlay;
  runtime?: RuntimeOverlay;
  heat?: HeatOverlay;
  pinned?: ReadonlyMap<string, PinnedBlock>;
}

/** Badge of a changed block: rewritten, new parameters or return type, new, removed (a what-if). */
const CHANGE_BADGE = { body: 'Δ', signature: 'Δ ( )', added: 'Δ +', removed: 'Δ −' } as const;
const BADGE_FONT = '600 9px var(--cc-font)';

/** A share of the run as a badge: 4.2%, 42%, 0.4% under 1% (shown in lists, not on blocks). */
export function pctText(share: number): string {
  const p = share * 100;
  return p >= 9.95 ? `${Math.round(p)}%` : p >= 0.995 ? `${p.toFixed(1)}%` : `${p.toFixed(p >= 0.0995 ? 1 : 2)}%`;
}

/** The looks that begin with the same fields: by the next field and its value; `no`: the number of the look that ends here. */
interface Begun {
  next: Map<unknown, Begun>[];
  no: number;
}

/** A table of looks: each combination once, by number. */
class Looks<T extends object> {
  readonly list: T[] = [];
  private readonly none: Begun = { next: [], no: -1 };
  /** The fields met so far, by number. */
  private readonly fields = new Map<string, number>();

  add(look: T): number {
    let begun = this.none;
    for (const name in look) {
      let field = this.fields.get(name);
      if (field === undefined) this.fields.set(name, (field = this.fields.size));
      const values = (begun.next[field] ??= new Map());
      let then = values.get(look[name]);
      if (!then) values.set(look[name], (then = { next: [], no: -1 }));
      begun = then;
    }
    if (begun.no < 0) begun.no = this.list.push(look) - 1;
    return begun.no;
  }
}

/** How many blocks, or wires, are drawn before giving way (shared/slices.ts): a few tenths of a millisecond of it. */
const STEP = { blocks: 50, wires: 500 };

export function* pictureOf(input: PictureInput): Generator<void, Picture> {
  const { proj, layout } = input;
  const blockLooks = new Looks<BlockLook>();
  const zoneLooks = new Looks<ZoneLook>();
  const wireLooks = new Looks<WireLook>();
  const blocks: Block[] = [];
  const zones: Zone[] = [];
  const blockBoxes: number[] = [];
  const zoneBoxes: number[] = [];
  const blockIn: number[] = [];
  const zoneIn: number[] = [];
  const zoneAt = new Map<string, number>();
  const inside = (n: PNode) => (n.parent === null ? -1 : (zoneAt.get(n.parent) ?? -1));
  const ordered = [...proj.nodes.values()].sort((a, b) => a.depth - b.depth);
  for (const [i, n] of ordered.entries()) {
    if (i % STEP.blocks === 0) yield;
    const b = layout.boxes.get(n.id);
    if (!b) continue;
    if (n.container) {
      zoneIn.push(inside(n));
      zoneAt.set(n.id, zones.length);
      zones.push(zoneOf(n, b, input, zoneLooks));
      zoneBoxes.push(b.x, b.y, b.w, b.h);
    } else {
      blockIn.push(inside(n));
      blocks.push(blockOf(n, b, input, blockLooks));
      blockBoxes.push(b.x, b.y, b.w, b.h);
    }
  }
  const wires = yield* wiresOf(input, wireLooks);
  return {
    width: layout.width,
    height: layout.height,
    style: input.style,
    dir: input.dir,
    impact: !!input.overlay?.impact,
    blocks,
    blockBoxes: Float32Array.from(blockBoxes),
    zones,
    zoneBoxes: Float32Array.from(zoneBoxes),
    blockIn: Int32Array.from(blockIn),
    zoneIn: Int32Array.from(zoneIn),
    wires,
    blockLooks: blockLooks.list,
    zoneLooks: zoneLooks.list,
    wireLooks: wireLooks.list,
  };
}

function* wiresOf(input: PictureInput, looks: Looks<WireLook>): Generator<void, Wires> {
  const { proj, layout, runtime, overlay, heat } = input;
  const { ids, first, points } = layout.lines;
  // how much went along each wire: its calls in the run (bytes for a wire to the outside), else its call sites
  let topCalls = 0;
  let topBytes = 0;
  const drawn: { e: PEdge; line: number; ran: ReturnType<RuntimeOverlay['wires']['get']>; amount: number }[] = [];
  let count = 0;
  let line = 0;
  for (const e of proj.edges) {
    const ran = runtime?.wires.get(e.id);
    const amount = ran ? ran.bytes || ran.n : e.count;
    if (ran?.bytes) topBytes = Math.max(topBytes, amount);
    else topCalls = Math.max(topCalls, amount);
    if (ids[line] !== e.id) continue;
    const length = first[line + 1] - first[line];
    if (length > 1) {
      drawn.push({ e, line, ran, amount });
      count += length;
    }
    line++;
  }
  const out: Wires = {
    ids: drawn.map((d) => d.e.id),
    look: new Uint16Array(drawn.length),
    width: new Float32Array(drawn.length),
    start: new Uint32Array(drawn.length + 1),
    points: new Float32Array(count * 2),
  };
  let at = 0;
  for (const [i, { e, line: l, ran, amount }] of drawn.entries()) {
    if (i % STEP.wires === 0) yield;
    out.start[i] = at;
    out.points.set(points.subarray(2 * first[l], 2 * first[l + 1]), 2 * at);
    at += first[l + 1] - first[l];
    // as thick as what went along it, against the most on any wire in view: the same range with or without a run
    out.width[i] = wireWidth(amount, ran?.bytes ? topBytes : topCalls);
    const look: WireLook = { kind: e.kind };
    if (e.conf === 'guess') look.guess = true;
    const st = overlay?.wires.get(e.id);
    if (st) look.state = st;
    if (runtime) look.run = ran ? (ran.observed ? 'observed' : 'ran') : 'cold';
    const hw = heat?.wires.get(e.id);
    if (hw?.level) look.heat = hw.level;
    out.look[i] = looks.add(look);
  }
  out.start[drawn.length] = at;
  return out;
}

function zoneOf(n: PNode, b: Box, input: PictureInput, looks: Looks<ZoneLook>): Zone {
  const t = n.t;
  const tagW = tagWidth(t.tag, input.measure);
  const zs = input.overlay?.zones.get(n.id);
  const hz = input.heat?.zones.get(n.id);
  const look: ZoneLook = { kind: t.kind };
  if (t.outside) look.outside = true;
  if (t.fragment) look.fragment = true;
  if (t.partial === 'dependency' || t.partial === 'skipped') look.partial = t.partial;
  if (zs?.self) look.broken = true;
  if (hz?.level) {
    look.heat = hz.level;
    if (hz.waiting) look.waiting = true;
  }
  const innerW = n.internal ? 7 * String(n.internal).length + 18 : 0;
  let errW = zs?.errors ? 7 * (2 + String(zs.errors).length) + 8 : 0;
  const room = (w: number) => Math.floor((b.w - tagW - 50 - innerW - w) / 7);
  // narrow container: the title wins, the blocks inside carry their own error badges
  if (errW && room(errW) < 6) errW = 0;
  const zone: Zone = { id: n.id, look: looks.add(look), tag: t.tag, tagW, title: truncate(t.label, Math.max(3, room(errW))) };
  // ↻: calls that stay inside this block (click: list them)
  if (n.internal) zone.inner = { text: `↻${n.internal}`, x: b.w - 30 - innerW, w: innerW };
  const x = b.w - 34 - innerW;
  if (errW) zone.note = { text: `✕ ${zs!.errors}`, x, kind: 'err' };
  else if (zs?.changed && room(7 * (2 + String(zs.changed).length) + 8) >= 6) zone.note = { text: `Δ ${zs.changed}`, x, kind: 'chg' };
  else if (hz?.level && room(7 * (2 + pctText(hz.share).length) + 8) >= 6) zone.note = { text: `♨ ${pctText(hz.share)}`, x, kind: 'heat' };
  return zone;
}

function blockOf(n: PNode, b: Box, input: PictureInput, looks: Looks<BlockLook>): Block {
  const { measure, overlay, runtime } = input;
  const t = n.t;
  const lab = labelOf(n, input.counts);
  const rb = runtime?.blocks.get(n.id);
  const hb = input.heat?.blocks.get(n.id);
  const hot = hb && hb.level > 0 ? hb : undefined;
  const flags = t.entity?.flags ?? [];
  const thread = flags.includes('threadEntry');
  const st = overlay?.blocks.get(n.id);
  const pb = input.pinned?.get(n.id);
  const look: BlockLook = { kind: t.kind };
  if (st) look.health = st.state;
  if (flags.includes('entry')) look.entry = true;
  if (thread) look.thread = true;
  if (flags.includes('decl') || flags.includes('abstract')) look.hollow = true;
  if (t.children.length) look.collapsed = true;
  if (t.fragment) look.fragment = true;
  if (t.outside) look.outside = true;
  if (t.partial === 'dependency' || t.partial === 'skipped') look.partial = t.partial;
  if (t.endpoint) {
    look.endpoint = t.endpoint.conf;
    if (t.endpoint.run?.only) look.runOnly = true;
  }
  // blocks without functions (plain structs, empty headers) neither run nor sit idle; the outside was used or not
  if (runtime && t.outside) look.run = rb ? 'seen' : 'unseen';
  else if (runtime && t.fnCount > 0) look.run = rb ? 'ran' : 'cold';
  if (hot) {
    look.heat = hot.level;
    if (hot.waiting) look.waiting = true;
  }
  if (pb) look.pinned = true;
  const block: Block = {
    id: n.id,
    look: looks.add(look),
    tag: t.tag,
    tagW: tagWidth(t.tag, measure),
    title: truncate(lab.title, 34),
    titleY: pb ? PIN_HEAD / 2 + 4.2 : lab.sub ? 17.5 : b.h / 2 + 4.2,
    sub: pb ? '' : (lab.sub ?? ''),
    badges: badgesOf(n, b.w, input, !!pb),
    threads: rb?.threads ?? [],
  };
  if (hot && hot.cpu !== undefined && hot.self > 0) block.cpu = Math.max(0, Math.min(1, hot.cpu / hot.self));
  if (pb) block.pins = pinsOf(pb);
  return block;
}

/** The badges along a block's top edge, from its right end. */
function badgesOf(n: PNode, w: number, { measure, overlay, runtime, heat }: PictureInput, pinned: boolean): Badge[] {
  const t = n.t;
  const st = overlay?.blocks.get(n.id);
  const hot = heat?.blocks.get(n.id);
  const rb = runtime?.blocks.get(n.id);
  const out: Badge[] = [];
  let x = w - 6;
  const badge = (text: string, kind: BadgeKind, more?: Partial<Badge>) => {
    const bw = Math.ceil(measure(text, BADGE_FONT)) + 8;
    x -= bw;
    out.push({ text, kind, x, w: bw, ...more });
    x -= 3;
  };
  if (st?.state === 'broken') badge(`✕ ${st.errors}`, 'err');
  else if (st?.state === 'affected') badge(`⚠ +${st.dist}`, 'imp');
  else if (st?.state === 'changed') badge(CHANGE_BADGE[st.change ?? 'body'], 'chg');
  else if (st?.state === 'cut') badge(`✂ +${st.dist}`, 'err');
  else if (st?.state === 'risk') badge(`⚠ +${st.dist}`, 'imp');
  else if (st?.state === 'behavior') badge(`~ +${st.dist}`, 'beh');
  if (hot && hot.level > 0) badge(pctText(hot.share), 'heat', { level: hot.level, waiting: !!hot.waiting });
  if (rb) badge(t.outside && rb.bytes ? fmtBytes(rb.bytes) : `×${rb.n > 9999 ? Math.round(rb.n / 1000) + 'k' : rb.n}`, 'run');
  if (t.entity?.flags?.includes('threadEntry')) badge('⚡ thread', 'thread');
  if (t.children.length) badge(`+${t.children.length}`, 'plain', { act: 'expand' });
  if (n.internal) badge(`↻${n.internal}`, 'plain', { act: 'internal' });
  // a function's pins: open (⊟ folds them), or offered while the pointer is on the block (⊞)
  if (t.kind === 'function' && t.entity && !t.children.length) badge(pinned ? '⊟' : '⊞', pinned ? 'plain' : 'hover', { act: 'pins' });
  return out;
}

/** The inside of a block with pins: its input pins, its output pin, a row for every call it makes. */
function pinsOf(pb: PinnedBlock): Pins {
  const { pins, geo } = pb;
  const out: Pins = { entryY: geo.entryY, inputs: [], rows: [] };
  pins.inputs.forEach((inp, i) => {
    const room = i === 0 ? geo.firstInChars : geo.rowChars;
    const label = truncate(inputText(inp), room);
    out.inputs.push({ y: geo.inY[i], type: typeClass(inp.type), label, self: !!inp.self, name: inp.name ?? '', max: room - label.length - 3 });
  });
  if (pins.output !== undefined && geo.outY !== undefined) out.output = { y: geo.outY, label: outputText(pins.output) };
  if (geo.divY !== undefined) out.divY = geo.divY;
  let prev: { edge: string; y: number } | undefined;
  pins.rows.forEach((r, i) => {
    const y = geo.rowY[i];
    const tip = `${rowText(r)}${r.qname ? `\n${r.qname}` : ''}${r.site ? `\n${r.site.file}:${r.site.line}` : ''}`;
    // later calls to the same block are joined to its first row's pin
    out.rows.push({ y, edge: r.edge, kind: r.kind, parts: rowParts(r, geo.rowChars), tip, ...(prev?.edge === r.edge ? { joined: prev.y } : {}) });
    prev = { edge: r.edge, y };
  });
  if (geo.moreY !== undefined) out.more = { y: geo.moreY, text: pb.moreText, pin: pins.hidden.length > 0 };
  return out;
}

/**
 * What wires and the charges on them pass under, hidden, as a cable under a box: every block, and the title bar of
 * every open container (x y w h each). A block dimmed by a run or a selection is see-through, and no wire may show
 * through it or run across a name.
 */
export function coversOf(p: Picture): Float32Array {
  const out = new Float32Array(p.blockBoxes.length + p.zoneBoxes.length);
  out.set(p.blockBoxes);
  for (let i = 0; i < p.zoneBoxes.length; i += 4) {
    const at = p.blockBoxes.length + i;
    out.set(p.zoneBoxes.subarray(i, i + 3), at);
    out[at + 3] = Math.min(p.zoneBoxes[i + 3], HEADER_H);
  }
  return out;
}
