/**
 * Which function received what another one sent (core/runtime/ioflow.ts): the bytes of a connection's two ends laid side
 * by side. Records written by hand for the rules, then one program in every language: several functions that send and
 * several that receive on one connection, told apart exactly.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CodeGraph } from '../src/core/analysis/model';
import { FunctionTable } from '../src/core/runtime/functiontable';
import { mergeTraces, processTrace } from '../src/core/runtime/merge';
import { ioMoves, ioWires, overlayIo } from '../src/core/runtime/runio';
import { parseTrace, type RunTrace } from '../src/core/runtime/trace';
import type { Lang } from '../src/shared/langs';
import { IoTimes } from '../src/webview/iotimes';
import { noToolchain, sourceName, tc } from './toolchain';
import { traced } from './traced';

const FNS = ['login', 'put', 'reply', 'check', 'store', 'answer', 'dial', 'take'];
const [LOGIN, PUT, REPLY, CHECK, STORE, ANSWER, DIAL, TAKE] = FNS.keys();

const graph = (): CodeGraph => ({
  schema: 1,
  root: '/x',
  generatedAt: '',
  files: [],
  entities: FNS.map((n, i) => ({ id: `cc:${n}`, kind: 'function', name: n, qname: n, lang: 'c', def: { file: 'a.c', line: 10 * i + 1, endLine: 10 * i + 5 } })),
  relations: [],
  stats: {} as CodeGraph['stats'],
});

type Conn = [ep: number, own: string, other: string, outAt: number, inAt: number, flags: number, fid: number, th: number, t: number];
type Flow = [conn: number, dir: 0 | 1, fid: number, th: number, n: number, bytes: number, first: number, last: number];

/** One process that has the end `ep` of some connections: the totals per function are those of `flow`, and `more`. */
function part(name: string, ep: [string, string, string, string, string, string, string], conns: Conn[], flow: Flow[], more: [fid: number, op: string, bytes: number][] = []) {
  const rows = new Map<string, number[]>();
  const add = (fid: number, op: string, n: number, bytes: number, first: number, last: number) => {
    const r = rows.get(`${fid}|${op}`) ?? rows.set(`${fid}|${op}`, [0, 0, first, last]).get(`${fid}|${op}`)!;
    r[0] += n;
    r[1] += bytes;
    r[3] = last;
  };
  for (const c of conns) if (c[6] > -2) add(c[6], ep[1] === 'client' ? 'connect' : 'accept', 1, 0, c[8], c[8]);
  for (const f of flow) add(f[2], f[1] ? 'recv' : 'send', f[4], f[5], f[6], f[7]);
  for (const [fid, op, bytes] of more) add(fid, op, 1, bytes, 1, 1);
  const io = { k: 'io', eps: [ep], rows: [...rows].map(([k, r]) => [Number(k.split('|')[0]), 1, k.split('|')[1], 0, ...r, 0]), conns, flow, ips: [], lost: 0 };
  const text = [
    '{"k":"h","schema":"code-graph-trace/1","lang":"c","clock":"ns","pid":7,"mono":1000}',
    '{"k":"t","id":1,"t":0,"name":"main"}',
    '["c",1,1,0,null,[]]',
    '["r",900,1,0]',
    JSON.stringify(io),
    '{"k":"end","t":1000,"events":2,"dropped":0}',
  ].join('\n');
  return { name, trace: parseTrace(text, graph(), { functions: new FunctionTable(FNS.map((n) => ({ id: `cc:${n}`, name: n }))) }) };
}

