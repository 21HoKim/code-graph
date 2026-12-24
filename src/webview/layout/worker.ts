/**
 * The layout worker: lays out the sheets the page asks for (layouts.ts), so that the page stays free meanwhile. Where
 * no worker can start, maker.ts runs this on the page, with a stand-in for the worker's own scope (`layoutScope`).
 */
import { LayoutQueue, type Answer, type Ask } from './queue';

/** What the page hears: that all is ready, then one answer after the other. */
export type News = { ready: true } | Answer;

export interface LayoutScope {
  onmessage: ((e: { data: Ask }) => void) | null;
  postMessage(m: News, transfer?: Transferable[]): void;
}

const scope = (self as unknown as { layoutScope?: LayoutScope }).layoutScope ?? (self as unknown as LayoutScope);

/** A message to itself comes after those the page has sent, and sooner than any timer. */
const turn = new MessageChannel();
let goOn: (() => void) | undefined;
turn.port1.onmessage = () => goOn?.();

const queue = new LayoutQueue(
  (a) => scope.postMessage(a, 'laid' in a ? [a.laid.boxes.buffer, a.laid.first.buffer, a.laid.points.buffer] : []),
  (next) => {
    goOn = next;
    turn.port2.postMessage(0);
  },
);
scope.onmessage = (e) => queue.tell(e.data);
scope.postMessage({ ready: true });
