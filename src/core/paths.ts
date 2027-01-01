/**
 * Paths that tools print, matched with the paths of the workspace. A tool prints the folder it works in as the
 * system resolves it (macOS's /var is /private/var; any folder reached through a link) and, on Windows, often with
 * forward slashes; the workspace is known by the path it was opened with. Node-only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { push } from '../shared/table';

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

/** An absolute path in an argument, after the option it is given to: `/ws/src`, `-I/ws/inc`, `--sysroot=/ws/sys`. */
const PATH_ARGUMENT = /^(-[\w-]*?=?)?((?:[A-Za-z]:)?[\\/].*)$/s;

/** The same for the arguments of a command that a build system wrote: paths under `base` as `base` spells them. */
export function argumentsUnder(base: string): (args: readonly string[]) => string[] {
  const [own, real] = [path.resolve(base), realPath(base)];
  if (own === real) return (args) => [...args];
  return (args) =>
    args.map((arg) => {
      const [, option = '', file] = PATH_ARGUMENT.exec(arg) ?? [];
      const rel = file === undefined ? undefined : inside(real, file);
      return rel === undefined ? arg : option + path.join(own, rel);
    });
}

/**
 * The graph path of a file that a tool names. Most name it as the workspace does, by `relOf`. Others write where its
 * links lead, or other letters than its own (gcc before 13 on Windows writes headers small): then it is the one of `files`
 * that is the same file on disk.
 */
export function namedByTools(files: readonly { abs: string; rel: string }[], relOf: (abs: string) => string | undefined): (abs: string) => string | undefined {
  let known: { rels: Set<string>; named: Map<string, { abs: string; rel: string }[]> } | undefined;
  const look = () => {
    const [rels, named] = [new Set<string>(), new Map<string, { abs: string; rel: string }[]>()];
    for (const f of files) {
      rels.add(f.rel);
      push(named, alike(path.basename(f.abs)), f);
    }
    return { rels, named };
  };
  const found = new Map<string, string | undefined>();
  return (abs) => {
    if (found.has(abs)) return found.get(abs);
    known ??= look();
    let rel = relOf(abs);
    if (rel === undefined || !known.rels.has(rel)) {
      const real = realPath(abs);
      rel = known.named.get(alike(path.basename(abs)))?.find((f) => realPath(f.abs) === real)?.rel ?? rel;
    }
    found.set(abs, rel);
    return rel;
  };
}