const client = (conns: Conn[], flow: Flow[], more?: [number, string, number][]) => part('web', ['tcp', 'client', '10.0.0.3:7000', 'api', '10.0.0.2', '', ''], conns, flow, more);
const server = (conns: Conn[], flow: Flow[], more?: [number, string, number][], name = 'api') => part(name, ['tcp', 'server', '10.0.0.3:7000', '', '', '10.0.0.2', ''], conns, flow, more);
const near = (o: Partial<Record<'outAt' | 'inAt' | 'flags' | 'fid' | 't' | 'port', number>> = {}): Conn => [0, `10.0.0.2:${o.port ?? 5000}`, '10.0.0.3:7000', o.outAt ?? 0, o.inAt ?? 0, o.flags ?? 0, o.fid ?? DIAL, 1, o.t ?? 5];
const far = (o: Partial<Record<'outAt' | 'inAt' | 'flags' | 'fid' | 't' | 'port', number>> = {}): Conn => [0, '10.0.0.3:7000', `10.0.0.2:${o.port ?? 5000}`, o.outAt ?? 0, o.inAt ?? 0, o.flags ?? 0, o.fid ?? TAKE, 1, o.t ?? 6];
const merged = (...parts: ReturnType<typeof part>[]): RunTrace => mergeTraces(parts, graph(), { command: 'compose' });

/** "from → to bytes" between functions, those that are not sure with a "?". */
function across(tr: RunTrace, g: CodeGraph = graph()): string[] {
  const name = (id: string) => id.split('@')[0].split(/[:.]/).pop()!;
  return ioWires(overlayIo(g, tr), tr)
    .filter((w) => !w.from.startsWith('net:') && !w.to.startsWith('net:'))
    .map((w) => `${name(w.from)} → ${name(w.to)} ${w.bytes}${w.sure ? '' : '?'}`)
    .sort();
}

/** What the server of these tests received, in one row for each function. */
const TOOK: Flow[] = [
  [0, 1, CHECK, 1, 2, 10, 20, 22],
  [0, 1, STORE, 1, 1, 30, 30, 30],
];

