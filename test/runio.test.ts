/**
 * What a run talks to outside itself: the runtime's "io" record (runtime/c/cg_io.c, runtime/python/cg_tracer.py), its
 * parsing and merging (core/runtime/trace.ts), and how the views show it (core/runtime/runio.ts) — with real loopback programs in C,
 * C++ and Python where a toolchain is there.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph, Endpoint } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace, type RunInput, type RunResult } from '../src/core/runtime/runner';
import { ioCaptureNote } from '../src/core/runtime/runners/cc';
import { ioMoves, ioSummary, ioWires, overlayIo, runEndpoints, runLinks } from '../src/core/runtime/runio';
import { IO_FUNCTIONS, IO_STREAM_FUNCTIONS, dynamicList, ownIoFunctions, writeCodegraphDir } from '../src/core/runtime/shims';
import { parseTrace, type RunTrace } from '../src/core/runtime/trace';
import { mergeTraces, processTrace } from '../src/core/runtime/merge';
import { detectToolchain } from '../src/core/verify/verify';
import { IoTimes } from '../src/webview/iotimes';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const linux = process.platform === 'linux';
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `cc-test-${name}-`));
const empty = (): CodeGraph => ({ schema: 1, root: '/x', generatedAt: '', files: [], entities: [], relations: [], stats: {} as CodeGraph['stats'] });

/** A C/C++ trace of one process: functions main (0), talk (1), serve (2); `io` the record's members. */
function cTrace(io: string, o: { mono?: number; pid?: number } = {}, mapPath?: (p: string) => string): RunTrace {
  const text = [
    `{"k":"h","schema":"code-graph-trace/1","lang":"c","clock":"ns","pid":${o.pid ?? 7},"mono":${o.mono ?? 1000}}`,
    '{"k":"t","id":1,"t":0,"name":"main"}',
    '["c",10,1,0,null,[]]',
    '["c",20,1,1,null,[]]',
    '["r",30,1,1]',
    '["r",90,1,0]',
    `{"k":"io",${io}}`,
    '{"k":"end","t":100,"events":4,"dropped":0}',
  ].join('\n');
  return parseTrace(text, empty(), { fns: [{ id: 'cc:main', name: 'main' }, { id: 'cc:talk', name: 'talk' }, { id: 'cc:serve', name: 'serve' }], mapPath });
}

describe('the io record', () => {
  it('reads endpoints and rows, maps functions and workspace paths, skips what it cannot read', () => {
    const tr = cTrace(
      '"eps":[["tcp","client","10.0.0.5:7000","db","172.18.0.2","",""],["file","file","/ws/data/out.txt","","","","w"],["bogus","x","","","","",""]],' +
        '"rows":[[1,1,"connect",0,1,0,25,25,0],[1,1,"send",0,3,120,26,40,1],[-1,0,"write",1,2,10,50,60,0],[0,1,"open",1,1,0,45,45,0],[0,1,"open",2,1,0,1,1,0],[0,1,"nope",0,1,0,1,1,0]],' +
        '"ips":["172.18.0.2"],"lost":3',
      {},
      (p) => (p.startsWith('/ws/') ? p.slice(4) : p),
    );
    assert.ok(tr.io);
    assert.deepEqual(tr.io.eps, [
      { kind: 'tcp', role: 'client', addr: '10.0.0.5:7000', host: 'db', local: '172.18.0.2' },
      { kind: 'file', role: 'file', addr: 'data/out.txt', mode: 'w' },
    ]);
    assert.deepEqual(tr.io.rows, [
      [1, 1, 'connect', 0, 1, 0, 25, 25, 0],
      [1, 1, 'send', 0, 3, 120, 26, 40, 1],
      [-1, 0, 'write', 1, 2, 10, 50, 60, 0],
      [0, 1, 'open', 1, 1, 0, 45, 45, 0],
    ]);
    assert.deepEqual(tr.io.ips, ['172.18.0.2']);
    assert.equal(tr.io.lost, 3);
  });

  it('merges the io of several processes onto one clock and cuts one out again', () => {
    const client = cTrace('"eps":[["tcp","client","172.18.0.3:7000","server","172.18.0.2","",""]],"rows":[[1,1,"connect",0,1,0,25,25,0],[1,1,"send",0,1,5,26,26,0]],"ips":["172.18.0.2"],"lost":0', { mono: 1000 });
    const server = cTrace(
      '"eps":[["tcp","server","*:7000","","","",""],["tcp","server","172.18.0.3:7000","","","172.18.0.2",""]],"rows":[[0,1,"listen",0,1,0,5,5,0],[2,1,"accept",1,1,0,30,30,0],[2,1,"recv",1,1,5,31,31,0]],"ips":["172.18.0.3"],"lost":0',
      { mono: 990 },
    );
    const g = empty();
    const m = mergeTraces(
      [
        { name: 'client', trace: client },
        { name: 'server', trace: server },
      ],
      g,
      { command: 'compose' },
    );
    // the server started first: process 0, its thread 1; the client's thread is 2 and its times 10 ns later
    assert.deepEqual(m.procs?.map((p) => [p.name, p.ips]), [
      ['server', ['172.18.0.3']],
      ['client', ['172.18.0.2']],
    ]);
    assert.deepEqual(m.io?.eps.map((e) => [e.addr, e.proc]), [
      ['*:7000', 0],
      ['172.18.0.3:7000', 0],
      ['172.18.0.3:7000', 1],
    ]);
    const send = m.io?.rows.find((r) => r[2] === 'send');
    assert.deepEqual(send, [1, 2, 'send', 2, 1, 5, 36, 36, 0]);
    const c = processTrace(m, 'client', g)!;
    assert.deepEqual(c.io?.eps, [{ kind: 'tcp', role: 'client', addr: '172.18.0.3:7000', host: 'server', local: '172.18.0.2' }]);
    assert.deepEqual(c.io?.rows.map((r) => [r[2], r[3]]), [
      ['connect', 0],
      ['send', 0],
    ]);
    assert.deepEqual(c.io?.ips, ['172.18.0.2']);
  });
});

