/**
 * Live view of a run: follows its programs while they run. With CODE_GRAPH_LIVE=1 every process keeps a picture of itself in
 * a file beside its trace, written over every 200 ms: each thread's call stack right now, the call counts and the
 * caller → callee counts so far. This turns the latest picture of every process into one update for the viewer: the
 * threads, their stacks as graph entities, and the calls since the previous update. The calls one by one are left to the
 * trace, read at the end.
 */
import * as fs from 'node:fs';
import type { CodeGraph } from '../analysis/model';
import { langNamed } from '../../shared/langs';
import type { FunctionTable } from './functiontable';
import { headerOf, processNames, type TraceHeader } from './processes';
import { EntityLocator, numbersFunctions, textOf } from './trace';

export interface LiveThread {
  /** Numbered across all processes, in the order they showed up. */
  id: number;
  name: string;
  /** The process (container) it belongs to, when the run has several. */
  proc?: string;
}

export interface LiveUpdate {
  /** Since following began (ms). */
  elapsedMs: number;
  threads: LiveThread[];
  /** Each thread's call stack, outermost first, as graph entity ids. */
  stacks: { th: number; fns: string[] }[];
  /** Calls since the previous update: caller entity ('' = a thread's first call), callee entity, count, and the
   *  process when the run has several. */
  edges: [string, string, number, string?][];
  /** Calls since the previous update, per entity (and process, when the run has several). */
  hot: [string, number, string?][];
  /** Calls so far, all processes. */
  calls: number;
  /** One entry per process (container) when the run has several, in the order they showed up. */
  procs?: LiveProc[];
}

export interface LiveProc {
  name: string;
  pid?: number;
  /** Calls so far, and since the previous update. */
  calls: number;
  recent: number;
  /** Threads running now. */
  threads: number;
  /** Its trace has ended (the program exited). */
  ended?: boolean;
}

/** One process's part of an update, for a view of that container. */
export function liveForProc(u: LiveUpdate, proc: string): LiveUpdate {
  const mine = new Set(u.threads.filter((t) => t.proc === proc).map((t) => t.id));
  const p = u.procs?.find((x) => x.name === proc);
  return {
    elapsedMs: u.elapsedMs,
    threads: u.threads.filter((t) => mine.has(t.id)).map((t) => ({ id: t.id, name: t.name })),
    stacks: u.stacks.filter((s) => mine.has(s.th)),
    edges: u.edges.filter((e) => e[3] === proc).map(([a, b, n]) => [a, b, n] as [string, string, number]),
    hot: u.hot.filter((h) => h[2] === proc).map(([e, n]) => [e, n] as [string, number]),
    calls: p?.calls ?? 0,
  };
}

export interface LiveSource {
  file: string;
  /** The container it runs in; none on this machine. Several processes of one are told apart by `processNames`. */
  proc?: string;
  /** The functions of a program built with probes, which names them by number. */
  functions?: FunctionTable;
  /** Maps the files its records name (relative to the root in its header) to workspace paths. */
  mapFile?: (header: TraceHeader) => ((file: string) => string) | undefined;
}

/** What a process says of itself while it runs (`cgt_picture` in runtime/c/cg_trace.c, `Tracer.picture` in runtime/python/cg_tracer.py). */
interface Picture {
  /** Each thread that runs: its number, its name, the functions of its open calls. */
  th: [number, string, number[]][];
  /** The calls so far, of a function and by a caller (-1: none) → of a callee. */
  calls: [number, number][];
  edges: [number, number, number][];
  /** The process has ended: there is none after it. */
  end?: boolean;
}

/** Where the process that writes a trace keeps its picture. */
export const pictureFile = (trace: string): string => `${trace}.live`;

/** CRC-32, as the runtimes compute it (zlib's). */
function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const b of bytes) crc = (crc >>> 8) ^ CRC[(crc ^ b) & 255];
  return ~crc >>> 0;
}
const CRC = Int32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c;
});