describe('the bytes of a connection', () => {
  it('reach the function that received them, however they were cut up on the way', () => {
    const tr = merged(
      client([near()], [[0, 0, LOGIN, 1, 1, 10, 7, 7], [0, 0, PUT, 1, 3, 30, 8, 10], [0, 1, ANSWER, 1, 1, 4, 40, 40]]),
      server([far()], [[0, 1, CHECK, 1, 2, 10, 20, 22], [0, 1, STORE, 1, 1, 12, 30, 30], [0, 1, STORE, 1, 1, 18, 60, 60], [0, 0, REPLY, 1, 1, 4, 35, 35]]),
    );
    // dial only connects: it reaches the one that accepted
    assert.deepEqual(across(tr), ['dial → take 0', 'login → check 10', 'put → store 30', 'reply → answer 4']);
    const o = overlayIo(graph(), tr);
    assert.ok(o.relations.filter((r) => r.via === 'runtime').every((r) => r.conf === 'exact'));
    // what is sent flows when it was sent, not spread over the time from the first to the last
    const moves = ioMoves(o, tr);
    const put = moves.find((m) => m.from === 'cc:put' && m.to === 'cc:store')!;
    assert.deepEqual([put.n, put.first, Math.round(put.last * 10) / 10], [3, 8, 8.8]);
    const times = new IoTimes(moves, tr);
    const at = (a: number, b: number) => [...times.in(a, b, 99)].map((k) => `${moves[k].from} → ${moves[k].to}`).filter((x) => /→ cc:/.test(x) && !x.startsWith('net:'));
    assert.deepEqual(at(6, 7), ['cc:login → cc:check']);
    assert.deepEqual(at(34, 35), ['cc:reply → cc:answer']);
    assert.deepEqual(at(40, 1000), []);
  });

  it('of a server\u2019s process alone, or of another connection, reach nobody else', () => {
    const tr = merged(
      client([near(), near({ port: 5001, t: 8 })], [[0, 0, LOGIN, 1, 1, 10, 7, 7], [1, 0, PUT, 1, 1, 30, 9, 9]]),
      server([far(), far({ port: 5001, t: 9 })], [[1, 1, STORE, 1, 1, 30, 10, 10], [0, 1, CHECK, 1, 1, 10, 12, 12]]),
    );
    assert.deepEqual(across(tr), ['dial → take 0', 'login → check 10', 'put → store 30']);
    const api = processTrace(tr, 'api', graph())!;
    assert.deepEqual([api.io?.conns?.length, api.io?.flow?.length], [2, 2]);
    assert.deepEqual(across(api), []);
  });

  it('sent on a port used again are those of the connection made then', () => {
    const tr = merged(
      client([near({ t: 5 }), near({ t: 50 })], [[0, 0, LOGIN, 1, 1, 10, 7, 7], [1, 0, PUT, 1, 1, 30, 51, 51]]),
      server([far({ t: 6 }), far({ t: 52 })], [[0, 1, CHECK, 1, 1, 10, 8, 8], [1, 1, STORE, 1, 1, 30, 53, 53]]),
    );
    assert.deepEqual(across(tr), ['dial → take 0', 'login → check 10', 'put → store 30']);
  });

  it('are followed from a process to the child it forked, unless both go on using the connection', () => {
    const sent: Flow[] = [[0, 0, LOGIN, 1, 1, 10, 7, 7], [0, 0, PUT, 1, 1, 30, 9, 9]];
    const parent = (flow: Flow[]) => server([far()], [[0, 1, CHECK, 1, 1, 10, 8, 8], ...flow], [], 'api/server#1');
    const child = server([far({ inAt: 10, fid: -2 })], [[0, 1, STORE, 1, 1, 30, 10, 10]], [], 'api/server#2');
    assert.deepEqual(across(merged(client([near()], sent), parent([]), child)), ['dial → take 0', 'login → check 10', 'put → store 30']);
    const both = across(merged(client([near()], sent), parent([[0, 1, ANSWER, 1, 1, 5, 12, 12]]), child));
    assert.ok(both.includes('put → answer 30?') && both.includes('put → store 30?'), both.join('\n'));
  });

  it('are not paired by a guess taken for sure where the order cannot tell', () => {
    const sent: Flow[] = [[0, 0, LOGIN, 1, 1, 10, 7, 7], [0, 0, PUT, 1, 1, 30, 9, 9]];
    const all = ['dial → take 0', 'login → check 10?', 'login → store 10?', 'put → check 30?', 'put → store 30?'];
    // decrypted on one side; more received than was seen to be sent
    assert.deepEqual(across(merged(client([near({ flags: 1 })], sent), server([far()], TOOK))), all);
    assert.deepEqual(across(merged(client([near({ flags: 1 })], sent), server([far({ flags: 2 })], TOOK))), ['dial → take 0', 'login → check 10', 'put → store 30']);
    const more = across(merged(client([near()], sent), server([far()], [...TOOK, [0, 1, STORE, 1, 1, 1, 40, 40]])));
    assert.deepEqual(more, all);
    // the other end was behind something that gave it another address
    const nat = across(merged(client([near()], sent), server([far({ port: 6000 })], TOOK)));
    assert.deepEqual(nat, ['dial → take 0', ...all.slice(1)]);
  });

  it('past what the runtime had room for are told by the totals, up to there by the order', () => {
    // check read 10, then the table was full: store's 30 are in the totals alone
    const tr = merged(
      client([near()], [[0, 0, LOGIN, 1, 1, 10, 7, 7], [0, 0, PUT, 1, 1, 30, 9, 9]]),
      server([far({ flags: 8 })], [[0, 1, CHECK, 1, 1, 10, 8, 8]], [[STORE, 'recv', 30]]),
    );
    assert.deepEqual(across(tr), ['dial → take 0', 'login → check 10', 'put → store 30']);
  });

  it('in datagrams are paired only when all arrived, and not for sure', () => {
    const udp = (role: string) => ['udp', role, '10.0.0.3:7000', '', role === 'client' ? '10.0.0.2' : '', '', ''] as [string, string, string, string, string, string, string];
    const sent: Flow[] = [[0, 0, LOGIN, 1, 1, 10, 7, 7], [0, 0, PUT, 1, 1, 30, 9, 9]];
    const run = (took: Flow[]) =>
      across(merged(part('web', udp('client'), [[0, '*:5000', '10.0.0.3:7000', 0, 0, 0, -2, 0, 0]], sent), part('api', udp('server'), [[0, '*:7000', '10.0.0.2:5000', 0, 0, 0, -2, 0, 0]], took)));
    assert.deepEqual(run([[0, 1, CHECK, 1, 1, 10, 8, 8], [0, 1, STORE, 1, 1, 30, 10, 10]]), ['login → check 10?', 'put → store 30?']);
    assert.equal(run([[0, 1, CHECK, 1, 1, 10, 8, 8], [0, 1, STORE, 1, 1, 20, 10, 10]]).length, 4);
  });

  it('are read once, however many there are', () => {
    const n = 32_000;
    const rows = (dir: 0 | 1, a: number, b: number): Flow[] => Array.from({ length: n }, (_, i) => [0, dir, i % 2 ? a : b, 1, 1, 8, i * 10, i * 10]);
    const tr = merged(client([near()], rows(0, LOGIN, PUT)), server([far()], rows(1, CHECK, STORE)));
    const start = process.cpuUsage().user;
    assert.deepEqual(across(tr), ['dial → take 0', 'login → check 128000', 'put → store 128000']);
    const o = overlayIo(graph(), tr);
    new IoTimes(ioMoves(o, tr), tr);
    const ms = (process.cpuUsage().user - start) / 1000;
    assert.ok(ms < 2000, `${ms} ms`);
  });
});

