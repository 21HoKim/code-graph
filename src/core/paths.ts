/**
 * Paths that tools print, matched with the paths of the workspace. A tool prints the folder it works in as the
 * system resolves it (macOS's /var is /private/var; any folder reached through a link) and, on Windows, often with
 * forward slashes; the workspace is known by the path it was opened with. Node-only.
 */
import * as fs from 'fs';
import * as path from 'path';

/** A path with its links resolved, or the path itself when it cannot be read. */
export function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** `p` relative to `base` when it is inside it (or is it: ''), undefined otherwise. */
export function inside(base: string, p: string): string | undefined {
  const rel = path.relative(base, p);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ? undefined : rel;
}

/** As file systems know a path that do not tell `Shape.h` from `shape.h`. */
export const alike = (file: string): string => file.toLowerCase();

/** Files under `root` by their paths in the graph, written with `/` on every system; undefined for a file elsewhere. */
export function relativeTo(root: string): (abs: string) => string | undefined {
  return (abs) => inside(root, abs)?.split(path.sep).join('/');
}

/**
 * Spells a path a tool printed as `base` spells it, when it is inside `base` by either spelling: the same folder by
 * the same string, wherever paths are compared. A path elsewhere comes back resolved against the current folder.
 */
export function spelledUnder(base: string): (p: string) => string {
  const bases = [...new Set([path.resolve(base), realPath(base)])];
  return (p) => {
    const abs = path.resolve(p);
    for (const b of bases) {
      const rel = inside(b, abs);
      if (rel !== undefined) return rel ? path.join(bases[0], rel) : bases[0];
    }
    return abs;
  };
}
