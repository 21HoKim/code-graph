/**
 * Rows: in which order the blocks of each column (columns.ts) stand, and how far down. Where a net passes a column on
 * its way to a later one a row is kept free for it, so that its wires run straight on between the blocks. The blocks and
 * the free rows are the items of a column, and a link is a net's way from an item of one column to one of the next.
 *
 * Two things are wanted: few wires that cross, which is a matter of order, and wires that run straight, which is a
 * matter of place. Column by column, through the frame and back again, the items are put in order by where the links
 * from the column gone over before want them, and then the whole column to where the least is left between the items
 * and what their links want.
 */
import type { Columns, Spacing } from './columns';
import { NONE, type Frame, type Net, type Ports } from './frames';
import { listBy, sortBy } from './order';

/** Times the columns are gone over, there and back, beginning at each side: as long as fewer links cross, and this often at most. */
const SWEEPS = 4;
/** Times all neighbours in a column change places where fewer links cross then, and how often one column is gone over for that, at most. */
const SWAPS = 2;
const PASSES = 8;
/** Times every item is put where the links on both its sides want it, once the order is settled. */
const SETTLES = 2;
/** How much an item that no link pulls wants to stay where it is: next to nothing, where a link is 1. */
const STAYS = 0.01;

/** The links on one side of the items: those that come to them, or those that leave them. */
interface Side {
  /** The links of item k: `list` from `first[k]` to before `first[k + 1]`, from the top of the item down. */
  first: Int32Array;
  list: Int32Array;
  /** By link: the port it ends at in the item (NONE: that is a free row), and how far down in it that is; at the border where the outside wants it (NaN: unknown). */
  port: Int32Array;
  near: Float64Array;
  /** By link: the item at its other end, and how far down in that one it ends. */
  other: Int32Array;
  far: Float64Array;
}

/** What is in the columns, and the links from each to the next. */
interface Items {
  /**
   * The items of column j, in order: `list` from `first[j]` to before `first[j + 1]`. The blocks of the frame come first
   * among the items, by their place in it, then the free rows. The last one stands for the border, in a column of its
   * own before the others and in one after them: links come from there and lead there.
   */
  first: Int32Array;
  list: Int32Array;
  links: { from: Int32Array; leaves: Int32Array; to: Int32Array; enters: Int32Array };
}

export class Rows {
  /** How tall the tallest column is. */
  height = 0;
  /** Whether the columns are in order, by all that is known. */
  private arranged = false;
  private readonly blocks: number;
  private readonly border: number;
  /** The columns between the two of the border: from 1 to `count`. */
  private readonly count: number;
  private readonly first: Int32Array;
  private readonly items: Int32Array;
  /** The place of each item across the flow, and how tall it is. */
  private readonly at: Float64Array;
  private readonly tall: Float64Array;
  private readonly coming: Side;
  private readonly leaving: Side;
  /** By link: the place in `leaving.list` of the first that leaves the same item at the same height. */
  private readonly spot: Int32Array;
  /** The items that keep their order. */
  private readonly kept: Uint8Array;
  private readonly wants = new Wants();
  // room to work in: numbers by link, and by item
  private readonly key: Float64Array;
  private readonly pulls: Float64Array;
  private readonly before: Float64Array;
  private readonly after: Float64Array;
  private readonly ranks: Int32Array;
  private readonly spare: Int32Array;
  private readonly taken: Int32Array;
  private readonly begins: Int32Array;
  private readonly ups: Int32Array;
  private readonly downs: Int32Array;

