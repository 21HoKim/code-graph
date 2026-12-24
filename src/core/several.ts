/** Several things under way at a time: compilers, questions to a language server. Node-only. */
import * as os from 'os';
import { always } from '../shared/slices';

/** This many processes keep the machine busy; more than eight are not worth the memory they take. */
export const PROCESSES = Math.max(1, Math.min(os.cpus().length, 8));

/**
 * Does `work` for each of `all`, in their order and `atATime` at a time, as long as it is `wanted`. Once one has failed no
 * other is begun; that is thrown when those under way are over, so nothing goes on behind the caller's back.
 */
export async function several<T>(all: Iterable<T>, atATime: number, work: (one: T) => Promise<unknown>, wanted = always): Promise<void> {
  const rest = all[Symbol.iterator]();
  const failures: unknown[] = [];
  const some = async () => {
    while (!failures.length && wanted()) {
      const next = rest.next();
      if (next.done) return;
      try {
        await work(next.value);
      } catch (e) {
        failures.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: atATime }, some));
  if (failures.length) throw failures[0];
}
