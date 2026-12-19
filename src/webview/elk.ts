/**
 * The ELK layout engine for the view: in a web worker made from the bundled worker source, or, on the hosted demo
 * page, from a CDN; on the main thread when no worker can start.
 */
import ELK from 'elkjs/lib/elk-api.js';
import type { ElkLike } from './layout';

type ElkCtor = new (o: object) => ElkLike & { knownLayoutAlgorithms(): Promise<unknown> };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('ELK worker timeout')), ms))]);
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('failed to load ' + src));
    document.head.appendChild(s);
  });
}

/** Hosted demo page: ELK comes from a CDN (the page itself only carries CodeGraph's code). */
async function createElkFromCdn(base: string): Promise<ElkLike> {
  try {
    const boot = `importScripts(${JSON.stringify(base + 'elk-worker.min.js')});`;
    const blobUrl = URL.createObjectURL(new Blob([boot], { type: 'application/javascript' }));
    const elk = new (ELK as unknown as ElkCtor)({ workerFactory: () => new Worker(blobUrl) });
    await withTimeout(elk.knownLayoutAlgorithms(), 15000);
    return elk;
  } catch (err) {
    console.warn('[CodeGraph] CDN worker unavailable, laying out on the main thread', err);
    await loadScript(base + 'elk.bundled.js');
    const Global = (window as unknown as { ELK: new () => ElkLike }).ELK;
    return new Global();
  }
}

export async function createElk(): Promise<ElkLike> {
  if (document.body.dataset.elkCdn) return createElkFromCdn(document.body.dataset.elkCdn);
  const inline = document.getElementById('elk-worker-src');
  const url = document.body.dataset.elkWorker;
  let code = inline?.textContent ?? undefined;
  try {
    if (!code && url) code = await (await fetch(url)).text();
    if (!code) throw new Error('no ELK worker source');
    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    const elk = new (ELK as unknown as ElkCtor)({ workerFactory: () => new Worker(blobUrl) });
    await withTimeout(elk.knownLayoutAlgorithms(), 5000);
    return elk;
  } catch (err) {
    console.warn('[CodeGraph] ELK web worker unavailable, laying out on the main thread', err);
    const shim = window as unknown as { module?: { exports: Record<string, unknown> } };
    shim.module = { exports: {} };
    await new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      const nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce;
      if (nonce) s.nonce = nonce;
      if (code) s.textContent = code;
      else s.src = url!;
      s.onload = () => resolve();
      s.onerror = reject;
      document.head.appendChild(s);
      if (code) resolve();
    });
    const FakeWorker = shim.module!.exports.Worker as new (u?: string) => Worker;
    return new (ELK as unknown as new (o: object) => ElkLike)({ workerFactory: () => new FakeWorker() });
  }
}
