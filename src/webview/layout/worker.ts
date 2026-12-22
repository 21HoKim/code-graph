/**
 * The layout worker: lays out the sheets the page asks for (layouts.ts), so that the page stays free meanwhile. ELK's
 * script runs before this one in the same place, and leaves what it hands out in `module.exports`. Where no worker can
 * start, maker.ts runs both on the page, with a stand-in for the worker's own scope (`layoutScope`).
 */
import { elkOf, type ElkScript } from './elk';
import { Placer } from './place';
import { LayoutQueue, type Answer, type Ask } from './queue';

/** What the page hears: that all is ready, then one answer after the other. */
export type News = { ready: true } | Answer;

export interface LayoutScope {
  module: { exports: ElkScript };
  onmessage: ((e: { data: Ask }) => void) | null;
  postMessage(m: News, transfer?: Transferable[]): void;
}

const scope = (self as unknown as { layoutScope?: LayoutScope }).layoutScope ?? (self as unknown as LayoutScope);

/** A message to itself comes after those the page has sent, and sooner than any timer. */
const turn = new MessageChannel();
let goOn: (() => void) | undefined;
turn.port1.onmessage = () => goOn?.();

const queue = new LayoutQueue(
  new Placer(elkOf(scope.module.exports)),
  (a) => scope.postMessage(a, 'laid' in a ? [a.laid.boxes.buffer, a.laid.first.buffer, a.laid.points.buffer] : []),
  (next) => {
    goOn = next;
    turn.port2.postMessage(0);
  },
);
scope.onmessage = (e) => queue.tell(e.data);
scope.postMessage({ ready: true });
