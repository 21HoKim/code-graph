/**
 * The functions of a program that is built with probes (C and C++). Its probes call them by number, and so does all that
 * its runtime writes. A function keeps its number while its file stays as it is (tracedsources.ts): the numbers go by no
 * order, and some may be nobody's.
 */
import { push } from '../../shared/table';
import type { TraceFn } from './trace';

export class FunctionTable {
  /** Where in `fns` the function of each number is; -1 when it is nobody's. */
  readonly places: Int32Array;

  /** `fns`: in the order of the workspace's files. `numbers`: that of each, its place in the list where none are given. */
  constructor(
    readonly fns: TraceFn[],
    private readonly numbers: readonly number[] = fns.map((_, i) => i),
  ) {
    this.places = new Int32Array(numbers.reduce((most, n) => Math.max(most, n + 1), 0)).fill(-1);
    numbers.forEach((n, place) => (this.places[n] = place));
  }

  /** The entity of the function of a number; '' when it has none, or the number is nobody's. */
  entity(number: number): string {
    return this.fns[this.places[number]]?.id ?? '';
  }

  /** The numbers of the functions of each entity. */
  byEntity(): Map<string, number[]> {
    const out = new Map<string, number[]>();
    this.fns.forEach(({ id }, place) => id && push(out, id, this.numbers[place]));
    return out;
  }
}
