/** Files that one build, run or session leaves to the next, and how to tell whether a file is as it was. Node-only. */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** A file as new as this may have been written while it was read: the clocks of some file systems count two seconds. */
const NEW_MS = 2_000;

/** On Windows a virus scanner may hold a file that is new for a moment. Until it lets go the file cannot be moved. */
const HELD = new Set(['EACCES', 'EBUSY', 'EPERM']);
const HELD_MS = 250;

/** What was not used for a month is cleared away. */
export const UNUSED_MS = 30 * 24 * 3_600_000;
/** Of a folder with something of the workspace's in it: that may lie where only its owner can read it. */
export const PRIVATE = 0o700;

/** How a file is: something else once it was written again, or another took its place. Undefined where there is none. */
export function stateOf(file: string): string | undefined {
  return look(file)?.state;
}

/** The same of a file that was read from the time `began` on; undefined too when it may have changed in between: one that is as it was `before` has not. */
export function stateSince(file: string, began: number, before?: ReadonlySet<string>): string | undefined {
  const now = look(file);
  return now && (now.mtimeMs <= began - NEW_MS || before?.has(now.state)) ? now.state : undefined;
}

/**
 * How files are, each looked at once: what is made of them is said to be made of them as they were then, so that it is
 * noticed later when one of them was written again meanwhile.
 */
export class FileStates {
  private readonly seen = new Map<string, string>();
  /** The states of those looked at, which a tool may know by other names: gcc on Windows writes the path of a header in its own way. */
  private readonly known = new Set<string>();

  /** They are as they are now, for whoever reads them from now on: files that were only just written too. */
  look(files: Iterable<string>): void {
    for (const file of files) {
      const state = stateOf(file);
      if (state === undefined) this.seen.delete(file);
      else {
        this.seen.set(file, state);
        this.known.add(state);
      }
    }
  }

  /** How a file is; undefined where there is none. One that was read since `began`, and not looked at before, may have changed since: then undefined too. */
  of(file: string, began?: number): string | undefined {
    let state = this.seen.get(file);
    if (state === undefined) {
      state = began === undefined ? stateOf(file) : stateSince(file, began, this.known);
      if (state !== undefined) this.seen.set(file, state);
    }
    return state;
  }
}

function look(file: string): { state: string; mtimeMs: number } | undefined {
  try {
    const { mtimeMs, size, ino } = fs.statSync(file);
    return { state: `${mtimeMs} ${size} ${ino}`, mtimeMs };
  } catch {
    return undefined;
  }
}

/** What is in a file; undefined when it cannot be read. */
export function readText(file: string, encoding: BufferEncoding = 'utf8'): string | undefined {
  try {
    return fs.readFileSync(file, encoding);
  } catch {
    return undefined;
  }
}

/** What `leave` wrote; undefined when there is nothing, or nothing that is whole. */
export function readLeft<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Puts a text in the place of what is in a file: who reads it meanwhile finds the one or the other, and never half of it. */
export function put(file: string, text: string, encoding: BufferEncoding = 'utf8'): void {
  const next = `${file}.${process.pid}`;
  try {
    fs.writeFileSync(next, text, encoding);
    move(next, file);
  } catch (e) {
    remove(next);
    throw e;
  }
}

function move(from: string, to: string): void {
  const until = Date.now() + HELD_MS;
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (!HELD.has((e as NodeJS.ErrnoException).code ?? '') || Date.now() >= until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** Leaves something to whoever comes next. That it cannot be written is no failure: then it is found out anew. */
export function leave(file: string, what: unknown): void {
  try {
    put(file, JSON.stringify(what));
  } catch {
    /* as if there were nothing to leave */
  }
}

/** It was used just now: what is not is cleared away one day (`UNUSED_MS`). */
export function touch(file: string): void {
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    /* there is none, or it is somebody else's */
  }
}

/** The folder `of` something (a workspace, by its path) among those of all others, which go when they are not used. */
export function folderAmong(folders: string, of: string): string {
  const mine = path.join(folders, crypto.createHash('sha256').update(of).digest('hex').slice(0, 16));
  try {
    fs.mkdirSync(mine, { recursive: true, mode: PRIVATE });
    touch(mine);
    for (const name of fs.readdirSync(folders)) {
      const folder = path.join(folders, name);
      if (Date.now() - fs.statSync(folder).mtimeMs > UNUSED_MS) fs.rmSync(folder, { recursive: true, force: true });
    }
  } catch {
    /* nothing can be written there, or somebody else is clearing them away */
  }
  return mine;
}

/** Takes a file away, if there is one and nobody holds it. */
export function remove(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* somebody uses it: the next time */
  }
}
