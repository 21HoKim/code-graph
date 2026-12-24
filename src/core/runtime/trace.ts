/**
 * Runtime traces (schema code-graph-trace/1) and the model the viewer replays.
 *
 * Tracers (runtime/python/cg_tracer.py, runtime/c/cg_trace.c) write JSON lines:
 *
 *   {"k":"h", schema, lang, clock:"ns", pid, ppid?, exe?, root?, mono, wall}   header of one process; ppid: the process
 *                                                          that started it
 *   {"k":"f", id, file, line, name, q}                     function table (Python; C/C++ ids come from the instrumenter,
 *                                                          see FamilyTraits.functions in shared/langs.ts)
 *   {"k":"t", id, name, parent?, by?, t, in?}              thread first seen; parent: the thread that started it,
 *                                                          by: the function (fid) that thread was in; in: the calls
 *                                                          (fids, outermost first) the thread is in when its trace begins,
 *                                                          made by the process that `fork`ed it
 *   ["c", t, th, fid, args]              Python call       args: [[name, kind, repr, id?, size?], …]
 *   ["c", t, th, fid, self, args]        C/C++ call        self: "0x…" (this) or null
 *   ["r", t, th, fid, value?]            return            value: [kind, repr, id?, size?]
 *   ["x", t, th, fid, type, message, line]   exception leaving fid (Python; type and message null: not known, before
 *                                        Python 3.12) / fault inside fid (C/C++; type: its signal, `SIGSEGV`)
 *   ["s", t, th, entryFid, name]         thread started by th (Python)
 *   ["e", t, th]                         thread finished
 *   {"k":"exc", t, th, type, msg, frames:[[fid,line]…], uncaught}   uncaught exception with its traceback
 *   {"k":"stack", th, fids:[…]}         shadow stack of every thread at a crash (C/C++)
 *   {"k":"agg", threads:[[th,cpu,tracer,run?,wait?,counted?,spent?]…], edges:[[from,to,th,n]…]}
 *                                        what a thread did, once it or the trace has ended, past the event cap too: its
 *                                        CPU time, the time the tracer timed of itself, its time on a CPU and waiting
 *                                        for one as the scheduler has it (ns); how many of its events were only
 *                                        counted, and the time the tracer timed of itself for them; the calls it made
 *   {"k":"agg", calls:[[fid,n]…]}        the calls of every function, past the event cap too
 *   {"k":"prof", fns:[[fid,calls,self,total,outer,outerInner,max,maxInner,cpu,written,min]…],
 *    edges:[[from,to,calls,total,inner,written]…], cpu, every, cal?:[in,all,inW?,allW?,event?]}
 *                                        time per function over the whole run (ns, what the tracer timed of
 *                                        itself taken out): self (callees excluded), total and number of its
 *                                        outermost calls, its longest and shortest call, CPU time (where `cpu`:
 *                                        sampled every `every` ns, 0: per call); per caller → callee the calls
 *                                        and their time; `inner`: traced calls made inside; `written`: calls
 *                                        whose events were written. `cal`: what one traced call costs beyond
 *                                        what the tracer timed of itself, inside the callee and in all (ns; then
 *                                        for written calls) — taken out here, per call; then what it times of
 *                                        itself for an event it only counts. A `fork`ed process writes none,
 *                                        its parent's holds for it (see processes.ts)
 *   {"k":"io", eps:[[kind,role,addr,host,local,peer,mode]…], rows:[[fid,th,op,ep,n,bytes,first,last,errors]…], ips, lost}
 *                                        what the program talked to outside itself: the sockets and files it used
 *                                        (endpoints) and, per function, thread and operation on each, the calls,
 *                                        bytes, first and last time and failures (see RunIo; runtime/c/cg_io.c).
 *                                        Also conns:[[ep,own,other,outAt,inAt,flags,fid,th,t]…],
 *                                        flow:[[conn,dir,fid,th,n,bytes,first,last]…]: the sockets' connections and the
 *                                        order of the bytes of each (see IoConn, ioflow.ts; absent in older traces)
 *   {"k":"end", t, wall, exit?, events, dropped, stopped?, crash?, held?}   wall: the time of day then, as in the
 *                                        header; stopped: the signal that asked for it (Python);
 *                                        crash: the exception no one caught (Python); held: [how often, ns] hooks held
 *                                        the program, which no time of the trace counts
 *
 * Value kinds: i int · d float · b bool · s string · n null/None · c container (size) · o object/pointer (identity).
 * Lines may arrive out of time order (per-thread buffers); the parser sorts.
 */
import { isStopSignal, signalName, type ExitInfo } from './ending';
import type { CodeGraph, Diagnostic, Entity } from '../analysis/model';
import { familyTraits, langNamed, languageOf, LANGS, type Lang } from '../../shared/langs';
import { atOnce } from '../../shared/slices';
import type { FunctionTable } from './functiontable';

export type ValKind = 'i' | 'd' | 'b' | 's' | 'n' | 'c' | 'o';
/** [kind, repr, identity?, size?] */
export type Val = [ValKind, string, (string | null)?, number?];
/** [name, kind, repr, identity?, size?] */
export type ArgVal = [string, ValKind, string, (string | null)?, number?];

export interface TraceFn {
  /** Entity id in the static graph ('' when the function is not part of it). */
  id: string;
  name: string;
  file?: string;
  line?: number;
}

export interface TraceThread {
  id: number;
  name: string;
  parent?: number;
  /** Function the parent thread was in when it started this one (index into fns), when the runtime saw it. */
  by?: number;
  /** Function the thread started in (index into fns). */
  entry?: number;
  start: number;
  end?: number;
  /** Process the thread belongs to (index into RunTrace.procs) in a trace of several processes. */
  proc?: number;
}

/** One program of a multi-process trace (e.g. one container of a Compose project). */
export interface TraceProcess {
  name: string;
  /** What it ran on, its container ('': the machine of the run itself): processes on one share addresses and files. */
  machine?: string;
  /** Its language, as its runtime names it: not the others' where a client in one talks to a server in another. */
  lang?: Lang;
  pid?: number;
  exit: ExitInfo;
  /** Its threads (ids in the merged trace). */
  threads: number[];
  /** Its machine's own addresses (a container's), from its "io" record. */
  ips?: string[];
}

export interface TraceException {
  t: number;
  th: number;
  fn: number;
  /** '' when not known: caught in the program, on a Python before 3.12 (which says that one left a call, not which). */
  type: string;
  msg: string;
  line?: number;
  /** Set when the error is located in a file rather than a traced function (e.g. a SyntaxError on import). */
  file?: string;
  /** The program (or its thread) ended by it: an exception no one caught, a fault. */
  uncaught?: boolean;
  /** Call path, outermost first: [fn, line]. */
  frames?: [number, number][];
  /** Index of the span the exception left / crashed in. */
  span?: number;
}

export interface TraceObject {
  id: string;
  /** Type name or a short preview. */
  label: string;
  kind: ValKind;
  /** Times it was passed in, returned, or used as self/this. */
  n: number;
  fns: number[];
  threads: number[];
  first: number;
  last: number;
}

