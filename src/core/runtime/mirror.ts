/**
 * The traced copy of a workspace: everything a build needs (sources, makefiles, config files, data),
 * without version control, package caches and virtualenvs. CMake build folders lose what CMake
 * generated (cache, makefiles, ninja files): those name the original folders by absolute path, so a
 * build in the copy reconfigures with the wrapped compilers instead of building in the workspace.
 * Node-only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { inside, realPath } from '../paths';
import type { RunInput } from './runner';
import { TracedSources } from './tracedsources';

const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', '.cache']);

/** Copies the workspace into `workDir`, with probes in its C and C++ files. */
export async function tracedCopy(o: Pick<RunInput, 'root' | 'files' | 'graph' | 'parsers' | 'buildDir' | 'workDir' | 'signal' | 'log' | 'onStage'>, workDir = o.workDir) {
  const folder = path.join(workDir, 'src');
  o.onStage?.('build', 'copying the workspace');
  const copied = mirrorWorkspace(o.root, folder, [o.workDir, workDir, ...(o.buildDir ? [o.buildDir] : [])]);
  o.onStage?.('build', 'instrumenting');
  const sources = await TracedSources.open({ ...o, workDir });
  try {
    await sources.addAll();
    putIntoMirror(o.root, folder, sources.copies());
  } finally {
    await sources.close();
  }
  return { folder, ...copied, functions: sources.functions(), probes: sources.summary() };
}

export function mirrorWorkspace(root: string, dest: string, skip: string[] = []): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const skipAbs = skip.map((s) => path.resolve(s));
  fs.cpSync(root, dest, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    filter: (src) => {
      const base = path.basename(src);
      if (SKIP_DIRS.has(base) && src !== root) return false;
      if (skipAbs.some((s) => src === s || src.startsWith(s + path.sep))) return false;
      if (base === 'CMakeCache.txt') return false;
      try {
        const st = fs.lstatSync(src);
        if (st.isFile()) {
          if (st.size > 256 * 1024 * 1024) return false;
          files++;
          bytes += st.size;
        }
      } catch {
        return false;
      }
      return true;
    },
  });
  // a CMake build folder configured with /usr/bin/c++ would bypass the shims, and its makefiles would
  // build the original sources in the original folder: only a fresh configure may build in the copy
  const generated = ['CMakeFiles', 'Makefile', 'build.ninja', 'rules.ninja', '.ninja_deps', '.ninja_log', 'cmake_install.cmake', 'CTestTestfile.cmake'];
  const stack = [dest];
  while (stack.length) {
    const d = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.name === 'cmake_install.cmake') || (entries.some((e) => e.name === 'CMakeFiles') && entries.some((e) => e.name === 'Makefile' || e.name === 'build.ninja'))) {
      for (const g of generated) fs.rmSync(path.join(d, g), { recursive: true, force: true });
    }
    for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink() && e.name !== 'CMakeFiles') stack.push(path.join(d, e.name));
  }
  return { files, bytes };
}

/**
 * Puts files in the places that those of the workspace have in its copy, and touches nothing else, wherever links in it
 * lead. What a link leads to outside the copy is the user's, or somebody else's: it gives way to a folder with a link to
 * each file there. A file that a link within the copy leads to has its own place.
 */
export function putIntoMirror(root: string, copy: string, files: Iterable<readonly [rel: string, from: string]>): void {
  const real = realPath(copy);
  const leadsOut = (link: string) => {
    const to = realPath(link);
    return to === link || inside(real, to) === undefined; // (one that leads nowhere has no other path)
  };
  /** The folders on the way, and whether files are to be put there. */
  const folders = new Map([['.', true]]);
  const open = (rel: string): boolean => {
    let own = folders.get(rel);
    if (own !== undefined) return own;
    const folder = path.join(copy, rel);
    own = open(path.posix.dirname(rel)) && (!isLink(folder) || leadsOut(folder));
    if (own && isLink(folder)) {
      const there = realPath(path.join(root, rel));
      fs.unlinkSync(folder);
      fs.mkdirSync(folder);
      for (const name of fs.readdirSync(there)) fs.symlinkSync(path.join(there, name), path.join(folder, name));
    } else if (own) fs.mkdirSync(folder, { recursive: true });
    folders.set(rel, own);
    return own;
  };
  for (const [rel, from] of files) {
    const file = path.join(copy, rel);
    if (!open(path.posix.dirname(rel)) || (isLink(file) && !leadsOut(file))) continue;
    fs.rmSync(file, { force: true });
    fs.copyFileSync(from, file);
  }
}

const isLink = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