  /**
   * `across`: how tall every block of the sheet is, those in the frame at their size by now. `inset`: how far down in its
   * container the frame begins. `now`: how far down each block of the sheet stands already (NaN: it does not): these keep
   * their order, and the others find their places among them.
   */
  constructor(
    private readonly frame: Frame,
    columns: Columns,
    private readonly ports: Ports,
    private readonly spacing: Spacing,
    private readonly inset: number,
    across: Float64Array,
    now?: Float64Array,
  ) {
    const { first, list, links } = itemsOf(frame, columns, ports);
    [this.first, this.items] = [first, list];
    this.blocks = frame.held.length;
    this.border = list[0];
    this.count = columns.count;
    const n = this.border + 1;
    const m = links.from.length;
    this.at = new Float64Array(n);
    this.tall = new Float64Array(n);
    const [into, out] = [new Float64Array(m), new Float64Array(m)];
    const [firstIn, listIn] = listBy(links.to, n);
    const [firstOut, listOut] = listBy(links.from, n);
    this.coming = { first: firstIn, list: listIn, port: links.enters, near: into, other: links.from, far: out };
    this.leaving = { first: firstOut, list: listOut, port: links.leaves, near: out, other: links.to, far: into };
    this.spot = new Int32Array(m);
    this.key = new Float64Array(Math.max(n, m));
    this.pulls = new Float64Array(m);
    this.before = new Float64Array(m);
    this.after = new Float64Array(m);
    this.ranks = new Int32Array(m);
    this.spare = new Int32Array(m);
    this.taken = new Int32Array(m);
    this.begins = new Int32Array(n);
    this.ups = new Int32Array(n);
    this.downs = new Int32Array(n);
    this.kept = new Uint8Array(n);
    this.measure(across);
    if (now) this.keep(now);
    // one below the other to begin with
    for (let j = 1; j <= this.count; j++)
      for (let q = first[j] + 1; q < first[j + 1]; q++) {
        const [a, b] = [list[q - 1], list[q]];
        if (!this.kept[b]) this.at[b] = this.at[a] + this.tall[a] + this.apart(a, b);
      }
  }

  /** Has the blocks that stand somewhere already keep their order: they come first in their columns, where they are `now`. */
  private keep(now: Float64Array): void {
    const { frame, first, items, at, key, kept } = this;
    key.fill(Infinity);
    frame.held.forEach((i, k) => {
      if (Number.isNaN(now[i])) return;
      kept[k] = 1;
      key[k] = now[i];
    });
    const top = key.reduce((least, y) => Math.min(least, y), Infinity);
    for (let k = 0; k < this.blocks; k++) if (kept[k]) at[k] = key[k] - top;
    for (let j = 1; j <= this.count; j++) sortBy(items, key, first[j], first[j + 1]);
  }

  /** The place of block `k` of the frame, across the flow. */
  placeOf(k: number): number {
    return this.at[k];
  }

  /**
   * Puts every column in the order in which the fewest links cross, out of those found going over the frame from its
   * first column on and from its last one back. `across`: how tall every block of the sheet is now.
   */
  arrange(across: Float64Array): void {
    this.measure(across);
    if (this.arranged) return;
    this.arranged = true;
    const { items, at } = this;
    // (those that keep their order are put in it by where they are, so they have to be apart, however large they are by now)
    if (this.kept.includes(1)) for (let j = 1; j <= this.count; j++) this.settle(j, false, false);
    const begin = { items: items.slice(), at: at.slice() };
    const best = { items: items.slice(), at: at.slice() };
    const goBackTo = (order: typeof begin) => {
      items.set(order.items);
      at.set(order.at);
    };
    let least = Infinity;
    /** How many links cross now. The order the fewest do in is kept. */
    const crossed = (): number => {
      const now = this.crossings();
      if (now < least) {
        least = now;
        best.items.set(items);
        best.at.set(at);
      }
      return now;
    };
    for (const start of [0, 1]) {
      goBackTo(begin);
      for (let sweep = 0, before = Infinity; sweep < SWEEPS; sweep++) {
        this.sweep((start + sweep) % 2 === 1);
        const now = crossed();
        if (now >= before) break;
        before = now;
      }
    }
    goBackTo(best);
    for (let round = 0; round < SWAPS && this.exchange(round % 2 === 1); round++) crossed();
    goBackTo(best);
    this.height = this.tallest();
  }

  /**
   * Puts every item where the links on both sides want it, in the order there is. Blocks in a row hold each other where
   * they are, so first they are gone over for the links on one side alone, which moves them all: once from each side of
   * the frame, and what gets the links straighter is kept.
   */
  straighten(across: Float64Array): void {
    this.measure(across);
    const { at, count } = this;
    const begin = at.slice();
    const best = at.slice();
    let least = Infinity;
    for (const back of [true, false]) {
      at.set(begin);
      for (let c = 1; c <= count; c++) this.settle(this.column(c, back), !back, back);
      for (let round = 0; round < SETTLES; round++) for (let c = 1; c <= count; c++) this.settle(this.column(c, round % 2 === 1), true, true);
      const bent = this.bent();
      if (bent >= least) continue;
      least = bent;
      best.set(at);
    }
    at.set(best);
  }