// ---------------------------------------------------------------------------
// one program in every language: a server on a thread of its own, and a client
//
//   login "login" → check (two reads)     welcome "hey" → greeted
//   put "123456" ×3 → store (all at once) notify "bye!" → noticed
//
// first over TCP, then the same over a Unix socket, then two datagrams
// ---------------------------------------------------------------------------

const C_LIKE = (cpp: boolean) => `#include <arpa/inet.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define ALL(fd, n) do { char b_[32]; int left_ = (n); while (left_ > 0) { int r_ = (int)recv(fd, b_, (size_t)left_, 0); if (r_ <= 0) break; left_ -= r_; } } while (0)

static void check(int fd) { char b[8]; recv(fd, b, 1, MSG_PEEK); recv(fd, b, 2, 0); ALL(fd, 3); }
static void welcome(int fd) { send(fd, "hey", 3, 0); }
static void store(int fd) { ALL(fd, 18); }
static void notify(int fd) { write(fd, "bye!", 4); }
static int take(int s) { return accept(s, 0, 0); }
static void *serve(void *arg) {
  int fd = take(*(int *)arg);
  check(fd);
  welcome(fd);
  store(fd);
  notify(fd);
  close(fd);
  return 0;
}

static int dial(const struct sockaddr *a, socklen_t n) { int fd = socket(a->sa_family, SOCK_STREAM, 0); connect(fd, a, n); return fd; }
static void login(int fd) { send(fd, "login", 5, 0); }
static void greeted(int fd) { ALL(fd, 3); }
static void put(int fd) { write(fd, "123456", 6); }
static void noticed(int fd) { ALL(fd, 4); }

static void talk(const struct sockaddr *a, socklen_t n, int s) {
  pthread_t t;
  pthread_create(&t, 0, serve, &s);
  int fd = dial(a, n);
  login(fd);
  greeted(fd);
  put(fd); put(fd); put(fd);
  noticed(fd);
  pthread_join(t, 0);
  close(fd);
  close(s);
}

static void ping(int fd, const struct sockaddr_in *a) { sendto(fd, "ping", 4, 0, (const struct sockaddr *)a, sizeof *a); }
static void again(int fd, const struct sockaddr_in *a) { sendto(fd, "again", 5, 0, (const struct sockaddr *)a, sizeof *a); }
static void hear(int fd) { char b[16]; struct sockaddr_in a; socklen_t n = sizeof a; recvfrom(fd, b, sizeof b, 0, (struct sockaddr *)&a, &n); }
static void hear_again(int fd) { char b[16]; struct sockaddr_in a; socklen_t n = sizeof a; recvfrom(fd, b, sizeof b, 0, (struct sockaddr *)&a, &n); }

int main(${cpp ? '' : 'void'}) {
  struct sockaddr_in in;
  socklen_t n = sizeof in;
  memset(&in, 0, sizeof in);
  in.sin_family = AF_INET;
  in.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int s = socket(AF_INET, SOCK_STREAM, 0);
  bind(s, (struct sockaddr *)&in, sizeof in);
  listen(s, 4);
  getsockname(s, (struct sockaddr *)&in, &n);
  talk((struct sockaddr *)&in, sizeof in, s);

  struct sockaddr_un un;
  memset(&un, 0, sizeof un);
  un.sun_family = AF_UNIX;
  strcpy(un.sun_path, "talk.sock");
  s = socket(AF_UNIX, SOCK_STREAM, 0);
  bind(s, (struct sockaddr *)&un, sizeof un);
  listen(s, 4);
  talk((struct sockaddr *)&un, sizeof un, s);

  in.sin_port = 0;
  int u = socket(AF_INET, SOCK_DGRAM, 0), v = socket(AF_INET, SOCK_DGRAM, 0);
  bind(u, (struct sockaddr *)&in, sizeof in);
  getsockname(u, (struct sockaddr *)&in, &n);
  ping(v, &in);
  again(v, &in);
  hear(u);
  hear_again(u);
  return 0;
}
`;

