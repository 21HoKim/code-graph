/**
 * Plain data as bytes, to hand to another thread, to the view or to a file: whatever JSON can say, read again in about
 * half the time JSON or a structured clone takes, in a third of the room.
 *
 * A graph, or what was read of the files, is long lists of objects that are alike. JSON writes them one after the other,
 * so each repeats the names of its fields, and a text many have in common (a file's path, an entity's id) is written,
 * read and kept once for each. Here a list is written field by field, all its `line`s as numbers in a row, and a text
 * once: where it is used stands its number. Nothing has to be said about a type: what is alike is found in the data, so
 * a field added to one needs no change here. Read again, whoever has a text in common has the same one.
 *
 *   list     how many each holds, then all they hold as one column
 *   record   objects with fields of the same few sets of names (`shapes`): which set, then a column for each field
 *   map      objects whose keys are data themselves: how many entries, then the keys and the values as columns
 *   mixed    values of several kinds: which kind, then a column for each
 *
 * The bytes: how long each part is, the plan of the columns and the few texts that are not ASCII (JSON), the numbers by
 * their size, the texts one after the other.
 */

import { atOnce, Shared } from './slices';

/** Where a column's values are. Those of a number, a text (its number) and a `pick` (its place among `of`) are in a row. */
type Column =
  | { is: 'number' | 'text'; in: Room; at: number }
  | { is: 'pick'; of: unknown[]; in: Room; at: number }
  | { is: 'list'; sizes: Column; items: Column }
  | { is: 'record'; which: Column; shapes: string[][]; fields: [string, Column][] }
  | { is: 'map'; sizes: Column; keys: Column; values: Column }
  | { is: 'mixed'; which: Column; kinds: Column[] };

/** The rows of numbers, by how much room each takes: the largest first, so that every row starts where it may. */
const ROOMS = [Float64Array, Int32Array, Uint16Array, Uint8Array] as const;
type Room = 0 | 1 | 2 | 3;
/** What fits in the last two. */
const [SHORT, BYTE] = [0xffff, 0xff];

/** More sets of field names than this, or more names in one: the names are data. */
const MOST_SHAPES = 64;
const MOST_FIELDS = 64;

interface Head {
  value: Column;
  /** Of each text how long it is, or 0 for one of `others` (the empty text is one of them). */
  texts: Column;
  others: string[];
}

type Dict = Record<string, unknown>;
type Kind = 'text' | 'number' | 'list' | 'object' | 'other';

function kindOf(v: unknown): Kind {
  if (typeof v === 'string') return 'text';
  if (typeof v === 'number') return 'number';
  if (typeof v !== 'object' || v === null) return 'other';
  return Array.isArray(v) ? 'list' : 'object';
}

/** The sets of field names seen, as the way through them: a step for each name, in their order. */
interface Step {
  next: Map<string, Step>;
  /** The step taken last, most often the next one taken too. */
  last?: { name: string; to: Step };
  /** The values of the field whose name led here. */
  values: unknown[];
  /** The number of the set that ends here. */
  shape?: number;
}

class Packer {
  /** The columns of numbers in each room, and how many numbers these are together. */
  private rooms = ROOMS.map(() => ({ columns: [] as (readonly number[])[], length: 0 }));
  private texts = new Map<string, number>();

  pack(value: unknown): ArrayBuffer {
    const plan = this.column([value]);
    const others: string[] = [];
    let ascii = '';
    const lengths: number[] = [];
    for (const text of this.texts.keys()) {
      const plain = /^[\0-\x7f]+$/.test(text);
      if (plain) ascii += text;
      else others.push(text);
      lengths.push(plain ? text.length : 0);
    }
    const head: Head = { value: plan, texts: this.numbers(lengths), others };
    return this.write(new TextEncoder().encode(JSON.stringify(head)), new TextEncoder().encode(ascii));
  }

  private write(head: Uint8Array, ascii: Uint8Array): ArrayBuffer {
    const sizes = [head.length, ...this.rooms.map((r) => r.length), ascii.length];
    let at = up(sizes.length * 4);
    const parts: [number, Uint8Array][] = [[at, head]];
    at += up(head.length);
    const rows = this.rooms.map(({ length }, i) => {
      const from = at;
      at += length * ROOMS[i].BYTES_PER_ELEMENT;
      return from;
    });
    parts.push([at, ascii]);
    const out = new ArrayBuffer(at + ascii.length);
    new Uint32Array(out, 0, sizes.length).set(sizes);
    for (const [from, part] of parts) new Uint8Array(out, from).set(part);
    this.rooms.forEach(({ columns, length }, i) => {
      const row = new ROOMS[i](out, rows[i], length);
      let n = 0;
      for (const column of columns) {
        row.set(column, n);
        n += column.length;
      }
    });
    return out;
  }

