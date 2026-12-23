/**
 * Traces of several processes that ran together (the containers of a Compose project, a client and its server): one
 * trace from all of them on a common clock (`mergeTraces`), and one process's part of such a trace again
 * (`processTrace`, for a view per container). The trace format and its parser: trace.ts.
 */
import { endingOf } from './ending';
import type { CodeGraph } from '../analysis/model';
import { collectObjects, objectLabeler, recordedCalls, type Val, type ArgVal, type TraceFn, type TraceThread, type TraceProcess, type IoEndpoint, type IoConn, type IoFlow, type IoRow, type RunIo, type Spans, type RunTrace } from './trace';

/** One process of several that ran together. */
export interface ProcessPart {
  name: string;
  trace: RunTrace;
  /** Started by another of them: how it ended is said of it alone, not of the whole run. */
  started?: boolean;
  /** What it ran on (`TraceProcess.machine`); by its name when not given. */
  machine?: string;
}

/**
 * One trace from the traces of several processes that ran at the same time (the containers of a
 * Compose project, a client and its server, a program and those it started): one function table, threads
 * numbered across all processes and named after their process, calls on a common clock, object identities
 * kept apart per process (the same address in two processes is not the same object).
 */
export function mergeTraces(input: ProcessPart[], g: CodeGraph, o: { command: string; output?: string; started?: string }): RunTrace {
  const anchor = (tr: RunTrace) => tr.clock?.mono;
  // the process that started first comes first (a server before its clients)
  const start = (tr: RunTrace) => tr.clock?.mono ?? tr.clock?.wall;
  const parts = input.every((p) => start(p.trace) !== undefined) ? [...input].sort((a, b) => start(a.trace)! - start(b.trace)!) : input;
  const useMono = parts.every((p) => anchor(p.trace) !== undefined);
  const useWall = !useMono && parts.every((p) => p.trace.clock?.wall !== undefined);
  const base = Math.min(...parts.map((p) => (useMono ? anchor(p.trace)! : useWall ? p.trace.clock!.wall! : 0)));
  const offset = parts.map((p) => (useMono ? anchor(p.trace)! - base : useWall ? p.trace.clock!.wall! - base : 0));

  // one function table: C/C++ parts share the instrumenter's, Python parts number their own
  const fns: TraceFn[] = [];
  const fnKey = new Map<string, number>();
  const tables = new Map<TraceFn[], number[]>();
  const place = (f: TraceFn): number => {
    const k = `${f.id}|${f.name}|${f.file ?? ''}|${f.line ?? ''}`;
    let i = fnKey.get(k);
    if (i === undefined) {
      i = fns.length;
      fns.push({ ...f });
      fnKey.set(k, i);
    }
    return i;
  };
  const fnMap = parts.map(({ trace }) => tables.get(trace.fns) ?? tables.set(trace.fns, trace.fns.map(place)).get(trace.fns)!);
  const F = (p: number, f: number) => (f >= 0 ? (fnMap[p][f] ?? -1) : f);

  // threads, numbered across processes
  const threads: TraceThread[] = [];
  const procs: TraceProcess[] = [];
  const thMap = parts.map(() => new Map<number, number>());
  let nextId = 1;
  parts.forEach((p, pi) => {
    const ids: number[] = [];
    for (const th of p.trace.threads) {
      const id = nextId++;
      thMap[pi].set(th.id, id);
      ids.push(id);
    }
    for (const th of p.trace.threads) {
      threads.push({
        id: thMap[pi].get(th.id)!,
        name: parts.length > 1 ? `${p.name} · ${th.name}` : th.name,
        parent: th.parent !== undefined ? thMap[pi].get(th.parent) : undefined,
        by: th.by !== undefined ? F(pi, th.by) : undefined,
        entry: th.entry !== undefined ? F(pi, th.entry) : undefined,
        start: th.start + offset[pi],
        end: th.end !== undefined ? th.end + offset[pi] : undefined,
        proc: pi,
      });
    }
    procs.push({
      name: p.name,
      machine: p.machine ?? machineOf(p.name),
      lang: p.trace.lang,
      pid: p.trace.pid,
      exit: p.trace.exit,
      threads: ids,
      ...(p.trace.io?.ips ? { ips: p.trace.io.ips } : {}),
    });
  });
  const TH = (p: number, th: number) => thMap[p].get(th) ?? th;
  const ident = (p: number, id: string | null | undefined) => (id && id !== '0x0' && id !== '(nil)' && parts.length > 1 ? `${parts[p].name}/${id}` : id);

  // spans on the common clock, in start order
  const order: [number, number][] = [];
  parts.forEach((p, pi) => {
    for (let i = 0; i < p.trace.spans.t.length; i++) order.push([pi, i]);
  });
  const tOf = ([pi, i]: [number, number]) => parts[pi].trace.spans.t[i] + offset[pi];
  order.sort((a, b) => tOf(a) - tOf(b));
  const spanMap = parts.map((p) => new Int32Array(p.trace.spans.t.length));
  order.forEach(([pi, i], k) => (spanMap[pi][i] = k));
  const spans: Spans = { t: [], end: [], th: [], fn: [], parent: [], depth: [] };
  const inherited = parts.flatMap((p, pi) => (p.trace.spans.inherited ?? []).map((i) => spanMap[pi][i]));
  if (inherited.length) spans.inherited = inherited.sort((a, b) => a - b);
  const args: Record<number, ArgVal[]> = {};
  const rets: Record<number, Val> = {};
  const selfs: Record<number, string> = {};
  for (const [pi, i] of order) {
    const s = parts[pi].trace.spans;
    const k = spans.t.length;
    spans.t.push(s.t[i] + offset[pi]);
    spans.end.push(s.end[i] + offset[pi]);
    spans.th.push(TH(pi, s.th[i]));
    spans.fn.push(F(pi, s.fn[i]));
    spans.parent.push(s.parent[i] >= 0 ? spanMap[pi][s.parent[i]] : -1);
    spans.depth.push(s.depth[i]);
    const tr = parts[pi].trace;
    if (tr.args[i]) args[k] = tr.args[i].map((a) => (a[3] ? ([a[0], a[1], a[2], ident(pi, a[3]), a[4]] as ArgVal) : a));
    if (tr.rets[i]) {
      const v = tr.rets[i];
      rets[k] = v[2] ? ([v[0], v[1], ident(pi, v[2]), v[3]] as Val) : v;
    }
    if (tr.selfs[i]) selfs[k] = ident(pi, tr.selfs[i])!;
  }

  const calls = new Map<number, number>();
  parts.forEach((p, pi) => {
    for (const [f, n] of p.trace.calls) calls.set(F(pi, f), (calls.get(F(pi, f)) ?? 0) + n);
  });
  // the run ended as the programs it was started with did
  const own = parts.some((p) => !p.started) ? parts.filter((p) => !p.started) : parts;
  const endings = own.map((p) => ({ name: p.name, exit: p.trace.exit, ending: endingOf(p.trace.exit) }));
  const crashed = endings.find((e) => e.ending.kind === 'crash');
  const failed = endings.find((e) => e.ending.kind === 'failed');
  const trace: RunTrace = {
    schema: 1,
    lang: parts[0]?.trace.lang,
    command: o.command,
    started: o.started ?? parts[0]?.trace.started ?? new Date().toISOString(),
    durationNs: Math.max(0, ...parts.map((p, pi) => p.trace.durationNs + offset[pi])),
    exit: {
      ...(endings.length === 1
        ? endings[0].exit
        : {
            code: failed?.exit.code ?? (endings.every((e) => e.exit.code === 0) ? 0 : null),
            timedOut: endings.some((e) => e.exit.timedOut),
            stopped: endings.some((e) => e.exit.stopped) || undefined,
            signal: failed?.exit.signal,
          }),
      crash: crashed ? `${crashed.name}: ${crashed.ending.detail}` : undefined,
    },
    truncated: parts.some((p) => p.trace.truncated),
    events: parts.reduce((n, p) => n + p.trace.events, 0),
    dropped: parts.reduce((n, p) => n + p.trace.dropped, 0),
    fns,
    threads,
    spans,
    args,
    rets,
    selfs,
    exceptions: parts
      .flatMap((p, pi) =>
        p.trace.exceptions.map((x) => ({
          ...x,
          t: x.t + offset[pi],
          th: TH(pi, x.th),
          fn: F(pi, x.fn),
          frames: x.frames?.map(([f, line]) => [F(pi, f), line] as [number, number]),
          span: x.span !== undefined ? spanMap[pi][x.span] : undefined,
        })),
      )
      .sort((a, b) => a.t - b.t),
    calls: [...calls],
    edges: parts.flatMap((p, pi) => p.trace.edges.map(([a, b, th, n]) => [F(pi, a), F(pi, b), TH(pi, th), n] as [number, number, number, number])),
    stacks: parts.flatMap((p, pi) => (p.trace.stacks ?? []).map((st) => ({ th: TH(pi, st.th), fns: st.fns.map((f) => F(pi, f)) }))),
    objects: [],
    output: o.output ?? parts.map((p) => p.trace.output).join(''),
    clock: useMono ? { mono: base } : useWall ? { wall: base } : undefined,
    procs,
    prof: parts.some((p) => p.trace.prof)
      ? {
          fns: parts.flatMap((p, pi) => (p.trace.prof?.fns ?? []).map(([f, ...rest]) => [F(pi, f), ...rest.slice(0, 5), pi])),
          edges: parts.flatMap((p, pi) => (p.trace.prof?.edges ?? []).map(([a, b, ...rest]) => [F(pi, a), F(pi, b), ...rest.slice(0, 2), pi])),
          threads: parts.flatMap((p, pi) => (p.trace.prof?.threads ?? []).map(([th, c, cost]) => [TH(pi, th), c, cost] as [number, number, number])),
          cpu: parts.some((p) => p.trace.prof?.cpu),
          every: parts.find((p) => p.trace.prof?.every)?.trace.prof?.every,
          ...(parts.some((p) => p.trace.prof?.stretch) ? { stretch: Math.max(...parts.map((p) => p.trace.prof?.stretch ?? 1)) } : {}),
        }
      : undefined,
    io: mergeIo(parts.map((p) => p.trace.io), F, TH, offset),
  };
  trace.objects = collectObjects(trace, objectLabeler(trace, g));
  return trace;
}