interface FileState {
  src: LiveSource;
  header?: TraceHeader;
  /** Its functions are the instrumenter's numbers (by the header's language); else its trace says what they are. */
  numbered: boolean;
  map?: (file: string) => string;
  /** The functions the trace has told of so far, number → entity ('': none of the graph's), and how far it is read. */
  told: Map<number, string>;
  offset: number;
  /** The latest picture, the checksum it came with, and whether an update has told of it. */
  live?: Picture;
  sum?: string;
  fresh: boolean;
  /** The process ended: its last moment is shown once, then it leaves. */
  ended?: 'now' | 'shown';
  /** The calls so far, in all and as of the last update by function and by caller → callee. */
  calls: number;
  prevCalls: Map<number, number>;
  prevEdges: Map<number, number>;
}

/** A caller → callee pair as one number (functions have 24 bits, a caller may be -1). */
const pairOf = (caller: number, callee: number): number => (caller + 1) * 0x1000000 + callee;

const FUNCTION = Buffer.from('{"k":"f"');
const MAX_READ = 64 << 20;

export class LiveTail {
  private files = new Map<string, FileState>();
  private ids = new Map<string, number>();
  private names = new Map<string, string>();
  private locator: EntityLocator;
  private timer?: NodeJS.Timeout;
  private start = Date.now();

  constructor(
    private o: {
      graph: CodeGraph;
      /** The trace files to follow (asked again on every tick: processes start later). */
      sources: () => LiveSource[];
      onUpdate: (u: LiveUpdate) => void;
      intervalMs?: number;
    },
  ) {
    this.locator = EntityLocator.of(o.graph);
  }

  begin(): void {
    this.start = Date.now();
    this.timer = setInterval(() => this.tick(), this.o.intervalMs ?? 250);
  }

