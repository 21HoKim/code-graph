/**
 * Pins: a function block opened like a blueprint node. Its parameters are input pins on the left, its return value
 * an output pin on the right, and every call it makes is a row: the arguments bound to the callee's parameters,
 * what the call returns and where that goes (`lookup(dst = pkt.dst) → int → port`). The wire to a callee leaves
 * from the row of its first call; calls to the same block are listed together.
 *
 * Pure functions, no DOM: unit-tested in Node. layout/ leads the wires to their pins, scene/pinned.ts draws the rows.
 */
import type { CallSite, Entity, Lang, Param, RelationKind } from '../core/analysis/model';
import { LANGS } from '../shared/langs';
import { FONT_TITLE, tagWidth, truncate, type Measure } from './layout/labels';
import type { PNode, Projection } from './projection';

/** Calls shown as rows; the rest are counted on a last line. */
export const MAX_PIN_ROWS = 12;
/** Height of a pin or call row, and of the block's title row. */
export const PIN_ROW = 17;
export const PIN_HEAD = 30;
export const FONT_PIN = '10.5px var(--cc-mono)';
const MIN_W = 200;
const MAX_W = 460;

/** Wires drawn as rows: calls, threads started, objects made. */
const ROW_KINDS: ReadonlySet<RelationKind> = new Set(['call', 'spawn', 'instantiate']);

/** An argument as the row shows it: `param = text`, or the text alone when no parameter takes it by name. */
export interface PinArg {
  param?: string;
  text: string;
}

/** One call the function makes. */
export interface PinRow {
  /** the wire (projection edge) the call travels on */
  edge: string;
  kind: RelationKind;
  /** the callee's name (a class for an object made) */
  name: string;
  args: PinArg[];
  /** what the call gives back: the callee's return type, or the class of the object made */
  returns?: string;
  /** where that goes in this function (`CallSite.into`) */
  into?: string;
  /** where the call is written; none for a call only a run showed (a virtual call, a callback) */
  site?: CallSite;
  /** a call only a run showed: how many times */
  seen?: number;
  /** the callee's qualified name, for the tooltip */
  qname?: string;
}

export interface PinInput extends Param {
  /** the object a method runs on (`this`, `self`) */
  self?: boolean;
}

export interface BlockPins {
  inputs: PinInput[];
  /** the return type; '' when the function returns something of an unwritten type; undefined: returns nothing */
  output?: string;
  /** the calls shown, the calls to one block together, in the order the first of each is made */
  rows: PinRow[];
  /** calls not shown: past the rows a block has room for, or beyond the call sites kept per wire */
  more: number;
  /** wires none of whose calls are shown: they leave from the last line */
  hidden: string[];
}

/** What the rows need to know about other functions. */
export interface PinLookup {
  entity(id: string): Entity | undefined;
  /** the constructor an object of `cls` is made with, given `argc` arguments */
  ctor(cls: Entity, argc: number): Entity | undefined;
}

/**
 * Arguments bound to parameters, by the language's rules: by position, and by name where a call can give one
 * (`timeout=2`). After an unpacked argument (`*xs`) positions are unknown; arguments a variadic parameter takes
 * (`*args`, `...`) are shown as written.
 */
export function bindArgs(args: string[] | undefined, params: readonly Param[], lang: Lang): PinArg[] {
  const { named, spread } = LANGS[lang].args;
  const out: PinArg[] = [];
  let next = 0;
  let unsure = false;
  for (const a of args ?? []) {
    if (a === '…') {
      out.push({ text: '…' });
      break;
    }
    const kw = named?.exec(a);
    if (kw) {
      out.push({ param: kw[1], text: a.slice(kw[0].length) });
      continue;
    }
    if (spread && a.startsWith(spread)) {
      unsure = true;
      out.push({ text: a });
      continue;
    }
    const p = unsure ? undefined : params[next];
    if (p && variadic(p)) {
      out.push({ text: a });
      continue;
    }
    next++;
    out.push(p?.name ? { param: p.name, text: a } : { text: a });
  }
  return out;
}

/** Rows in the order the code makes the calls; those only a run showed last. */
function lineOf(r: PinRow): number {
  return r.site?.line ?? Infinity;
}

function variadic(p: Param): boolean {
  return !!p.name?.startsWith('*') || p.name === '...' || p.type === '...';
}

/** A method's own object: `this` in C++, `self` (`cls` in a class method) in Python; none for static ones. */
function selfPin(e: Entity, look: PinLookup): PinInput | undefined {
  const { receiver } = LANGS[e.lang];
  if (!receiver || (e.sub !== 'method' && e.sub !== 'ctor' && e.sub !== 'dtor')) return undefined;
  const fl = e.flags ?? [];
  if (fl.includes('static') || fl.includes('staticmethod')) return undefined;
  const cls = e.parent ? look.entity(e.parent) : undefined;
  if (cls?.kind !== 'class') return undefined;
  const name = (fl.includes('classmethod') ? receiver.ofType : undefined) ?? receiver.name;
  return { name, type: receiver.type(cls.name), self: true };
}

