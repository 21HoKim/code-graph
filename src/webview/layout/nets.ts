/**
 * The way of each wire along the free lines of the picture (ways.ts). The wires that end at one place, or begin at one,
 * are a net: each takes the cheapest way to that place, or to where another of the net runs already, so the wires of a
 * net share a trunk and part where they have to. A way costs its length, a price for every turn, one for every net it
 * crosses and one for going out past its two blocks; the search is an A* that knows how far it still is at least.
 *
 * Many ways cost the same: a straight part between two turns can often be moved across its direction, one turn coming
 * sooner and the other later. Of those only the one that turns as soon as it can is looked at, where the part cannot be
 * moved back any further: because it runs beside a block, or because no line before it goes into the container it is to
 * reach. So wires turn next to blocks, in small pictures and in large ones, and a search passes few stops.
 */
import type { Obstacles } from './obstacles';
import { listBy } from './order';
import type { Stretches } from './stretches';
import type { Tight } from './tracks';
import { ACROSS, AFTER, axisOf, BEFORE, DOWN, GAP, type Axis, type Ways } from './ways';

/** What a turn costs, in length: a wire with fewer turns is easier to follow. */
const TURN_COST = 60;
/** What crossing another net costs, in length: four crossings are as bad as a turn. More would send wires far round for a few of them. */
const CROSSING_COST = TURN_COST / 4;
/**
 * How much more it counts to go out of the box its two blocks span, by how far it goes: to save a few crossings a wire
 * would run round all the others else, far from both.
 */
const OUT = 2;
/** How much more it counts to go through a channel that has too little room (`avoid`), for each wire that found none there: little, so that only those with another way near by take that. */
const TIGHT = 0.25;
/** Along its net a wire's way counts this much of its length: it joins the others where that takes it little out of its way. */
const SHARED = 0.95;
/** The same for a wire that joins nets drawn before (`adopt`): no room is made for it, so it goes along those as far as it can. */
const SHARED_LATE = 0.5;
/** How much worse than the best other way a wire goes straight on before that is looked at. */
const EAGER = 2 * TURN_COST;
/** How far a track may be from the line it is put back on: as many wires may lie between the two. */
const REACH = 160;
/** Wires drawn between two chances to give way. */
const STEP = 100;
/** Places nearer than this are one. */
const SAME = 0.01;

/** A wire that ran beside a block on the line it is on: it may turn off (else BEFORE or AFTER: the side that block has to be on). */
const RAN = 2;

/** Which two ends each wire joins (their places in the list of ends). */
export interface Joined {
  from: Int32Array;
  to: Int32Array;
}

/** The straight parts of a net's tree: the line of each, from where on it to where (the end nearer the hub), what is left from there, and the container it needs. */
interface Parts {
  line: number[];
  from: number[];
  to: number[];
  rest: number[];
  region: number[];
}

export class Nets {
  // The states of the search in hand, from `4 * stop` on: a wire on the line of the stop that still has to run beside a
  // block BEFORE that line, one that has to run beside a block AFTER it, and one that did (RAN). Per state what the way
  // there costs, and the state before it.
  private readonly cost: Float64Array;
  private readonly prev: Int32Array;
  /** The states with a cost, to be cleared for the next search. */
  private readonly dirty: Int32Array;
  private dirtied = 0;

  // The tree of the net in hand, per crossing by the stop on the line the tree leaves it along (the way to the hub): what is
  // left to the hub, the stop next on the way there, and the innermost container passed that does not hold the hub.
  private net = 0;
  private stops: number[] = [];
  private readonly rest: Float64Array;
  private readonly toward: Int32Array;
  private readonly inner: Int32Array;
  /** Per crossing of the tree how far left and right, up and down the way from there to the hub goes. */
  private readonly reach: Float64Array;
  /** For which net each stop is on the tree. */
  private readonly tree: Uint32Array;
  /** For which net the tree leaves a crossing along the line of the stop. */
  private readonly leaves: Uint32Array;
  /** The stretch of the tree on the line of each stop, for the stops of the tree; -1: none. */
  private readonly stretch: Int32Array;
  /** The net whose tree is on each line. */
  private readonly onLine: Uint32Array;
  private readonly parts: Parts = { line: [], from: [], to: [], rest: [], region: [] };

