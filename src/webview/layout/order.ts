/** Putting long lists of numbers in order, and looking numbers up in them: what the sweeps over a picture are made of. */

/** Puts `order[from..to)` in order of `by`, what is equal staying as it is (a merge sort: no function called per pair). */
export function sortBy(order: Int32Array, by: Float64Array, from = 0, to = order.length): void {
  const n = to - from;
  const RUN = 12;
  for (let a = from; a < to; a += RUN)
    for (let i = a + 1; i < Math.min(a + RUN, to); i++) {
      const v = order[i];
      const k = by[v];
      let j = i;
      while (j > a && by[order[j - 1]] > k) {
        order[j] = order[j - 1];
        j--;
      }
      order[j] = v;
    }
  if (n <= RUN) return;
  let src: Int32Array = order.subarray(from, to);
  let dst: Int32Array = new Int32Array(n);
  for (let w = RUN; w < n; w *= 2) {
    for (let a = 0; a < n; a += 2 * w) {
      const mid = Math.min(a + w, n);
      const end = Math.min(a + 2 * w, n);
      // two runs already in order one after the other
      if (mid === end || by[src[mid - 1]] <= by[src[mid]]) {
        dst.set(src.subarray(a, end), a);
        continue;
      }
      let i = a;
      let j = mid;
      for (let k = a; k < end; k++) dst[k] = j >= end || (i < mid && by[src[i]] <= by[src[j]]) ? src[i++] : src[j++];
    }
    [src, dst] = [dst, src];
  }
  if (src.buffer !== order.buffer) order.set(src, from);
}

/** The places in `of` that hold each value from 0 to before `n`: those of `v` are `listed` from `from[v]` to before `from[v + 1]`, in order. */
export function listBy(of: Int32Array, n: number): [from: Int32Array, listed: Int32Array] {
  const from = new Int32Array(n + 1);
  for (const v of of) from[v + 1]++;
  for (let v = 0; v < n; v++) from[v + 1] += from[v];
  const next = from.slice();
  const listed = new Int32Array(of.length);
  for (let i = 0; i < of.length; i++) listed[next[of[i]]++] = i;
  return [from, listed];
}

/** A set of whole numbers from 0 to before `n`, as bits: the next one before or after a number is found in a few steps. */
export class Ranks {
  private readonly bits: Uint32Array;
  /** Which words of `bits` have any. */
  private readonly words: Uint32Array;

  constructor(n: number) {
    this.bits = new Uint32Array((n >> 5) + 1);
    this.words = new Uint32Array((n >> 10) + 1);
  }

  add(r: number): void {
    this.bits[r >> 5] |= 1 << (r & 31);
    this.words[r >> 10] |= 1 << ((r >> 5) & 31);
  }

  remove(r: number): void {
    this.bits[r >> 5] &= ~(1 << (r & 31));
    if (!this.bits[r >> 5]) this.words[r >> 10] &= ~(1 << ((r >> 5) & 31));
  }

  /** The greatest below `r`; -1: none. */
  before(r: number): number {
    let w = r >> 5;
    let found = this.bits[w] & ((1 << (r & 31)) - 1);
    if (!found) {
      let v = w >> 5;
      let word = this.words[v] & ((1 << (w & 31)) - 1);
      while (!word && v > 0) word = this.words[--v];
      if (!word) return -1;
      w = 32 * v + 31 - Math.clz32(word);
      found = this.bits[w];
    }
    return 32 * w + 31 - Math.clz32(found);
  }

  /** The least above `r`; -1: none. */
  after(r: number): number {
    let w = r >> 5;
    let found = this.bits[w] & ~((2 << (r & 31)) - 1);
    if (!found) {
      let v = w >> 5;
      let word = this.words[v] & ~((2 << (w & 31)) - 1);
      while (!word && v < this.words.length - 1) word = this.words[++v];
      if (!word) return -1;
      w = 32 * v + 31 - Math.clz32(word & -word);
      found = this.bits[w];
    }
    return 32 * w + 31 - Math.clz32(found & -found);
  }
}
