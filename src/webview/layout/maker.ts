/**
 * Lays out in a web worker (worker.ts), so that the page stays free while a large view is laid out; where none can run,
 * the same scripts do it on the page, a few milliseconds at a time. ELK's script comes with the page (a demo page), lies
 * next to it (the extension), or comes from a CDN (the hosted demo page, which carries only CodeGraph's own code).
 */
import type { ElkScript } from './elk';
import type { Maker } from './layouts';
import type { Answer } from './queue';
import type { LayoutScope, News } from './worker';
import WORKER from './worker?worker';

/** How long the worker may take to start (ms), ELK's script fetched and read. */
const START_MS = 15_000;

/** A script: its text, or where it is. */
type Script = { text: string } | { url: string };

async function elkScript(): Promise<Script> {
  const { elkCdn, elkWorker } = document.body.dataset;
  if (elkCdn) return { url: `${elkCdn}elk-worker.min.js` };
  const inline = document.getElementById('elk-worker-src')?.textContent;
  return { text: inline ? inline : await (await fetch(elkWorker!)).text() };
}

/** Lays out what it is told to, wherever it can. */
export const startMaker: Maker = async (hear) => {
  const elk = await elkScript();
  // tests of the way without a worker
  if (!(window as unknown as { CODE_GRAPH_LAY_OUT_ON_PAGE?: boolean }).CODE_GRAPH_LAY_OUT_ON_PAGE)
    try {
      return await inWorker(elk, hear);
    } catch (err) {
      console.warn('[CodeGraph] laying out on the page: no worker', err);
    }
  return onPage(elk, hear);
};

async function inWorker(elk: Script, hear: (a: Answer) => void): ReturnType<Maker> {
  // ELK hands out what it has as a module does, and our worker finds it there
  const code = ['var module = { exports: {} }, exports = module.exports;\n', 'text' in elk ? elk.text : `importScripts(${JSON.stringify(elk.url)});`, '\n', WORKER];
  const url = URL.createObjectURL(new Blob(code, { type: 'application/javascript' }));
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
}

/** The same two scripts on the page. */
async function onPage(elk: Script, hear: (a: Answer) => void): ReturnType<Maker> {
  const page = window as unknown as { module?: { exports: ElkScript }; exports?: unknown; layoutScope?: LayoutScope };
  const module = { exports: {} as ElkScript };
  const scope: LayoutScope = { module, onmessage: null, postMessage: (news) => 'id' in news && hear(news) };
  page.module = module;
  page.exports = module.exports;
  await run(elk);
  delete page.module;
  delete page.exports;
  page.layoutScope = scope;
  await run({ text: WORKER });
  delete page.layoutScope;
  return (m) => scope.onmessage!({ data: m });
}

/** Runs a script on the page. */
async function run(script: Script): Promise<void> {
  const s = document.createElement('script');
  const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce;
  if (nonce) s.nonce = nonce;
  if ('text' in script) {
    s.textContent = script.text;
    // one with its text in it has run once it is on the page
    document.head.append(s);
    return;
  }
  await new Promise<void>((done, failed) => {
    s.onload = () => done();
    s.onerror = () => failed(new Error(`${script.url} could not be loaded`));
    s.src = script.url;
    document.head.append(s);
  });
}