  /** What going straight on past each stop costs: a price for every net that runs across there. */
  private readonly price: Uint16Array;
  /** The same with nothing but the nets there before (`adopt`). */
  private adopted?: Uint16Array;
  /** How many wires found too little room between each stop and the next on its line. */
  private tight?: Uint16Array;
  /** The net that was last seen to run straight on at each stop. */
  private readonly straight: Uint32Array;
  /** Containers the wire in hand may pass, and those that hold the hub. */
  private readonly allowed: Uint32Array;
  private readonly around: Uint32Array;
  /** Per container the innermost that holds the hub, of itself and those around it (-1: none), and for which net that is known. */
  private readonly holder: Int32Array;
  private readonly known: Uint32Array;
  private wire = 0;
  /** The box its two blocks span: left and right, top and bottom. */
  private readonly box = new Float64Array(4);
  private shared = SHARED;
  /** What the wires are drawn into. */
  private stretches!: Stretches;
  /** The nets there before, by their hub: the stretch each begins with, and how many it has. */
  private readonly before = new Map<number, { root: number; size: number; begins: Map<number, number> }>();
  /** The stop where each stretch of theirs goes over into the next, on its own line; -1: it is on none. */
  private corner = new Int32Array(0);
  private kids: Int32Array = new Int32Array(0);
  private kid: Int32Array = new Int32Array(0);
  private endsOf: Int32Array = new Int32Array(0);
  private endOn: Int32Array = new Int32Array(0);
  /** The states to visit next: a binary heap, the lowest `key` first. */
  private keys = new Float64Array(4096);
  private states = new Int32Array(4096);
  private size = 0;

  constructor(
    private readonly ways: Ways,
    private readonly parent: Int32Array,
  ) {
    const n = ways.count;
    this.cost = new Float64Array(4 * n).fill(Infinity);
    this.prev = new Int32Array(4 * n);
    this.dirty = new Int32Array(4 * n);
    this.rest = new Float64Array(n);
    this.toward = new Int32Array(n);
    this.inner = new Int32Array(n);
    this.reach = new Float64Array(4 * n);
    this.tree = new Uint32Array(n);
    this.leaves = new Uint32Array(n);
    this.stretch = new Int32Array(n);
    this.onLine = new Uint32Array(ways.lines);
    this.price = new Uint16Array(n);
    this.straight = new Uint32Array(n);
    this.allowed = new Uint32Array(parent.length + 1);
    this.around = new Uint32Array(parent.length + 1);
    this.holder = new Int32Array(parent.length);
    this.known = new Uint32Array(parent.length);
  }

  /**
   * Finds the wires `st` drawn before, which have their tracks by now, on this map: each stretch on the nearest line that
   * runs where it does, with no block in between. The wires to come, drawn into a copy of it, join their nets and pay for
   * crossing them.
   */
  adopt(st: Stretches, obstacles: Obstacles): void {
    const { ways, before } = this;
    const { lo, hi } = st.runs();
    this.stretches = st;
    this.shared = SHARED_LATE;
    this.corner = new Int32Array(st.count).fill(-1);
    [this.kids, this.kid] = listBy(Int32Array.from(st.into, (u) => (u < 0 ? st.count : u)), st.count + 1);
    [this.endsOf, this.endOn] = listBy(Int32Array.from(st.ended.stretch), st.count);
    for (let t = 0; t < st.count; t++) {
      const net = before.get(st.hub[t]);
      if (net) net.size++;
      else before.set(st.hub[t], { root: -1, size: 1, begins: new Map() });
      if (st.into[t] < 0) before.get(st.hub[t])!.root = t;
    }
    st.ended.stretch.forEach((t, k) => st.ended.end[k] !== st.hub[t] && before.get(st.hub[t])!.begins.set(st.ended.end[k], t));

    const { across, at, first, line, along, change, out } = ways;
    /** The stop where stretch `t` goes over into the line `l` of the next, on the line for it: the nearest that will do. */
    const cornerOf = (t: number, l: number): number => {
      for (let q = this.endsOf[t]; q < this.endsOf[t + 1]; q++) {
        const k = out[st.ended.end[this.endOn[q]]];
        if (k >= 0) return ways.crossing(line[k], l);
      }
      const from = st.at[t];
      const [begin, end] = [first[l], first[l + 1]];
      let a = begin;
      for (let z = end; a < z; ) {
        const mid = (a + z) >> 1;
        if (along[mid] < from) a = mid + 1;
        else z = mid;
      }
      for (let b = a - 1; ; ) {
        const [low, high] = [b < begin ? Infinity : from - along[b], a >= end ? Infinity : along[a] - from];
        if (Math.min(low, high) > REACH) return -1;
        const k = change[low < high ? b-- : a++];
        const m = line[k];
        const [least, most] = [along[first[m]], along[first[m + 1] - 1]];
        if (least > lo[t] + REACH || most < hi[t] - REACH) continue;
        if (at[m] === from || obstacles.slides(m < across, Math.max(lo[t], least), Math.min(hi[t], most), from, at[m], [], 0)) return k;
      }
    };
    for (const [hub, { root }] of before) {
      if (out[hub] < 0 || root < 0) continue;
      this.corner[root] = out[hub];
      const list = [root];
      for (const t of list) {
        const l = line[this.corner[t]];
        for (let q = this.kids[t]; q < this.kids[t + 1]; q++) {
          const k = (this.corner[this.kid[q]] = cornerOf(this.kid[q], l));
          if (k >= 0) list.push(this.kid[q]);
        }
      }
      this.begin(hub);
      this.finish();
    }
    this.adopted = this.price.slice();
  }