  /** How far the links go across the flow, all together. */
  private bent(): number {
    const { at, border } = this;
    const { first, list, near, other, far } = this.leaving;
    let sum = 0;
    for (let k = 0; k <= border; k++)
      for (let q = first[k]; q < first[k + 1]; q++) {
        const i = list[q];
        const off = Math.abs(at[k] + near[i] - at[other[i]] - far[i]);
        // (unknown at the border)
        if (!Number.isNaN(off)) sum += off;
      }
    return sum;
  }

  /** Tells what block `k` of the frame holds where the nets that cross its sides go on. */
  tell(k: number): void {
    this.lookOut(k, this.ports.wish, -this.at[k]);
  }

  /** Says where the nets of the frame cross the sides of its container. */
  report(): void {
    this.lookOut(this.border, this.ports.at, this.inset);
  }

  /** Where the links of each port of item `k` have their other ends by now, in the middle of them, `shift` further down: into `places`, by port. */
  private lookOut(k: number, places: Float64Array, shift: number): void {
    const { at, key, pulls, coming, leaving } = this;
    for (const [side, facing] of [
      [coming, leaving],
      [leaving, coming],
    ]) {
      const { first, list, port, other } = side;
      const links = list.slice(first[k], first[k + 1]);
      for (const i of links) key[i] = port[i];
      sortBy(links, key);
      for (let q = 0; q < links.length; ) {
        const p = port[links[q]];
        let n = 0;
        for (; q < links.length && port[links[q]] === p; q++) {
          const o = other[links[q]];
          const place = at[o] + this.endOf(o, facing.port[links[q]]);
          if (!Number.isNaN(place)) pulls[n++] = place;
        }
        if (n) places[p] = pulls.subarray(0, n).sort()[n >> 1] + shift;
      }
    }
  }

  /** How far down in an item one of its ports is; at the border of the frame where the outside wants it (NaN: unknown). */
  private endOf(item: number, port: number): number {
    if (port === NONE) return 0;
    return item === this.border ? this.ports.wish[port] - this.inset : this.ports.at[port];
  }

  /** Takes in how tall the blocks are and where the nets have their ends on them. */
  private measure(across: Float64Array): void {
    const { frame, border, tall, coming, leaving, key, spot } = this;
    let changed = false;
    frame.held.forEach((i, k) => {
      changed ||= tall[k] !== across[i];
      tall[k] = across[i];
    });
    for (const { first, list, port, near } of [coming, leaving])
      for (let k = 0; k <= border; k++) {
        const [a, b] = [first[k], first[k + 1]];
        let moved = false;
        for (let q = a; q < b; q++) {
          const i = list[q];
          const end = this.endOf(k, port[i]);
          moved ||= !Object.is(near[i], end);
          near[i] = end;
          // (those unknown last)
          key[i] = Number.isNaN(end) ? Infinity : end;
        }
        if (moved) sortBy(list, key, a, b);
        changed ||= moved;
      }
    const { first, list, near } = leaving;
    for (let k = 0; k <= border; k++) for (let q = first[k]; q < first[k + 1]; q++) spot[list[q]] = q > first[k] && near[list[q]] === near[list[q - 1]] ? spot[list[q - 1]] : q;
    if (!changed) return;
    this.arranged = false;
    this.height = this.tallest();
  }

  /** Column `c` as the frame is gone over, from the first one on or from the last one `back`. */
  private column(c: number, back: boolean): number {
    return back ? this.count + 1 - c : c;
  }

  /** Puts the columns in order and in place one after the other, each by the links from the one gone over before. */
  private sweep(back: boolean): void {
    for (let c = 1; c <= this.count; c++) {
      const j = this.column(c, back);
      this.sort(j, back ? this.leaving : this.coming);
      this.settle(j, !back, back);
    }
  }

  /** Lets neighbours change places, column by column. Returns whether any did. */
  private exchange(back: boolean): boolean {
    let any = false;
    for (let c = 1; c <= this.count; c++) {
      const j = this.column(c, back);
      if (!this.swap(j)) continue;
      any = true;
      this.settle(j, true, true);
    }
    return any;
  }

  /** How tall the tallest column is with its items next to each other. */
  private tallest(): number {
    const { first, items, tall } = this;
    let most = 0;
    for (let j = 1; j <= this.count; j++) {
      let height = 0;
      for (let q = first[j]; q < first[j + 1]; q++) height += tall[items[q]] + (q > first[j] ? this.apart(items[q - 1], items[q]) : 0);
      most = Math.max(most, height);
    }
    return most;
  }

