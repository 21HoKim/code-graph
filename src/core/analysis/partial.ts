/**
 * Partial analysis: a workspace with more source files than CodeGraph analyzes at once (`codeGraph.maxFiles`, CLI
 * `--max-files`) is analyzed a part at a time. The folders picked are parsed in full, together with the files they
 * include or import (their dependencies), so that calls into those resolve; every other file is known by its path
 * only. The view draws those as folder and file blocks marked "not analyzed", analyzed when opened.
 *
 * Paths are workspace-relative, as in the graph. Pure functions, no file system: shared by the extension host, the
 * command line and the view.
 */

/** A path as the graph writes it: forward slashes, no `./` in front, no `/` at the end ('' for the workspace). */
export function normalizePath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/(?<!\/)\/+$/, '')
    .replace(/^\.$/, '');
}

/** Whether `file` is `p` itself or inside the folder `p` ('' is the whole workspace). */
export function isUnder(file: string, p: string): boolean {
  return p === '' || file === p || (file.length > p.length && file.startsWith(p) && file[p.length] === '/');
}

/**
 * `paths` with `p` added as the most recent one: paths inside `p` are left out (it covers them), and a path that
 * already covers `p` moves to the end instead.
 */
export function addPath(paths: readonly string[], p: string): string[] {
  const q = normalizePath(p);
  const covering = paths.find((x) => isUnder(q, x));
  if (covering !== undefined) return [...paths.filter((x) => x !== covering), covering];
  return [...paths.filter((x) => !isUnder(x, q)), q];
}

/** `paths` with `file` among what they hold: its folder is added when its files fit under `limit`, else the file alone. */
export function pathsWith(paths: readonly string[], file: string, all: readonly { rel: string }[], limit: number): readonly string[] {
  if (paths.some((p) => isUnder(file, p)) || !all.some((f) => f.rel === file)) return paths;
  const dir = file.slice(0, Math.max(0, file.lastIndexOf('/')));
  return addPath(paths, dir && all.filter((f) => isUnder(f.rel, dir)).length <= limit ? dir : file);
}

export interface PartialPlan<T> {
  /** Files under the paths kept. */
  files: T[];
  /** The paths kept, oldest first. */
  paths: string[];
  /** Paths left out: older ones that no longer fit, and any with more files than the limit by itself. */
  dropped: string[];
}

/**
 * The paths to analyze among `paths` (the most recent last): newest first, as long as their files fit under
 * `limit` together. A path with more files than the limit by itself is left out (a folder inside it fits); once one
 * does not fit next to the newer ones, it and every older path are left out. A path with no files is forgotten.
 */
export function planPartial<T extends { rel: string }>(all: readonly T[], paths: readonly string[], limit: number): PartialPlan<T> {
  let list: string[] = [];
  for (const p of paths) list = addPath(list, p);
  const kept: string[] = [];
  const dropped: string[] = [];
  const taken = new Set<T>();
  let full = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const p = list[i];
    const under = all.filter((f) => isUnder(f.rel, p));
    if (!under.length) continue;
    if (full || under.length > limit || taken.size + under.length > limit) {
      if (under.length <= limit) full = true;
      dropped.unshift(p);
      continue;
    }
    kept.unshift(p);
    for (const f of under) taken.add(f);
  }
  return { files: all.filter((f) => taken.has(f)), paths: kept, dropped };
}

/**
 * The files outside `analyzed` that analyzed files include or import (`deps`: file → the files it includes or
 * imports), the most used first, at most `max` of them.
 */
export function dependenciesOf(deps: ReadonlyMap<string, readonly string[]>, analyzed: ReadonlySet<string>, max: number): string[] {
  const uses = new Map<string, number>();
  for (const [from, list] of deps) {
    if (!analyzed.has(from)) continue;
    for (const to of list) if (!analyzed.has(to)) uses.set(to, (uses.get(to) ?? 0) + 1);
  }
  return [...uses]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, Math.max(0, max))
    .map(([p]) => p);
}