  /** Says where wires found too little room: those drawn from now on go there only where they save as much by it. */
  avoid(places: readonly Tight[]): void {
    const { across, lines, at, first, along } = this.ways;
    const tight = (this.tight ??= new Uint16Array(this.price.length));
    for (const { axis, from, to, lo, hi } of places)
      for (let l = axis ? across : 0; l < (axis ? lines : across); l++) {
        if (at[l] < from || at[l] > to) continue;
        for (let k = first[l]; k < first[l + 1] - 1; k++) if (along[k + 1] > lo && along[k] < hi) tight[k]++;
      }
  }

  /** The tree of the net in hand as it was drawn before, from its stretch `root` on. */
  private seed(root: number): void {
    const { stretches: st, ways, corner, kids, kid, endsOf, endOn, tree, net } = this;
    const { line, change, out } = ways;
    const list = [root];
    for (const t of list) {
      const from = corner[t];
      // (the stop before it is on the tree when the stretch it goes over into is)
      if (tree[from] !== net) continue;
      let [low, high] = [from, from];
      for (let q = kids[t]; q < kids[t + 1]; q++) {
        if (corner[kid[q]] < 0) continue;
        const k = change[corner[kid[q]]];
        [low, high] = [Math.min(low, k), Math.max(high, k)];
        list.push(kid[q]);
      }
      for (let q = endsOf[t]; q < endsOf[t + 1]; q++) {
        const k = out[st.ended.end[endOn[q]]];
        if (k >= 0 && line[k] === line[from]) [low, high] = [Math.min(low, k), Math.max(high, k)];
      }
      for (const way of [-1, 1]) {
        const last = way > 0 ? high : low;
        let then = from;
        for (let k = from + way; then !== last && tree[k] !== net; k += way) {
          this.put(k, then, t);
          then = k;
        }
        if (then !== from) this.part(then, from);
      }
    }
  }

  /** Draws the wires `list` into `st`, with a chance to give way every now and then. Once more: as if they had not been drawn yet. */
  *draw(list: readonly number[], joined: Joined, st: Stretches): Generator<void> {
    const { ends } = (this.stretches = st);
    if (this.adopted) this.price.set(this.adopted);
    let drawn = 0;
    for (const [hub, wires] of this.netsOf(list, joined)) {
      const other = (e: number) => (joined.to[e] === hub ? joined.from[e] : joined.to[e]);
      const away = (e: number) => Math.abs(ends[other(e)].p.x - ends[hub].p.x) + Math.abs(ends[other(e)].p.y - ends[hub].p.y);
      const far = new Map(wires.map((e) => [e, away(e)]));
      // the nearest first: those further away go by them
      wires.sort((a, b) => far.get(a)! - far.get(b)! || a - b);
      const root = this.begin(hub);
      /** Per end of the net the stretch its wires begin with. */
      const begins = new Map(this.before.get(hub)?.begins);
      for (const e of wires) {
        const end = other(e);
        let t = begins.get(end);
        if (t === undefined) begins.set(end, (t = this.join(root, hub, end)));
        st.first[e] = t;
        st.far[e] = end;
        if (++drawn % STEP === 0) yield;
      }
      this.finish();
    }
  }