/** What a function gives back, as its output pin says it. */
function outputOf(e: Entity): string | undefined {
  if (e.sub === 'ctor' || e.sub === 'dtor') return undefined;
  const { nothing, untyped } = LANGS[e.lang].returns;
  if (e.returns) return e.returns === nothing ? undefined : e.returns;
  // no type written (Python without an annotation): something comes back when the function has a `return` (or `yield`)
  return untyped && e.rets?.length ? '' : undefined;
}

/** The pins of a function block, or undefined for any other block. */
export function blockPins(n: PNode, p: Projection, look: PinLookup): BlockPins | undefined {
  const e = n.t.entity;
  if (!e || e.kind !== 'function' || n.container || n.t.children.length) return undefined;
  const inputs: PinInput[] = [];
  const self = selfPin(e, look);
  if (self) inputs.push(self);
  for (const prm of e.params ?? []) inputs.push({ ...prm });

  const groups: { rows: PinRow[]; edge: string }[] = [];
  let more = 0;
  for (const pe of p.edges) {
    if (pe.src !== n.id || !ROW_KINDS.has(pe.kind)) continue;
    const rows: PinRow[] = [];
    for (const r of pe.rels) {
      const callee = look.entity(r.to);
      if (!r.sites?.length) {
        // only a run showed it (which override a virtual call reached, a callback): one row, its arguments unknown
        const returns = r.kind === 'call' && callee ? outputOf(callee) || undefined : undefined;
        rows.push({ edge: pe.id, kind: r.kind, name: callee?.name ?? r.to, qname: callee?.qname, args: [], returns, seen: r.count });
        continue;
      }
      for (const site of r.sites) {
        const made = callee?.kind === 'class';
        const target = made ? look.ctor(callee, site.args?.length ?? 0) : callee;
        rows.push({
          edge: pe.id,
          kind: r.kind,
          name: callee?.name ?? r.to,
          qname: callee?.qname,
          // a thread's function gets its arguments from the thread API: shown as written
          args: r.kind === 'spawn' ? bindArgs(site.args, [], e.lang) : bindArgs(site.args, target?.params ?? [], e.lang),
          returns: made ? callee.name : r.kind === 'call' && callee ? outputOf(callee) || undefined : undefined,
          into: site.into,
          site,
        });
      }
      more += Math.max(0, r.count - r.sites.length);
    }
    rows.sort((a, b) => lineOf(a) - lineOf(b));
    groups.push({ rows, edge: pe.id });
  }
  const firstLine = (g: { rows: PinRow[] }) => (g.rows[0] ? lineOf(g.rows[0]) : Infinity);
  groups.sort((a, b) => firstLine(a) - firstLine(b));
  const rows: PinRow[] = [];
  const hidden: string[] = [];
  for (const g of groups) {
    const room = MAX_PIN_ROWS - rows.length;
    const shown = g.rows.slice(0, Math.max(0, room));
    if (!shown.length) hidden.push(g.edge);
    rows.push(...shown);
    more += g.rows.length - shown.length;
  }
  return { inputs, output: outputOf(e), rows, more, hidden };
}

/** An input pin's label: `name: type` (or the type alone for an unnamed C++ parameter). */
export function inputText(i: PinInput): string {
  return i.name && i.type ? `${i.name}: ${i.type}` : (i.name ?? i.type ?? '?');
}

export function outputText(type: string): string {
  return `→ ${type || '…'}`;
}

/** A piece of a call row and how it is drawn: the callee, a parameter, an argument, a type, where the value goes. */
export interface RowPart {
  text: string;
  cls?: 'pn' | 'pp' | 'pa' | 'pt' | 'pto' | 'prun';
}

/**
 * A call row in at most `max` characters: `g(a = x, b = y) → int → n`. When it is too long the arguments go first
 * (`g(a = x, …) → int → n`), then the end.
 */
export function rowParts(r: PinRow, max = Infinity): RowPart[] {
  const tail: RowPart[] = [];
  if (r.returns) tail.push({ text: ' → ' }, { text: r.returns, cls: 'pt' });
  if (r.into) tail.push({ text: ' → ' }, { text: r.into, cls: 'pto' });
  if (r.seen !== undefined) tail.push({ text: ` ⟲ ×${r.seen}`, cls: 'prun' });
  const build = (k: number, cut: boolean): RowPart[] => {
    const out: RowPart[] = [{ text: r.name, cls: 'pn' }, { text: '(' }];
    r.args.slice(0, k).forEach((a, i) => {
      if (i) out.push({ text: ', ' });
      if (a.param) out.push({ text: a.param, cls: 'pp' }, { text: ' = ' });
      out.push({ text: a.text, cls: 'pa' });
    });
    if (cut || r.seen !== undefined) out.push({ text: k ? ', …' : '…' });
    out.push({ text: ')' }, ...tail);
    return out;
  };
  const len = (ps: RowPart[]) => ps.reduce((n, p) => n + p.text.length, 0);
  const full = build(r.args.length, false);
  if (len(full) <= max) return full;
  for (let k = r.args.length - 1; k >= 0; k--) {
    const ps = build(k, true);
    if (len(ps) <= max) return ps;
  }
  return [{ text: truncate(full.map((p) => p.text).join(''), Math.max(4, max)) }];
}

