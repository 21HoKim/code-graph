/**
 * Which function received the bytes another one sent: the connections of a run's processes (trace.ts IoConn), each
 * paired with its other end, and the bytes of the two laid side by side.
 *
 * A stream arrives in the order it was sent, so the thousandth byte sent is the thousandth received, however it was cut
 * up on the way and whatever the clocks of the two ends say: nothing here compares times. What cannot be told that way
 * is left out, never guessed: an end that was not traced or is behind a proxy, bytes counted decrypted on one side alone,
 * two processes of one end writing at once, more than the runtime had room for (runio.ts falls back on totals there).
 * Datagrams may be lost or overtake each other: they are paired only when as many arrived as were sent, and not `sure`.
 *
 * One pass over the rows of either end; no Node modules (the viewer uses it).
 */
import type { IoConn, IoFlow, RunIo } from './trace';

/** Bytes that went from a function to the one that received them, over one connection. */
export interface Exchange {
  /** whether the client sent them */
  out: boolean;
  /** the endpoints (as `ends` numbers them) */
  client: number;
  server: number;
  /** functions (indices into tr.fns, -1: outside traced ones), and the sender's thread */
  from: number;
  to: number;
  th: number;
  bytes: number;
  /** calls that sent them */
  n: number;
  /** when they were sent */
  t: number;
  sure: boolean;
}

/** A connection both of whose ends were seen being made: the function that connected and the one that accepted. */
export interface Opening {
  client: number;
  server: number;
  from: number;
  to: number;
  th: number;
  t: number;
}

export interface Exchanges {
  list: Exchange[];
  openings: Opening[];
  /** Of the bytes each function sent (dir 0) or received (1) at an endpoint, those told in `list`, or known to have
   *  reached nobody: by `toldKey`. */
  told: Map<string, number>;
}

export const toldKey = (end: number, dir: 0 | 1, fn: number): string => `${end}|${dir}|${fn}`;

/** What pairing needs to know of the endpoints: which one each of the trace's is, and which clients reached which servers. */
export interface Ends {
  /** by index into io.eps; -1: none that is shown */
  of: readonly number[];
  links: readonly { client: number; server: number }[];
}

/** One end of a connection: what each process that had it did with it (a `fork`ed child goes on where its parent was). */
interface End {
  conns: number[];
  by?: IoConn['by'];
}

/** The ends that have the same two addresses, in the order they were made (a port is used again). */
interface Group {
  kind: string;
  own: string;
  other: string;
  ends: End[];
}

/** A row with its place in the stream. */
interface Piece {
  from: number;
  to: number;
  row: IoFlow;
}

interface Stream {
  pieces: Piece[];
  cut: boolean;
  plain: boolean;
}

export function exchangesOf(io: RunIo, ends: Ends): Exchanges {
  const out: Exchanges = { list: [], openings: [], told: new Map() };
  const conns = io.conns ?? [];
  if (!conns.length || !ends.links.length) return out;
  const rows: [IoFlow[], IoFlow[]][] = conns.map(() => [[], []]);
  for (const r of io.flow ?? []) rows[r[0]][r[1]].push(r);

  const linked = new Set(ends.links.flatMap((l) => [l.client, l.server]));
  const byEnd = new Map<number, Map<string, Group>>();
  conns.forEach((c, i) => {
    const k = ends.of[c.ep] ?? -1;
    if (!linked.has(k)) return;
    const groups = byEnd.get(k) ?? byEnd.set(k, new Map()).get(k)!;
    const key = `${c.own}|${c.other}`;
    const g = groups.get(key) ?? groups.set(key, { kind: io.eps[c.ep].kind, own: c.own, other: c.other, ends: [] }).get(key)!;
    g.ends.push({ conns: [i], ...(c.by ? { by: c.by } : {}) });
  });
  for (const groups of byEnd.values()) for (const g of groups.values()) g.ends = inherited(g.ends, rows);

  // servers' ends by who is at the other end of them: the client's port, or its process
  const reached = new Map<string, Group[]>();
  for (const s of new Set(ends.links.map((l) => l.server))) {
    for (const g of byEnd.get(s)?.values() ?? []) {
      const key = `${s}|${nameOf(g.other)}`;
      (reached.get(key) ?? reached.set(key, []).get(key)!).push(g);
    }
  }
  for (const { client, server } of ends.links) {
    for (const c of byEnd.get(client)?.values() ?? []) {
      const took = (reached.get(`${server}|${nameOf(c.own)}`) ?? []).filter((s) => sameMachine(c.own, s.other));
      // one of the two not seen: which is which cannot be told
      if (took.length !== 1 || took[0].ends.length !== c.ends.length) continue;
      c.ends.forEach((ce, i) => pair(out, { client, server, kind: c.kind }, ce, took[0].ends[i], conns, rows));
    }
  }
  return out;
}

/** "10.0.0.5:7000" → "7000"; a process ("#12") as it is. */
const nameOf = (addr: string): string => addr.slice(addr.lastIndexOf(':') + 1);

