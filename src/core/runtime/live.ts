/**
 * Live view of a run: follows the trace files while the programs run. With CODE_GRAPH_LIVE=1 the
 * runtimes append, every 200 ms, what runs right now — each thread's call stack, the call counts and
 * the caller → callee counts so far. This turns the latest of those records, per file (process),
 * into one update for the viewer: the threads, their stacks as graph entities, and the calls since
 * the previous update. The detailed events in between are left to the trace read at the end.
 */
import * as fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { CodeGraph } from '../analysis/model';
import { langNamed } from '../../shared/langs';
import { headerIn, processNames, type TraceHeader } from './processes';
import { EntityLocator, numbersFunctions, textOf, type TraceFn } from './trace';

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
  /** The instrumenter's function table, for programs whose functions are its numbers. */
  fns?: TraceFn[];
  /** Maps the files its records name (relative to the root in its header) to workspace paths. */
  mapFile?: (header: TraceHeader) => ((file: string) => string) | undefined;
}

interface LiveRecord {
  th: [number, string, number[]][];
  calls: [number, number][];
  edges: [number, number, number][];
}

interface FileState {
  src: LiveSource;
  offset: number;
  rest: string;
  decoder: StringDecoder;
  header?: TraceHeader;
  /** Its functions are the instrumenter's numbers (by the header's language). */
  numbered?: boolean;
  map?: (file: string) => string;
  /** The functions its own records name: number → entity. */
  told: Map<number, string>;
  live?: LiveRecord;
  /** The process ended (its trace has its end record): its last moment is shown once, then it leaves. */
  ended?: 'now' | 'shown';
  prevCalls: Map<number, number>;
  prevEdges: Map<string, number>;
}

/** A file that names no functions needs only its latest live record: further back than this, the detailed events are skipped. */
const TAIL = 1 << 20;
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
    this.locator = new EntityLocator(o.graph);
  }

  begin(): void {
    this.start = Date.now();
    this.timer = setInterval(() => this.tick(), this.o.intervalMs ?? 250);
  }

  end(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Reads what the files gained and reports. */
  tick(): void {
    try {
      for (const src of this.o.sources()) {
        if (!this.files.has(src.file)) this.files.set(src.file, { src, offset: 0, rest: '', decoder: new StringDecoder('utf8'), told: new Map(), prevCalls: new Map(), prevEdges: new Map() });
      }
      for (const st of this.files.values()) this.read(st);
      this.o.onUpdate(this.update());
    } catch {
      // a file vanished mid-read, a half-written line: the next tick catches up
    }
  }

  private read(st: FileState): void {
    if (st.ended) return; // nothing follows a trace's end
    let fd: number;
    try {
      fd = fs.openSync(st.src.file, 'r');
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= st.offset) return;
      let from = st.offset;
      let partial = false;
      if (st.numbered && size - from > TAIL) {
        from = size - TAIL;
        st.rest = '';
        st.decoder = new StringDecoder('utf8');
        partial = true;
      }
      const len = Math.min(size - from, MAX_READ);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, from);
      st.offset = from + n;
      const lines = (st.rest + st.decoder.write(buf.subarray(0, n))).split('\n');
      st.rest = lines.pop() ?? '';
      if (partial) lines.shift();
      for (const l of lines) this.line(st, l);
    } finally {
      fs.closeSync(fd);
    }
  }

  private line(st: FileState, l: string): void {
    if (!l) return;
    if (!st.header) {
      st.header = headerIn(l);
      if (st.header) {
        st.numbered = numbersFunctions(langNamed(st.header.lang));
        st.map = st.src.mapFile?.(st.header);
        return;
      }
    }
    if (/^\{"k": ?"f"/.test(l)) {
      try {
        const r = JSON.parse(l) as Record<string, unknown>;
        const written = textOf(r.file);
        const file = written && st.map ? st.map(written) : written;
        st.told.set(Number(r.id), this.locator.locate(file, Number(r.line ?? 0), textOf(r.name, '?'), typeof r.q === 'string' ? r.q : undefined));
      } catch {
        /* half a line */
      }
      return;
    }
    if (/^\{"k": ?"end"/.test(l)) {
      st.ended ??= 'now';
      return;
    }
    // a live record, possibly right after a line a thread had not finished (C/C++ buffers)
    const i = l.search(/\{"k": ?"live"/);
    if (i < 0) return;
    try {
      const r = JSON.parse(l.slice(i)) as Partial<LiveRecord>;
      // in the order they began: a runtime tells of the threads by where it keeps them, and that place may be used again
      st.live = { th: (r.th ?? []).sort(([a], [b]) => a - b), calls: r.calls ?? [], edges: r.edges ?? [] };
    } catch {
      /* cut off: the next one comes in 200 ms */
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
      const ent = (f: number) => (st.numbered ? st.src.fns?.[f]?.id : st.told.get(f)) ?? '';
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
        const fns = stack.map(ent).filter(Boolean);
        // threads the OS left unnamed are called after the function they run, as in the trace
        if (/^(thread-\d+|Dummy-\d+|Thread-\d+( \(.*\))?)$/.test(String(name)) && fns.length) this.names.set(key, this.locator.nameOf(fns[0]));
        threads.push({ id: g, name: this.names.get(key) ?? String(name), proc });
        stacks.push({ th: g, fns });
      }
      for (const [f, n] of live.calls) {
        calls += n;
        const d = n - (st.prevCalls.get(f) ?? 0);
        st.prevCalls.set(f, n);
        if (pr) {
          pr.calls += n;
          if (d > 0) pr.recent += d;
        }
        const e = d > 0 ? ent(f) : '';
        if (e) hot.set(e + tag, (hot.get(e + tag) ?? 0) + d);
      }
      for (const [a, b, n] of live.edges) {
        const k = `${a},${b}`;
        const d = n - (st.prevEdges.get(k) ?? 0);
        st.prevEdges.set(k, n);
        const eb = d > 0 ? ent(b) : '';
        if (!eb) continue;
        const key = `${a >= 0 ? ent(a) : ''}\u0001${eb}${tag}`;
        edges.set(key, (edges.get(key) ?? 0) + d);
      }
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