/**
 * Time per function over the whole run, as the runtime measured it (also past the event cap): what the heat view
 * shows. Times in ns, with the tracer's cost taken out — what it timed of itself, and per call what it could not
 * (calibrated by the runtime). In a trace of several processes every row ends with its process (index into
 * RunTrace.procs).
 */
export interface TraceProfile {
  /** [fn, calls, self (callees excluded), total (outermost calls), longest call, CPU time (-1: not measured), proc?] */
  fns: number[][];
  /** [caller fn (-1: a thread's first call), callee fn, calls, time in them, proc?] */
  edges: number[][];
  /** [thread, CPU time, what tracing cost the thread (its own time and the calibrated cost of its calls)] */
  threads: [number, number, number][];
  /** CPU time was sampled (every `every` ns) somewhere: the rest of a function's self time it spent waiting */
  cpu: boolean;
  every?: number;
  /** ns per traced call taken out: [inside the callee, in all] (one process; absent: not calibrated) */
  cal?: [number, number];
  /** How much a busy machine stretched the calls (see `busyStretch`): 1 on a machine to itself; absent: not known. */
  stretch?: number;
  /** How much longer a call's cost took in the run than when it was calibrated, but for those waits (see `paceOf`); absent: not known. */
  pace?: number;
}

/** Something a program talked to outside itself, as the runtime saw it (a socket's other end, a file). */
export interface IoEndpoint {
  kind: 'tcp' | 'udp' | 'unix' | 'file';
  role: 'client' | 'server' | 'file';
  /**
   * client: the address it reached ("10.0.0.5:7000", "[::1]:80", a socket path) · server: where it serves ("*:8080",
   * or for connections it accepted its own address there, "172.18.0.3:8080") · file: the path, workspace-relative
   * when the file is in the workspace. Empty when values were not recorded.
   */
  addr: string;
  /** client: the name it looked up for that address (getaddrinfo, "db") */
  host?: string;
  /** client: its own address (ip) for the connection */
  local?: string;
  /** server: the address (ip) of a client it accepted */
  peer?: string;
  /** file: how it was opened */
  mode?: 'r' | 'w' | 'rw';
  /** Process (index into RunTrace.procs) in a trace of several. */
  proc?: number;
}

export type IoOp = 'connect' | 'listen' | 'accept' | 'send' | 'recv' | 'open' | 'read' | 'write';

/** Per function (index into fns, -1: outside traced functions), thread, operation and endpoint (index into eps). */
export type IoRow = [fn: number, th: number, op: IoOp, ep: number, calls: number, bytes: number, first: number, last: number, errors: number];

/** One connection of a socket (a datagram socket: what it exchanged with one address). */
export interface IoConn {
  /** index into eps */
  ep: number;
  /** The address of this end and of the other, "ip:port" ("*" for an ip not told); a Unix socket: "#<pid>" is the process that connected, '' the server. */
  own: string;
  other: string;
  /** Bytes sent and received on it before this process counted: a `fork`ed child goes on with its parent's. */
  since: [sent: number, received: number];
  /** Sent, received: counted decrypted, not as the other end sees them go over the wire. */
  plain: [sent: boolean, received: boolean];
  /** Sent, received: the order of the bytes is told up to here only (the runtime had no room for more). */
  cut: [sent: boolean, received: boolean];
  /** Who connected or accepted it; absent: another process did, before a `fork`. */
  by?: { fn: number; th: number; t: number };
}

/** Bytes of a connection moved in a row by one function on one thread, `n` calls: rows of one connection (index into conns)
 *  and direction (0 out, 1 in) are in the order the bytes went. */
export type IoFlow = [conn: number, dir: 0 | 1, fn: number, th: number, calls: number, bytes: number, first: number, last: number];

/** What the program talked to outside itself (Linux C/C++: every socket and file call; Python: its sockets and opens). */
export interface RunIo {
  eps: IoEndpoint[];
  rows: IoRow[];
  /** The connections and the order of their bytes, where the runtime tells them. */
  conns?: IoConn[];
  flow?: IoFlow[];
  /** The machine's own addresses (a single process's trace; see TraceProcess.ips for several). */
  ips?: string[];
  /** Rows the runtime had no room for. */
  lost: number;
}

/** Calls as spans (start … end), in start order; parallel arrays keep the message small. */
export interface Spans {
  t: number[];
  end: number[];
  th: number[];
  fn: number[];
  /** Calling span, -1 for a thread's outermost call. */
  parent: number[];
  depth: number[];
  /**
   * The spans (indices) that are no calls of their process: those its first thread was in when the process was made by
   * `fork`. What it does from then on happens inside them; the parent made the calls and counts them.
   */
  inherited?: number[];
}

/** The calls recorded in detail: every span but the ones a `fork`ed process began in. */
export const recordedCalls = (s: Spans): number => s.t.length - (s.inherited?.length ?? 0);

/** Those of each thread. */
export function callsByThread(s: Spans): Map<number, number> {
  const out = new Map<number, number>();
  for (const th of s.th) out.set(th, (out.get(th) ?? 0) + 1);
  for (const i of s.inherited ?? []) out.set(s.th[i], out.get(s.th[i])! - 1);
  return out;
}

/** How many spans are gone through before giving way (shared/slices.ts): a few tenths of a millisecond of it. */
export const SPANS_STEP = 1_000;

/** The spans (indices) of each thread, in start order. */
export function* spansByThread(s: Spans): Generator<void, Map<number, number[]>> {
  const out = new Map<number, number[]>();
  // (most come one after another on one thread: it is looked up once for them all)
  let on = NaN;
  let mine: number[] = [];
  for (let i = 0; i < s.th.length; i++) {
    if (i % SPANS_STEP === 0) yield;
    if (s.th[i] !== on) {
      on = s.th[i];
      mine = out.get(on) ?? [];
      out.set(on, mine);
    }
    mine.push(i);
  }
  return out;
}

/** Which spans are the outermost of their function: 1 where no call of it is above them (a recursion counts once). */
export function* outermost(s: Spans, byThread: ReadonlyMap<number, readonly number[]>): Generator<void, Uint8Array> {
  const out = new Uint8Array(s.t.length);
  /** Per function its calls on the stack of the thread looked at. */
  const open: number[] = [];
  const stack: number[] = [];
  const leave = (to: number) => {
    while (stack.length && stack[stack.length - 1] !== to) open[s.fn[stack.pop()!] + 1]--;
  };
  let gone = 0;
  for (const spans of byThread.values()) {
    for (const i of spans) {
      if (++gone % SPANS_STEP === 0) yield;
      leave(s.parent[i]);
      const f = s.fn[i] + 1;
      open[f] = (open[f] ?? 0) + 1;
      if (open[f] === 1) out[i] = 1;
      stack.push(i);
    }
    leave(-1);
  }
  return out;
}

