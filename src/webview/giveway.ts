/**
 * When the page goes on with long work (shared/slices.ts): between everything else it has to do. Work that is waited for
 * lets input, frames and messages go first every few milliseconds (`inSlices`), work done ahead goes on only while there
 * is nothing else to do (`whenIdle`). So the page answers at once, however large the workspace is.
 */

/** How long work goes on before it gives way (ms): a frame has 8 on a fast screen, and needs some of them for itself. */
const SLICE_MS = 5;

const always = (): boolean => true;

/** Goes on once what is due has been seen to; in the background, once there is nothing else to do. */
const giveWay = (priority: TaskPriority): Promise<void> =>
  new Promise((goOn) => {
    // (a timer waits 4 ms, once a few have followed each other)
    if (typeof scheduler === 'undefined') setTimeout(goOn);
    else void scheduler.postTask(goOn, { priority });
  });

async function slices<T>(work: Generator<void, T>, wanted: () => boolean, priority: TaskPriority): Promise<T | undefined> {
  for (;;) {
    const until = performance.now() + SLICE_MS;
    do {
      const step = work.next();
      if (step.done) return step.value;
    } while (performance.now() < until);
    await giveWay(priority);
    if (!wanted()) return undefined;
  }
}

/**
 * Does work that is waited for. The first slice is done at once, so little work is done when this returns; the rest goes
 * on as long as it is `wanted`, and else comes to nothing.
 */
export const inSlices = <T>(work: Generator<void, T>, wanted = always): Promise<T | undefined> => slices(work, wanted, 'user-visible');

/** Does work ahead of being asked for it, as long as it is `wanted`. */
export async function whenIdle<T>(work: Generator<void, T>, wanted = always): Promise<T | undefined> {
  await giveWay('background');
  return wanted() ? slices(work, wanted, 'background') : undefined;
}

/** Takes in one after the other, in slices: what comes while one is taken in waits for its turn. */
export function inTurn<T>(take: (one: T) => Generator<void, void>): (one: T) => void {
  const waiting: T[] = [];
  let busy = false;
  const start = async () => {
    busy = true;
    for (let one = waiting.shift(); one !== undefined; one = waiting.shift()) {
      try {
        await inSlices(take(one));
      } catch (err) {
        // (said, as an error in a listener is, and the next one does not suffer from it)
        console.error(err);
      }
    }
    busy = false;
  };
  return (one) => {
    waiting.push(one);
    if (!busy) void start();
  };
}