  private column(values: readonly unknown[]): Column {
    const first = values.length ? kindOf(values[0]) : 'other';
    let alike = 1;
    while (alike < values.length && kindOf(values[alike]) === first) alike++;
    if (alike >= values.length) return this.of(first, values);
    const kinds: Kind[] = [];
    const parts: unknown[][] = [];
    const which = values.map((v) => {
      const kind = kindOf(v);
      let i = kinds.indexOf(kind);
      if (i < 0) {
        i = kinds.push(kind) - 1;
        parts.push([]);
      }
      parts[i].push(v);
      return i;
    });
    return { is: 'mixed', which: this.numbers(which), kinds: kinds.map((kind, i) => this.of(kind, parts[i])) };
  }

  private of(kind: Kind, values: readonly unknown[]): Column {
    switch (kind) {
      case 'text':
        return { ...this.numbers((values as readonly string[]).map((s) => this.text(s))), is: 'text' };
      case 'number':
        return this.numbers(values as readonly number[]);
      case 'list': {
        const lists = values as readonly unknown[][];
        return { is: 'list', sizes: this.numbers(lists.map((l) => l.length)), items: this.column(lists.flat()) };
      }
      case 'object':
        return this.objects(values as readonly Dict[]);
      case 'other': {
        // `true`, `false` and `null`, which is what JSON says for anything else
        const of: unknown[] = [];
        const at = values.map((v) => {
          const said = typeof v === 'boolean' ? v : null;
          const i = of.indexOf(said);
          return i < 0 ? of.push(said) - 1 : i;
        });
        return { ...this.numbers(at), is: 'pick', of };
      }
    }
  }

  private text(s: string): number {
    let n = this.texts.get(s);
    if (n === undefined) this.texts.set(s, (n = this.texts.size));
    return n;
  }

  private numbers(values: readonly number[]): Column & { is: 'number' } {
    let room: Room = 3;
    for (const v of values) {
      if (v >= 0 && v <= BYTE && Number.isInteger(v) && !Object.is(v, -0)) continue;
      if ((v | 0) !== v || Object.is(v, -0)) {
        room = 0;
        break;
      }
      if (v < 0 || v > SHORT) room = 1;
      else if (room === 3) room = 2;
    }
    const row = this.rooms[room];
    const at = row.length;
    row.columns.push(values);
    row.length += values.length;
    return { is: 'number', in: room, at };
  }

  private objects(values: readonly Dict[]): Column {
    const start: Step = { next: new Map(), values: [] };
    const fields = new Map<string, unknown[]>();
    const shapes: string[][] = [];
    const which: number[] = [];
    for (const v of values) {
      let step = start;
      let named = 0;
      for (const name in v) {
        const value = v[name];
        if (value === undefined) continue;
        if (++named > MOST_FIELDS) return this.maps(values);
        if (step.last?.name !== name) step.last = { name, to: this.step(step, name, fields) };
        step = step.last.to;
        step.values.push(value);
      }
      if (step.shape === undefined) {
        if (shapes.length === MOST_SHAPES) return this.maps(values);
        step.shape = shapes.push(Object.keys(v).filter((name) => v[name] !== undefined)) - 1;
      }
      which.push(step.shape);
    }
    return { is: 'record', which: this.numbers(which), shapes, fields: [...fields].map(([name, column]) => [name, this.column(column)]) };
  }

  private step(from: Step, name: string, fields: Map<string, unknown[]>): Step {
    let to = from.next.get(name);
    if (!to) {
      const values = fields.get(name) ?? [];
      fields.set(name, values);
      from.next.set(name, (to = { next: new Map(), values }));
    }
    return to;
  }

  private maps(values: readonly Dict[]): Column {
    const entries = values.map((v) => Object.entries(v).filter(([, value]) => value !== undefined));
    const all = entries.flat();
    return { is: 'map', sizes: this.numbers(entries.map((e) => e.length)), keys: this.of('text', all.map(([key]) => key)), values: this.column(all.map(([, value]) => value)) };
  }
}

/** Rounded up to where a row of the largest numbers may start. */
const up = (n: number): number => (n + 7) & ~7;

export function pack(value: unknown): ArrayBuffer {
  return new Packer().pack(value);
}

/** How many texts, items of a long list or numbers are read before giving way: a few tenths of a millisecond of it. */
const STEP = { texts: 500, items: 100, numbers: 4_000 };