/** The calls recorded in detail, as `RunTrace.edges`: those of the threads that are none of `but`. */
function recordedEdges(s: Spans, but: ReadonlySet<number>): Run['edges'] {
  const inherited = new Set(s.inherited);
  const out = new Map<string, Run['edges'][number]>();
  for (let i = 0; i < s.t.length; i++) {
    const th = s.th[i];
    const fn = s.fn[i];
    if (fn < 0 || but.has(th) || inherited.has(i)) continue;
    const from = s.parent[i] >= 0 ? s.fn[s.parent[i]] : -1;
    const key = `${from}|${fn}|${th}`;
    const row = out.get(key);
    if (row) row[3]++;
    else out.set(key, [from, fn, th, 1]);
  }
  return [...out.values()];
}

/** The calls of each function, whoever made them. */
function callsOf(edges: Run['edges']): Run['calls'] {
  const out = new Map<number, number>();
  for (const [, to, , n] of edges) out.set(to, (out.get(to) ?? 0) + n);
  return [...out];
}

/** A run but for the values its calls passed (`RunTrace`). */
export interface Run {
  schema: 1;
  /** The program's language, as its runtime names it (of several: the first one's, see `langOfThread`). */
  lang?: Lang;
  command: string;
  started: string;
  durationNs: number;
  /** How it ended (see core/runtime/ending.ts: `endingOf` tells a crash, a failure and a stop apart). `stopped`: ended by
   *  the user (Stop) — like `timedOut`, not a failure. */
  exit: ExitInfo;
  /** The detailed event cap was reached; counts in `calls` are still complete. */
  truncated: boolean;
  events: number;
  dropped: number;
  fns: TraceFn[];
  threads: TraceThread[];
  spans: Spans;
  exceptions: TraceException[];
  /** Complete call counts per function. */
  calls: [number, number][];
  /** caller fn → callee fn per thread with counts (-1 = thread root). */
  edges: [number, number, number, number][];
  stacks?: { th: number; fns: number[] }[];
  objects: TraceObject[];
  output: string;
  pid?: number;
  /** The process that started it, as its runtime knows it. */
  ppid?: number;
  /** The program's file name. */
  exe?: string;
  /** Monotonic and wall clock (ns) at time 0, for lining up traces of processes that ran side by side. */
  clock?: { mono?: number; wall?: number };
  /** Set when the trace combines several processes (threads are numbered across all of them). */
  procs?: TraceProcess[];
  /** Time per function, when the runtime measured it. */
  prof?: TraceProfile;
  /** Sockets and files the program used, when the runtime recorded them. */
  io?: RunIo;
}

/** A run with the values recorded, each by its call (span): what it was passed, what it gave back, and the object it ran on. */
export interface RunTrace extends Run {
  args: Record<number, ArgVal[]>;
  rets: Record<number, Val>;
  selfs: Record<number, string>;
}

export interface ParseTraceOptions {
  /** The functions of a program built with probes, whose trace names them by number. */
  functions?: FunctionTable;
  /** Python: maps the tracer's root-relative paths to workspace paths (a container's root is elsewhere). */
  mapFile?: (file: string) => string;
  /** The absolute paths of the files the program used → workspace-relative ones, for files in the workspace. */
  mapPath?: (abs: string) => string;
  command?: string;
  exit?: ExitInfo;
  /** When the run was stopped (`exit.stopped`, `exit.timedOut`), in ms since 1970: a process that had ended by then ended by itself. */
  stoppedAt?: number;
  output?: string;
  started?: string;
  /** What a traced call costs, for a trace that does not say it itself: its parent's (`calibrationOf`). */
  cal?: number[];
}

/** The language each thread's program is written in: what its values and receivers are read by. */
export function langOfThread(tr: Pick<Run, 'lang' | 'procs'>): (th: number) => Lang | undefined {
  const { procs } = tr;
  if (!procs) return () => tr.lang;
  const own = new Map(procs.flatMap((p) => p.threads.map((th) => [th, p.lang] as const)));
  return (th) => own.get(th);
}

/** The argument that is the object a method runs on, in a language that passes it as one (`self`). */
export function receiverArg(lang: Lang | undefined): string | undefined {
  const receiver = lang && LANGS[lang].receiver;
  return receiver?.param ? receiver.name : undefined;
}

// ---------------------------------------------------------------------------
// function → entity
// ---------------------------------------------------------------------------

/** Whether a program's runtime calls its functions by the instrumenter's numbers; otherwise its own records name them. */
export const numbersFunctions = (lang: Lang | undefined): boolean => !!lang && familyTraits(lang).functions === 'numbered';

const locators = new WeakMap<CodeGraph, EntityLocator>();

/** Finds the static entity of a function a runtime names by where it is. */
export class EntityLocator {
  private byId = new Map<string, Entity>();
  private byDef = new Map<string, Entity>();
  private byFile = new Map<string, Entity[]>();
  private byQname = new Map<string, Entity[]>();
  /** The module a file is, by its path. */
  private modules = new Map<string, Entity>();

  /** The one of a graph: a run asks it while it goes on, at its hooks and when its traces are read. */
  static of(g: CodeGraph): EntityLocator {
    let known = locators.get(g);
    if (!known) locators.set(g, (known = new EntityLocator(g)));
    return known;
  }

  private constructor(g: CodeGraph) {
    for (const e of g.entities) {
      this.byId.set(e.id, e);
      const loc = e.def ?? e.decl;
      if (!loc) continue;
      if (e.kind === 'function' || e.kind === 'class') {
        this.byDef.set(`${loc.file}:${loc.line}`, e);
        (this.byFile.get(loc.file) ?? this.byFile.set(loc.file, []).get(loc.file)!).push(e);
      }
      if (e.kind === 'namespace' && e.sub === 'module' && !this.modules.has(loc.file)) this.modules.set(loc.file, e);
      const tail = e.qname.split(/::|\./).slice(-2).join('.');
      (this.byQname.get(tail) ?? this.byQname.set(tail, []).get(tail)!).push(e);
    }
  }

  locate(file: string, line: number, name: string, qual?: string): string {
    if (name === '<module>') return this.modules.get(file)?.id ?? 'f:' + file;
    const exact = this.byDef.get(`${file}:${line}`);
    if (exact && exact.name === name) return exact.id;
    const inFile = this.byFile.get(file) ?? [];
    // decorators move co_firstlineno above the def line
    if (qual && !qual.includes('<')) {
      const parts = qual.split('.');
      const tail = parts.slice(-2).join('.');
      const cands = (this.byQname.get(tail) ?? []).filter((e) => (e.def ?? e.decl)?.file === file);
      if (cands.length === 1) return cands[0].id;
      const near = inFile.find((e) => e.name === name && Math.abs((e.def ?? e.decl)!.line - line) <= 6);
      if (near) return near.id;
    }
    // <genexpr>, <lambda>, nested helpers: the enclosing function
    let best: Entity | undefined;
    for (const e of inFile) {
      if (e.kind !== 'function') continue;
      const d = (e.def ?? e.decl)!;
      if (d.line <= line && line <= (d.endLine ?? d.line) && (!best || d.line >= (best.def ?? best.decl)!.line)) best = e;
    }
    return best?.id ?? exact?.id ?? '';
  }

