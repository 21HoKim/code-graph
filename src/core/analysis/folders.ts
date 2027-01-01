/**
 * The folders of a workspace that hold source code, for picking one to show alone (the sidebar's folder box, the
 * view's folder picker). Paths are workspace paths with `/` separators, as in the graph; '' is the workspace itself.
 *
 * Language-neutral: a folder counts whatever its files' language is (C, C++, Python, or one added later), so a new
 * language needs nothing here.
 */
import { isUnder } from './partial';

export interface SourceFolder {
  /** Workspace path of the folder. */
  path: string;
  /** Source files inside it, at any depth. */
  files: number;
}

/** Every folder holding a source file at any depth, with how many it holds, in path order. */
export function sourceFolders(files: Iterable<string>): SourceFolder[] {
  const count = new Map<string, number>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      count.set(dir, (count.get(dir) ?? 0) + 1);
    }
  }
  return [...count].map(([path, n]) => ({ path, files: n })).sort((a, b) => a.path.localeCompare(b.path));
}

/** The folders directly inside `parent` ('' = the workspace's top folders). */
export function childFolders(folders: readonly SourceFolder[], parent: string): SourceFolder[] {
  const depth = parent === '' ? 0 : parent.split('/').length;
  return folders.filter((f) => f.path !== parent && isUnder(f.path, parent) && f.path.split('/').length === depth + 1);
}

/**
 * Folders matching what was typed, best first: those whose path starts with it, then those with a name starting with
 * it, then any containing it; case is ignored. An empty query gives the top folders.
 */
export function matchFolders(folders: readonly SourceFolder[], query: string, limit: number): SourceFolder[] {
  const q = normalizeFolder(query).toLowerCase();
  if (!q) return childFolders(folders, '').slice(0, limit);
  const rank = (f: SourceFolder): number => {
    const p = f.path.toLowerCase();
    if (p.startsWith(q)) return 0;
    if (p.split('/').some((part) => part.startsWith(q))) return 1;
    return p.includes(q) ? 2 : -1;
  };
  return folders
    .map((f) => ({ f, r: rank(f) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.f.path.length - b.f.path.length || a.f.path.localeCompare(b.f.path))
    .slice(0, limit)
    .map((x) => x.f);
}

/**
 * A folder as typed, made a workspace path: `\` becomes `/`, `./` and slashes at either end go, and a path given in
 * full under `root` (the workspace folder on disk) is made relative to it. A path outside the workspace stays as
 * typed (it then matches no folder).
 */
export function normalizeFolder(text: string, root?: string): string {
  let p = text.trim().replace(/\\/g, '/');
  if (root) {
    const r = root.replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '');
    const fold = /^[a-z]:/i.test(r); // Windows drive paths ignore case
    const head = p.slice(0, r.length);
    if ((fold ? head.toLowerCase() === r.toLowerCase() : head === r) && (p.length === r.length || p[r.length] === '/')) p = p.slice(r.length);
  }
  p = p.replace(/^(\.\/)+/, '').replace(/^\/+|(?<!\/)\/+$/g, '').replace(/\/{2,}/g, '/');
  return p === '.' ? '' : p;
}