export function rowText(r: PinRow, max = Infinity): string {
  return rowParts(r, max)
    .map((p) => p.text)
    .join('');
}

/**
 * The colour family of a pin, by the type written: true / false, numbers, text, collections, other objects.
 * Pointers and references keep the family of what they point to (`const char*` is text).
 */
export function typeClass(type: string | undefined): string {
  const t = (type ?? '').replace(/\bconst\b|\bvolatile\b/g, '').trim();
  if (!t) return 'none';
  if (/^(bool|_Bool)\b/.test(t)) return 'bool';
  if (/\b(string|string_view|str|bytes|bytearray|QString)\b|\bchar\s*\*|\bwchar_t\s*\*/.test(t)) return 'str';
  if (/\b(vector|list|deque|array|map|unordered_map|set|unordered_set|span|queue|stack|dict|tuple|List|Dict|Set|Tuple|Sequence|Iterable|Mapping)\b|\[\]/.test(t)) return 'list';
  if (/^(unsigned\s+|signed\s+)?(char|short|int|long|long\s+long|float|double|size_t|ssize_t|ptrdiff_t|u?int(8|16|32|64)?_t|complex|Decimal|number)\b/.test(t) || /^(int|float)$/.test(t)) {
    return 'num';
  }
  return 'obj';
}

/** Where everything sits in a block with pins, in the block's own coordinates. */
export interface PinGeometry {
  w: number;
  h: number;
  /** calls come in on the left edge, at the title */
  entryY: number;
  /** each input pin's centre */
  inY: number[];
  outY?: number;
  /** each row's centre */
  rowY: number[];
  /** the line between the pins and the rows */
  divY?: number;
  /** the "+N more" line */
  moreY?: number;
  /** where each wire leaves on the right edge: its first row, or the last line for a wire with no row shown */
  ports: Map<string, number>;
  /** characters of a row's text that fit; of the input labels beside the output pin */
  rowChars: number;
  firstInChars: number;
  /** advance of one character of the pin font */
  cw: number;
}

export function pinGeometry(pins: BlockPins, n: PNode, measure: Measure): PinGeometry {
  const cw = Math.max(4, measure('M', FONT_PIN));
  const chars = (s: string) => s.length * cw;
  const titleW = measure(truncate(n.t.label, 34), FONT_TITLE) + tagWidth(n.t.tag, measure) + 70;
  const outW = pins.output !== undefined ? chars(outputText(pins.output)) + 18 : 0;
  const inW = Math.max(0, ...pins.inputs.map((i) => chars(inputText(i)) + 18));
  const rowW = Math.max(0, ...pins.rows.map((r) => chars(rowText(r)) + 30));
  const w = Math.ceil(Math.max(MIN_W, Math.min(MAX_W, Math.max(titleW, inW + outW + 12, rowW))));

  let y = PIN_HEAD + 2;
  const mid = PIN_ROW / 2;
  const inY = pins.inputs.map((_, i) => y + i * PIN_ROW + mid);
  const outY = pins.output !== undefined ? y + mid : undefined;
  y += Math.max(pins.inputs.length, outY !== undefined ? 1 : 0) * PIN_ROW;
  let divY: number | undefined;
  if (pins.rows.length || pins.more) {
    divY = y + 3;
    y += 7;
  }
  const rowY = pins.rows.map((_, i) => y + i * PIN_ROW + mid);
  y += pins.rows.length * PIN_ROW;
  let moreY: number | undefined;
  if (pins.more || pins.hidden.length) {
    moreY = y + mid;
    y += PIN_ROW;
  }
  const ports = new Map<string, number>();
  pins.rows.forEach((r, i) => {
    if (!ports.has(r.edge)) ports.set(r.edge, rowY[i]);
  });
  for (const e of pins.hidden) ports.set(e, moreY ?? rowY.at(-1) ?? PIN_HEAD / 2);
  const rowChars = Math.max(8, Math.floor((w - 30) / cw + 0.01));
  return {
    w,
    h: Math.max(42, Math.ceil(y + 5)),
    entryY: PIN_HEAD / 2,
    inY,
    outY,
    rowY,
    divY,
    moreY,
    ports,
    rowChars,
    firstInChars: Math.max(4, Math.floor((w - 24 - outW) / cw + 0.01)),
    cw,
  };
}
