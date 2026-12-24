/**
 * Calls from one thread to another that read like calls of functions. What a thread can be asked is an interface, each
 * function of it taking one value and answering later:
 *
 *   interface Library {
 *     find(title: string): Promise<Book | undefined>;
 *     copy(book: Book, w?: With<Page>): Promise<void>;    // tells of each page as it goes, and can be stopped
 *     loans: Loans;                                       // a part of it: an interface of the same kind
 *   }
 *
 * One side has the object that does it (`talk(port, () => library)`), the other gets one that asks for it
 * (`talk<Library>(port, …).theirs`): the same interface, so it is all the same to who calls whether the work is done
 * here or on another thread. Both sides can ask at once, over one port: a Worker on the outside, `parentPort` in it.
 *
 * What is asked and answered is copied, as structured clones are, but for the `ArrayBuffer`s found directly in it:
 * they are handed over, whatever their size, and are empty for who sent them.
 */

/** What goes with a call besides the value: who called hears of its progress, and may stop it. */
export interface With<News = never> {
  news?: (n: News) => void;
  signal?: AbortSignal;
}

/** An interface whose functions can be called from another thread: of one value, and a `With`; and its parts. */
export type Calls<T> = { [K in keyof T]: ((ask: never, w: never) => Promise<unknown>) | Calls<T[K]> };

/** The end of a line between two threads, as Node's workers and message ports have it. */
export interface Port {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

/**
 * `id`: the number its asker gave the call. The first two go to who does it, the others come back. The name of a function
 * of a part has the part's in front (`loans.extend`).
 */
type Message =
  | { is: 'call'; id: number; name: string; ask: unknown }
  | { is: 'stop'; id: number }
  | { is: 'news'; id: number; news: unknown }
  | { is: 'answer'; id: number; answer: unknown }
  | { is: 'error'; id: number; error: Error };

interface Waiting {
  resolve(answer: unknown): void;
  reject(why: Error): void;
  news?: (n: never) => void;
}

export interface Line<Theirs> {
  /** The other side, to be asked. */
  theirs: Theirs;
  /** The other side is gone: what it was asked fails, now and from now on. */
  hangUp(why: Error): void;
}

/** `mine` makes the object that does what the other side asks for, given the other side. */
export function talk<Theirs extends Calls<Theirs>, Mine extends Calls<Mine> = Calls<object>>(port: Port, mine: (theirs: Theirs) => Mine): Line<Theirs> {
  const waiting = new Map<number, Waiting>();
  const doing = new Map<number, AbortController>();
  let last = 0;
  let gone: Error | undefined;

  const send = (m: Message, value?: unknown) => port.postMessage(m, buffersIn(value));

  const over = (id: number) => {
    const w = waiting.get(id);
    waiting.delete(id);
    return w;
  };
  const ask = (name: string, value: unknown, w: With<never> = {}) => {
    const asked = new Promise<unknown>((resolve, reject) => {
      if (gone) throw gone;
      w.signal?.throwIfAborted();
      const id = ++last;
      const stop = () => {
        send({ is: 'stop', id });
        over(id)?.reject(w.signal!.reason as Error);
      };
      const heard = () => w.signal?.removeEventListener('abort', stop);
      send({ is: 'call', id, name, ask: value }, value);
      w.signal?.addEventListener('abort', stop);
      waiting.set(id, {
        news: w.news,
        resolve: (answer) => (heard(), resolve(answer)),
        reject: (why) => (heard(), reject(why)),
      });
    });
    // who does not wait for the answer does not hear of a failure either
    asked.catch(() => undefined);
    return asked;
  };

  const answer = async (id: number, name: string, value: unknown) => {
    const stop = new AbortController();
    doing.set(id, stop);
    try {
      const w: With<unknown> = { news: (news) => send({ is: 'news', id, news }, news), signal: stop.signal };
      const said = await named(self, name)(value, w);
      send({ is: 'answer', id, answer: said }, said);
    } catch (e) {
      send({ is: 'error', id, error: e instanceof Error ? e : new Error(String(e)) });
    } finally {
      doing.delete(id);
    }
  };

  // every name is a call of the other side's, or a part of it with names of its own; not a promise, should it be awaited
  const under = (part: string): object =>
    new Proxy((value: unknown, w?: With<never>) => ask(part, value, w), { get: (_, name) => (name === 'then' ? undefined : under(part ? `${part}.${String(name)}` : String(name))) });
  const theirs = under('') as Theirs;
  const self = mine(theirs);
  port.on('message', (message) => {
    const m = message as Message;
    switch (m.is) {
      case 'call':
        void answer(m.id, m.name, m.ask);
        break;
      case 'stop':
        doing.get(m.id)?.abort();
        break;
      case 'news':
        waiting.get(m.id)?.news?.(m.news as never);
        break;
      case 'answer':
        over(m.id)?.resolve(m.answer);
        break;
      case 'error':
        over(m.id)?.reject(m.error);
        break;
    }
  });
  return {
    theirs,
    hangUp(why) {
      gone = why;
      for (const id of waiting.keys()) over(id)?.reject(why);
      for (const stop of doing.values()) stop.abort();
    },
  };
}

/** The function of this name, in the part it is of. */
function named(mine: object, name: string): (value: unknown, w: With<unknown>) => unknown {
  let of: unknown;
  let found: unknown = mine;
  for (const part of name.split('.')) {
    of = found;
    found = (of as Record<string, unknown> | undefined)?.[part];
  }
  if (typeof found !== 'function') throw new Error(`no such call: ${name}`);
  return found.bind(of) as (value: unknown, w: With<unknown>) => unknown;
}

function buffersIn(value: unknown): ArrayBuffer[] {
  const within = typeof value === 'object' && value !== null ? [value, ...Object.values(value as Record<string, unknown>)] : [];
  return [...new Set(within.filter((v) => v instanceof ArrayBuffer))];
}