  /** What the entity of an id is called; a file by its name. */
  nameOf(id: string): string {
    return this.byId.get(id)?.name ?? id.slice(Math.max(id.indexOf(':'), id.lastIndexOf('/')) + 1);
  }

  /**
   * A traced function's name with the classes and functions around it, as the interpreter has it since Python 3.11
   * (`Class.method`, `outer.<locals>.inner`); before, it knows the name alone. `id`: what `locate` found for it.
   */
  qualname(id: string, name: string): string {
    const e = this.byId.get(id);
    // `locate` gives a lambda or a generator expression the function it is in
    const around = e?.name === name ? this.byId.get(e.parent ?? '') : e;
    if (around?.kind === 'class') return `${this.qualname(around.id, around.name)}.${name}`;
    if (around?.kind === 'function') return `${this.qualname(around.id, around.name)}.<locals>.${name}`;
    return name;
  }
}

// ---------------------------------------------------------------------------
// parser
// ---------------------------------------------------------------------------

type Line = Record<string, unknown> | unknown[];

const isVal = (v: unknown): v is Val => Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string';

/**
 * A field of a runtime's record that holds text (a file, a name, a signal): the text, a number or boolean written
 * out, or `or` when it is missing or no text, so that a record written wrong never shows as "[object Object]".
 */
export function textOf(v: unknown, or = ''): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : or;
}

/** A field of a runtime's record that holds a list: its items, each still to be checked, or none. */
const items = (v: unknown): readonly unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

/** How many lines, or events, are read before giving way (shared/slices.ts): a millisecond of it at most. */
const STEP = { lines: 200, events: 1_000 };

export const parseTrace = (text: string, g: CodeGraph, opts?: ParseTraceOptions): RunTrace => atOnce(readTrace(text, g, opts));