function sameMachine(a: string, b: string): boolean {
  const ip = (x: string) => x.slice(0, Math.max(0, x.lastIndexOf(':'))).replace(/^\[|\]$/g, '');
  const [x, y] = [ip(a), ip(b)];
  const local = (i: string) => i === '::1' || i.startsWith('127.');
  return x === y || x === '*' || y === '*' || (local(x) && local(y));
}

/** Ends in the order they were made, those a child had from its parent joined to the parent's. */
function inherited(list: End[], rows: [IoFlow[], IoFlow[]][]): End[] {
  const made = list.filter((e) => e.by).sort((a, b) => a.by!.t - b.by!.t);
  const rest = list.filter((e) => !e.by).flatMap((e) => e.conns);
  if (!rest.length) return made;
  if (!made.length) return [{ conns: rest }];
  for (const c of rest) {
    const first = Math.min(...rows[c].flatMap((r) => (r.length ? [r[0][6]] : [])));
    const before = made.filter((e) => e.by!.t <= first);
    (before.at(-1) ?? made[0]).conns.push(c);
  }
  return made;
}

/** The bytes of an end in one direction, in order; undefined where two processes moved bytes from the same place on. */
function streamOf(end: End, dir: 0 | 1, conns: IoConn[], rows: [IoFlow[], IoFlow[]][]): Stream | undefined {
  const pieces: Piece[] = [];
  for (const c of end.conns) {
    let at = conns[c].since[dir];
    for (const row of rows[c][dir]) pieces.push({ from: at, to: (at += row[5]), row });
  }
  if (end.conns.length > 1) {
    pieces.sort((a, b) => a.from - b.from);
    if (pieces.some((p, i) => i > 0 && p.from < pieces[i - 1].to)) return undefined;
  }
  return { pieces, cut: end.conns.some((c) => conns[c].cut[dir]), plain: end.conns.some((c) => conns[c].plain[dir]) };
}

function pair(out: Exchanges, l: { client: number; server: number; kind: string }, c: End, s: End, conns: IoConn[], rows: [IoFlow[], IoFlow[]][]): void {
  if (c.by && s.by) out.openings.push({ client: l.client, server: l.server, from: c.by.fn, to: s.by.fn, th: c.by.th, t: c.by.t });
  for (const sent of [true, false]) {
    const tx = streamOf(sent ? c : s, 0, conns, rows);
    const rx = streamOf(sent ? s : c, 1, conns, rows);
    if (!tx || !rx || tx.plain !== rx.plain || !fits(tx, rx, l.kind)) continue;
    lay(out, l, sent, tx, rx);
  }
}

const lengthOf = (s: Stream): number => s.pieces.at(-1)?.to ?? 0;
const callsOf = (s: Stream): number => s.pieces.reduce((n, p) => n + p.row[4], 0);

/** Whether what arrived can be what was sent: not more of it (something was not counted), of datagrams all of them. */
function fits(tx: Stream, rx: Stream, kind: string): boolean {
  if (kind === 'udp') return !tx.cut && !rx.cut && lengthOf(tx) === lengthOf(rx) && callsOf(tx) === callsOf(rx);
  return tx.cut || lengthOf(rx) <= lengthOf(tx);
}

function lay(out: Exchanges, l: { client: number; server: number; kind: string }, sent: boolean, tx: Stream, rx: Stream): void {
  const [sender, receiver] = sent ? [l.client, l.server] : [l.server, l.client];
  const tell = (end: number, dir: 0 | 1, fn: number, bytes: number) => {
    const k = toldKey(end, dir, fn);
    out.told.set(k, (out.told.get(k) ?? 0) + bytes);
  };
  // what the other end does not tell to its end may still have an unknown partner
  if (!rx.cut) for (const p of tx.pieces) tell(sender, 0, p.row[2], p.row[5]);
  if (!tx.cut) for (const p of rx.pieces) tell(receiver, 1, p.row[2], p.row[5]);
  for (let i = 0, j = 0; i < tx.pieces.length && j < rx.pieces.length; ) {
    const a = tx.pieces[i];
    const b = rx.pieces[j];
    const from = Math.max(a.from, b.from);
    const to = Math.min(a.to, b.to);
    if (to > from) {
      const [, , fn, th, n, bytes, first, last] = a.row;
      out.list.push({
        out: sent,
        client: l.client,
        server: l.server,
        from: fn,
        to: b.row[2],
        th,
        bytes: to - from,
        n: Math.max(1, Math.round((n * (to - from)) / bytes)),
        t: first + ((last - first) * (from - a.from)) / bytes,
        sure: l.kind !== 'udp',
      });
      if (rx.cut) tell(sender, 0, fn, to - from);
      if (tx.cut) tell(receiver, 1, b.row[2], to - from);
    }
    if (a.to <= b.to) i++;
    else j++;
  }
}