  /**
   * The wires in nets, by the end those of each share: the end with the most wires first, with all of them, then the one
   * with the most of those left, and so on, which makes few nets.
   */
  private netsOf(list: readonly number[], { from, to }: Joined): Map<number, number[]> {
    const nets = new Map<number, number[]>();
    // the nets there before, with those that join them
    if (this.before.size) {
      const size = (end: number) => this.before.get(end)?.size ?? 0;
      const others: number[] = [];
      for (const e of list) {
        const hub = size(from[e]) > size(to[e]) ? from[e] : to[e];
        const net = nets.get(hub);
        if (!size(hub)) others.push(e);
        else if (net) net.push(e);
        else nets.set(hub, [e]);
      }
      list = others;
    }
    const count = this.stretches.ends.length;
    const at = new Int32Array(2 * list.length);
    list.forEach((e, k) => {
      at[2 * k] = from[e];
      at[2 * k + 1] = to[e];
    });
    const [first, listed] = listBy(at, count);
    /** How many wires each end has left. */
    const wires = Int32Array.from({ length: count }, (_, k) => first[k + 1] - first[k]);
    const taken = new Uint8Array(list.length);
    // the ends by how many wires they have left, the most first
    const byWires: number[][] = [];
    wires.forEach((n, end) => {
      if (n) (byWires[n] ??= []).push(end);
    });
    for (let n = byWires.length - 1; n > 0; n--)
      // (one that lost wires since comes up again further down)
      for (const end of byWires[n] ?? []) {
        if (wires[end] !== n) {
          if (wires[end]) (byWires[wires[end]] ??= []).push(end);
          continue;
        }
        const net: number[] = [];
        for (let k = first[end]; k < first[end + 1]; k++) {
          const w = listed[k] >> 1;
          if (taken[w]) continue;
          taken[w] = 1;
          wires[from[list[w]]]--;
          wires[to[list[w]]]--;
          net.push(list[w]);
        }
        nets.set(end, net);
      }
    return nets;
  }

  /** A net begins: its hub's stretch. Returns it, -1 when there is no way out of the hub. */
  private begin(hub: number): number {
    const { ways, stretches, parent } = this;
    const end = stretches.ends[hub];
    const root = ways.out[hub];
    const axis = axisOf(end);
    this.net++;
    this.stops = [];
    const { line, from, to, rest, region } = this.parts;
    for (const list of [line, from, to, rest, region]) list.length = 0;
    this.around[parent.length] = this.net;
    for (let c = parent[end.block]; c >= 0; c = parent[c]) this.around[c] = this.net;
    if (root < 0) return -1;
    const there = this.before.get(hub)?.root ?? -1;
    const first = there < 0 ? stretches.add(axis, axis ? end.p.x : end.p.y, -1, hub) : there;
    if (there < 0) stretches.end(first, hub);
    this.put(root, -1, first);
    this.part(root, root);
    if (there >= 0) this.seed(there);
    return first;
  }

