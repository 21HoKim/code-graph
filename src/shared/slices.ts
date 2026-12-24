/**
 * Long work done in slices: a generator that gives way every so often (`yield`), so that whoever runs it can stop when
 * something else is due and go on later.
 */

/** Goes on to the end at once. */
export function atOnce<T>(slices: Generator<void, T>): T {
  for (;;) {
    const step = slices.next();
    if (step.done) return step.value;
  }
}

/** Work whose result is kept: whoever asks for it goes on with it where it stands, and has it at once when it is done. */
export class Shared<T> {
  /** What it came to: the result, or the error thrown again. */
  private end?: () => T;
  /** `work` is let go of when it is done: a generator holds all it was given as long as it is there. */
  constructor(private work: Generator<void, T> | undefined) {}

  *get(): Generator<void, T> {
    while (this.work) {
      try {
        const step = this.work.next();
        if (step.done) {
          const { value } = step;
          this.end = () => value;
        }
      } catch (err) {
        this.end = () => {
          throw err;
        };
      }
      if (this.end) this.work = undefined;
      else yield;
    }
    return this.end!();
  }
}

/**
 * Work about an object, done once for each and kept as long as the object is. Where it depends on something more (`by`),
 * it is kept for what that was last.
 */
export function onceFor<K extends object, T, By = void>(work: (about: K, by: By) => Generator<void, T>, alike: (a: By, b: By) => boolean = Object.is): (about: K, by: By) => Generator<void, T> {
  const known = new WeakMap<K, { by: By; made: Shared<T> }>();
  return (about, by) => {
    let last = known.get(about);
    if (!last || !alike(last.by, by)) known.set(about, (last = { by, made: new Shared(work(about, by)) }));
    return last.made.get();
  };
}
