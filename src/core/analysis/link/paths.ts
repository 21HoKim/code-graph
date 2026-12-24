/** Paths of the workspace's files, as they are written in the facts: from its folder, with `/`. */

export function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/** The name of a file without its folder and ending. */
export function stemOf(p: string): string {
  const b = p.slice(p.lastIndexOf('/') + 1);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(0, i) : b;
}

/** `b` as written in folder `a`: `net` and `../util/log.h` make `util/log.h`. */
export function joinNorm(a: string, b: string): string {
  const out: string[] = [];
  for (const part of (a ? a + '/' + b : b).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/**
 * Things of one name in many folders (every project of a workspace has its `util.h`), of which the one nearest to a
 * file is asked for: that whose path has the longest beginning in common with the file's, the first of equals. In the
 * order of their paths the nearest are next to where the file itself would be, so not all of them are compared.
 */
export class Nearest<T> {
  /** In the order of their paths, each with its place among `all`. */
  private inOrder: { path: string; at: number }[];
  /** The beginning of a path → the first of those that have it. */
  private first = new Map<string, number>();

  constructor(
    private all: readonly T[],
    pathOf: (x: T) => string,
  ) {
    this.inOrder = all.map((x, at) => ({ path: pathOf(x), at })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  to(file: string): T {
    const { all, inOrder } = this;
    if (all.length === 1) return all[0];
    let [next, end] = [0, inOrder.length];
    while (next < end) {
      const mid = (next + end) >> 1;
      if (inOrder[mid].path < file) next = mid + 1;
      else end = mid;
    }
    const shared = Math.max(inCommon(inOrder[next - 1]?.path, file), inCommon(inOrder[next]?.path, file));
    const beginning = file.slice(0, shared);
    let at = this.first.get(beginning);
    if (at === undefined) {
      at = Infinity;
      for (let i = next; i < inOrder.length && inOrder[i].path.startsWith(beginning); i++) at = Math.min(at, inOrder[i].at);
      for (let i = next - 1; i >= 0 && inOrder[i].path.startsWith(beginning); i--) at = Math.min(at, inOrder[i].at);
      this.first.set(beginning, at);
    }
    return all[at];
  }
}

/** How many characters two paths have in common from their beginning. */
function inCommon(a: string | undefined, b: string): number {
  if (a === undefined) return -1;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}