  /** A crossing onto the tree of the net: left by the line of `stop`, on `stretch`, to `then`, the next on the way to the hub (-1: it is the last). */
  private put(stop: number, then: number, stretch: number): void {
    const { rest, inner, reach, net } = this;
    const { across, at, change, line, along, region } = this.ways;
    this.tree[stop] = this.tree[change[stop]] = net;
    this.leaves[stop] = net;
    this.toward[stop] = then;
    this.onLine[line[stop]] = net;
    // containers hold each other: of those passed on one way the innermost comes last in the list of blocks
    const own = this.around[region[stop]] === net ? -1 : region[stop];
    // (the place of the stop, along its line and across: which is x and which y goes by the way the line runs)
    const down = line[stop] >= across ? 2 : 0;
    reach[4 * stop + down] = reach[4 * stop + down + 1] = along[stop];
    reach[4 * stop + 2 - down] = reach[4 * stop + 3 - down] = at[line[stop]];
    if (then < 0) {
      rest[stop] = 0;
      inner[stop] = own;
    } else {
      // (`then` is on the line of `stop`: the tree turns there when it leaves by the other)
      const turns = this.leaves[then] !== net;
      const next = turns ? change[then] : then;
      rest[stop] = rest[next] + Math.abs(along[stop] - along[then]) + (turns ? TURN_COST : 0);
      inner[stop] = Math.max(own, inner[next]);
      reach[4 * stop] = Math.min(reach[4 * stop], reach[4 * next]);
      reach[4 * stop + 1] = Math.max(reach[4 * stop + 1], reach[4 * next + 1]);
      reach[4 * stop + 2] = Math.min(reach[4 * stop + 2], reach[4 * next + 2]);
      reach[4 * stop + 3] = Math.max(reach[4 * stop + 3], reach[4 * next + 3]);
    }
    this.stretch[stop] = stretch;
    this.stretch[change[stop]] = -1;
    this.stops.push(stop);
  }

  /** A straight part of the tree, from `stop` to `then`, nearer the hub on the same line. */
  private part(stop: number, then: number): void {
    const { line, along, region, change } = this.ways;
    const { parts } = this;
    const turns = this.leaves[then] !== this.net;
    const next = turns ? change[then] : then;
    parts.line.push(line[stop]);
    parts.from.push(along[stop]);
    parts.to.push(along[then]);
    parts.rest.push(this.rest[next] + (turns ? TURN_COST : 0));
    parts.region.push(Math.max(this.inner[next], region[then] === this.parent.length ? -1 : region[then]));
  }

  /**
   * Draws the wires between the hub and `end` onto the tree; returns the stretch they begin with there. Where there is no
   * way, one that takes no notice of the blocks.
   */
  private join(root: number, hub: number, end: number): number {
    const joined = root < 0 || this.ways.out[end] < 0 ? -1 : this.find(end, hub);
    if (joined < 0) return this.anyway(root, hub, end);
    const t = this.grow(joined, hub);
    this.stretches.end(t, end);
    return t;
  }

  /** The place of a stop, and whether its line runs down. */
  private placeOf(stop: number): { x: number; y: number; down: boolean } {
    const { across, at, line, along } = this.ways;
    const down = line[stop] >= across;
    return { x: down ? at[line[stop]] : along[stop], y: down ? along[stop] : at[line[stop]], down };
  }

  /** Where a wire from stop `from` would join the tree if nothing were in the way: on a line across or `down`, with `left` to go from there, `all` in all. */
  private aim(from: number): { x: number; y: number; down: boolean; left: number; all: number } {
    const { parts, allowed, wire, shared } = this;
    const { across, at } = this.ways;
    const begin = this.placeOf(from);
    let best = { ...this.placeOf(this.stops[0]), left: 0, all: Infinity };
    for (let k = 0; k < parts.line.length; k++) {
      if (parts.region[k] >= 0 && allowed[parts.region[k]] !== wire) continue;
      const down = parts.line[k] >= across;
      const [a, b, place] = [parts.from[k], parts.to[k], at[parts.line[k]]];
      const [here, off] = down ? [begin.y, place - begin.x] : [begin.x, place - begin.y];
      const near = Math.max(Math.min(a, b), Math.min(Math.max(a, b), here));
      const left = shared * (parts.rest[k] + Math.abs(near - b));
      const all = left + Math.abs(near - here) + Math.abs(off);
      if (all < best.all) best = { x: down ? place : near, y: down ? near : place, down, left, all };
    }
    return best;
  }

