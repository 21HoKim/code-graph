/**
 * Lays out in a web worker (worker.ts), so that the page stays free while a large view is laid out; where none can run,
 * the same script does it on the page, a few milliseconds at a time.
 */
import type { Maker } from './layouts';
import type { LayoutScope, News } from './worker';
import WORKER from './worker?worker';

/** How long the worker may take to start (ms). */
const START_MS = 15_000;

/** Lays out what it is told to, wherever it can. */
export const startMaker: Maker = async (hear) => {
  // tests of the way without a worker
  if (!(window as unknown as { CODE_GRAPH_LAY_OUT_ON_PAGE?: boolean }).CODE_GRAPH_LAY_OUT_ON_PAGE)
    try {
      return await inWorker(hear);
    } catch (err) {
      console.warn('[CodeGraph] laying out on the page: no worker', err);
    }
  return onPage(hear);
};

const inWorker: Maker = async (hear) => {
  const url = URL.createObjectURL(new Blob([WORKER], { type: 'application/javascript' }));
  const worker = new Worker(url);
  try {
    await new Promise<void>((ready, failed) => {
      const late = setTimeout(() => failed(new Error('it did not start in time')), START_MS);
      worker.onmessage = () => {
        clearTimeout(late);
        ready();
      };
      worker.onerror = (e) => {
        clearTimeout(late);
        failed(new Error(e.message || 'it did not start'));
      };
    });
  } catch (err) {
    worker.terminate();
    throw err;
  } finally {
    URL.revokeObjectURL(url);
  }
  worker.onerror = null;
  worker.onmessage = (e: MessageEvent<News>) => {
    if ('id' in e.data) hear(e.data);
  };
  return (m) => worker.postMessage(m);
};

/** The same script on the page, which finds what stands for the worker's own scope there. */
const onPage: Maker = async (hear) => {
  const page = window as unknown as { layoutScope?: LayoutScope };
  const scope: LayoutScope = { onmessage: null, postMessage: (news) => 'id' in news && hear(news) };
  page.layoutScope = scope;
  const script = document.createElement('script');
  const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce;
  if (nonce) script.nonce = nonce;
  script.textContent = WORKER;
  // one with its text in it has run once it is on the page
  document.head.append(script);
  delete page.layoutScope;
  return (m) => scope.onmessage!({ data: m });
};