const PY = `import os
import socket
import threading

def check(s):
    s.recv(1, socket.MSG_PEEK)
    s.recv(2)
    n = 3
    while n > 0:
        n -= len(s.recv(n))

def welcome(s): s.sendall(b"hey")

def store(s):
    b = bytearray(18)
    n = 0
    while n < 18:
        n += s.recv_into(memoryview(b)[n:])

def notify(s): s.send(b"bye!")

def take(srv): return srv.accept()[0]

def serve(srv):
    s = take(srv)
    check(s)
    welcome(s)
    store(s)
    notify(s)
    s.close()

def dial(kind, a):
    s = socket.socket(kind, socket.SOCK_STREAM)
    s.connect(a)
    return s

def login(s): s.sendall(b"login")

def greeted(s):
    n = 3
    while n > 0:
        n -= len(s.recv(n))

def put(s): s.sendall(b"123456")

def noticed(s):
    n = 4
    while n > 0:
        n -= len(s.recv(n))

def talk(kind, a):
    srv = socket.socket(kind, socket.SOCK_STREAM)
    srv.bind(a)
    srv.listen(4)
    t = threading.Thread(target=serve, args=(srv,))
    t.start()
    s = dial(kind, srv.getsockname())
    login(s)
    greeted(s)
    put(s); put(s); put(s)
    noticed(s)
    t.join()
    s.close()
    srv.close()

def ping(s, a): s.sendto(b"ping", a)
def again(s, a): s.sendto(b"again", a)
def hear(s): s.recvfrom(16)
def hear_again(s): s.recvfrom(16)

def main():
    talk(socket.AF_INET, ("127.0.0.1", 0))
    if hasattr(socket, "SO_PEERCRED"):
        talk(socket.AF_UNIX, "talk.sock")
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    v = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    u.bind(("127.0.0.1", 0))
    ping(v, u.getsockname())
    again(v, u.getsockname())
    hear(u)
    hear_again(u)

if __name__ == "__main__":
    main()
`;

