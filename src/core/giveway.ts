/**
 * When a thread of Node's goes on with long work (shared/slices.ts): between everything else it has to do. So the
 * workspace's thread (core/workspace/) answers a save while a program is made ready to run, or its trace is read. The
 * page has its own way: webview/giveway.ts.
 */
import { always, inSlicesOf } from '../shared/slices';

/** Goes on once what is due has been seen to. */
export const giveWay = (): Promise<void> => new Promise((goOn) => setImmediate(goOn));

/** Does work a few milliseconds at a time; when it is no longer `wanted`, it comes to nothing. */
export async function inSlices<T>(work: Generator<void, T>): Promise<T>;
export async function inSlices<T>(work: Generator<void, T>, wanted: () => boolean): Promise<T | undefined>;
export async function inSlices<T>(work: Generator<void, T>, wanted = always): Promise<T | undefined> {
  return inSlicesOf(work, giveWay, wanted);
}