  /** The cheapest way from `end` to the hub or the tree: the state it joins the tree in (`prev` leads back from there); -1: there is none. */
  private find(end: number, hub: number): number {
    const { ways, tree, leaves, onLine, net, rest, inner, cost, prev, dirty, price, tight, allowed, shared, box } = this;
    const { across, at, first, line, along, change, region, beside, leads, into } = ways;
    const { ends } = this.stretches;
    const wire = ++this.wire;
    for (const k of [end, hub]) for (let c = this.parent[ends[k].block]; c >= 0; c = this.parent[c]) allowed[c] = wire;
    allowed[this.parent.length] = wire;
    this.span(ends[end].block, ends[hub].block);

    const from = ways.out[end];
    const [root] = this.stops;
    const { x: bx, y: by, down: rootDown } = this.placeOf(root);
    const { x: ax, y: ay, down: joinDown, left, all } = this.aim(from);

    for (let k = 0; k < this.dirtied; k++) cost[dirty[k]] = Infinity;
    let dirtied = 0;
    this.size = 0;
    this.push(4 * from + RAN, all);
    prev[4 * from + RAN] = -1;
    /** The state it joins the tree in on the best way so far, and what that costs. */
    let joined = -1;
    let best = Infinity;
    for (let begins = true; this.size && this.keys[0] < best; begins = false) {
      const key = this.keys[0];
      const state = this.pop();
      const stop = state >> 2;
      const l = line[stop];
      const down = l >= across;
      const p = along[stop];
      const c0 = begins ? 0 : cost[state];
      /** Which way it came along the line; 0: it turned onto it. */
      const came = begins ? ends[end].dx + ends[end].dy : prev[state] >= 0 && line[prev[state] >> 2] === l ? Math.sign(stop - (prev[state] >> 2)) : 0;
      // what is still ahead at least, on this line: the way to that place on the tree, or to the hub by itself
      const pa = down ? ay : ax;
      const pb = down ? by : bx;
      const da = Math.abs(at[l] - (down ? ax : ay)) + left;
      const db = Math.abs(at[l] - (down ? bx : by));
      const ca = da + (down !== joinDown ? 1 : da - left > SAME ? 2 : 0) * TURN_COST;
      const cb = db + (down !== rootDown ? 1 : l !== line[root] ? 2 : 0) * TURN_COST;
      // straight on along the line, both ways, as long as nothing else to visit is much better
      for (let way = 1; way >= -1; way -= 2) {
        if (way === -came) continue;
        let is = state & 3;
        if (is !== RAN && onLine[l] !== net) {
          const to = leads[4 * change[stop] + 2 * is + (way > 0 ? 1 : 0)];
          if (to < 0 || allowed[to] !== wire) continue;
        }
        const last = way > 0 ? first[l + 1] : first[l] - 1;
        /** The side of its box it goes toward, and how far out past that it is already. */
        const side = box[2 * (down ? 1 : 0) + (way > 0 ? 1 : 0)];
        const out = Math.max(0, way * (p - side));
        let before = begins ? -1 : state;
        // what runs across where it was last is still to be paid
        let paid = came && !begins ? price[stop] : 0;
        let here = -1;
        /** The innermost containers it could turn into so far, back and on along the lines across, and where the last of those led. */
        let back = -1;
        let on = -1;
        let intoBack = -1;
        let intoOn = -1;
        for (let k: number = begins ? stop : stop + way; k !== last; k += way) {
          if (is !== RAN && k !== stop && beside[way > 0 ? k - 1 : k] & (1 << is)) is = RAN;
          if (region[k] !== here) {
            here = region[k];
            if (allowed[here] !== wire) break;
          }
          if (tight && k !== stop) paid += TIGHT * tight[way > 0 ? k - 1 : k] * Math.abs(along[k] - along[k - way]);
          const c = c0 + Math.abs(along[k] - p) + paid + OUT * Math.max(0, way * (along[k] - side) - out);
          const now = 4 * k + is;
          if (c >= cost[now] || (is !== RAN && c >= cost[4 * k + RAN])) break;
          const ta = Math.abs(along[k] - pa);
          const tb = Math.abs(along[k] - pb);
          const f = c + Math.min(ta + ca, tb + cb);
          if (f >= best) break;
          if (cost[now] === Infinity) dirty[dirtied++] = now;
          cost[now] = c;
          prev[now] = before;
          const other = change[k];
          if (tree[k] === net) {
            // onto the tree, if that stays in containers this wire may pass
            const from = leaves[k] === net ? k : other;
            if (inner[from] < 0 || allowed[inner[from]] === wire) {
              const whole = c + shared * rest[from] + (from === k ? 0 : TURN_COST) + OUT * this.further(from);
              if (whole < best) [best, joined] = [whole, now];
            }
          }
          if (is === RAN) {
            // a turn, where the part that follows cannot be moved back: beside a block that it just passed, or on the
            // first line into a container that holds the hub
            const side = way > 0 ? BEFORE : AFTER;
            const low = leads[4 * k + 2 * side];
            const high = leads[4 * k + 2 * side + 1];
            let turned = (low >= 0 && allowed[low] === wire) || (high >= 0 && allowed[high] === wire) || onLine[line[other]] === net ? 4 * other + side : -1;
            if (into[2 * k] !== intoBack) {
              intoBack = into[2 * k];
              const to = intoBack > back ? this.within(intoBack, here) : -1;
              if (to > back) [back, turned] = [to, 4 * other + RAN];
            }
            if (into[2 * k + 1] !== intoOn) {
              intoOn = into[2 * k + 1];
              const to = intoOn > on ? this.within(intoOn, here) : -1;
              if (to > on) [on, turned] = [to, 4 * other + RAN];
            }
            // of the nets that run on either line there about half are in the way of a wire that turns from the one to the other
            const g = c + TURN_COST + (price[k] + price[other]) / 2;
            if (turned >= 0 && g < cost[turned] && g < cost[4 * other + RAN]) {
              const a = ta + da + (down === joinDown ? 1 : ta > SAME ? 2 : 0) * TURN_COST;
              const b = tb + db + (down === rootDown ? 1 : line[other] !== line[root] ? 2 : 0) * TURN_COST;
              const then = g + Math.min(a, b);
              if (then < best) {
                if (cost[turned] === Infinity) dirty[dirtied++] = turned;
                cost[turned] = g;
                prev[turned] = now;
                this.push(turned, then);
              }
            }
          }
          if (f > key + EAGER) {
            this.push(now, f);
            break;
          }
          paid += price[k];
          before = now;
        }
      }
    }
    this.dirtied = dirtied;
    return joined;
  }