/** Reads a trace: a hundred thousand calls take a few tenths of a second, so it gives way. */
export function* readTrace(text: string, g: CodeGraph, opts: ParseTraceOptions = {}): Generator<void, RunTrace> {
  /** The functions the trace's own records name, and where in here the one of a number is. */
  const told: TraceFn[] = [];
  const toldAt = new Map<number, number>();
  const threads = new Map<number, TraceThread>();
  const events: unknown[][] = [];
  const exceptions: TraceException[] = [];
  const stacks: { th: number; fns: number[] }[] = [];
  let calls: [number, number][] = [];
  /** What the threads did, as the runtime counted it: [caller, callee, thread, calls] and [thread, its times…]. */
  const counted: [number, number, number, number][] = [];
  const threadRows: unknown[] = [];
  let end: Record<string, unknown> | undefined;
  let profRaw: Record<string, unknown> | undefined;
  let ioRaw: Record<string, unknown> | undefined;
  let crash: string | undefined;
  let stopSignal: string | undefined;
  let header: Record<string, unknown> = {};
  const locator = () => EntityLocator.of(g);
  /** thread id → fid of the function that started it, as written (mapped once the function table is complete) */
  const startedBy = new Map<number, number>();
  /** The calls threads were in when the trace began, as events of their own: ['in', t, th, fid]. */
  const within: unknown[][] = [];

  let bad = 0;
  let steps = 0;
  for (const raw of text.split('\n')) {
    if (++steps % STEP.lines === 0) yield;
    if (!raw) continue;
    let l: Line;
    try {
      l = JSON.parse(raw) as Line;
    } catch {
      bad++; // a line cut off by a crash or a kill
      continue;
    }
    if (Array.isArray(l)) {
      events.push(l);
      continue;
    }
    switch (l.k) {
      case 'h':
        header = l;
        break;
      case 'f': {
        const written = textOf(l.file);
        const file = opts.mapFile && written ? opts.mapFile(written) : written;
        const line = Number(l.line ?? 0);
        const name = textOf(l.name, '?');
        const qual = typeof l.q === 'string' ? l.q : name;
        const id = locator().locate(file, line, name, qual);
        toldAt.set(Number(l.id), told.length);
        told.push({ id, name: qual === name ? locator().qualname(id, name) : qual, file, line });
        break;
      }
      case 't': {
        const id = Number(l.id);
        const start = Number(l.t ?? 0);
        threads.set(id, { id, name: textOf(l.name, `thread-${id}`), parent: typeof l.parent === 'number' ? l.parent : undefined, start });
        if (typeof l.by === 'number') startedBy.set(id, l.by);
        for (const fid of items(l.in)) within.push(['in', start, id, fid]);
        break;
      }
      case 'exc':
        exceptions.push({
          t: Number(l.t ?? 0),
          th: Number(l.th ?? 0),
          fn: -1,
          type: textOf(l.type, 'Exception'),
          msg: textOf(l.msg),
          uncaught: !!l.uncaught,
          frames: Array.isArray(l.frames) ? (l.frames as [number, number][]) : undefined,
          file: typeof l.file === 'string' ? (opts.mapFile ? opts.mapFile(l.file) : l.file) : undefined,
          line: typeof l.line === 'number' ? l.line : undefined,
        });
        break;
      case 'stack':
        stacks.push({ th: Number(l.th), fns: Array.isArray(l.fids) ? (l.fids as number[]) : [] });
        break;
      case 'agg':
        if (Array.isArray(l.calls)) calls = l.calls as [number, number][];
        for (const e of items(l.edges)) counted.push(e as [number, number, number, number]);
        for (const row of items(l.threads)) threadRows.push(row);
        break;
      case 'prof':
        profRaw = l;
        for (const row of items(l.threads)) threadRows.push(row); // (where older tracers wrote them)
        break;
      case 'io':
        ioRaw = l;
        break;
      case 'crash':
        crash = textOf(l.sig, 'crash');
        break;
      case 'stopped':
        // C/C++: the stop signal it received (Python writes it on its end record)
        stopSignal = signalName(textOf(l.sig)) ?? stopSignal;
        break;
      case 'end':
        end = l;
        if (typeof l.stopped === 'string') stopSignal = signalName(l.stopped) ?? stopSignal;
        if (typeof l.crash === 'string') crash = l.crash; // Python: the exception no one caught
        break;
    }
  }
  const lang = langNamed(header.lang);
  const numbered = numbersFunctions(lang);
  const fns = numbered ? (opts.functions?.fns ?? []) : told;
  const F = (fid: unknown): number => (numbered ? opts.functions?.places[Number(fid)] : toldAt.get(Number(fid))) ?? -1;
  const self = receiverArg(lang);
  for (const [id, fid] of startedBy) {
    const th = threads.get(id);
    const f = F(fid);
    if (th && f >= 0) th.by = f;
  }

  // events → spans (per-thread stacks); per-thread buffers arrive out of order
  const timeline = (within.length ? [...within, ...events] : events).sort((a, b) => Number(a[1]) - Number(b[1]));
  const spans: Spans = { t: [], end: [], th: [], fn: [], parent: [], depth: [] };
  const inherited: number[] = [];
  const args: Record<number, ArgVal[]> = {};
  const rets: Record<number, Val> = {};
  const selfs: Record<number, string> = {};
  const stack = new Map<number, number[]>();
  /** Per thread, an exception of unknown type that has just left a call: the caller it leaves next is one it passes. */
  const leaving = new Map<number, TraceException>();
  let tMax = 0;
  for (const ev of timeline) {
    if (++steps % STEP.events === 0) yield;
    const kind = ev[0];
    const t = Number(ev[1]);
    const th = Number(ev[2]);
    if (t > tMax) tMax = t;
    if (!threads.has(th)) threads.set(th, { id: th, name: th === 1 ? 'main' : `thread-${th}`, start: t });
    const st = stack.get(th) ?? stack.set(th, []).get(th)!;
    if (kind !== 'x') leaving.delete(th);
    if (kind === 'c' || kind === 'in') {
      const fn = F(ev[3]);
      const i = spans.t.length;
      const parent = st.length ? st[st.length - 1] : -1;
      spans.t.push(t);
      spans.end.push(-1);
      spans.th.push(th);
      spans.fn.push(fn);
      spans.parent.push(parent);
      spans.depth.push(st.length);
      st.push(i);
      const th0 = threads.get(th)!;
      if (th0.entry === undefined && parent === -1) th0.entry = fn;
      if (kind === 'in') {
        inherited.push(i);
        continue;
      }
      // the arguments; before them, where it is none of them, the object the method runs on
      if (typeof ev[4] === 'string') selfs[i] = ev[4];
      const list = items(Array.isArray(ev[4]) ? ev[4] : ev[5]).filter((x): x is ArgVal => Array.isArray(x) && typeof x[0] === 'string');
      if (list.length) {
        args[i] = list;
        if (self !== undefined && list[0][0] === self && list[0][3]) selfs[i] = String(list[0][3]);
      }
    } else if (kind === 'r' || kind === 'x') {
      const fn = F(ev[3]);
      // pop to the matching call (tolerates returns that never arrived)
      let k = st.length - 1;
      while (k >= 0 && spans.fn[st[k]] !== fn) k--;
      let span = -1;
      if (k >= 0) {
        span = st[k];
        while (st.length > k) {
          const s = st.pop()!;
          if (spans.end[s] < 0) spans.end[s] = t;
        }
      } else if (kind === 'x' && st.length) span = st[st.length - 1]; // C/C++ crash: still inside
      if (kind === 'r' && isVal(ev[4]) && span >= 0) rets[span] = ev[4];
      if (kind === 'x') {
        const type = textOf(ev[4]);
        // a stop (Stop, time limit, docker stop) is no failure: the spans end, nothing turns red. C/C++ write its signal
        // here, Python an exception of its own on SIGINT
        const stop = type === 'KeyboardInterrupt' ? stopSignal === 'SIGINT' : type.startsWith('SIG') && isStopSignal(type, [stopSignal, opts.exit?.stopSignal]);
        if (stop) continue;
        if (!type && leaving.has(th)) continue;
        const x: TraceException = { t, th, fn, type, msg: textOf(ev[5]), line: Number(ev[6] ?? 0) || undefined, span: span >= 0 ? span : undefined };
        if (isFault(x)) x.uncaught = true;
        exceptions.push(x);
        if (!type) leaving.set(th, x);
      }
    } else if (kind === 's') {
      // thread start request (python) — entry is known when the thread's first call arrives
    } else if (kind === 'e') {
      const tt = threads.get(th);
      if (tt) tt.end = t;
    }
  }
  const endT = Math.max(tMax, Number(end?.t ?? 0));
  // by the time of day, the only clock that the process has in common with who stopped it: the trace's own goes a little
  // faster or slower, and stands still while a hook holds the program
  const before = opts.stoppedAt !== undefined && typeof end?.wall === 'number' && end.wall / 1e6 < opts.stoppedAt;
  for (let i = 0; i < spans.t.length; i++) if (spans.end[i] < 0) spans.end[i] = endT;
  if (inherited.length) spans.inherited = inherited;
  for (const th of threads.values()) {
    if (th.end === undefined) th.end = endT;
  }

  // uncaught exceptions: attach to the innermost traced frame
  for (const x of exceptions) {
    if (x.fn >= 0 || !x.frames?.length) continue;
    x.frames = x.frames.map(([f, line]) => [F(f), line] as [number, number]).filter(([f]) => f >= 0);
    const last = x.frames[x.frames.length - 1];
    if (last) {
      x.fn = last[0];
      if (!x.file) x.line = last[1];
    }
  }
  nameUnknown(exceptions);
  // the crash event has the function; the uncaught record has the traceback: merge per thread
  const keyOf = (x: TraceException) => JSON.stringify([x.th, x.type, x.msg]);
  // (a program's own is known once the interpreter ends it, after its other threads: it left when it left its last function)
  const lastLeft = new Map<string, number>();
  for (const x of exceptions) if (!x.uncaught) lastLeft.set(keyOf(x), x.t);
  for (const x of exceptions) if (x.uncaught) x.t = Math.min(x.t, lastLeft.get(keyOf(x)) ?? x.t);
  const merged: TraceException[] = [];
  const alike = new Map<string, TraceException[]>();
  for (const x of exceptions) {
    const key = keyOf(x);
    const same = alike.get(key) ?? alike.set(key, []).get(key)!;
    const twin = x.type ? same.find((m) => Math.abs(m.t - x.t) < 5e9) : undefined;
    if (twin) {
      twin.frames ??= x.frames;
      twin.uncaught ||= x.uncaught;
      if (twin.fn < 0) twin.fn = x.fn;
      twin.line ??= x.line;
      twin.span ??= x.span;
    } else {
      merged.push(x);
      same.push(x);
    }
  }
  // a fault has no traceback: its frames are the calls its thread was in
  for (const x of merged) {
    if (isFault(x) && !x.frames) {
      const s = stacks.find((st) => st.th === x.th);
      if (s) x.frames = s.fns.map((f) => [F(f), 0] as [number, number]).filter(([f]) => f >= 0);
    }
  }

  // a thread's calls as its runtime counted them; where it could not write that (killed), those recorded in detail
  const finalEdges = [
    ...counted.map(([a, b, th, n]): Run['edges'][number] => [a < 0 ? -1 : F(a), F(b), th, n]).filter(([, to]) => to >= 0),
    ...recordedEdges(spans, new Set(counted.map(([, , th]) => th))),
  ];
  const finalCalls = calls.length ? calls.map(([f, n]): [number, number] => [F(f), n]).filter(([f]) => f >= 0) : callsOf(finalEdges);

  inferParents(threads, spans, fns, g);
  nameThreads(threads, fns);
  const threadCalls = new Map<number, number>();
  for (const [, , th, n] of finalEdges) threadCalls.set(th, (threadCalls.get(th) ?? 0) + n);
  const prof = profRaw ? readProfile({ ...profRaw, threads: threadRows }, F, threadCalls, opts.cal) : undefined;
  const io = ioRaw ? readIo(ioRaw, F, opts.mapPath) : undefined;

  const trace: RunTrace = {
    schema: 1,
    lang,
    command: opts.command ?? '',
    started: opts.started ?? new Date().toISOString(),
    durationNs: endT,
    exit: {
      ...opts.exit,
      ...(before ? { stopped: undefined, timedOut: undefined } : {}),
      // as the process's runner knows it, else as the runtime wrote it (Python; one of several processes of a container)
      code: opts.exit?.code ?? (typeof end?.exit === 'number' && !opts.exit?.signal ? end.exit : null),
      crash: crash ?? opts.exit?.crash,
      ...(stopSignal || opts.exit?.stopSignal ? { stopSignal: stopSignal ?? opts.exit?.stopSignal } : {}),
    },
    truncated: Number(end?.dropped ?? 0) > 0,
    events: Number(end?.events ?? events.length),
    dropped: Number(end?.dropped ?? 0) + bad,
    fns,
    threads: [...threads.values()].sort((a, b) => a.id - b.id),
    spans,
    args,
    rets,
    selfs,
    exceptions: merged,
    calls: finalCalls,
    edges: finalEdges,
    stacks: stacks.length ? stacks.map((s) => ({ th: s.th, fns: s.fns.map(F).filter((f) => f >= 0) })) : undefined,
    objects: [],
    output: opts.output ?? '',
    pid: num(header.pid),
    ppid: num(header.ppid),
    exe: typeof header.exe === 'string' && header.exe ? header.exe : undefined,
    clock: typeof header.mono === 'number' || typeof header.wall === 'number' ? { mono: num(header.mono), wall: num(header.wall) } : undefined,
    prof,
    io,
  };
  trace.objects = collectObjects(trace, objectLabeler(trace, g));
  return trace;
}