  end(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Looks at every process and reports. */
  tick(): void {
    for (const src of this.o.sources()) {
      if (!this.files.has(src.file)) this.files.set(src.file, { src, numbered: false, told: new Map(), offset: 0, fresh: false, calls: 0, prevCalls: new Map(), prevEdges: new Map() });
    }
    for (const st of this.files.values()) this.read(st);
    this.o.onUpdate(this.update());
  }

  private read(st: FileState): void {
    if (st.ended) return; // there is no picture after the last
    if (!st.header) {
      st.header = headerOf(st.src.file);
      if (!st.header) return; // its first line is not there yet
      st.numbered = numbersFunctions(langNamed(st.header.lang));
      st.map = st.src.mapFile?.(st.header);
    }
    try {
      this.look(st);
      // (after the picture: what it names, the trace told of before)
      if (st.fresh && !st.numbered) this.functions(st);
    } catch {
      // not there yet, or gone while they were read: the other processes go on
    }
  }

  /** The process's picture, when there is a new one. */
  private look(st: FileState): void {
    const bytes = fs.readFileSync(pictureFile(st.src.file));
    const end = bytes.indexOf(9); // the picture, a tab, its checksum, a line end (and what is left of a longer one)
    const sum = bytes.toString('latin1', end + 1, end + 9);
    if (end < 0 || sum === st.sum || crc32(bytes.subarray(0, end)) !== parseInt(sum, 16)) return; // read while it was written: next time
    const live = JSON.parse(bytes.toString('utf8', 0, end)) as Picture;
    // in the order they began: a runtime tells of the threads by where it keeps them, and that place may be used again
    live.th.sort(([a], [b]) => a - b);
    st.live = live;
    st.sum = sum;
    st.fresh = true;
    if (live.end) st.ended = 'now';
  }

  /** The functions the trace has told of since the last look: the rest of it is read when the run is over. */
  private functions(st: FileState): void {
    const fd = fs.openSync(st.src.file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size - st.offset, MAX_READ));
      const whole = buf.lastIndexOf(10, fs.readSync(fd, buf, 0, buf.length, st.offset) - 1) + 1; // the lines that are there whole
      for (let at = buf.indexOf(FUNCTION); at >= 0 && at < whole; at = buf.indexOf(FUNCTION, at + 1)) {
        if (at > 0 && buf[at - 1] !== 10) continue; // in a text
        const r = JSON.parse(buf.toString('utf8', at, buf.indexOf(10, at))) as Record<string, unknown>;
        const written = textOf(r.file);
        const file = written && st.map ? st.map(written) : written;
        st.told.set(Number(r.id), this.locator.locate(file, Number(r.line ?? 0), textOf(r.name, '?'), typeof r.q === 'string' ? r.q : undefined));
      }
      st.offset += whole;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** What each file's process is called: as in the trace read at the end; nothing while the run has one on this machine. */
  private processes(): Map<FileState, string | undefined> {
    const groups = new Map<string | undefined, FileState[]>();
    for (const st of this.files.values()) (groups.get(st.src.proc) ?? groups.set(st.src.proc, []).get(st.src.proc)!).push(st);
    const out = new Map<FileState, string | undefined>();
    for (const [label, list] of groups) {
      const names = label === undefined && this.files.size === 1 ? [undefined] : processNames(label, list.map((st) => st.header));
      list.forEach((st, i) => out.set(st, names[i]));
    }
    return out;
  }

  private update(): LiveUpdate {
    const threads: LiveThread[] = [];
    const stacks: LiveUpdate['stacks'] = [];
    const hot = new Map<string, number>();
    const edges = new Map<string, number>();
    const procs = new Map<string, LiveProc>();
    let calls = 0;
    const names = this.processes();
    for (const st of this.files.values()) {
      const live = st.live;
      if (!live) continue;
      /** The entity of a function ('': none of the graph's); undefined while the trace has not told of it. */
      const ent = (f: number) => (st.numbered ? (st.src.functions?.entity(f) ?? '') : st.told.get(f));
      const proc = names.get(st);
      const gone = st.ended === 'shown';
      if (st.ended === 'now') st.ended = 'shown';
      const pr = proc === undefined ? undefined : (procs.get(proc) ?? procs.set(proc, { name: proc, calls: 0, recent: 0, threads: 0 }).get(proc)!);
      if (pr) {
        if (typeof st.header?.pid === 'number') pr.pid = st.header.pid;
        if (st.ended) pr.ended = true;
        if (!gone) pr.threads += live.th.length;
      }
      const tag = proc === undefined ? '' : '\u0001' + proc;
      for (const [id, name, stack] of gone ? [] : live.th) {
        const key = `${st.src.file}#${id}`;
        let g = this.ids.get(key);
        if (g === undefined) this.ids.set(key, (g = this.ids.size + 1));
        const fns = stack.map(ent).filter((e) => !!e) as string[];
        // threads the OS left unnamed are called after the function they run, as in the trace
        if (/^(thread-\d+|Dummy-\d+|Thread-\d+( \(.*\))?)$/.test(String(name)) && fns.length) this.names.set(key, this.locator.nameOf(fns[0]));
        threads.push({ id: g, name: this.names.get(key) ?? String(name), proc });
        stacks.push({ th: g, fns });
      }
      if (st.fresh) {
        st.fresh = false;
        st.calls = 0;
        for (const [f, n] of live.calls) {
          st.calls += n;
          const d = n - (st.prevCalls.get(f) ?? 0);
          const e = d > 0 ? ent(f) : '';
          if (e === undefined) continue; // told of later, and all its calls with it
          st.prevCalls.set(f, n);
          if (pr) pr.recent += d;
          if (e) hot.set(e + tag, (hot.get(e + tag) ?? 0) + d);
        }
        for (const [a, b, n] of live.edges) {
          const k = pairOf(a, b);
          const d = n - (st.prevEdges.get(k) ?? 0);
          if (d <= 0) continue;
          const ea = a >= 0 ? ent(a) : '';
          const eb = ent(b);
          if (ea === undefined || eb === undefined) continue;
          st.prevEdges.set(k, n);
          if (!eb) continue;
          const key = `${ea}\u0001${eb}${tag}`;
          edges.set(key, (edges.get(key) ?? 0) + d);
        }
      }
      calls += st.calls;
      if (pr) pr.calls += st.calls;
    }
    const top = <T>(m: Map<string, number>, n: number, f: (k: string, v: number) => T) =>
      [...m].sort((x, y) => y[1] - x[1]).slice(0, n).map(([k, v]) => f(k, v));
    const out: LiveUpdate = {
      elapsedMs: Date.now() - this.start,
      threads,
      stacks,
      edges: top(edges, 80, (k, v) => {
        const [a, b, p] = k.split('\u0001');
        return (p === undefined ? [a, b, v] : [a, b, v, p]) as LiveUpdate['edges'][number];
      }),
      hot: top(hot, 60, (k, v) => {
        const [e, p] = k.split('\u0001');
        return (p === undefined ? [e, v] : [e, v, p]) as LiveUpdate['hot'][number];
      }),
      calls,
    };
    if (procs.size) out.procs = [...procs.values()];
    return out;
  }
}