/** What was packed, in slices. Anything but bytes of `pack` is an error, or nonsense: files are checked by who reads them. */
export function* unpacked<T>(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Generator<void, T> {
  // (rows of numbers start at multiples of their size; `slice` of a Node buffer is no copy)
  const { buffer, byteOffset } = bytes instanceof ArrayBuffer || bytes.byteOffset % 8 ? new Uint8Array(bytes) : bytes;
  const sizes = new Uint32Array(buffer, byteOffset, ROOMS.length + 2);
  let at = byteOffset + up(sizes.length * 4);
  const utf8 = new TextDecoder();
  const head = JSON.parse(utf8.decode(new Uint8Array(buffer, at, sizes[0]))) as Head;
  yield;
  at += up(sizes[0]);
  const rooms = ROOMS.map((room, i) => {
    const row = new room(buffer, at, sizes[i + 1]);
    at += row.byteLength;
    return row;
  });
  const ascii = utf8.decode(new Uint8Array(buffer, at, sizes[ROOMS.length + 1]));
  yield;
  const lengths = head.texts as Column & { is: 'number' };
  const texts: string[] = [];
  let [from, other] = [0, 0];
  for (const n of rooms[lengths.in].subarray(lengths.at)) {
    if (texts.push(n ? ascii.slice(from, (from += n)) : head.others[other++]) % STEP.texts === 0) yield;
    if (from === ascii.length && other === head.others.length) break;
  }
  return (yield* whole(head.value, rooms, texts)) as T;
}

/** The same at once. */
export const unpack = <T>(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): T => atOnce(unpacked<T>(bytes));

/** Plain data that comes as bytes, or is to be given as bytes: either is made of the other when it is asked for. */
export class Packed<T> {
  private constructor(
    private made: { value: T } | undefined,
    private raw?: Uint8Array<ArrayBuffer>,
    private reading?: Shared<T>,
  ) {}

  static of<T>(value: T): Packed<T> {
    return new Packed({ value });
  }

  static from<T>(bytes: Uint8Array<ArrayBuffer>): Packed<T> {
    return new Packed<T>(undefined, bytes, new Shared(unpacked<T>(bytes)));
  }

  /** The data, read of its bytes in slices, whoever asks first. */
  *read(): Generator<void, T> {
    if (!this.made) {
      this.made = { value: yield* this.reading!.get() };
      this.raw = this.reading = undefined;
    }
    return this.made.value;
  }

  get value(): T {
    return this.made ? this.made.value : atOnce(this.read());
  }

  /** (Not to be changed, nor handed over: they may be needed here.) */
  get bytes(): Uint8Array<ArrayBuffer> {
    return this.raw ?? new Uint8Array(pack(this.made!.value));
  }
}

/** The value of a column that holds one: what is large is a list, or an object with lists in it. */
function* whole(c: Column, rooms: readonly ArrayLike<number>[], texts: readonly string[]): Generator<void, unknown> {
  const of = (column: Column) => reader(column, rooms, texts);
  if (c.is === 'record') {
    const fields: [string, unknown][] = [];
    for (const [name, column] of c.fields) fields.push([name, yield* whole(column, rooms, texts)]);
    return Object.fromEntries(fields);
  }
  if (c.is !== 'list') return of(c)();
  const { items } = c;
  const out = new Array<unknown>(of(c.sizes)() as number);
  if (items.is === 'number' || items.is === 'text') {
    // (tens of thousands in a row: taken as they stand)
    const row = rooms[items.in];
    for (let i = 0; i < out.length; ) {
      for (const until = Math.min(out.length, i + STEP.numbers); i < until; i++) out[i] = items.is === 'text' ? texts[row[items.at + i]] : row[items.at + i];
      yield;
    }
    return out;
  }
  const item = of(items);
  for (let i = 0; i < out.length; i++) {
    out[i] = item();
    if (i % STEP.items === 0) yield;
  }
  return out;
}

/** Gives the values of a column, one after the other. */
function reader(c: Column, rooms: readonly ArrayLike<number>[], texts: readonly string[]): () => unknown {
  const of = (column: Column) => reader(column, rooms, texts);
  switch (c.is) {
    case 'number': {
      const row = rooms[c.in];
      let { at } = c;
      return () => row[at++];
    }
    case 'text': {
      const row = rooms[c.in];
      let { at } = c;
      return () => texts[row[at++]];
    }
    case 'pick': {
      const row = rooms[c.in];
      let { at } = c;
      return () => c.of[row[at++]];
    }
    case 'list': {
      const [size, item] = [of(c.sizes) as () => number, of(c.items)];
      return () => {
        // (as long as it will be: one that grows keeps room for more)
        const out = new Array<unknown>(size());
        for (let i = 0; i < out.length; i++) out[i] = item();
        return out;
      };
    }
    case 'record': {
      const which = of(c.which) as () => number;
      const fields = new Map(c.fields.map(([name, column]) => [name, of(column)]));
      // an object with all its fields to start from, which is quicker to fill in than to add them to one by one
      const shapes = c.shapes.map((names) => ({ names, values: names.map((name) => fields.get(name)!), empty: Object.fromEntries(names.map((name) => [name, undefined])) as Dict }));
      return () => {
        const { names, values, empty } = shapes[which()];
        const out = { ...empty };
        for (let i = 0; i < names.length; i++) out[names[i]] = values[i]();
        return out;
      };
    }
    case 'map': {
      const [size, key, value] = [of(c.sizes) as () => number, of(c.keys) as () => string, of(c.values)];
      return () => Object.fromEntries(Array.from({ length: size() }, () => [key(), value()]));
    }
    case 'mixed': {
      const which = of(c.which) as () => number;
      const kinds = c.kinds.map(of);
      return () => kinds[which()]();
    }
  }
}