/** Whether a failure is a fault the runtime caught (a crash), not an exception of the language: it is named by its signal. */
const isFault = (x: Pick<TraceException, 'type'>): boolean => signalName(x.type) === x.type;

/**
 * A run as `code-graph trace` saved it. What earlier versions left to the run's language is said here as this version's
 * runs say it: that a fault ended the program, and each program's own language in a run of several.
 */
export function savedRun(tr: RunTrace): RunTrace {
  const langOfCalls = (threads: readonly number[]): Lang | undefined => {
    const mine = new Set(threads);
    const span = tr.spans.th.findIndex((th) => mine.has(th));
    return languageOf(tr.fns[tr.spans.fn[span]]?.file ?? '');
  };
  return {
    ...tr,
    exceptions: tr.exceptions.map((x) => (isFault(x) ? { ...x, uncaught: true } : x)),
    ...(tr.procs && { procs: tr.procs.map((p) => ({ ...p, lang: p.lang ?? langOfCalls(p.threads) })) }),
  };
}

/** An uncaught exception names those of unknown type that left the functions on its way out, the last ones of its thread. */
function nameUnknown(exceptions: TraceException[]): void {
  for (const known of exceptions) {
    if (!known.uncaught || !known.frames) continue;
    let outer = -1; // where on the way (outermost first) the exception looked at last left
    for (let i = exceptions.length - 1; i >= 0; i--) {
      const x = exceptions[i];
      if (x.type || x.th !== known.th || x.t > known.t) continue;
      const at = known.frames.findIndex(([fn], j) => j > outer && fn === x.fn);
      if (at < 0) break;
      outer = at;
      x.type = known.type;
      x.msg = known.msg;
    }
  }
}

// what the io record's fields may say, asked of whatever was read there
const IO_KINDS: ReadonlySet<unknown> = new Set<IoEndpoint['kind']>(['tcp', 'udp', 'unix', 'file']);
const IO_ROLES: ReadonlySet<unknown> = new Set<IoEndpoint['role']>(['client', 'server', 'file']);
const IO_OPS: ReadonlySet<unknown> = new Set<IoOp>(['connect', 'listen', 'accept', 'send', 'recv', 'open', 'read', 'write']);

/** The runtime's "io" record, its function ids mapped to the trace's table and file paths to the workspace's. */
function readIo(l: Record<string, unknown>, F: (fid: unknown) => number, mapPath?: (abs: string) => string): RunIo | undefined {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const eps: IoEndpoint[] = [];
  const epMap: number[] = [];
  for (const item of items(l.eps)) {
    const e = items(item);
    if (!IO_KINDS.has(e[0]) || !IO_ROLES.has(e[1])) {
      epMap.push(-1);
      continue;
    }
    const kind = e[0] as IoEndpoint['kind'];
    const ep: IoEndpoint = { kind, role: e[1] as IoEndpoint['role'], addr: str(e[2]) };
    if (kind === 'file' && ep.addr && mapPath) ep.addr = mapPath(ep.addr);
    if (str(e[3])) ep.host = str(e[3]);
    if (str(e[4])) ep.local = str(e[4]);
    if (str(e[5])) ep.peer = str(e[5]);
    if (e[6] === 'r' || e[6] === 'w' || e[6] === 'rw') ep.mode = e[6];
    epMap.push(eps.length);
    eps.push(ep);
  }
  const rows: IoRow[] = [];
  for (const item of items(l.rows)) {
    const r = items(item);
    if (r.length < 9 || !IO_OPS.has(r[2])) continue;
    const ep = epMap[Number(r[3])] ?? -1;
    const nums = [r[0], r[1], ...r.slice(4, 9)].map(Number);
    if (ep < 0 || !nums.every(Number.isFinite)) continue;
    const fid = Number(r[0]);
    rows.push([fid >= 0 ? F(fid) : -1, nums[1], r[2] as IoOp, ep, nums[2], nums[3], nums[4], nums[5], nums[6]]);
  }
  if (!eps.length) return undefined;
  const conns: IoConn[] = [];
  const connMap = items(l.conns).map((item) => {
    const c = items(item);
    const ep = epMap[Number(c[0])] ?? -1;
    const nums = c.slice(3, 9).map(Number);
    if (ep < 0 || nums.length < 6 || !nums.every(Number.isFinite)) return -1;
    const [outAt, inAt, flags, fid, th, t] = nums;
    const has = (bit: number): [boolean, boolean] => [(flags & bit) !== 0, (flags & (bit << 1)) !== 0];
    return conns.push({ ep, own: str(c[1]), other: str(c[2]), since: [outAt, inAt], plain: has(1), cut: has(4), ...(fid > -2 ? { by: { fn: fid >= 0 ? F(fid) : -1, th, t } } : {}) }) - 1;
  });
  const flow: IoFlow[] = [];
  for (const item of items(l.flow)) {
    const r = items(item).map(Number);
    const conn = connMap[r[0]] ?? -1;
    if (conn < 0 || r.length < 8 || !r.every(Number.isFinite) || (r[1] !== 0 && r[1] !== 1)) continue;
    flow.push([conn, r[1], r[2] >= 0 ? F(r[2]) : -1, r[3], r[4], r[5], r[6], r[7]]);
  }
  const ips = items(l.ips).filter((x): x is string => typeof x === 'string' && !!x);
  return { eps, rows, ...(conns.length ? { conns, flow } : {}), ...(ips.length ? { ips } : {}), lost: Number(l.lost ?? 0) || 0 };
}