/** The container a process ran in, by its name in a Compose run: `api/server#12` → `api` (replicas `api-1`, `api-2` stay apart). */
export const machineOf = (name: string): string => name.split('/')[0];

/** The "io" of several processes as one: endpoints marked with their process, rows on the merged tables and clock. */
function mergeIo(parts: (RunIo | undefined)[], F: (p: number, f: number) => number, TH: (p: number, th: number) => number, offset: number[]): RunIo | undefined {
  if (!parts.some((x) => x)) return undefined;
  const eps: IoEndpoint[] = [];
  const rows: IoRow[] = [];
  const conns: IoConn[] = [];
  const flow: IoFlow[] = [];
  let lost = 0;
  parts.forEach((io, pi) => {
    if (!io) return;
    const base = eps.length;
    for (const e of io.eps) eps.push({ ...e, proc: pi });
    for (const [fn, th, op, ep, n, bytes, first, last, errors] of io.rows)
      rows.push([F(pi, fn), th ? TH(pi, th) : 0, op, base + ep, n, bytes, first + offset[pi], last + offset[pi], errors]);
    const conn = conns.length;
    const th = (id: number) => (id ? TH(pi, id) : 0);
    for (const c of io.conns ?? []) conns.push({ ...c, ep: base + c.ep, ...(c.by ? { by: { fn: F(pi, c.by.fn), th: th(c.by.th), t: c.by.t + offset[pi] } } : {}) });
    for (const [c, dir, fn, id, n, bytes, first, last] of io.flow ?? []) flow.push([conn + c, dir, F(pi, fn), th(id), n, bytes, first + offset[pi], last + offset[pi]]);
    lost += io.lost;
  });
  return { eps, rows, ...(conns.length ? { conns, flow } : {}), lost };
}