describe('several functions on one connection, in every language', () => {
  const linux = process.platform === 'linux';
  const TALKING: Readonly<Record<Lang, string>> = { c: C_LIKE(false), cpp: C_LIKE(true), python: PY };
  /** whether sockets are recorded on other systems than Linux too */
  const ANYWHERE: Readonly<Record<Lang, boolean>> = { c: false, cpp: false, python: true };
  const twice = linux ? 2 : 1; // over TCP, and a Unix socket where its ends can be told
  const EXPECTED = [
    'again → hear_again 5?',
    'dial → take 0',
    `login → check ${5 * twice}`,
    `notify → noticed ${4 * twice}`,
    'ping → hear 4?',
    `put → store ${18 * twice}`,
    `welcome → greeted ${3 * twice}`,
  ];
  for (const [lang, text] of Object.entries(TALKING) as [Lang, string][]) {
    it(lang, { skip: noToolchain(lang) || (!linux && !ANYWHERE[lang] && 'its sockets are recorded on Linux only') }, async () => {
      const { r, g } = await traced(`flow-${lang}`, sourceName('main', lang), text);
      assert.deepEqual(across(r.trace!, g), EXPECTED);
    });
  }

  it('python, without libcg_io.so', { skip: noToolchain('python') }, async () => {
    const { r, g } = await traced('flow-pure', 'main.py', PY, { toolchain: { ...tc, cc: undefined, cxx: undefined } });
    assert.deepEqual(across(r.trace!, g), EXPECTED);
  });

  // a server that forks: the parent accepts and checks who it is, the child it makes then does the rest
  const FORK_C = `#include <arpa/inet.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static int take(int s) { return accept(s, 0, 0); }
static void check(int fd) { char b[8]; recv(fd, b, 5, MSG_WAITALL); }
static void store(int fd) { char b[8]; recv(fd, b, 6, MSG_WAITALL); }
static void notify(int fd) { send(fd, "bye!", 4, 0); }
static void serve(int s) {
  int fd = take(s);
  check(fd);
  if (fork() == 0) {
    store(fd);
    notify(fd);
    _exit(0);
  }
  close(fd);
  wait(0);
}
static void login(int fd) { send(fd, "login", 5, 0); }
static void put(int fd) { send(fd, "123456", 6, 0); }
static void noticed(int fd) { char b[8]; recv(fd, b, 4, MSG_WAITALL); }
static void talk(const struct sockaddr_in *a) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  connect(fd, (const struct sockaddr *)a, sizeof *a);
  login(fd);
  put(fd);
  noticed(fd);
  close(fd);
}
int main() {
  struct sockaddr_in a;
  socklen_t n = sizeof a;
  memset(&a, 0, sizeof a);
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int s = socket(AF_INET, SOCK_STREAM, 0);
  bind(s, (struct sockaddr *)&a, sizeof a);
  listen(s, 4);
  getsockname(s, (struct sockaddr *)&a, &n);
  if (fork() == 0) {
    close(s);
    talk(&a);
    _exit(0);
  }
  serve(s);
  wait(0);
  return 0;
}
`;
  const FORK_PY = `import os
import socket

def take(srv): return srv.accept()[0]
def check(s): s.recv(5, socket.MSG_WAITALL)
def store(s): s.recv(6, socket.MSG_WAITALL)
def notify(s): s.sendall(b"bye!")

def serve(srv):
    s = take(srv)
    check(s)
    if os.fork() == 0:
        store(s)
        notify(s)
        os._exit(0)
    s.close()
    os.wait()

def login(s): s.sendall(b"login")
def put(s): s.sendall(b"123456")
def noticed(s): s.recv(4, socket.MSG_WAITALL)

def talk(a):
    s = socket.socket()
    s.connect(a)
    login(s)
    put(s)
    noticed(s)
    s.close()

def main():
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    if os.fork() == 0:
        talk(srv.getsockname())
        os._exit(0)
    serve(srv)
    os.wait()

if __name__ == "__main__":
    main()
`;
  const FORKING: Readonly<Record<Lang, string>> = { c: FORK_C, cpp: FORK_C, python: FORK_PY };
  for (const [lang, text] of Object.entries(FORKING) as [Lang, string][]) {
    it(`${lang}, a connection a child goes on with`, { skip: noToolchain(lang) || (!linux && 'forking servers are followed on Linux') }, async () => {
      const { r, g } = await traced(`flow-fork-${lang}`, sourceName('main', lang), text);
      assert.deepEqual(across(r.trace!, g), ['login → check 5', 'notify → noticed 4', 'put → store 6', 'talk → take 0']);
    });
  }
});
