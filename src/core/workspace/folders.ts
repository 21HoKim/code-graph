/**
 * The folders a workspace is made of, and its files' paths in the graph: relative to their folder, written with `/` on
 * every system, and with the folder's name in front where the workspace has several.
 */
import * as path from 'path';
import { inside } from '../paths';

export interface Folder {
  abs: string;
  /** What its files' paths in the graph begin with: `name/`, or '' for the only folder. */
  prefix: string;
}

export class Folders {
  /** The innermost first: a file is the folder's that is closest to it. */
  private readonly inner: readonly (Folder & { start: string })[];

  constructor(readonly list: readonly Folder[]) {
    this.inner = list
      .map((f) => ({ ...f, start: f.abs.endsWith(path.sep) ? f.abs : f.abs + path.sep }))
      .sort((a, b) => b.start.length - a.start.length);
  }

  /** The folder whose build and project files count for all of them. */
  get root(): string {
    return this.list[0]?.abs ?? process.cwd();
  }

  /** A file's (or folder's) path in the graph; undefined outside the workspace. */
  rel(abs: string): string | undefined {
    for (const f of this.inner) if (abs.startsWith(f.start)) return f.prefix + slashes(abs.slice(f.start.length));
    // the folder itself, or a path spelled in another way (`..`, or the letters' case on Windows)
    for (const f of this.inner) {
      const rel = inside(f.abs, abs);
      if (rel !== undefined) return f.prefix + slashes(rel);
    }
    return undefined;
  }

  /** Where the file with this path in the graph is on disk. */
  abs(rel: string): string | undefined {
    const f = this.list.find((x) => rel.startsWith(x.prefix));
    return f && path.join(f.abs, rel.slice(f.prefix.length));
  }
}

const slashes = (p: string): string => (path.sep === '/' ? p : p.split(path.sep).join('/'));