/** Whether a run's processes ran on other machines than this one: the containers of a Compose project. */
export const inContainers = (tr: RunTrace | undefined): boolean => !!tr?.procs?.some((p) => p.machine !== '');

/**
 * One process of a trace of several (a container of a Compose run, one file of several loaded): its
 * threads, calls, values and failures only, on the same clock, so views of two processes line up.
 * Undefined when the trace has no process of that name.
 */
export function processTrace(tr: RunTrace, name: string, g: CodeGraph): RunTrace | undefined {
  const pi = tr.procs?.findIndex((p) => p.name === name) ?? -1;
  if (pi < 0) return undefined;
  const proc = tr.procs![pi];
  const mine = new Set(proc.threads);
  const prefix = `${name} · `;
  const spanMap = new Map<number, number>();
  const spans: Spans = { t: [], end: [], th: [], fn: [], parent: [], depth: [] };
  const args: Record<number, ArgVal[]> = {};
  const rets: Record<number, Val> = {};
  const selfs: Record<number, string> = {};
  for (let i = 0; i < tr.spans.t.length; i++) {
    if (!mine.has(tr.spans.th[i])) continue;
    const k = spans.t.length;
    spanMap.set(i, k);
    spans.t.push(tr.spans.t[i]);
    spans.end.push(tr.spans.end[i]);
    spans.th.push(tr.spans.th[i]);
    spans.fn.push(tr.spans.fn[i]);
    spans.parent.push(tr.spans.parent[i] >= 0 ? (spanMap.get(tr.spans.parent[i]) ?? -1) : -1);
    spans.depth.push(tr.spans.depth[i]);
    if (tr.args[i]) args[k] = tr.args[i];
    if (tr.rets[i]) rets[k] = tr.rets[i];
    if (tr.selfs[i]) selfs[k] = tr.selfs[i];
  }
  const inherited = (tr.spans.inherited ?? []).map((i) => spanMap.get(i)).filter((i) => i !== undefined);
  if (inherited.length) spans.inherited = inherited;
  const edges = tr.edges.filter((e) => mine.has(e[2]));
  const calls = new Map<number, number>();
  for (const [, callee, , n] of edges) calls.set(callee, (calls.get(callee) ?? 0) + n);
  const out: RunTrace = {
    ...tr,
    lang: proc.lang,
    command: name,
    exit: proc.exit,
    pid: proc.pid,
    threads: tr.threads
      .filter((th) => mine.has(th.id))
      .map((th) => ({ ...th, name: th.name.startsWith(prefix) ? th.name.slice(prefix.length) : th.name, proc: undefined })),
    spans,
    args,
    rets,
    selfs,
    exceptions: tr.exceptions
      .filter((x) => mine.has(x.th))
      .map((x) => ({ ...x, span: x.span !== undefined ? spanMap.get(x.span) : undefined })),
    calls: [...calls],
    edges,
    stacks: tr.stacks?.filter((st) => mine.has(st.th)),
    events: recordedCalls(spans) * 2,
    objects: [],
    procs: undefined,
    prof: tr.prof
      ? {
          ...tr.prof,
          fns: tr.prof.fns.filter((r) => r[6] === pi).map((r) => r.slice(0, 6)),
          edges: tr.prof.edges.filter((r) => r[4] === pi).map((r) => r.slice(0, 4)),
          threads: tr.prof.threads.filter(([th]) => mine.has(th)),
          cpu: tr.prof.fns.some((r) => r[6] === pi && r[5] >= 0),
        }
      : undefined,
    io: tr.io ? processIo(tr.io, pi, proc.ips) : undefined,
  };
  out.objects = collectObjects(out, objectLabeler(out, g));
  return out;
}

/** One process's endpoints and rows of a merged "io" (endpoints numbered anew). */
function processIo(io: RunIo, pi: number, ips: string[] | undefined): RunIo | undefined {
  const epMap = new Map<number, number>();
  const eps: IoEndpoint[] = [];
  io.eps.forEach((e, i) => {
    if (e.proc !== pi) return;
    epMap.set(i, eps.length);
    const { proc: _proc, ...rest } = e;
    eps.push(rest);
  });
  if (!eps.length) return undefined;
  const rows = io.rows.filter((r) => epMap.has(r[3])).map((r) => [r[0], r[1], r[2], epMap.get(r[3])!, ...r.slice(4)] as IoRow);
  const connMap = new Map<number, number>();
  const conns: IoConn[] = [];
  io.conns?.forEach((c, i) => {
    const ep = epMap.get(c.ep);
    if (ep !== undefined) connMap.set(i, conns.push({ ...c, ep }) - 1);
  });
  const flow = (io.flow ?? []).filter((r) => connMap.has(r[0])).map((r) => [connMap.get(r[0])!, ...r.slice(1)] as IoFlow);
  return { eps, rows, ...(conns.length ? { conns, flow } : {}), ...(ips ? { ips } : {}), lost: 0 };
}