  /** The room between two items, one right below the other. */
  private apart(a: number, b: number): number {
    const { blocks, spacing } = this;
    if (a < blocks && b < blocks) return spacing.blocks;
    return a < blocks || b < blocks ? spacing.beside : spacing.rows;
  }

  /** Where the links on one side of item `k` want it: into `pulls` from `n` on. Returns the end of what is there then. */
  private wanted(k: number, { first, list, near, other, far }: Side, n: number): number {
    const { at, pulls } = this;
    for (let q = first[k]; q < first[k + 1]; q++) {
      const i = list[q];
      const place = at[other[i]] + far[i] - near[i];
      if (!Number.isNaN(place)) pulls[n++] = place;
    }
    return n;
  }

  /** The items of column `j` in order of where the links on one side want their middles, on average, or of where they are if they keep their order. */
  private sort(j: number, side: Side): void {
    const { first, items, at, tall, key, pulls, kept } = this;
    for (let q = first[j]; q < first[j + 1]; q++) {
      const k = items[q];
      const n = kept[k] ? 0 : this.wanted(k, side, 0);
      let sum = 0;
      for (let i = 0; i < n; i++) sum += pulls[i];
      key[k] = (n ? sum / n : at[k]) + tall[k] / 2;
    }
    sortBy(items, key, first[j], first[j + 1]);
  }

  /**
   * Puts the items of column `j` where all that is left between them and what their links want is the least there can be,
   * in the order they are in and apart from each other, down to `height`. What counts: the links that come to them,
   * those that leave them, or both.
   *
   * From the top down: what is left with the items so far at `x` or above, as `x` goes down, falls at first, less and
   * less steeply, until it is the least. `wants` has the places where it gets less steep, the last on top: that is as far
   * down as the item at hand should go for those so far.
   */
  private settle(j: number, byComing: boolean, byLeaving: boolean): void {
    const { first, items, at, tall, wants, key, pulls } = this;
    const [from, to] = [first[j], first[j + 1]];
    wants.clear();
    /** Where the item at hand is when the first is at 0 and nothing between them is wider than it has to be. */
    let down = 0;
    for (let q = from; q < to; q++) {
      const k = items[q];
      if (q > from) down += tall[items[q - 1]] + this.apart(items[q - 1], k);
      let n = byComing ? this.wanted(k, this.coming, 0) : 0;
      if (byLeaving) n = this.wanted(k, this.leaving, n);
      for (let i = 0; i < n; i++) wants.add(pulls[i] - down, 2);
      if (!n) wants.add(at[k] - down, 2 * STAYS);
      wants.take(n || STAYS);
      key[k] = wants.top;
    }
    let most = Math.max(0, this.height - down - tall[items[to - 1]]);
    for (let q = to - 1; q >= from; q--) {
      const k = items[q];
      most = Math.min(most, key[k]);
      at[k] = Math.max(0, most) + down;
      if (q > from) down -= tall[items[q - 1]] + this.apart(items[q - 1], k);
    }
  }

  /** Lets neighbours in column `j` change places where fewer of their links cross then. Returns whether any did. */
  private swap(j: number): boolean {
    const { first, items, coming, leaving, before, after, ups, downs, kept } = this;
    const [from, to] = [first[j], first[j + 1]];
    for (let q = from; q < to; q++) ups[items[q]] = downs[items[q]] = 0;
    this.endsFrom(j - 1, leaving, coming, before, ups);
    this.endsFrom(j + 1, coming, leaving, after, downs);
    /** How many links of items `u` and `v` cross with `u` above. */
    const cross = (u: number, v: number) =>
      over(before, coming.first[u], ups[u], coming.first[v], ups[v]) + over(after, leaving.first[u], downs[u], leaving.first[v], downs[v]);
    let any = false;
    for (let pass = 0, moved = true; moved && pass < PASSES; pass++) {
      moved = false;
      for (let i = 0; i < to - from - 1; i++) {
        const q = pass % 2 ? to - 2 - i : from + i;
        const [u, v] = [items[q], items[q + 1]];
        if (kept[u] && kept[v]) continue;
        const now = cross(u, v);
        if (!now || cross(v, u) >= now) continue;
        [items[q], items[q + 1]] = [v, u];
        moved = any = true;
      }
    }
    return any;
  }

