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
