/**
 * The folder that a workspace's programs are built in. It is kept from one build to the next, with the sources that have
 * probes (tracedsources.ts) and what was compiled of them (buildcache.ts), and is for one build at a time: another one
 * that begins meanwhile builds in a folder of its own, all anew. Node-only.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { PRIVATE, readLeft, readText, remove, touch } from '../files';

export interface BuildFolder {
  path: string;
  /** The build is over: the next one may have it. */
  release(): void;
}

/** While a build goes on, it touches its mark every so often: one that has not been for longer was left by a build that is no more. */
const TOUCHED_MS = 10_000;
const LEFT_MS = 60_000;
/** Two that find such a mark at the same time both put theirs in its place: the later one counts. */
const TAKEN_MS = 50;

/** `kept`, or `own` where there is none, nothing can be written to it, or somebody builds in it. */
export async function buildFolder(kept: string | undefined, own: string): Promise<BuildFolder> {
  const taken = kept === undefined ? undefined : await take(kept);
  return taken ?? { path: own, release: () => undefined };
}

async function take(folder: string): Promise<BuildFolder | undefined> {
  const mark = path.join(folder, 'building');
  const mine = JSON.stringify({ host: os.hostname(), pid: process.pid, build: crypto.randomUUID() } satisfies Mark & { build: string });
  try {
    fs.mkdirSync(folder, { recursive: true, mode: PRIVATE });
    if (!put(mark, mine)) {
      if (!isLeft(mark)) return undefined;
      remove(mark);
      if (!put(mark, mine)) return undefined;
      await sleep(TAKEN_MS);
      if (readText(mark) !== mine) return undefined;
    }
  } catch {
    return undefined; // nothing can be written there
  }
  // (when it was taken away, whoever did builds here now)
  const touching = setInterval(() => touch(mark), TOUCHED_MS);
  touching.unref();
  return {
    path: folder,
    release() {
      clearInterval(touching);
      if (readText(mark) === mine) remove(mark);
    },
  };
}

/** Who builds in a folder. */
interface Mark {
  host: string;
  pid: number;
}

/** False when there is one already. */
function put(mark: string, mine: string): boolean {
  try {
    fs.writeFileSync(mark, mine, { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

function isLeft(mark: string): boolean {
  if (Date.now() - fs.statSync(mark).mtimeMs > LEFT_MS) return true;
  const by = readLeft<Mark>(mark);
  // (one that says nothing is just being written)
  return by?.host === os.hostname() && !lives(by.pid);
}

function lives(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // another user's
  }
}