describe('what the run talked to', () => {
  const merged = (parts: { name: string; io: string; mono: number }[]) =>
    mergeTraces(
      parts.map((p) => ({ name: p.name, trace: cTrace(p.io, { mono: p.mono }) })),
      empty(),
      { command: 'compose' },
    );

  it('leaves the system files out, gathers a server per process and port, sums calls and bytes', () => {
    const tr = cTrace(
      '"eps":[["file","file","/etc/crypto-policies/back-ends/opensslcnf.config","","","","r"],["file","file","/proc/self/status","","","","r"],["file","file","/data/x.db","","","","rw"],' +
        '["tcp","server","*:8080","","","",""],["tcp","server","10.0.0.2:8080","","","10.0.0.9",""],["tcp","server","10.0.0.2:8080","","","10.0.0.8",""]],' +
        '"rows":[[1,1,"read",0,1,100,1,1,0],[1,1,"read",2,2,64,1,1,0],[1,1,"write",2,1,32,1,1,0],[0,1,"listen",3,1,0,1,1,0],[2,1,"recv",4,4,400,1,1,0],[2,1,"recv",5,1,50,1,1,0],[2,1,"accept",4,1,0,1,1,0]],"lost":0',
    );
    const eps = runEndpoints(tr);
    assert.deepEqual(
      eps.map((r) => [r.role, r.label, r.calls, r.bytesIn, r.bytesOut]),
      [
        ['file', '/data/x.db', 3, 64, 32],
        ['server', '*:8080', 7, 450, 0],
      ],
    );
    assert.deepEqual([...eps[1].fns.keys()].sort((a, b) => a - b), [0, 2]);
    assert.match(ioSummary(tr)!, /server tcp \*:8080 ↓450 B/);
  });

  it('pairs a client with the server that took it: by address, by service name, by loopback in one container', () => {
    const server = { name: 'api', mono: 1000, io: '"eps":[["tcp","server","*:7000","","","",""]],"rows":[[2,1,"recv",0,1,5,1,1,0]],"ips":["172.18.0.3"],"lost":0' };
    const byIp = merged([server, { name: 'web', mono: 1001, io: '"eps":[["tcp","client","172.18.0.3:7000","","172.18.0.2","",""]],"rows":[[1,1,"send",0,1,5,1,1,0]],"ips":["172.18.0.2"],"lost":0' }]);
    assert.equal(runLinks(byIp, runEndpoints(byIp)).length, 1);
    // a name Compose's DNS gives the service, its address not among the server's (another network)
    const byName = merged([server, { name: 'web', mono: 1001, io: '"eps":[["tcp","client","10.9.9.9:7000","api","10.9.9.8","",""]],"rows":[[1,1,"send",0,1,5,1,1,0]],"lost":0' }]);
    assert.equal(runLinks(byName, runEndpoints(byName)).length, 1);
    // loopback reaches only its own container; another port is another server
    const lo = merged([server, { name: 'web', mono: 1001, io: '"eps":[["tcp","client","127.0.0.1:7000","","127.0.0.1","",""],["tcp","client","172.18.0.3:7001","","","",""]],"rows":[[1,1,"send",0,1,5,1,1,0],[1,1,"send",1,1,5,1,1,0]],"lost":0' }]);
    assert.equal(runLinks(lo, runEndpoints(lo)).length, 0);
    const own = merged([
      { ...server, name: 'api/server#1' },
      { name: 'api/client#2', mono: 1001, io: '"eps":[["tcp","client","127.0.0.1:7000","","127.0.0.1","",""]],"rows":[[1,1,"send",0,1,5,1,1,0]],"lost":0' },
    ]);
    assert.equal(runLinks(own, runEndpoints(own)).length, 1);
  });

  it('marks the endpoints the code tells, adds those only the run found, wires functions and processes', () => {
    const g: CodeGraph = {
      ...empty(),
      entities: ['main', 'talk', 'serve'].map((n, i) => ({ id: `cc:${n}`, kind: 'function', name: n, qname: n, lang: 'c', def: { file: 'a.c', line: 10 * (i + 1), endLine: 10 * (i + 1) + 5 } })),
      outside: [
        { id: 'net:0', label: '$API_HOST:7000', role: 'client', proto: 'tcp', port: { value: '7000', steps: [] }, conf: 'unknown' },
        { id: 'net:1', label: '*:7000', role: 'server', proto: 'tcp', port: { value: '7000', steps: [] }, conf: 'known' },
        { id: 'net:2', label: 'out.txt', role: 'file', path: { value: 'out.txt', steps: [] }, access: 'w', conf: 'known' },
        { id: 'net:3', label: '10.0.0.1:9', role: 'client', proto: 'udp', host: { value: '10.0.0.1', steps: [] }, port: { value: '9', steps: [] }, conf: 'known' },
      ],
      relations: [
        { id: 'r0', kind: 'net', from: 'cc:talk', to: 'net:0', conf: 'exact', count: 1, via: 'connect' },
        { id: 'r1', kind: 'net', from: 'net:1', to: 'cc:serve', conf: 'exact', count: 1, via: 'recv' },
        { id: 'r2', kind: 'net', from: 'cc:main', to: 'net:2', conf: 'exact', count: 1, via: 'fopen' },
      ],
    };
    const tr = merged([
      { name: 'api', mono: 1000, io: '"eps":[["tcp","server","*:7000","","","",""],["file","file","/tmp/cache.bin","","","","r"]],"rows":[[0,1,"listen",0,1,0,1,1,0],[2,1,"recv",0,2,40,1,1,0],[2,1,"read",1,1,9,1,1,0]],"ips":["172.18.0.3"],"lost":0' },
      { name: 'web', mono: 1001, io: '"eps":[["tcp","client","172.18.0.3:7000","api","172.18.0.2","",""],["file","file","out.txt","","","","w"]],"rows":[[1,1,"connect",0,1,0,1,1,0],[1,1,"send",0,2,40,1,1,0],[0,1,"write",1,1,3,1,1,0]],"lost":0' },
    ]);
    const o = overlayIo(g, tr);
    const ep = (id: string) => o.outside!.find((e) => e.id === id) as Endpoint;
    // the client's address was the environment's: the run tells it
    assert.deepEqual(ep('net:0').run?.seen, ['api (172.18.0.3:7000)']);
    assert.equal(ep('net:0').run?.bytesOut, 40);
    assert.deepEqual(ep('net:0').run?.procs, ['web']);
    assert.deepEqual(ep('net:1').run?.ops, { listen: 1, recv: 2 });
    assert.equal(ep('net:2').run?.bytesOut, 3);
    assert.equal(ep('net:3').run, undefined, 'not used in this run');
    // a file only the run found: an endpoint of its own, read by serve
    const only = o.outside!.filter((e) => e.run?.only);
    assert.deepEqual(only.map((e) => [e.id, e.label, e.role, e.access]), [['net:run:0', '/tmp/cache.bin', 'file', 'r']]);
    const rt = new Set(o.relations.filter((r) => r.via === 'runtime').map((r) => `${r.from} → ${r.to}`));
    assert.ok(rt.has('net:run:0 → cc:serve'));
    assert.ok(rt.has('net:1 → cc:main'), 'listen: main serves there, what comes in comes to it');
    assert.ok(rt.has('cc:talk → cc:serve'), 'across the containers: from the function that sent to the one that received');
    assert.ok(!rt.has('cc:talk → net:0'), 'the code has that wire already');
    assert.deepEqual(ep('net:0').run?.peers, ['net:1']);
    // what the viewer lights: every pair the run used, the code's wires too
    const wires = ioWires(o, tr);
    assert.deepEqual(
      wires.find((w) => w.from === 'cc:talk' && w.to === 'net:0'),
      { from: 'cc:talk', to: 'net:0', n: 3, bytes: 40, threads: [2], text: 'connect, send ×2 · 40 B' },
    );
    assert.equal(wires.find((w) => w.from === 'cc:talk' && w.to === 'cc:serve')?.bytes, 40);
    assert.equal(g.outside![0].run, undefined, 'the static graph is left as it was');
  });
});

/** A graph of the trace's functions with the given endpoints, each used by `fn` (out: written or sent to). */
function withOutside(ends: { fn: string; ep: Partial<Endpoint> & Pick<Endpoint, 'role' | 'label'> }[]): CodeGraph {
  const out: Endpoint[] = ends.map((x, i) => ({ id: `net:${i}`, conf: 'unknown', ...x.ep }));
  return {
    ...empty(),
    entities: ['main', 'talk', 'serve'].map((n, i) => ({ id: `cc:${n}`, kind: 'function', name: n, qname: n, lang: 'c', def: { file: 'a.c', line: 10 * (i + 1), endLine: 10 * (i + 1) + 5 } })),
    outside: out,
    relations: ends.map((x, i) =>
      x.ep.role === 'server' || x.ep.access === 'r'
        ? { id: `r${i}`, kind: 'net', from: `net:${i}`, to: `cc:${x.fn}`, conf: 'exact', count: 1 }
        : { id: `r${i}`, kind: 'net', from: `cc:${x.fn}`, to: `net:${i}`, conf: 'exact', count: 1 },
    ),
  };
}