/**
 * The runtime's "prof" record, its ids mapped to the trace's tables, with what tracing cost taken out of every
 * call: beyond what the tracer timed of itself, a traced call costs `in` ns inside the callee and `all` − `in` in
 * its caller (calibrated by the runtime; calls whose events were written told from the others), so a
 * function loses `in` per call and `all` − `in` per call it made, and a total loses `in` and then `all` per traced
 * call inside it, each of them as much longer as the run took for it (`paceOf`). CPU time loses as much as self time
 * but for the waits, and never exceeds it.
 */
function readProfile(l: Record<string, unknown>, F: (fid: unknown) => number, threadCalls: Map<number, number>, parents?: number[]): TraceProfile | undefined {
  const rows = (v: unknown, min: number): number[][] =>
    Array.isArray(v)
      ? v.filter((r): r is unknown[] => Array.isArray(r) && r.length >= min).map((r) => r.map(Number)).filter((r) => r.every(Number.isFinite))
      : [];
  // fns: [fid, calls, self, total, outer, outerIn, max, maxIn, cpu, written?, min?] · edges: [from, to, calls, total, inner, written?]
  const fnRows = rows(l.fns, 9);
  const edgeRows = rows(l.edges, 5);
  if (!fnRows.length) return undefined;
  const cal = readCalibration(l) ?? parents;
  const [inN, allN, inW = inN, allW = allN, event] = cal ?? [0, 0];
  // threads: [id, CPU time, tracer's time, time on a CPU and waiting for one (Linux schedstat), events only counted, tracer's time for them]
  const threadRows = rows(l.threads, 2);
  const stretch = busyStretch(threadRows, threadCalls);
  const pace = paceOf(threadRows, event);
  // not known: as fast as while calibrating, or faster. A call is never shorter than what tracing adds inside it, so where
  // one was, the machine went slower while calibrating, by at least that much
  const shortest = Math.min(...fnRows.map((r) => (r.length > 10 && r[10] >= 0 ? r[10] : Infinity)));
  const onCpu = pace ?? (shortest < inN ? Math.max(0.5, shortest / inN) : 1);
  const longer = onCpu * stretch;
  const inOf = (calls: number, written: number) => (calls - written) * inN + written * inW;
  const outOf = (calls: number, written: number) => (calls - written) * Math.max(0, allN - inN) + written * Math.max(0, allW - inW);
  // the calls inside a call are not told apart: they were written as often as the run's calls were
  let calls = 0;
  let written = 0;
  for (const r of fnRows) {
    calls += r[1];
    written += r[9] ?? 0;
  }
  const allInside = longer * (allN + (allW - allN) * (calls ? written / calls : 0));
  const made = new Map<number, number>();
  for (const r of edgeRows) made.set(r[0], (made.get(r[0]) ?? 0) + outOf(r[2], r[5] ?? 0));
  const sampled = l.cpu === true;
  const fns: number[][] = [];
  for (const [fid, n, self, total, outer, outerIn, max, maxIn, cpu, w = 0] of fnRows) {
    const f = F(fid);
    if (f < 0) continue;
    const cost = inOf(n, w) + (made.get(fid) ?? 0);
    const s = Math.max(0, self - longer * cost);
    const each = longer * (n ? inOf(n, w) / n : inN);
    fns.push([
      f,
      n,
      s,
      Math.max(0, total - outer * each - outerIn * allInside),
      Math.max(0, max - each - maxIn * allInside),
      sampled ? Math.min(s, Math.max(0, cpu - onCpu * cost)) : -1,
    ]);
  }
  const edges: number[][] = [];
  for (const [a, b, n, time, inner, w = 0] of edgeRows) {
    const to = F(b);
    if (to < 0) continue;
    edges.push([a < 0 ? -1 : F(a), to, n, Math.max(0, time - longer * inOf(n, w) - inner * allInside)]);
  }
  const threads = threadRows.map(([th, cpu, tracer = 0]) => [th, cpu, tracer + (threadCalls.get(th) ?? 0) * allInside] as [number, number, number]);
  return {
    fns,
    edges,
    threads,
    cpu: sampled,
    every: typeof l.every === 'number' ? l.every : undefined,
    cal: cal ? [longer * inN, longer * allN] : undefined,
    ...(threadRows.some((r) => (r[3] ?? 0) > 0) ? { stretch } : {}),
    ...(pace !== undefined ? { pace } : {}),
  };
}

/** What the runtime's "prof" record says a traced call costs: [in, all, inW?, allW?, event?]. */
function readCalibration(l: Record<string, unknown>): number[] | undefined {
  const raw = items(l.cal).map(Number);
  return raw.length >= 2 && raw.every((x) => Number.isFinite(x) && x >= 0) ? raw : undefined;
}

