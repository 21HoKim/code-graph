/**
 * Canvases drawn off the page's thread: by a painter in a web worker, the canvases handed over to it, or, where none
 * can run (no OffscreenCanvas, a worker refused or failed), by the same painter on the page. Whoever draws is told
 * the same messages, so the views built on it (flow.ts, scene/scene.ts) do not care which it is.
 */

/** A message to a painter: `t` says what about; one with an `id` is answered. */
export interface Message {
  t: string;
  id?: number;
}

/** Does what a message says; for one that asks, the answer. */
export type Painter<M extends Message> = (m: M) => unknown;

export interface Offer<M extends Message, News> {
  /** what is drawn, for the console */
  name: string;
  /** the worker's code (scripts/build.mjs puts it in the page's script); its last word is `serve` */
  script: string;
  /** the painter on the page, where there is no worker; `say` as `hear` below */
  onPage: (canvases: HTMLCanvasElement[], say: (news: News) => void) => Painter<M>;
  /** everything a painter that takes over has to be told, in order */
  recall: () => M[];
  /** what a painter says without being asked */
  hear?: (news: News) => void;
}

export class OffPage<M extends Message, News = never> {
  private worker?: Worker;
  private painter?: Painter<M>;
  private asked = new Map<number, (answer: unknown) => void>();
  private asks = 0;

  constructor(
    /** On the page: others once the page has taken over. */
    public canvases: HTMLCanvasElement[],
    private offer: Offer<M, News>,
  ) {
    this.worker = this.start();
    if (!this.worker) this.painter = this.here();
  }

  /** The painter on the page. */
  private here(): Painter<M> {
    return this.offer.onPage(this.canvases, (news) => this.offer.hear?.(news));
  }

  /** Whether a worker draws (else the page does). */
  get inWorker(): boolean {
    return !!this.worker;
  }

  tell(m: M): void {
    if (this.worker) this.worker.postMessage(m);
    else this.painter?.(m);
  }

  /** Asks for something (tests): the answer, undefined when the one asked failed. */
  async ask<T>(m: M): Promise<T | undefined> {
    if (!this.worker) return (await this.painter?.(m)) as T | undefined;
    const id = ++this.asks;
    return new Promise((done) => {
      this.asked.set(id, done as (a: unknown) => void);
      this.worker!.postMessage({ ...m, id });
    });
  }

  private start(): Worker | undefined {
    const { name, script } = this.offer;
    if (typeof script !== 'string' || !script || typeof Worker !== 'function' || typeof this.canvases[0].transferControlToOffscreen !== 'function') return undefined;
    // tests of the way without a worker
    if ((window as unknown as { CODE_GRAPH_DRAW_ON_PAGE?: boolean }).CODE_GRAPH_DRAW_ON_PAGE) return undefined;
    let worker: Worker;
    try {
      worker = new Worker(URL.createObjectURL(new Blob([script], { type: 'application/javascript' })));
    } catch (err) {
      console.warn(`[CodeGraph] ${name} drawn on the page: no worker`, err);
      return undefined;
    }
    worker.onmessage = ({ data }: MessageEvent<{ id: number; answer: unknown } | { news: News }>) => {
      if ('news' in data) {
        // (said just before the page took over: of canvases no longer there)
        if (this.worker === worker) this.offer.hear?.(data.news);
        return;
      }
      this.asked.get(data.id)?.(data.answer);
      this.asked.delete(data.id);
    };
    worker.onerror = (e) => this.takeOver(e.message);
    try {
      const canvases = this.canvases.map((c) => c.transferControlToOffscreen());
      worker.postMessage({ t: 'init', canvases }, canvases);
    } catch (err) {
      worker.terminate();
      // a canvas may be handed over already: the page draws on new ones
      queueMicrotask(() => this.takeOver(err));
    }
    return worker;
  }

  /** The worker failed: the page draws on new canvases, told all there is to know. */
  private takeOver(err: unknown): void {
    if (!this.worker) return;
    console.warn(`[CodeGraph] ${this.offer.name} drawn on the page: the worker failed`, err);
    this.worker.terminate();
    this.worker = undefined;
    for (const answer of this.asked.values()) answer(undefined);
    this.asked.clear();
    this.canvases = this.canvases.map((c) => {
      const fresh = c.cloneNode(false) as HTMLCanvasElement;
      c.replaceWith(fresh);
      return fresh;
    });
    this.painter = this.here();
    for (const m of this.offer.recall()) this.painter(m);
  }
}

interface WorkerScope {
  onmessage: ((e: MessageEvent<Message & { canvases?: OffscreenCanvas[] }>) => void) | null;
  postMessage(m: unknown): void;
}

/** In the worker: `make` gives the painter of the canvases handed over; every message goes to it, every answer back. */
export function serve<M extends Message, News = never>(make: (canvases: OffscreenCanvas[], say: (news: News) => void) => Painter<M>): void {
  const scope = self as unknown as WorkerScope;
  let painter: Painter<M> | undefined;
  scope.onmessage = ({ data }) => {
    if (data.t === 'init') {
      painter = make(data.canvases!, (news) => scope.postMessage({ news }));
      return;
    }
    const answer = painter?.(data as unknown as M);
    if (data.id !== undefined) void Promise.resolve(answer).then((a) => scope.postMessage({ id: data.id, answer: a }));
  };
}