  /**
   * Where the links that have one end in column `j`, on `side` of its items, have it: by their items at the other end,
   * which they are on the side `facing` of. Those of item k go into `places` from `facing.first[k]` on, from the top
   * down, `counts[k]` of them (0 to begin with).
   */
  private endsFrom(j: number, side: Side, facing: Side, places: Float64Array, counts: Int32Array): void {
    const { first, items, at } = this;
    for (let q = first[j]; q < first[j + 1]; q++) {
      const k = items[q];
      for (let r = side.first[k]; r < side.first[k + 1]; r++) {
        const i = side.list[r];
        const place = at[k] + side.near[i];
        const other = side.other[i];
        if (!Number.isNaN(place)) places[facing.first[other] + counts[other]++] = place;
      }
    }
  }

  /** How many pairs of links cross. */
  private crossings(): number {
    let crossed = 0;
    for (let j = 0; j <= this.count; j++) crossed += this.crossedAfter(j);
    return crossed;
  }

  /**
   * How many pairs of the links from column `j` to the next cross: with the links in the order they leave in, those that
   * come to their items in the other order. Two that have an end in common do not cross.
   */
  private crossedAfter(j: number): number {
    const { first, items, coming, leaving, spot, ranks, taken, begins } = this;
    let n = 0;
    for (let q = first[j]; q < first[j + 1]; q++) {
      const k = items[q];
      begins[k] = n - leaving.first[k];
      n += leaving.first[k + 1] - leaving.first[k];
    }
    if (n < 2) return 0;
    // gone over as they come to the next column, each takes the next place among those that leave where it does
    let rank = 0;
    for (let q = first[j + 1]; q < first[j + 2]; q++) {
      const k = items[q];
      let last = NaN;
      for (let r = coming.first[k]; r < coming.first[k + 1]; r++) {
        const i = coming.list[r];
        const end = coming.near[i];
        if (end !== last) rank++;
        last = end;
        ranks[begins[coming.other[i]] + spot[i] + taken[spot[i]]++] = Number.isNaN(end + coming.far[i]) ? NONE : rank;
      }
    }
    for (let q = first[j]; q < first[j + 1]; q++) taken.fill(0, leaving.first[items[q]], leaving.first[items[q] + 1]);
    // (one whose place at the border is unknown crosses none)
    let known = 0;
    for (let q = 0; q < n; q++) if (ranks[q] !== NONE) ranks[known++] = ranks[q];
    return inversions(ranks, known, this.spare);
  }
}

/** The items of a frame and the links between them. */
function itemsOf(frame: Frame, columns: Columns, ports: Ports): Items {
  const { of, count } = columns;
  /** By link; an end at the border has no item yet. */
  const [from, leaves, to, enters]: number[][] = [[], [], [], []];
  const link = (a: number, port: number, b: number, at: number) => {
    from.push(a);
    leaves.push(port);
    to.push(b);
    enters.push(at);
  };
  const columnOf = Array.from(of);
  for (const net of frame.nets) {
    const goesOn = goesOnFrom(net, of, ports);
    if (!goesOn) continue;
    const { ahead, out } = goesOn;
    const last = out ? count : ahead.length ? of[net.to[ahead[ahead.length - 1]]] : NONE;
    let [item, port] = [net.from, goesOn.leaves];
    let next = 0;
    for (let j = (net.from === NONE ? NONE : of[net.from]) + 1; j <= last; j++) {
      const [a, by] = [item, port];
      // on past this column, by a row kept free in it
      if (j < last) {
        [item, port] = [columnOf.push(j) - 1, NONE];
        link(a, by, item, NONE);
      }
      for (; next < ahead.length && of[net.to[ahead[next]]] === j; next++) link(a, by, net.to[ahead[next]], net.enters[ahead[next]]);
      if (j === count) link(a, by, NONE, net.goesOut);
    }
  }
  const border = columnOf.length;
  // (the blocks no wire goes to stand in no column)
  const [begins, listed] = listBy(Int32Array.from(columnOf, (c) => (c === NONE ? count : c)), count + 1);
  const first = Int32Array.of(0, ...begins.subarray(0, count + 1).map((q) => q + 1), begins[count] + 2);
  const list = new Int32Array(begins[count] + 2).fill(border);
  list.set(listed.subarray(0, begins[count]), 1);
  const item = (k: number) => (k === NONE ? border : k);
  return { first, list, links: { from: Int32Array.from(from, item), leaves: Int32Array.from(leaves), to: Int32Array.from(to, item), enters: Int32Array.from(enters) } };
}