/** What a trace's runtime measured a traced call to cost, for the processes its program `fork`ed (`ParseTraceOptions.cal`). */
export function calibrationOf(text: string): number[] | undefined {
  // one of the last records: no need to read the others
  const at = text.search(/^\{"k": ?"prof"/m);
  if (at < 0) return undefined;
  const end = text.indexOf('\n', at);
  try {
    return readCalibration(JSON.parse(text.slice(at, end < 0 ? undefined : end)) as Record<string, unknown>);
  } catch {
    return undefined; // cut off
  }
}

/** Fewer events than this say little. */
const ENOUGH = 10_000;

/**
 * How much longer a call's cost took in the run than when it was calibrated, waits for a CPU left out (`busyStretch`).
 * The calibration is over in a few milliseconds after the run, while a processor goes faster at one moment and slower at
 * the next, by half as much again where others share it, and a large program leaves the tracer colder caches. But the
 * tracer times most of what it costs itself, at every call, and an event it only counts is the same work each time: what
 * these took in the run, over what one takes in the calibration (`event`), is what the rest of the cost grew by too.
 * Undefined when there were too few of them.
 */
function paceOf(threads: readonly number[][], event = 0): number | undefined {
  let events = 0;
  let took = 0;
  for (const [, , , , , counted = 0, spent = 0] of threads) {
    events += counted;
    took += spent;
  }
  return events >= ENOUGH && event > 0 ? took / events / event : undefined;
}

/**
 * How much a busy machine stretched the traced calls, by the scheduler's account: every call of the program waits its
 * turn for a CPU in proportion to its length, the tracer's part included. A thread that waited W for a CPU while it ran
 * for R had each of its calls stretched by (R + W) / R. The threads' factors are weighed by their calls; 1 when the
 * account is not known (not Linux) or no thread waited.
 */
export function busyStretch(threads: readonly number[][], callsOf: ReadonlyMap<number, number>): number {
  let calls = 0;
  let sum = 0;
  for (const [th, , , run = 0, wait = 0] of threads) {
    const n = callsOf.get(th) ?? 0;
    if (!n || run <= 0) continue;
    calls += n;
    sum += n * ((run + wait) / run);
  }
  return calls ? Math.max(1, sum / calls) : 1;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Labels for objects from what the static graph knows: `this` → its class, a pointer argument → its declared type. */
export function objectLabeler(tr: Run, g: CodeGraph): (span: number, role: 'arg' | 'ret' | 'self', name?: string) => string | undefined {
  let ent: Map<string, Entity> | undefined;
  return (span, role, name) => {
    ent ??= new Map(g.entities.map((e) => [e.id, e]));
    const e = ent.get(tr.fns[tr.spans.fn[span]]?.id ?? '');
    if (!e) return undefined;
    if (role === 'self') {
      const cls = e.parent ? ent.get(e.parent) : undefined;
      return cls?.kind === 'class' ? cls.name : undefined;
    }
    const p = name ? e.params?.find((x) => x.name === name) : undefined;
    return p?.type?.replace(/\s+/g, ' ');
  };
}

/** Threads the OS left unnamed are called after the function they run: rxLoop, txLoop #1, txLoop #2 … */
function nameThreads(threads: Map<number, TraceThread>, fns: TraceFn[]): void {
  const generic = /^(thread-\d+|Dummy-\d+)$/;
  const base = (th: TraceThread) => (th.entry !== undefined ? (fns[th.entry]?.name ?? '').split(/::|\./).pop() ?? '' : '');
  const total = new Map<string, number>();
  for (const th of threads.values()) if (generic.test(th.name) && base(th)) total.set(base(th), (total.get(base(th)) ?? 0) + 1);
  const seen = new Map<string, number>();
  // number in the order the threads are listed (by id, as in the swimlanes), not by start time:
  // two threads can start in one order and take their ids in the other
  for (const th of [...threads.values()].sort((a, b) => a.id - b.id)) {
    const b = base(th);
    if (!generic.test(th.name) || !b) continue;
    const k = (seen.get(b) ?? 0) + 1;
    seen.set(b, k);
    th.name = (total.get(b) ?? 0) > 1 ? `${b} #${k}` : b;
  }
}

/**
 * For threads whose start the tracer did not see (C/C++ programs linked statically, older traces): the parent is
 * the thread that was running the function that statically spawns the new thread's entry (e.g. Router::start →
 * rxLoop) when it started.
 */
function inferParents(threads: Map<number, TraceThread>, spans: Spans, fns: TraceFn[], g: CodeGraph): void {
  const orphans = [...threads.values()].filter((th) => th.parent === undefined && th.id !== 1 && th.entry !== undefined);
  if (!orphans.length) return;
  const spawners = new Map<string, string[]>();
  for (const r of g.relations) if (r.kind === 'spawn') (spawners.get(r.to) ?? spawners.set(r.to, []).get(r.to)!).push(r.from);
  for (const th of orphans) {
    const from = new Set(spawners.get(fns[th.entry!]?.id ?? '') ?? []);
    let best = -1;
    for (let i = 0; i < spans.t.length && spans.t[i] <= th.start; i++) {
      if (spans.th[i] === th.id || spans.end[i] < th.start) continue;
      if (from.has(fns[spans.fn[i]]?.id ?? '')) best = i;
    }
    if (best >= 0) th.parent = spans.th[best];
    else if (threads.has(1)) th.parent = 1;
  }
}

/** The label of an object known only as what a method ran on, until a better one is found. */
const SELF = 'self';

/** Values that carry an identity and travel: seen in ≥ 2 functions or threads. */
export function collectObjects(
  tr: RunTrace,
  labelOf?: (span: number, role: 'arg' | 'ret' | 'self', name?: string) => string | undefined,
): TraceObject[] {
  const m = new Map<string, TraceObject & { fnSet: Set<number>; thSet: Set<number> }>();
  // an address, `self`, or an untyped pointer (`void*` in a thread's start function): a typed sighting names it better
  const vague = (l: string) => l === SELF || /^(0x|\(nil\))/.test(l) || /^(const\s+)?void\s*\*$/.test(l.trim());
  const see = (id: string | null | undefined, label: string, kind: ValKind, span: number, role: 'arg' | 'ret' | 'self' = 'arg', name?: string) => {
    if (!id || id === '0x0' || id === '(nil)') return;
    let o = m.get(id);
    const t = tr.spans.t[span];
    if (vague(label)) label = labelOf?.(span, role, name) ?? label;
    if (!o) {
      o = { id, label, kind, n: 0, fns: [], threads: [], first: t, last: t, fnSet: new Set(), thSet: new Set() };
      m.set(id, o);
    } else if (vague(o.label) && !vague(label)) o.label = label;
    o.n++;
    o.fnSet.add(tr.spans.fn[span]);
    o.thSet.add(tr.spans.th[span]);
    if (t < o.first) o.first = t;
    if (t > o.last) o.last = t;
    if (o.kind === 'o' && kind !== 'o') {
      o.kind = kind;
      o.label = label;
    }
  };
  const langOf = langOfThread(tr);
  /** What the object a call runs on is called among its arguments, where it is one of them. */
  const selfArg = (span: number) => receiverArg(langOf(tr.spans.th[span]));
  for (const [k, list] of Object.entries(tr.args)) {
    const span = Number(k);
    const self = selfArg(span);
    for (const a of list) if (a[3] && (a[1] === 'o' || a[1] === 'c')) see(a[3], a[2], a[1], span, a[0] === self ? 'self' : 'arg', a[0]);
  }
  for (const [k, v] of Object.entries(tr.rets)) if (v[2] && (v[0] === 'o' || v[0] === 'c')) see(v[2], v[1], v[0], Number(k), 'ret');
  for (const [k, id] of Object.entries(tr.selfs)) if (selfArg(Number(k)) === undefined) see(id, SELF, 'o', Number(k), 'self');
  const out: TraceObject[] = [];
  for (const o of m.values()) {
    if (o.fnSet.size < 2 && o.thSet.size < 2) continue;
    const { fnSet, thSet, ...rest } = o;
    out.push({ ...rest, fns: [...fnSet], threads: [...thSet] });
  }
  return out.sort((a, b) => b.threads.length - a.threads.length || b.fns.length - a.fns.length || b.n - a.n).slice(0, 400);
}

/** Runtime failures → diagnostics on the function where they happened. */
export function traceDiagnostics(tr: Run, g: CodeGraph): Diagnostic[] {
  const byId = new Map(g.entities.map((e) => [e.id, e]));
  const out: Diagnostic[] = [];
  for (const x of tr.exceptions) {
    if (x.file && x.uncaught) {
      out.push({ file: x.file, line: x.line ?? 1, severity: 'error', source: 'runtime', message: `${x.type}: ${x.msg}`, target: 'f:' + x.file });
      continue;
    }
    if (x.fn < 0 || !x.uncaught) continue;
    const f = tr.fns[x.fn];
    const e = f?.id ? byId.get(f.id) : undefined;
    const loc = e?.def ?? e?.decl;
    const file = f?.file ?? loc?.file;
    if (!file && !loc) continue;
    const th = tr.threads.find((t) => t.id === x.th);
    const where = th && tr.threads.length > 1 ? ` (thread ${th.name})` : '';
    out.push({
      file: loc?.file ?? file!,
      line: x.line ?? loc?.line ?? f?.line ?? 1,
      severity: 'error',
      source: 'runtime',
      message: `${x.type}: ${x.msg}${where}`,
      target: e?.id,
    });
  }
  return out;
}
