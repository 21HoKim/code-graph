/**
 * The layouts of the view: asked for here, made elsewhere (maker.ts), and kept: a picture seen before (a block opened
 * and closed again, a level come back to, a file saved without changing what the view shows) is there at once. What
 * may be asked for next is laid out ahead, while nothing else is.
 */
import type { LayoutResult } from './model';
import type { Answer, Ask } from './queue';
import { resultOf, type Laid, type NamedSheet, type Sheet } from './sheet';

/** Whoever lays out: told what is asked for, in order, it answers through the function it was started with. */
export type Maker = (hear: (a: Answer) => void) => Promise<(m: Ask) => void>;

/** What is kept of layouts, in bytes: those asked for longest ago go first. */
const KEPT_BYTES = 48_000_000;

/** The lists of a sheet: two sheets are the same when these are. */
const LISTS = ['parent', 'kind', 'w', 'h', 'entry', 'src', 'dst', 'host', 'weight', 'row', 'way'] as const;
/** What is in a list, four bytes at a time, and the bytes left over. */
function wordsOf(list: Sheet[(typeof LISTS)[number]]): [Int32Array, Uint8Array] {
  const { buffer, byteOffset, byteLength } = list;
  const words = byteLength >> 2;
  return [new Int32Array(buffer, byteOffset, words), new Uint8Array(buffer, byteOffset + 4 * words, byteLength - 4 * words)];
}

/** The same for the same sheets, and nearly always another for others (`same` tells them apart then). */
function markOf(s: Sheet): string {
  let hash = 0;
  for (const name of LISTS)
    for (const words of wordsOf(s[name])) for (let i = 0; i < words.length; i++) hash = Math.imul(((hash << 5) | (hash >>> 27)) ^ words[i], 0x9e3779b1);
  return `${s.style} ${s.dir} ${s.parent.length} ${s.src.length} ${hash}`;
}

function same(a: Sheet, b: Sheet): boolean {
  for (const name of LISTS) {
    if (a[name].byteLength !== b[name].byteLength) return false;
    const other = wordsOf(b[name]);
    for (const [k, words] of wordsOf(a[name]).entries()) for (let i = 0; i < words.length; i++) if (words[i] !== other[k][i]) return false;
  }
  return true;
}

/** A sheet asked for: laid out, or on its way. */
interface Known {
  id: number;
  mark: string;
  sheet: Sheet;
  laid?: Laid;
  /** Those waiting for it; none: it is laid out ahead. */
  waiting: { done: (l: Laid) => void; failed: (err: Error) => void }[];
}

export class Layouts {
  /** By the mark of its sheet, what was asked for last at the end. */
  private readonly known = new Map<string, Known>();
  /** What was known of a sheet itself when it was asked for last: those laid out ahead are asked for again and again. */
  private readonly last = new WeakMap<Sheet, Known>();
  private readonly maker: Promise<(m: Ask) => void>;
  private ids = 0;
  /** Sheets given to be laid out so far (tests). */
  asked = 0;

  constructor(maker: Maker) {
    this.maker = maker((a) => this.hear(a));
  }

  /** Whether a layout is on its way (tests). */
  get busy(): boolean {
    return [...this.known.values()].some((k) => !k.laid);
  }

  /** The layout of a sheet: at once when it is kept, else before any other. */
  get(named: NamedSheet): LayoutResult | Promise<LayoutResult> {
    const k = this.ask(named);
    if (k.laid) return resultOf(named, k.laid);
    this.tell({ t: 'first', id: k.id });
    const asked = performance.now();
    return new Promise((done, failed) => k.waiting.push({ done: (laid) => done(resultOf(named, laid, performance.now() - asked)), failed }));
  }

  /**
   * Has the sheets that may be asked for next laid out when there is nothing else to do, the likeliest first. Those
   * named before that are not among them, and not laid out yet, are given up.
   */
  ahead(sheets: readonly NamedSheet[]): void {
    const next = new Set(sheets.map((n) => this.ask(n)));
    for (const k of this.known.values()) {
      if (k.laid || k.waiting.length || next.has(k)) continue;
      this.known.delete(k.mark);
      this.tell({ t: 'drop', id: k.id });
    }
    const first = [...next].find((k) => !k.laid);
    if (first && ![...this.known.values()].some((k) => k.waiting.length)) this.tell({ t: 'first', id: first.id });
  }

  private tell(m: Ask): void {
    this.maker.then(
      (tell) => tell(m),
      (err: unknown) => this.hear({ id: m.id, error: String((err as Error)?.message ?? err) }),
    );
  }

  /** What is known of a sheet, which goes to be laid out if that is nothing: once laid out, a picture stays as it is. */
  private ask({ sheet, standing }: NamedSheet): Known {
    let k = this.last.get(sheet);
    if (!k || this.known.get(k.mark) !== k) {
      let mark = markOf(sheet);
      k = this.known.get(mark);
      while (k && !same(k.sheet, sheet)) k = this.known.get((mark += '+'));
      if (!k) {
        k = { id: ++this.ids, mark, sheet, waiting: [] };
        this.asked++;
        this.tell({ t: 'lay', id: k.id, sheet, ...(standing ? { standing } : {}) });
      }
      this.last.set(sheet, k);
    }
    this.known.delete(k.mark);
    this.known.set(k.mark, k);
    return k;
  }

  private hear(a: Answer): void {
    const k = [...this.known.values()].find((e) => e.id === a.id);
    if (!k) return;
    const { waiting } = k;
    k.waiting = [];
    if ('laid' in a) {
      k.laid = a.laid;
      for (const w of waiting) w.done(a.laid);
      this.forgetOldest();
    } else {
      // asked for again it is tried again
      this.known.delete(k.mark);
      for (const w of waiting) w.failed(new Error(a.error));
    }
  }

  private forgetOldest(): void {
    const bytes = (k: Known) => LISTS.reduce((n, name) => n + k.sheet[name].byteLength, 0) + (k.laid ? k.laid.boxes.byteLength + k.laid.column.byteLength + k.laid.first.byteLength + k.laid.points.byteLength : 0);
    let all = 0;
    for (const k of this.known.values()) all += bytes(k);
    for (const k of this.known.values()) {
      if (all <= KEPT_BYTES) return;
      if (!k.laid) continue;
      this.known.delete(k.mark);
      all -= bytes(k);
    }
  }
}