  /** The box that two blocks span, for the wire in hand. */
  private span(a: number, b: number): void {
    const { box, stretches: { boxes } } = this;
    for (const axis of [0, 1]) {
      const [p, q] = [4 * a + axis, 4 * b + axis];
      box[2 * axis] = Math.min(boxes[p], boxes[q]);
      box[2 * axis + 1] = Math.max(boxes[p] + boxes[p + 2], boxes[q] + boxes[q + 2]);
    }
  }

  /** How much further out of that box than stop `from` of the tree is the way from there on to the hub goes. */
  private further(from: number): number {
    const { box, reach } = this;
    const { x, y } = this.placeOf(from);
    let out = 0;
    for (let k = 0; k < 4; k++) {
      const way = k % 2 ? 1 : -1;
      const past = way * (reach[4 * from + k] - box[k]);
      if (past > 0) out += past - Math.max(0, way * ((k < 2 ? x : y) - box[k]));
    }
    return out;
  }

  /** The innermost container that holds the hub on the way from `here` into `c`; -1: none. */
  private within(c: number, here: number): number {
    const { parent, around, holder, known, net } = this;
    if (known[c] !== net) {
      let h = c;
      while (h >= 0 && around[h] !== net) h = parent[h];
      known[c] = net;
      holder[c] = h;
    }
    // (what holds a container comes before it)
    return here === parent.length || holder[c] > here ? holder[c] : -1;
  }

  /** The stretch of the tree on the line of `stop`, a crossing of the tree: a new one, into that by which the tree leaves there, if there is none. */
  private branch(stop: number, hub: number): number {
    const { stretch, stretches } = this;
    const { across, at, line, change } = this.ways;
    if (stretch[stop] < 0) stretch[stop] = stretches.add(line[stop] < across ? ACROSS : DOWN, at[line[stop]], stretch[change[stop]], hub);
    return stretch[stop];
  }