/**
 * What of a net goes on from the block it leaves, or from the side of the frame it comes in on: the blocks in later
 * columns (their places in `net.to`), by column, and whether it goes out on the far side. The rest comes back round,
 * which no room is kept for. Undefined: nothing goes on.
 */
function goesOnFrom(net: Net, of: Int32Array, { faces }: Ports): { ahead: number[]; leaves: number; out: boolean } | undefined {
  const inside = net.from !== NONE;
  if (!inside && !(net.comesIn !== NONE && faces[net.comesIn])) return undefined;
  const at = inside ? of[net.from] : NONE;
  const ahead = [...net.to.keys()].filter((i) => of[net.to[i]] > at);
  ahead.sort((a, b) => of[net.to[a]] - of[net.to[b]] || a - b);
  return { ahead, leaves: inside ? net.leaves : net.comesIn, out: net.goesOut !== NONE && faces[net.goesOut] > 0 };
}

/** How many pairs of `n` places from `a` on and `m` places from `b` on have the first further down. Both are in order. */
function over(places: Float64Array, a: number, n: number, b: number, m: number): number {
  let [pairs, j] = [0, 0];
  for (let i = 0; i < n; i++) {
    while (j < m && places[b + j] < places[a + i]) j++;
    pairs += j;
  }
  return pairs;
}

/** How many pairs of the first `n` numbers of a list are the wrong way round: what a merge sort passes over. It puts them in order; `spare` is room for as many. */
function inversions(list: Int32Array, n: number, spare: Int32Array): number {
  const RUN = 8;
  let pairs = 0;
  for (let a = 0; a < n; a += RUN)
    for (let i = a + 1; i < Math.min(a + RUN, n); i++) {
      const v = list[i];
      let j = i;
      for (; j > a && list[j - 1] > v; j--) list[j] = list[j - 1];
      list[j] = v;
      pairs += i - j;
    }
  let [from, to] = [list, spare];
  for (let run = RUN; run < n; run *= 2) {
    for (let a = 0; a < n; a += 2 * run) {
      const [mid, end] = [Math.min(a + run, n), Math.min(a + 2 * run, n)];
      let [i, j] = [a, mid];
      for (let k = a; k < end; k++) {
        if (j >= end || (i < mid && from[i] <= from[j])) to[k] = from[i++];
        else {
          to[k] = from[j++];
          pairs += mid - i;
        }
      }
    }
    [from, to] = [to, from];
  }
  return pairs;
}

/** Places with weights, the furthest on top (a heap). */
class Wants {
  private at = new Float64Array(64);
  private weight = new Float64Array(64);
  private size = 0;

  clear(): void {
    this.size = 0;
  }

  /** The furthest; -Infinity: there is none. */
  get top(): number {
    return this.size ? this.at[0] : -Infinity;
  }

  add(at: number, weight: number): void {
    if (this.size === this.at.length) {
      const [places, weights] = [new Float64Array(2 * this.size), new Float64Array(2 * this.size)];
      places.set(this.at);
      weights.set(this.weight);
      [this.at, this.weight] = [places, weights];
    }
    let k = this.size++;
    while (k > 0) {
      const up = (k - 1) >> 1;
      if (this.at[up] >= at) break;
      this.at[k] = this.at[up];
      this.weight[k] = this.weight[up];
      k = up;
    }
    this.at[k] = at;
    this.weight[k] = weight;
  }

  /** Takes away this much weight, from the furthest on. */
  take(weight: number): void {
    while (this.size && this.weight[0] <= weight) {
      weight -= this.weight[0];
      this.pop();
    }
    if (this.size) this.weight[0] -= weight;
  }

  private pop(): void {
    const { at, weight } = this;
    const n = --this.size;
    const [last, heavy] = [at[n], weight[n]];
    let k = 0;
    for (;;) {
      let c = 2 * k + 1;
      if (c >= n) break;
      if (c + 1 < n && at[c + 1] > at[c]) c++;
      if (at[c] <= last) break;
      at[k] = at[c];
      weight[k] = weight[c];
      k = c;
    }
    at[k] = last;
    weight[k] = heavy;
  }
}