describe('an address the code does not tell', () => {
  const shown = (g: CodeGraph) => g.outside!.map((e) => `${e.id.startsWith('net:run:') ? 'run' : e.id} ${e.role} ${e.proto ?? '-'} ${e.run ? (e.run.label ?? e.label) : 'not seen'}`);

  it('stands for one address of the run; the others its functions used are blocks of their own', () => {
    const g = withOutside([{ fn: 'talk', ep: { role: 'client', proto: 'http', label: '?' } }]);
    const tr = cTrace('"eps":[["tcp","client","192.0.2.1:80","","","",""],["tcp","client","192.0.2.2:80","","","",""],["tcp","client","192.0.2.1:80","","","",""]],"rows":[[1,1,"send",0,1,5,21,21,0],[1,1,"send",1,1,6,22,22,0],[1,1,"recv",2,1,7,23,23,0]],"lost":0');
    const o = overlayIo(g, tr);
    assert.deepEqual(shown(o), ['net:0 client http 192.0.2.1:80', 'run client http 192.0.2.2:80']);
    assert.equal(o.outside![0].label, '?', 'the code still tells none');
    assert.equal(o.outside![0].run!.bytesIn, 7);
    assert.deepEqual(ioWires(o, tr).map((w) => `${w.from} → ${w.to} ${w.bytes}`), ['cc:talk → net:0 5', 'net:0 → cc:talk 7', 'cc:talk → net:run:0 6']);
  });

  it('several of one function take one each, by how they are used; one not opened stays not seen', () => {
    const file = (access: 'r' | 'w') => ({ fn: 'talk', ep: { role: 'file' as const, access, label: '?' } });
    const g = withOutside([file('r'), file('w'), file('w')]);
    const tr = cTrace('"eps":[["file","file","out.log","","","","w"],["file","file","in.txt","","","","r"]],"rows":[[1,1,"write",0,1,5,21,21,0],[1,1,"read",1,1,6,22,22,0]],"lost":0');
    assert.deepEqual(shown(overlayIo(g, tr)), ['net:0 file - in.txt', 'net:1 file - out.log', 'net:2 file - not seen']);
  });

  it('an address told in part goes first to the run\u2019s that fits it', () => {
    const g = withOutside([
      { fn: 'talk', ep: { role: 'client', proto: 'tcp', label: '?' } },
      { fn: 'talk', ep: { role: 'client', proto: 'tcp', label: '$HOST:7000', port: { value: '7000', steps: [] } } },
    ]);
    const tr = cTrace('"eps":[["tcp","client","192.0.2.1:7000","","","",""],["tcp","client","192.0.2.2:9000","","","",""]],"rows":[[1,1,"send",0,1,5,21,21,0],[1,1,"send",1,1,6,22,22,0]],"lost":0');
    assert.deepEqual(shown(overlayIo(g, tr)), ['net:0 client tcp 192.0.2.2:9000', 'net:1 client tcp $HOST:7000']);
  });
});

describe('what flows during a replay', () => {
  const both = () =>
    mergeTraces(
      [
        {
          name: 'api',
          trace: cTrace('"eps":[["tcp","server","*:7000","","","",""]],"rows":[[0,1,"listen",0,1,0,5,5,0],[2,1,"accept",0,1,0,21,21,0],[2,1,"recv",0,1,40,24,24,0],[2,1,"send",0,2,90,26,28,0]],"ips":["172.18.0.3"],"lost":0', { mono: 1000 }),
        },
        { name: 'web', trace: cTrace('"eps":[["tcp","client","172.18.0.3:7000","","","",""]],"rows":[[1,1,"connect",0,1,0,20,20,0],[1,1,"send",0,1,40,23,23,0],[0,1,"recv",0,2,90,27,29,0]],"lost":0', { mono: 1000 }) },
      ],
      empty(),
      { command: 'compose' },
    );

  it('what a server sends goes to the client\u2019s functions that receive, as the other way', () => {
    const tr = both();
    const o = overlayIo(withOutside([]), tr);
    const fns = ioWires(o, tr).filter((w) => w.from.startsWith('cc:') && w.to.startsWith('cc:'));
    assert.deepEqual(fns.map((w) => `${w.from} → ${w.to} ${w.bytes}`), ['cc:talk → cc:serve 40', 'cc:serve → cc:main 90']);
    assert.ok(o.relations.some((r) => r.via === 'runtime' && r.from === 'cc:serve' && r.to === 'cc:main'));
  });

  it('tells when each wire was used, for the same pairs ioWires has', () => {
    const tr = both();
    const o = overlayIo(withOutside([]), tr);
    const moves = ioMoves(o, tr);
    const pairs = (list: { from: string; to: string }[]) => [...new Set(list.map((w) => `${w.from} → ${w.to}`))].sort();
    assert.deepEqual(pairs(moves), pairs(ioWires(o, tr)));
    const times = new IoTimes(moves, tr);
    const at = (a: number, b: number) => [...times.in(a, b, 99)].map((k) => `${moves[k].from.replace(/^net:run:\d+/, 'net')} → ${moves[k].to.replace(/^net:run:\d+/, 'net')}`).sort();
    assert.deepEqual(at(5, 20), ['cc:talk → cc:serve', 'cc:talk → net'], 'connect');
    assert.deepEqual(at(20, 21), ['net → cc:serve'], 'accept');
    assert.deepEqual(at(21, 23), ['cc:talk → cc:serve', 'cc:talk → net'], 'the request goes out');
    assert.deepEqual(at(25, 26), ['cc:serve → cc:main', 'cc:serve → net'], 'the answer starts');
    assert.deepEqual(at(30, 100), []);
  });

  it('spreads the calls of a function that ran several times over them', () => {
    const text = [
      '{"k":"h","schema":"code-graph-trace/1","lang":"c","clock":"ns","pid":7,"mono":0}',
      '{"k":"t","id":1,"t":0,"name":"main"}',
      '["c",10,1,0,null,[]]',
      ...[100, 500, 900].flatMap((t) => [`["c",${t},1,1,null,[]]`, `["r",${t + 10},1,1]`]),
      '["r",990,1,0]',
      '{"k":"io","eps":[["file","file","a.log","","","","w"]],"rows":[[1,1,"write",0,3,30,105,908,0]],"lost":0}',
      '{"k":"end","t":1000,"events":8,"dropped":0}',
    ].join('\n');
    const tr = parseTrace(text, empty(), { fns: [{ id: 'cc:main', name: 'main' }, { id: 'cc:talk', name: 'talk' }] });
    const o = overlayIo(withOutside([{ fn: 'talk', ep: { role: 'file', access: 'w', label: 'a.log', path: { value: 'a.log', steps: [] }, conf: 'known' } }]), tr);
    const times = new IoTimes(ioMoves(o, tr), tr);
    const windows = [[99, 111], [111, 499], [499, 511], [511, 899], [899, 911]] as const;
    assert.deepEqual(windows.map(([a, b]) => times.in(a, b, 9).size), [1, 0, 1, 0, 1]);
  });
});