  /**
   * Puts the way that joined the tree in state `joined` on it, and its stretches on the list; returns the one it begins
   * with. Where it comes to the tree sooner it joins that there: a wire that crossed its own net would look like one.
   */
  private grow(joined: number, hub: number): number {
    const { prev, tree, leaves, inner, allowed, net, wire } = this;
    const { across, at, line, change } = this.ways;
    for (let state = joined; state >= 0; state = prev[state]) {
      const stop = state >> 2;
      if (tree[stop] !== net) continue;
      const passed = inner[leaves[stop] === net ? stop : change[stop]];
      if (passed < 0 || allowed[passed] === wire) joined = state;
    }
    let then = joined >> 2;
    let t = this.branch(then, hub);
    const before = prev[joined] >> 2;
    if (prev[joined] >= 0 && line[before] === line[then] && Math.abs(this.stretches.at[t] - at[line[then]]) > SAME) {
      // it comes along the line of one drawn before, which has its track beside that by now: with a step, if there has to be one (jogs.ts)
      const axis = line[then] < across ? ACROSS : DOWN;
      t = this.stretches.add((1 - axis) as Axis, this.ways.along[then], t, hub);
      t = this.stretches.add(axis, at[line[then]], t, hub);
    }
    /** Where the straight part at hand began, on the hub's side. */
    let corner = then;
    /** Whether others may join it: not once it passed a part of the net that it may not follow. */
    let open = true;
    for (let state = prev[joined]; state >= 0; state = prev[state]) {
      const stop = state >> 2;
      if (line[stop] !== line[then]) {
        if (open && corner !== then) this.part(then, corner);
        t = open ? this.branch(stop, hub) : this.stretches.add(line[stop] < across ? ACROSS : DOWN, at[line[stop]], t, hub);
        corner = stop;
      } else if (tree[stop] === net) open = false;
      else if (open) this.put(stop, then, t);
      then = stop;
    }
    if (open && corner !== then) this.part(then, corner);
    return t;
  }

  /** The net in hand is drawn: the others pay for crossing it. */
  private finish(): void {
    const { toward, leaves, net, price, straight } = this;
    for (const stop of this.stops) {
      const then = toward[stop];
      if (then < 0 || leaves[then] !== net || straight[then] === net) continue;
      straight[then] = net;
      price[this.ways.change[then]] += CROSSING_COST;
    }
  }

  /** A wire from an end to the hub straight through whatever is in its way: where blocks leave no way at all. */
  private anyway(root: number, hub: number, end: number): number {
    const { stretches } = this;
    const [a, b] = [stretches.ends[end], stretches.ends[hub]];
    const [from, to] = [axisOf(a), axisOf(b)];
    const placeOf = (e: typeof a, axis: Axis) => (axis ? e.p.x : e.p.y);
    let t = root;
    if (t < 0) {
      t = stretches.add(to, placeOf(b, to), -1, hub);
      stretches.end(t, hub);
    }
    if (from === to) {
      // out of the one, along the middle, into the other
      const besides = (e: typeof a) => (from ? e.p.y + e.dy * GAP : e.p.x + e.dx * GAP);
      const cross = (1 - from) as Axis;
      t = stretches.add(cross, besides(b), t, hub);
      t = stretches.add(from, (placeOf(a, from) + placeOf(b, from)) / 2, t, hub);
      t = stretches.add(cross, besides(a), t, hub);
    }
    t = stretches.add(from, placeOf(a, from), t, hub);
    stretches.end(t, end);
    return t;
  }

  private push(state: number, key: number): void {
    if (this.size === this.keys.length) {
      const [k, s] = [new Float64Array(2 * this.size), new Int32Array(2 * this.size)];
      k.set(this.keys);
      s.set(this.states);
      [this.keys, this.states] = [k, s];
    }
    const { keys, states } = this;
    let k = this.size++;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (keys[p] <= key) break;
      keys[k] = keys[p];
      states[k] = states[p];
      k = p;
    }
    keys[k] = key;
    states[k] = state;
  }

  private pop(): number {
    const { keys, states } = this;
    const top = states[0];
    const n = --this.size;
    const key = keys[n];
    const state = states[n];
    let k = 0;
    for (;;) {
      let c = 2 * k + 1;
      if (c >= n) break;
      if (c + 1 < n && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= key) break;
      keys[k] = keys[c];
      states[k] = states[c];
      k = c;
    }
    keys[k] = key;
    states[k] = state;
    return top;
  }
}