describe('what traced programs export', () => {
  it('lists every function the runtime stands in for, and nothing else', () => {
    const src = fs.readFileSync(path.join(ROOT, 'runtime', 'c', 'cg_io.c'), 'utf8');
    const defined = new Set<string>();
    for (const m of src.matchAll(/^CGT_IO_WRAP\b[^(]*?\b(\w+)\s*\(/gm)) if (!m[1].startsWith('cgt_')) defined.add(m[1]);
    for (const m of src.matchAll(/__asm__\("(\w+)"\)/g)) defined.add(m[1]);
    for (const m of src.matchAll(/^CGT_IO_(?:PUTC|GETC|V?SCAN(?:_IN)?)\((\w+)/gm)) defined.add(m[1]);
    assert.deepEqual([...defined].sort(), [...IO_FUNCTIONS].sort());
  });

  it('exports every C++ stream call the runtime stands in for, by a pattern that matches nothing else of it', () => {
    const src = fs.readFileSync(path.join(ROOT, 'runtime', 'c', 'cg_io_cxx.cpp'), 'utf8');
    const syms = [...src.matchAll(/^CGT_(?:STREAM\(\d, [^,]+, |OUT1?\(|IN1?\()(_Z\w+)/gm)].map((m) => m[1]);
    assert.ok(syms.length > 80, `${syms.length} stand-ins`);
    const re = (p: string) => new RegExp('^' + p.replace(/\*/g, '.*') + '$');
    const pats = IO_STREAM_FUNCTIONS.map(re);
    for (const s of syms) assert.ok(pats.some((p) => p.test(s)), `${s} exported`);
    for (const p of IO_STREAM_FUNCTIONS) assert.ok(syms.some((s) => re(p).test(s)), `${p} matches a stand-in`);
    assert.ok(dynamicList().includes('_ZNSo5writeEPKcl;'));
  });

  it("leaves a program's own function of the same name to it", () => {
    const g: CodeGraph = {
      ...empty(),
      entities: [
        { id: 'cc:getline', kind: 'function', name: 'getline', qname: 'getline', lang: 'c', def: { file: 'kr.c', line: 3, endLine: 6 } },
        { id: 'cc:send', kind: 'function', name: 'send', qname: 'send', lang: 'c', def: { file: 'kr.c', line: 9, endLine: 12 }, flags: ['static'] },
        // C++: its own symbol (_ZN3net4sendEv), unless it says `extern "C"`
        { id: 'cc:net::send', kind: 'function', name: 'send', qname: 'net::send', lang: 'cpp', parent: 'cc:net', def: { file: 'n.cpp', line: 1, endLine: 2 } },
        { id: 'cc:dup2', kind: 'function', name: 'dup2', qname: 'dup2', lang: 'cpp', def: { file: 'n.cpp', line: 5, endLine: 6 }, flags: ['extern "C"'] },
        { id: 'cc:close', kind: 'function', name: 'close', qname: 'close', lang: 'cpp', decl: { file: 'n.cpp', line: 3, endLine: 3 }, flags: ['extern "C"', 'decl'] },
        { id: 'py:m.open', kind: 'function', name: 'open', qname: 'm.open', lang: 'python', def: { file: 'm.py', line: 1, endLine: 2 } },
      ],
    };
    assert.deepEqual(ownIoFunctions(g), ['dup2', 'getline']);
    const list = dynamicList(ownIoFunctions(g));
    assert.ok(!/\bgetline;/.test(list) && /\bgetdelim;/.test(list) && /\bsend;/.test(list) && list.startsWith('{ cgt_*; pthread_create; thrd_create;'));
  });

  it("links the list in where the linker is GNU ld's (Linux) only: Apple's has no --dynamic-list", { skip: !(tc.cc && process.platform !== 'win32') }, () => {
    const dir = tmp('dynlist');
    const cg = path.join(dir, 'cg');
    writeCodegraphDir(cg, path.join(ROOT, 'runtime'), 1, ['local'], cg);
    // a stand-in compiler (a cross compiler's name: the runtime itself is still built by the real gcc) that notes
    // its arguments and writes what -o names, and a stand-in uname telling the system
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(dir, 'args.log');
    const cc = 'x86_64-codegraph-gcc';
    fs.writeFileSync(path.join(bin, cc), `#!/bin/sh\necho "$*" >> "${log}"\nout=; prev=; for a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; done\n[ -n "$out" ] && : > "$out"\nexit 0\n`, { mode: 0o755 });
    const link = (system: string): string => {
      fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\necho ${system}\n`, { mode: 0o755 });
      fs.rmSync(log, { force: true });
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODE_GRAPH_SHIM_HOME: path.join(dir, `shims-${system}`) };
      const r = spawnSync(path.join(cg, 'bin', 'cg-run'), ['sh', '-c', `${cc} -o app main.c`], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return fs.readFileSync(log, 'utf8').trim();
    };
    assert.match(link('Linux'), /-Wl,--dynamic-list=\S+cgt\.dynlist -ldl/);
    assert.doesNotMatch(link('Darwin'), /--dynamic-list|-ldl/);
  });
});

describe('what a run tells where the files and sockets are not recorded', () => {
  it('C/C++ on another system than Linux, a static program; nothing when they are recorded or not asked for', () => {
    assert.match(ioCaptureNote('darwin', false, undefined)!, /Linux only/);
    assert.match(ioCaptureNote('win32', false, true)!, /Linux only/);
    assert.match(ioCaptureNote('linux', true, true)!, /static program/);
    assert.equal(ioCaptureNote('linux', false, true), undefined);
    assert.equal(ioCaptureNote('darwin', false, false), undefined);
  });
});

// ---------------------------------------------------------------------------
// real programs: a server thread and a client on loopback, a file written, in each language
// ---------------------------------------------------------------------------

const C_APP = `#include <arpa/inet.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>

static int listener;

static void handle(int c) {
  char buf[16];
  ssize_t n = recv(c, buf, sizeof buf, 0);
  if (n > 0) send(c, buf, (size_t)n, 0);
}

static void *serve(void *arg) {
  (void)arg;
  int c = accept(listener, NULL, NULL);
  handle(c);
  close(c);
  return NULL;
}

static int start_server(void) {
  listener = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = {0};
  socklen_t len = sizeof a;
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  bind(listener, (struct sockaddr *)&a, sizeof a);
  listen(listener, 1);
  getsockname(listener, (struct sockaddr *)&a, &len);
  return ntohs(a.sin_port);
}

static void talk(int port) {
  int s = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
  connect(s, (struct sockaddr *)&a, sizeof a);
  send(s, "hello", 5, 0);
  char buf[16];
  recv(s, buf, sizeof buf, 0);
  close(s);
}

static void save(void) {
  FILE *f = fopen("out.txt", "w");
  fputs("saved\\n", f);
  fclose(f);
}

/* through a pointer: the code does not say what it opens */
static void hidden(void) {
  int (*op)(const char *, int, ...) = open;
  int fd = op("hidden.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  write(fd, "x", 1);
  close(fd);
}

int main(void) {
  int port = start_server();
  pthread_t th;
  pthread_create(&th, NULL, serve, NULL);
  talk(port);
  pthread_join(th, NULL);
  save();
  hidden();
  return 0;
}
`;

const CPP_APP = `#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>

#include <fstream>
#include <string>

namespace app {

class Reporter {
 public:
  void open() {
    fd_ = ::socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(9);
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
    ::connect(fd_, reinterpret_cast<sockaddr*>(&a), sizeof a);
  }
  void report(const std::string& line) { ::send(fd_, line.data(), line.size(), 0); }
  ~Reporter() { ::close(fd_); }

 private:
  int fd_ = -1;
};

void write_config(const std::string& path) {
  std::ofstream out(path);
  out << "level=3\\n";
}

std::string read_config(const std::string& path) {
  std::ifstream in(path);
  std::string line;
  std::getline(in, line);
  return line;
}

}  // namespace app

int main() {
  app::write_config("app.conf");
  std::string level = app::read_config("app.conf");
  app::Reporter r;
  r.open();
  r.report(level);
  return 0;
}
`;

const PY_APP = `import socket
import threading


def serve(srv):
    conn, _ = srv.accept()
    handle(conn)
    conn.close()


def handle(conn):
    data = conn.recv(64)
    conn.sendall(data)


def talk(port):
    s = socket.create_connection(("127.0.0.1", port))
    s.sendall(b"hello")
    s.recv(64)
    s.close()


def save(path):
    with open(path, "w") as f:
        f.write("saved\\n")


def main():
    srv = socket.create_server(("127.0.0.1", 0))
    t = threading.Thread(target=serve, args=(srv,))
    t.start()
    talk(srv.getsockname()[1])
    t.join()
    save("out.txt")


if __name__ == "__main__":
    main()
`;

async function traced(name: string, file: string, text: string, extra: Partial<RunInput> = {}): Promise<{ r: RunResult; g: CodeGraph }> {
  const dir = tmp(name);
  fs.writeFileSync(path.join(dir, file), text);
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  const entry = findEntries(g)[0];
  assert.ok(entry, `entry point in ${file}`);
  const r = await runAndTrace({
    root: dir,
    graph: g,
    files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
    entry,
    args: [],
    toolchain: tc,
    includePaths: session.includePaths,
    buildFlags: [],
    linkFlags: [],
    runtimeDir: path.join(ROOT, 'runtime'),
    workDir: tmp(`${name}-run`),
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
    ...extra,
  });
  assert.ok(r.ok, `${file} ran: ${r.notes.join('; ')}\n${r.output}`);
  return { r, g };
}

/** "fn op endpoint-label bytes" per row of the run's endpoints, for comparing. */
function rowsOf(tr: RunTrace): string[] {
  const eps = runEndpoints(tr);
  const out: string[] = [];
  for (const r of eps) for (const [f, u] of r.fns) for (const [op, n] of Object.entries(u.ops)) out.push(`${tr.fns[f]?.name.split(/::|\./).pop() ?? '-'} ${op}${n > 1 ? '×' + n : ''} ${r.role}:${r.label.replace(/:\d+$/, ':P')}`);
  return out.sort();
}

describe('runs that talk to the outside', () => {
  const native = linux && !!(tc.cc || tc.cxx);
  it('C: sockets and files per function, the hidden file only the run sees, the loopback connection paired', { skip: !native }, async () => {
    const { r, g } = await traced('io-c', 'app.c', C_APP);
    const tr = r.trace!;
    assert.deepEqual(rowsOf(tr), [
      'handle recv client:127.0.0.1:P'.replace('client', 'server'),
      'handle send server:127.0.0.1:P',
      'hidden open file:hidden.txt',
      'hidden write file:hidden.txt',
      'save open file:out.txt',
      'save write file:out.txt',
      'serve accept server:127.0.0.1:P',
      'start_server listen server:127.0.0.1:P',
      'talk connect client:127.0.0.1:P',
      'talk recv client:127.0.0.1:P',
      'talk send client:127.0.0.1:P',
    ].sort());
    const eps = runEndpoints(tr);
    assert.equal(eps.find((e) => e.label === 'out.txt')?.bytesOut, 6);
    assert.equal(eps.find((e) => e.role === 'client')?.bytesOut, 5);
    // the threads: talk on main (1), handle on the server thread
    assert.notDeepEqual(eps.find((e) => e.role === 'client')?.fns.values().next().value?.threads, eps.find((e) => e.role === 'server')?.fns.get(tr.fns.findIndex((f) => f.name === 'handle'))?.threads);
    const o = overlayIo(g, tr);
    assert.deepEqual(o.outside!.filter((e) => e.run?.only).map((e) => e.label), ['hidden.txt']);
    assert.ok(o.outside!.find((e) => e.label === 'out.txt')?.run, 'the file the code names, seen');
    assert.ok(o.relations.some((x) => x.via === 'runtime' && x.from.endsWith('talk@app.c') && x.to.endsWith('handle@app.c')));
  });

  it('C++: what the standard library streams read and write, a datagram socket', { skip: !(linux && tc.cxx) }, async () => {
    const { r, g } = await traced('io-cpp', 'main.cpp', CPP_APP);
    const tr = r.trace!;
    assert.deepEqual(rowsOf(tr), ['open connect client:127.0.0.1:P', 'read_config open file:app.conf', 'read_config read file:app.conf', 'report send client:127.0.0.1:P', 'write_config open file:app.conf', 'write_config write file:app.conf']);
    const conf = runEndpoints(tr).find((e) => e.label === 'app.conf')!;
    assert.deepEqual([conf.mode, conf.bytesOut, conf.bytesIn], ['rw', 8, 8]);
    const o = overlayIo(g, tr);
    assert.ok(o.outside!.every((e) => e.run && !e.run.only), 'both endpoints the code tells, both seen');
  });

  it('Python: its sockets and the files it opens, the same record', { skip: !tc.python }, async () => {
    const { r, g } = await traced('io-py', 'main.py', PY_APP);
    const tr = r.trace!;
    assert.deepEqual(rowsOf(tr), [
      'handle recv server:127.0.0.1:P',
      'handle send server:127.0.0.1:P',
      'main listen server:127.0.0.1:P',
      'save open file:out.txt',
      'save write file:out.txt',
      'serve accept server:127.0.0.1:P',
      'talk connect client:127.0.0.1:P',
      'talk recv client:127.0.0.1:P',
      'talk send client:127.0.0.1:P',
    ]);
    const o = overlayIo(g, tr);
    assert.ok(o.outside!.find((e) => e.role === 'server')?.run?.ops.recv, 'what handle received, on the server the code tells');
  });

  it('records nothing with io off, and no addresses without values', { skip: !native }, async () => {
    const off = await traced('io-off', 'app.c', C_APP, { io: false });
    assert.equal(off.r.trace!.io, undefined);
    const bare = await traced('io-bare', 'app.c', C_APP, { values: false });
    assert.ok(bare.r.trace!.io!.eps.every((e) => !e.addr && !e.host));
    assert.ok(bare.r.trace!.io!.rows.length > 0, 'still counted');
  });
});

// ---------------------------------------------------------------------------
// the same program in each language: a datagram to a port of its own, a command over a Unix socket
// ---------------------------------------------------------------------------

const C_IPC = `#include <arpa/inet.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int open_inbox(int *port) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = {0};
  socklen_t len = sizeof a;
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  bind(s, (struct sockaddr *)&a, sizeof a);
  getsockname(s, (struct sockaddr *)&a, &len);
  *port = ntohs(a.sin_port);
  return s;
}

static void post(int port) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
  sendto(s, "ping", 4, 0, (struct sockaddr *)&a, sizeof a);
  close(s);
}

static void collect(int s) {
  char buf[16];
  struct sockaddr_in from;
  socklen_t len = sizeof from;
  recvfrom(s, buf, sizeof buf, 0, (struct sockaddr *)&from, &len);
  close(s);
}

static int open_control(const char *path) {
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un a = {0};
  a.sun_family = AF_UNIX;
  strcpy(a.sun_path, path);
  unlink(path);
  bind(s, (struct sockaddr *)&a, sizeof a);
  listen(s, 1);
  return s;
}

static int command(const char *path) {
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un a = {0};
  a.sun_family = AF_UNIX;
  strcpy(a.sun_path, path);
  connect(s, (struct sockaddr *)&a, sizeof a);
  send(s, "stop", 4, 0);
  return s;
}

static void obey(int listener) {
  int c = accept(listener, NULL, NULL);
  char buf[16];
  recv(c, buf, sizeof buf, 0);
  close(c);
  close(listener);
}

int main(void) {
  int port;
  int inbox = open_inbox(&port);
  post(port);
  collect(inbox);
  int ctl = open_control("ctl.sock");
  int s = command("ctl.sock");
  obey(ctl);
  close(s);
  unlink("ctl.sock");
  return 0;
}
`;

const CPP_IPC = `#include <arpa/inet.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include <cstring>
#include <string>

namespace ipc {

int open_inbox(int& port) {
  int s = ::socket(AF_INET, SOCK_DGRAM, 0);
  sockaddr_in a{};
  socklen_t len = sizeof a;
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  ::bind(s, reinterpret_cast<sockaddr*>(&a), sizeof a);
  ::getsockname(s, reinterpret_cast<sockaddr*>(&a), &len);
  port = ntohs(a.sin_port);
  return s;
}

void post(int port) {
  int s = ::socket(AF_INET, SOCK_DGRAM, 0);
  sockaddr_in a{};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
  ::sendto(s, "ping", 4, 0, reinterpret_cast<sockaddr*>(&a), sizeof a);
  ::close(s);
}

void collect(int s) {
  char buf[16];
  sockaddr_in from{};
  socklen_t len = sizeof from;
  ::recvfrom(s, buf, sizeof buf, 0, reinterpret_cast<sockaddr*>(&from), &len);
  ::close(s);
}

sockaddr_un local(const std::string& path) {
  sockaddr_un a{};
  a.sun_family = AF_UNIX;
  std::strncpy(a.sun_path, path.c_str(), sizeof a.sun_path - 1);
  return a;
}

int open_control(const std::string& path) {
  int s = ::socket(AF_UNIX, SOCK_STREAM, 0);
  sockaddr_un a = local(path);
  ::unlink(path.c_str());
  ::bind(s, reinterpret_cast<sockaddr*>(&a), sizeof a);
  ::listen(s, 1);
  return s;
}

int command(const std::string& path) {
  int s = ::socket(AF_UNIX, SOCK_STREAM, 0);
  sockaddr_un a = local(path);
  ::connect(s, reinterpret_cast<sockaddr*>(&a), sizeof a);
  ::send(s, "stop", 4, 0);
  return s;
}

void obey(int listener) {
  int c = ::accept(listener, nullptr, nullptr);
  char buf[16];
  ::recv(c, buf, sizeof buf, 0);
  ::close(c);
  ::close(listener);
}

}  // namespace ipc

int main() {
  int port = 0;
  int inbox = ipc::open_inbox(port);
  ipc::post(port);
  ipc::collect(inbox);
  int ctl = ipc::open_control("ctl.sock");
  int s = ipc::command("ctl.sock");
  ipc::obey(ctl);
  ::close(s);
  ::unlink("ctl.sock");
  return 0;
}
`;

const PY_IPC = `import os
import socket


def open_inbox():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    return s


def post(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.sendto(b"ping", ("127.0.0.1", port))
    s.close()


def collect(s):
    s.recvfrom(16)
    s.close()


def open_control(path):
    if os.path.exists(path):
        os.unlink(path)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    s.listen(1)
    return s


def command(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(path)
    s.sendall(b"stop")
    return s


def obey(listener):
    conn, _ = listener.accept()
    conn.recv(16)
    conn.close()
    listener.close()


def main():
    inbox = open_inbox()
    post(inbox.getsockname()[1])
    collect(inbox)
    ctl = open_control("ctl.sock")
    s = command("ctl.sock")
    obey(ctl)
    s.close()
    os.unlink("ctl.sock")


if __name__ == "__main__":
    main()
`;

describe('datagrams and Unix sockets, the same in every language', () => {
  /** Every language: the same functions, the same rows, both connections paired with the function that took them. */
  const IPC_ROWS = [
    'collect recv server:127.0.0.1:P',
    'command connect client:ctl.sock',
    'command send client:ctl.sock',
    'obey accept server:ctl.sock',
    'obey recv server:ctl.sock',
    'open_control listen server:ctl.sock',
    'post send client:127.0.0.1:P',
  ];
  function check(tr: RunTrace, g: CodeGraph): void {
    assert.deepEqual(rowsOf(tr), IPC_ROWS);
    const eps = runEndpoints(tr);
    assert.deepEqual(
      eps.map((e) => `${e.kind} ${e.role} ${e.bytesOut}/${e.bytesIn}`).sort(),
      ['udp client 4/0', 'udp server 0/4', 'unix client 4/0', 'unix server 0/4'],
    );
    assert.equal(runLinks(tr, eps).length, 2, 'the datagram and the command, each paired with its receiver');
    const o = overlayIo(g, tr);
    const runRel = (from: string, to: string) => o.relations.some((x) => x.kind === 'net' && x.via === 'runtime' && x.from.includes(from) && x.to.includes(to));
    assert.ok(runRel('post', 'collect'), 'post → collect');
    assert.ok(runRel('command', 'obey'), 'command → obey');
  }

  it('C', { skip: !(linux && tc.cc) }, async () => {
    const { r, g } = await traced('ipc-c', 'app.c', C_IPC);
    check(r.trace!, g);
  });

  it('C++', { skip: !(linux && tc.cxx) }, async () => {
    const { r, g } = await traced('ipc-cpp', 'main.cpp', CPP_IPC);
    check(r.trace!, g);
  });

  /** Whether a run built libcg_io.so into its cache, so the Python program ran with it preloaded. */
  const preloaded = (cacheDir: string) => fs.readdirSync(cacheDir).some((d) => fs.existsSync(path.join(cacheDir, d, 'libcg_io.so')));

  it('Python, its sockets counted by libcg_io.so', { skip: !(linux && tc.python && (tc.cc || tc.cxx)) }, async () => {
    const cacheDir = tmp('ipc-py-cache');
    const { r, g } = await traced('ipc-py', 'main.py', PY_IPC, { cacheDir });
    assert.ok(preloaded(cacheDir));
    check(r.trace!, g);
  });

  it('Python, its sockets counted by the tracer itself (no C compiler)', { skip: (!tc.python || process.platform === 'win32') && 'needs Python with Unix sockets (not on Windows)' }, async () => {
    const cacheDir = tmp('ipc-py-pure-cache');
    const { r, g } = await traced('ipc-py-pure', 'main.py', PY_IPC, { cacheDir, toolchain: { ...tc, cc: undefined, cxx: undefined } });
    assert.ok(!preloaded(cacheDir));
    check(r.trace!, g);
  });
});

// ---------------------------------------------------------------------------
// what a program moves through its own abstractions — a file kept in an object, written by one method and closed by
// another; a temporary file with no name; a socket read by a loop after another function asked — the same in every
// language: counted on the function that hands the bytes over, not on the one where the buffer or the loop moves them
// ---------------------------------------------------------------------------

const C_WRAPPED = `#define _GNU_SOURCE
#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>

struct journal { FILE *f; };
struct reader { FILE *f; };

static void start(struct journal *j, const char *path) { j->f = fopen(path, "w"); }
static void append(struct journal *j, const char *line) { fprintf(j->f, "%s\\n", line); }
static void finish(struct journal *j) { fclose(j->f); }

static void attach(struct reader *r, const char *path) { r->f = fopen(path, "r"); }
static void first(struct reader *r, char *line, int n) { fgets(line, n, r->f); }

static void scratch(void) {
  int fd = open(".", O_TMPFILE | O_WRONLY, 0600);
  write(fd, "tmp", 3);
  close(fd);
}

static int open_inbox(int *port) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = {0};
  socklen_t len = sizeof a;
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  bind(s, (struct sockaddr *)&a, sizeof a);
  getsockname(s, (struct sockaddr *)&a, &len);
  *port = ntohs(a.sin_port);
  return s;
}

/* asks before anything came: nothing yet, the loop below reads it */
static void ask(int s) {
  char buf[8];
  fcntl(s, F_SETFL, O_NONBLOCK);
  recv(s, buf, sizeof buf, 0);
}

static void say(int port) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
  sendto(s, "hi", 2, 0, (struct sockaddr *)&a, sizeof a);
  close(s);
}

static void pump(int s) {
  struct pollfd p = {s, POLLIN, 0};
  char buf[8];
  poll(&p, 1, 5000);
  recv(s, buf, sizeof buf, 0);
}

int main(void) {
  struct journal j;
  start(&j, "journal.txt");
  append(&j, "one");
  append(&j, "two");
  finish(&j);
  struct reader r;
  char line[16];
  attach(&r, "journal.txt");
  first(&r, line, sizeof line);
  fclose(r.f);
  scratch();
  int port;
  int inbox = open_inbox(&port);
  ask(inbox);
  say(port);
  pump(inbox);
  return 0;
}
`;

const CPP_WRAPPED = `#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <fstream>
#include <string>

class Journal {
 public:
  void start(const std::string& path) { out_.open(path); }
  void append(const std::string& line) { out_ << line + "\\n"; }
  void finish() { out_.close(); }

 private:
  std::ofstream out_;
};

class Reader {
 public:
  void attach(const std::string& path) { in_.open(path); }
  std::string first() {
    std::string line;
    std::getline(in_, line);
    return line;
  }

 private:
  std::ifstream in_;
};

void scratch() {
  int fd = ::open(".", O_TMPFILE | O_WRONLY, 0600);
  ::write(fd, "tmp", 3);
  ::close(fd);
}

int open_inbox(int& port) {
  int s = ::socket(AF_INET, SOCK_DGRAM, 0);
  sockaddr_in a{};
  socklen_t len = sizeof a;
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  ::bind(s, reinterpret_cast<sockaddr*>(&a), sizeof a);
  ::getsockname(s, reinterpret_cast<sockaddr*>(&a), &len);
  port = ntohs(a.sin_port);
  return s;
}

void ask(int s) {
  char buf[8];
  ::fcntl(s, F_SETFL, O_NONBLOCK);
  ::recv(s, buf, sizeof buf, 0);
}

void say(int port) {
  int s = ::socket(AF_INET, SOCK_DGRAM, 0);
  sockaddr_in a{};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
  ::sendto(s, "hi", 2, 0, reinterpret_cast<sockaddr*>(&a), sizeof a);
  ::close(s);
}

void pump(int s) {
  pollfd p{s, POLLIN, 0};
  char buf[8];
  ::poll(&p, 1, 5000);
  ::recv(s, buf, sizeof buf, 0);
}

int main() {
  Journal j;
  j.start("journal.txt");
  j.append("one");
  j.append("two");
  j.finish();
  Reader r;
  r.attach("journal.txt");
  r.first();
  scratch();
  int port = 0;
  int inbox = open_inbox(port);
  ask(inbox);
  say(port);
  pump(inbox);
  return 0;
}
`;

const PY_WRAPPED = `import os
import select
import socket


class Journal:
    def start(self, path):
        self.f = open(path, "w")

    def append(self, line):
        self.f.write(line + "\\n")

    def finish(self):
        self.f.close()


class Reader:
    def attach(self, path):
        self.f = open(path)

    def first(self):
        return self.f.readline()


def scratch():
    fd = os.open(".", os.O_TMPFILE | os.O_WRONLY, 0o600)
    os.write(fd, b"tmp")
    os.close(fd)


def open_inbox():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    return s


def ask(s):
    s.setblocking(False)
    try:
        s.recv(8)
    except BlockingIOError:
        pass


def say(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.sendto(b"hi", ("127.0.0.1", port))
    s.close()


def pump(s):
    select.select([s], [], [], 5)
    s.recv(8)


def main():
    j = Journal()
    j.start("journal.txt")
    j.append("one")
    j.append("two")
    j.finish()
    r = Reader()
    r.attach("journal.txt")
    r.first()
    scratch()
    inbox = open_inbox()
    ask(inbox)
    say(inbox.getsockname()[1])
    pump(inbox)


if __name__ == "__main__":
    main()
`;

describe('what a program moves through its own objects, the same in every language', () => {
  const ROWS = [
    'append write×2 file:journal.txt',
    'ask recv server:127.0.0.1:P',
    'attach open file:journal.txt',
    'first read file:journal.txt',
    'say send client:127.0.0.1:P',
    'scratch open file:(temporary)',
    'scratch write file:(temporary)',
    'start open file:journal.txt',
  ];
  function check(tr: RunTrace): void {
    assert.deepEqual(rowsOf(tr), ROWS, 'finish, which closes (flushes) the journal, and pump, the loop that reads, count nothing');
    const eps = runEndpoints(tr);
    const journal = eps.find((e) => e.label === 'journal.txt')!;
    assert.deepEqual([journal.bytesOut, journal.bytesIn], [8, 4]);
    assert.equal(eps.find((e) => e.label === '(temporary)')?.bytesOut, 3);
    assert.deepEqual(eps.filter((e) => e.kind === 'udp').map((e) => `${e.role} ${e.bytesOut}/${e.bytesIn}`).sort(), ['client 2/0', 'server 0/2']);
  }
  const temp = linux; // O_TMPFILE
  it('C', { skip: !(temp && tc.cc) }, async () => check((await traced('wrapped-c', 'app.c', C_WRAPPED)).r.trace!));
  it('C++', { skip: !(temp && tc.cxx) }, async () => check((await traced('wrapped-cpp', 'main.cpp', CPP_WRAPPED)).r.trace!));
  it('Python, its sockets counted by libcg_io.so', { skip: !(temp && tc.python && (tc.cc || tc.cxx)) }, async () => {
    check((await traced('wrapped-py', 'main.py', PY_WRAPPED, { cacheDir: tmp('wrapped-py-cache') })).r.trace!);
  });
  it('Python, its sockets counted by the tracer itself', { skip: !(temp && tc.python) }, async () => {
    check((await traced('wrapped-py-pure', 'main.py', PY_WRAPPED, { cacheDir: tmp('wrapped-py-pure-cache'), toolchain: { ...tc, cc: undefined, cxx: undefined } })).r.trace!);
  });
});

// what only one language has

const CPP_MEMBERS = `#include <fstream>
#include <string>

// opened by the constructor's member initializer, written by note, flushed when it is destroyed
class Log {
 public:
  explicit Log(const std::string& path) : out_(path) {}
  void note(int n) { out_ << "n=" << n << ' ' << 2.5 << std::endl; }
  void mark() { out_.put('*'); }

 private:
  std::ofstream out_;
};

class Settings {
 public:
  explicit Settings(const std::string& path) : in_{path} {}
  int level() {
    int n = 0;
    std::string key;
    in_ >> key >> n;
    return n;
  }

 private:
  std::ifstream in_;
};

int main() {
  {
    Log log("app.log");
    log.note(1);
    log.note(22);
    log.mark();
  }
  Settings s("app.log");
  return s.level() == 1 ? 0 : 1;
}
`;

const C_STDIO = `#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void put_chars(FILE *f) { fputc('4', f); putc('2', f); fputc('\\n', f); }
static int get_number(FILE *f) { int n = 0; fscanf(f, "%d", &n); getc(f); return n; }
static void spill(void) { FILE *t = tmpfile(); fputs("spilled", t); fclose(t); }
static void stamp(void) {
  char name[] = "stampXXXXXX";
  int fd = mkstemp(name);
  dprintf(fd, "%d", 7);
  close(fd);
  unlink(name);
}

int main(void) {
  FILE *f = fopen("n.txt", "w");
  put_chars(f);
  fclose(f);
  f = fopen("n.txt", "r");
  int n = get_number(f);
  fclose(f);
  spill();
  stamp();
  return n == 42 ? 0 : 1;
}
`;

const PY_ASYNC = `import asyncio


async def handle(reader, writer):
    line = await reader.readline()
    writer.write(line.upper())
    await writer.drain()
    writer.close()


class Echo(asyncio.Protocol):
    def connection_made(self, transport):
        self.transport = transport

    def data_received(self, data):
        self.transport.write(data)
        self.transport.close()


async def talk(port):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(b"hello\\n")
    await writer.drain()
    await reader.readline()
    writer.close()


async def poke(port):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(b"ping")
    await reader.readexactly(4)
    writer.close()


async def main():
    streams = await asyncio.start_server(handle, "127.0.0.1", 0)
    loop = asyncio.get_running_loop()
    echo = await loop.create_server(Echo, "127.0.0.1", 0)
    await talk(streams.sockets[0].getsockname()[1])
    await poke(echo.sockets[0].getsockname()[1])
    streams.close()
    echo.close()


if __name__ == "__main__":
    asyncio.run(main())
`;

const PY_FILES = `import io
import os
import pathlib
import shutil
import tempfile


def raw(path):
    with io.FileIO(path, "w") as f:
        f.write(b"raw")


def wrapped(path):
    fd = os.open(path, os.O_RDONLY)
    with os.fdopen(fd) as f:
        f.read()


def through_path(path):
    pathlib.Path(path).write_text("p")


def copy(src, dst):
    shutil.copyfile(src, dst)


def spill():
    with tempfile.TemporaryFile(dir=".") as t:
        t.write(b"spilled")


def main():
    raw("a.bin")
    wrapped("a.bin")
    through_path("p.txt")
    copy("a.bin", "b.bin")
    spill()


if __name__ == "__main__":
    main()
`;

describe('what a program moves through its own objects, per language', () => {
  it('C++: a member stream opened in the initializer list, written with operator<<, flushed by the destructor', { skip: !(linux && tc.cxx) }, async () => {
    const { r } = await traced('members-cpp', 'main.cpp', CPP_MEMBERS);
    const rows = rowsOf(r.trace!);
    assert.deepEqual(rows.filter((x) => !x.startsWith('note write')), ['Log open file:app.log', 'Settings open file:app.log', 'level read×2 file:app.log', 'mark write file:app.log']);
    assert.ok(rows.some((x) => /^note write×\d+ file:app.log$/.test(x)), rows.join('\n'));
    const log = runEndpoints(r.trace!).find((e) => e.label === 'app.log')!;
    assert.equal(log.bytesOut, 'n=1 2.5\nn=22 2.5\n*'.length, 'every byte once: on the calls, not again when the destructor flushes');
    assert.equal(log.bytesIn, 'n=1'.length + 1 + 1, 'what >> took: the word, the blanks before the number, the number');
  });

  it('C: characters, formatted reading, temporary files the C library opens itself', { skip: !(linux && tc.cc) }, async () => {
    const { r } = await traced('stdio-c', 'app.c', C_STDIO);
    const rows = rowsOf(r.trace!).map((x) => x.replace(/stamp\w{6}/, 'stampXXXXXX'));
    assert.deepEqual(rows, [
      'get_number read×2 file:n.txt',
      'main open×2 file:n.txt',
      'put_chars write×3 file:n.txt',
      'spill open file:/tmp/(temporary)',
      'spill write file:/tmp/(temporary)',
      'stamp open file:stampXXXXXX',
      'stamp write file:stampXXXXXX',
    ]);
    const eps = runEndpoints(r.trace!);
    assert.deepEqual([eps.find((e) => e.label === 'n.txt')?.bytesOut, eps.find((e) => e.label === 'n.txt')?.bytesIn], [3, 3]);
    assert.equal(eps.find((e) => e.label.endsWith('(temporary)'))?.bytesOut, 7);
  });

  const ASYNC_ROWS = [
    'Echo.data_received recv server:127.0.0.1:P',
    'Echo.data_received send server:127.0.0.1:P',
    'handle recv server:127.0.0.1:P',
    'handle send server:127.0.0.1:P',
    'main accept server:127.0.0.1:P',
    'main accept server:127.0.0.1:P',
    'main listen server:127.0.0.1:P',
    'main listen server:127.0.0.1:P',
    'poke connect client:127.0.0.1:P',
    'poke recv client:127.0.0.1:P',
    'poke send client:127.0.0.1:P',
    'talk connect client:127.0.0.1:P',
    'talk recv client:127.0.0.1:P',
    'talk send client:127.0.0.1:P',
  ];
  /** rowsOf, with the class kept for methods (Echo.data_received) */
  const asyncRows = (tr: RunTrace) => rowsOf(tr).map((x) => (x.startsWith('data_received') ? 'Echo.' + x : x));
  it('Python asyncio: what the event loop moves counts for the protocol, the stream reader and the server it works for', { skip: !(linux && tc.python && (tc.cc || tc.cxx)) }, async () => {
    const { r } = await traced('async-py', 'main.py', PY_ASYNC, { cacheDir: tmp('async-py-cache') });
    assert.deepEqual(asyncRows(r.trace!), ASYNC_ROWS);
    assert.ok(runEndpoints(r.trace!).every((e) => e.bytesIn === e.bytesOut), 'each byte once on either side');
  });

  it('Python asyncio, its sockets counted by the tracer itself', { skip: !tc.python || process.platform === 'win32' }, async () => {
    const { r } = await traced('async-py-pure', 'main.py', PY_ASYNC, { cacheDir: tmp('async-py-pure-cache'), toolchain: { ...tc, cc: undefined, cxx: undefined } });
    assert.deepEqual(asyncRows(r.trace!), ASYNC_ROWS);
  });

  it('Python: io.FileIO, os.fdopen, pathlib, shutil, tempfile — read and written where the program does it', { skip: !(linux && tc.python) }, async () => {
    const { r } = await traced('files-py', 'main.py', PY_FILES);
    // shutil copies with as many os.sendfile calls as it takes (the last one says the end): how many is its own
    assert.deepEqual(rowsOf(r.trace!).map((x) => x.replace(/^(copy \w+)×\d+/, '$1')), [
      'copy open file:a.bin',
      'copy open file:b.bin',
      'copy read file:a.bin',
      'copy write file:b.bin',
      'raw open file:a.bin',
      'raw write file:a.bin',
      'spill open file:(temporary)',
      'spill write file:(temporary)',
      'through_path open file:p.txt',
      'through_path write file:p.txt',
      'wrapped open file:a.bin',
      'wrapped read file:a.bin',
    ]);
    const a = runEndpoints(r.trace!).find((e) => e.label === 'a.bin')!;
    assert.deepEqual([a.bytesOut, a.bytesIn], [3, 6], 'written once; read by wrapped and by the copy');
  });
});
