/**
 * The feature examples (examples/<language>/features/<feature>/) say in their README what to look for. These tests
 * check the same things, so an example never promises what CodeGraph no longer does.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analyze';
import { loadParsers } from '../src/core/extract';
import type { CodeGraph, Relation } from '../src/core/model';
import { ParsePool } from '../src/core/pool';
import { findEntries, runAndTrace } from '../src/core/runner';
import type { RunTrace } from '../src/core/trace';
import { detectToolchain } from '../src/core/verify';
import * as fs from 'node:fs';
import * as os from 'node:os';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const ex = (lang: string, feature: string) => path.join(ROOT, 'examples', lang, 'features', feature);

async function open(dir: string): Promise<{ g: CodeGraph; session: AnalysisSession; files: ReturnType<typeof walk>['files'] }> {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  return { g: await session.analyze(files), session, files };
}

/** "kind from → to" by qualified names, e.g. `has(g, 'spawn', 'main', 'work')`. */
function find(g: CodeGraph, kind: string, from: string, to: string): Relation | undefined {
  const q = new Map(g.entities.map((e) => [e.id, e.qname]));
  return g.relations.find((r) => r.kind === kind && q.get(r.from) === from && q.get(r.to) === to);
}
function has(g: CodeGraph, kind: string, from: string, to: string): void {
  assert.ok(find(g, kind, from, to), `${kind} ${from} → ${to}`);
}

async function members(g: CodeGraph): Promise<(cls: string, member: string) => string[]> {
  const { MemberIndex } = await import('../src/webview/members');
  const mi = new MemberIndex(g);
  const q = (id: string) => g.entities.find((e) => e.id === id)!.qname;
  return (cls, member) => {
    const c = g.entities.find((e) => e.kind === 'class' && e.qname === cls)!;
    assert.ok(c, cls);
    return (mi.of(c.id).get(member) ?? []).map((s) => `${s.write ? 'W' : 'R'} ${q(s.fn)}`).sort();
  };
}

async function run(dir: string): Promise<{ tr: RunTrace; g: CodeGraph }> {
  const { g, session, files } = await open(dir);
  const entry = findEntries(g)[0];
  assert.ok(entry, `entry point in ${dir}`);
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
    workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cc-example-')),
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
  });
  assert.ok(r.trace, r.notes.join('\n'));
  return { tr: r.trace!, g };
}

/**
 * The heat example: `checksum` computes for about half the run, `readInput` and the log writer wait, `normalize` is
 * called very often and stays cool, and the time from `main` goes to `checksum`.
 *
 * Other test files run alongside. A machine busy with them stretches the run's wall-clock time with waits for the
 * CPU, which heat rightly counts as waiting: `checksum` only computes, so the share of its time it had the CPU tells
 * how busy the machine was. The example is run again (up to three times) until that share says the machine was
 * quiet; what only holds on a quiet machine is checked then, the rest on every run.
 *
 * `coolUnder`: a share of the run between `normalize`'s own time (under 1%) and what it would show with the tracer's
 * cost left in every call (C/C++: about 5%, Python: about 2%), with room for a noisy machine.
 */
async function checkHeat(t: TestContext, lang: string, names: { read: string; writer: string }, coolUnder: number): Promise<void> {
  const { buildHeat, hotPaths, ranking } = await import('../src/core/heat');
  const name = (tr: RunTrace, fn: number) => (tr.fns[fn]?.name ?? '').split(/::|\./).pop();
  let tr!: RunTrace;
  let h!: NonNullable<ReturnType<typeof buildHeat>>;
  let quiet = false;
  for (let i = 0; i < 3 && !quiet; i++) {
    tr = (await run(ex(lang, 'heat'))).tr;
    h = buildHeat(tr)!;
    const c = h.fns.find((x) => name(tr, x.fn) === 'checksum');
    quiet = !!c && c.cpu >= c.self * QUIET_CPU;
  }
  const fn = (n: string) => {
    const f = h.fns.find((x) => name(tr, x.fn) === n);
    assert.ok(f, n);
    return f;
  };
  const share = (n: string) => fn(n).self / h.span;
  const cpuOf = (n: string) => fn(n).cpu / Math.max(1, fn(n).self);
  const waits = Math.max(cpuOf(names.read), cpuOf(names.writer));
  for (const w of [names.read, names.writer]) assert.ok(cpuOf(w) < 0.3, `${w} waits: CPU ${fn(w).cpu} of ${fn(w).self}`);
  assert.ok(cpuOf('checksum') > 0.3 && cpuOf('checksum') > 3 * waits, `checksum computes: CPU ${fn('checksum').cpu} of ${fn('checksum').self}`);
  assert.ok(share('checksum') > 0.2, `checksum: ${share('checksum')} of the run`);
  assert.equal(name(tr, ranking(h, 'cpu')[0].fn), 'checksum');
  // Python's path starts in the module's own code, then main
  const paths = hotPaths(h, 4).map((p) => p.map((s) => name(tr, s.fn)).join(' → '));
  assert.ok(paths.some((p) => p.includes('main → checksum')), paths.join(' | '));
  if (!quiet) return t.skip(`the machine was busy in every run (checksum had the CPU ${(cpuOf('checksum') * 100).toFixed(0)}% of its time): only what holds anyway checked`);
  assert.ok(share('normalize') < coolUnder, `normalize stays cool: ${share('normalize')} of the run`);
}

/** Share of `checksum`'s time with the CPU from which the machine counts as quiet (alone: 98–100%). */
const QUIET_CPU = 0.95;

/** The outside example: endpoints as `role proto label conf` (a file's: `file access path conf`), wires as `from → to (api)` by qualified names. */
async function outside(lang: string): Promise<{ ends: string[]; wires: string[] }> {
  const { g } = await open(ex(lang, 'outside'));
  const q = new Map<string, string>([...g.entities.map((e) => [e.id, e.qname] as [string, string]), ...(g.outside ?? []).map((e) => [e.id, e.label] as [string, string])]);
  return {
    ends: (g.outside ?? []).map((e) => `${e.role} ${e.role === 'file' ? e.access : e.proto} ${e.label} ${e.conf}`).sort(),
    wires: g.relations.filter((r) => r.kind === 'net').map((r) => `${q.get(r.from)} → ${q.get(r.to)} (${r.via})`).sort(),
  };
}

/** The pins example: a function block's input pins, output pin and rows (see webview/pins.ts), by qualified name. */
async function pins(lang: string, qname: string): Promise<{ inputs: string[]; output?: string; rows: string[] }> {
  const { buildTree, project, ALL_KINDS } = await import('../src/webview/projection');
  const { blockPins, inputText, rowText } = await import('../src/webview/pins');
  const { g } = await open(ex(lang, 'pins'));
  const p = project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
  const n = [...p.nodes.values()].find((x) => x.t.entity?.qname === qname);
  assert.ok(n, qname);
  const byId = new Map(g.entities.map((e) => [e.id, e]));
  const b = blockPins(n, p, {
    entity: (id) => byId.get(id),
    ctor: (cls) => g.entities.find((e) => e.parent === cls.id && e.sub === 'ctor'),
  });
  assert.ok(b, `${qname} has pins`);
  return { inputs: b.inputs.map(inputText), output: b.output, rows: b.rows.map((r) => rowText(r)) };
}

/** Wires only the run revealed (what the view adds with `augmentGraph`). */
async function runtimeWires(g: CodeGraph, tr: RunTrace): Promise<string[]> {
  const { augmentGraph } = await import('../src/webview/traceview');
  const q = new Map(g.entities.map((e) => [e.id, e.qname]));
  return augmentGraph(g, tr)
    .relations.filter((r) => r.via === 'runtime')
    .map((r) => `${r.kind} ${q.get(r.from)} → ${q.get(r.to)}`)
    .sort();
}

describe('examples: C', () => {
  it('calls', async () => {
    const { g } = await open(ex('c', 'calls'));
    for (const to of ['rect_make', 'rect_area', 'apply']) has(g, 'call', 'main', to);
    has(g, 'call', 'rect_make', 'clamp');
    assert.equal(find(g, 'call', 'main', 'square'), undefined, 'square is handed over, not called');
  });

  it('threads', async () => {
    const { g } = await open(ex('c', 'threads'));
    for (const to of ['reader', 'writer', 'ticker']) has(g, 'spawn', 'main', to);
  });

  it('structs', async () => {
    const { g } = await open(ex('c', 'structs'));
    const m = await members(g);
    assert.deepEqual(m('buffer', 'len'), ['R buf_len', 'W buf_init']);
    assert.deepEqual(m('pool', 'free'), ['W pool_init']);
    assert.deepEqual(m('pool', 'size'), ['R main', 'W pool_init']);
  });

  it('returns', async () => {
    const { g } = await open(ex('c', 'returns'));
    has(g, 'call', 'twice', 'base');
    for (const to of ['base', 'twice']) {
      has(g, 'call', 'pick', to);
      has(g, 'call', 'nested', to);
    }
  });

  it('problems', async () => {
    const { g } = await open(ex('c', 'problems'));
    has(g, 'call', 'sensor_read', 'calibrate');
    has(g, 'call', 'calibrate', 'clamp');
  });

  it('heat', { skip: !tc.cc || process.platform !== 'linux' }, (t) => checkHeat(t, 'c', { read: 'read_input', writer: 'log_writer' }, 0.03));

  it('outside', async () => {
    const o = await outside('c');
    assert.deepEqual(o.ends, ['client tcp 10.0.0.5:7000 likely', 'client udp 127.0.0.1:5140 known', 'file r greeting.txt known', 'file w connections.log known', 'server tcp *:7000 known']);
    assert.deepEqual(o.wires, [
      '*:7000 → main (bind)',
      '*:7000 → serve_client (recv)',
      '10.0.0.5:7000 → hear (recv)',
      'greeting.txt → main (fopen)',
      'note → connections.log (fprintf)',
      'open_link → 10.0.0.5:7000 (connect)',
      'report → 127.0.0.1:5140 (sendto)',
      'say → 10.0.0.5:7000 (send)',
      'serve_client → *:7000 (send)',
      'serve_client → connections.log (fopen)',
    ]);
  });

  it('pins', async () => {
    assert.deepEqual(await pins('c', 'total'), {
      inputs: ['orders: const struct order*', 'n: int', 'discount: double'],
      output: 'double',
      rows: ['valid(o = &orders[i]) → bool → ok', 'line_total(o = &orders[i], discount = discount) → double → sum'],
    });
    const main = await pins('c', 'main');
    assert.deepEqual(main.rows.slice(1), ['total(orders = orders, n = 3, discount = 0.1) → double → t', 'total(orders = orders, n = 3, discount = 0.0) → double → full', 'with_tax(amount = t) → double']);
  });

  it('trace and failures', { skip: !tc.cc }, async () => {
    const t = await run(ex('c', 'trace'));
    assert.deepEqual(t.tr.threads.map((x) => x.name).sort(), ['main', 'worker #1', 'worker #2']);
    assert.ok(t.tr.threads.filter((x) => x.name !== 'main').every((x) => x.parent === 1));
    assert.ok(t.tr.objects.some((o) => o.threads.length > 1 && o.label.includes('counter')), 'the shared counter');
    assert.deepEqual(await runtimeWires(t.g, t.tr), ['call add → report']);
    const f = await run(ex('c', 'failures'));
    assert.equal(f.tr.exit.crash, 'SIGSEGV');
    assert.equal(f.tr.fns[f.tr.exceptions[0]?.fn]?.name, 'read_slot');
    const c = await run(ex('c', 'calls'));
    assert.deepEqual(await runtimeWires(c.g, c.tr), ['call apply → square']);
    const th = await run(ex('c', 'threads'));
    assert.equal(th.tr.threads.length, 5);
    assert.ok(th.tr.threads.filter((x) => x.id !== 1).every((x) => x.parent === 1 && th.tr.fns[x.by!]?.name === 'main'));
  });
});

describe('examples: C++', () => {
  it('calls', async () => {
    const { g } = await open(ex('cpp', 'calls'));
    for (const to of ['app::geo::Point', 'app::geo::Circle', 'app::geo::Square']) has(g, 'instantiate', 'main', to);
    has(g, 'call', 'main', 'app::geo::distance');
    has(g, 'call', 'main', 'checksum');
    has(g, 'call', 'area', 'app::geo::Shape::area');
    for (const c of ['Circle', 'Square']) has(g, 'inherit', `app::geo::${c}`, 'app::geo::Shape');
  });

  it('threads', async () => {
    const { g } = await open(ex('cpp', 'threads'));
    for (const to of ['work', 'jobs::sweep', 'jobs::fill', 'load', 'legacy']) has(g, 'spawn', 'main', to);
    has(g, 'spawn', 'Server::Server', 'Server::rxLoop');
    has(g, 'spawn', 'Server', 'Server::txLoop');
    has(g, 'spawn', 'Server::start', 'Server::heartbeat');
    has(g, 'spawn', 'Server::start', 'Server::handle');
  });

  it('classes', async () => {
    const { g } = await open(ex('cpp', 'classes'));
    const m = await members(g);
    assert.deepEqual(m('net::Peer', 'port'), ['R main', 'W net::Link::open']);
    assert.deepEqual(m('net::Endpoint', 'sent_'), ['W net::Link::send']);
    assert.deepEqual(m('net::Link', 'open_'), ['R net::Link::send', 'W net::Link::open']);
    assert.ok(g.entities.find((e) => e.qname === 'net::Packet')?.aliases?.includes('Frame'));
    has(g, 'inherit', 'net::Link', 'net::Endpoint');
  });

  it('returns', async () => {
    const { g } = await open(ex('cpp', 'returns'));
    has(g, 'call', 'twice', 'base');
    for (const to of ['base', 'twice']) has(g, 'call', 'pick', to);
    for (const to of ['base', 'Box::grow', 'Box::amount']) has(g, 'call', 'chain', to);
    has(g, 'call', 'visit', 'base');
    assert.deepEqual(g.entities.find((e) => e.qname === 'visit')?.rets, [], "the lambda's and the local class's returns are their own");
  });

  it('heat', { skip: !tc.cxx || process.platform !== 'linux' }, (t) => checkHeat(t, 'cpp', { read: 'readInput', writer: 'run' }, 0.03));

  it('outside', async () => {
    const o = await outside('cpp');
    assert.deepEqual(o.ends, ['client udp 192.168.1.20:7100 known', 'file r greeting.txt known', 'file w server.log known', 'server tcp *:$LISTEN_PORT unknown']);
    assert.deepEqual(o.wires, [
      '*:$LISTEN_PORT → net::Server::handle (recv)',
      '*:$LISTEN_PORT → net::Server::run (bind)',
      'greeting.txt → main (std::ifstream)',
      'net::Client::open → 192.168.1.20:7100 (connect)',
      'net::Client::ping → 192.168.1.20:7100 (send)',
      'net::Server::Server → server.log (log_(logPath))',
      'net::Server::handle → server.log (operator<<)',
    ]);
  });

  it('pins', async () => {
    assert.deepEqual(await pins('cpp', 'Cart::total'), {
      inputs: ['this: Cart*', 'discount: double'],
      output: 'double',
      rows: ['valid(it = it) → bool → ok', 'lineTotal(it = it, discount = discount) → double → sum'],
    });
    assert.deepEqual((await pins('cpp', 'main')).rows, [
      'add(name = "tea", qty = 3, price = 2.5)',
      'add(name = "cake", qty = 1, price = 4.0)',
      'total(discount = 0.1) → double → t',
      'withTax(amount = t) → double',
    ]);
  });

  it('trace and failures', { skip: !tc.cxx }, async () => {
    const t = await run(ex('cpp', 'trace'));
    assert.deepEqual(t.tr.threads.map((x) => x.name).sort(), ['consume', 'main', 'produce']);
    assert.ok(t.tr.objects.some((o) => o.threads.length > 1 && /^Queue\b/.test(o.label)), 'the shared queue');
    const wires = await runtimeWires(t.g, t.tr);
    assert.ok(wires.includes('call consume → Console::put'), wires.join(', '));
    assert.ok(wires.includes('call consume → count'), wires.join(', '));
    const f = await run(ex('cpp', 'failures'));
    const x = f.tr.exceptions[0];
    assert.equal(f.tr.fns[x?.fn]?.name, 'parse');
    assert.match(`${x?.type}: ${x?.msg}`, /invalid_argument.*empty field/);
    const th = await run(ex('cpp', 'threads'));
    const by = (entry: string) => {
      const t0 = th.tr.threads.find((x) => th.tr.fns[x.entry!]?.name === entry);
      return t0 && th.tr.fns[t0.by!]?.name;
    };
    assert.equal(by('Server::handle'), 'Server::start');
    // jobs::sweep and jobs::fill are defined on one line: each keeps its own calls
    assert.equal(by('jobs::sweep'), 'main');
    assert.equal(by('jobs::fill'), 'main');
  });
});

describe('examples: Python', () => {
  it('calls', async () => {
    const { g } = await open(ex('python', 'calls'));
    has(g, 'instantiate', 'main.main', 'shop.cart.Cart');
    has(g, 'call', 'main.summary', 'shop.pricing.discount');
    has(g, 'call', 'main.main', 'shop.pricing.tax');
    has(g, 'call', 'shop.cart.Cart.add', 'shop.cart.Basket.add');
    has(g, 'inherit', 'shop.cart.Cart', 'shop.cart.Basket');
  });

  it('threads', async () => {
    const { g } = await open(ex('python', 'threads'));
    for (const to of ['w1', 'w2', 'w3', 'tick', 'w4']) has(g, 'spawn', 'main.main', `main.${to}`);
    for (const to of ['fetch', 'w2']) has(g, 'spawn', 'main.gather_all', `main.${to}`);
  });

  it('classes', async () => {
    const { g } = await open(ex('python', 'classes'));
    const m = await members(g);
    assert.deepEqual(m('models.Peer', 'port'), ['R main.Link.connect', 'W models.Peer.__init__']);
    assert.ok(m('models.Config', 'peer').includes('W main.Link.retarget'));
    assert.deepEqual(m('main.Link', 'open'), ['R main.main', 'W main.Link.__init__', 'W main.Link.connect']);
  });

  it('returns', async () => {
    const { g } = await open(ex('python', 'returns'));
    for (const from of ['pick', 'numbers', 'later']) has(g, 'call', `main.${from}`, 'main.base');
    has(g, 'call', 'main.outer', 'main.base');
    has(g, 'call', 'main.outer.inner', 'main.pick');
    assert.deepEqual(g.entities.find((e) => e.qname === 'main.outer')?.rets, []);
  });

  it('heat', { skip: !tc.python }, (t) => checkHeat(t, 'python', { read: 'read_input', writer: 'log_writer' }, 0.02));

  it('outside', async () => {
    const o = await outside('python');
    assert.deepEqual(o.ends, ['client https api.example.com:443 likely', 'client tcp 10.0.0.7:9000 likely', 'file w items.json known', 'server tcp *:8080 known']);
    assert.deepEqual(o.wires, [
      '*:8080 → main.handle (recv)',
      '*:8080 → main.serve (socket.create_server)',
      '10.0.0.7:9000 → main.Peer.ask (recv)',
      'main.Peer.__init__ → 10.0.0.7:9000 (socket.create_connection)',
      'main.Peer.ask → 10.0.0.7:9000 (sendall)',
      'main.fetch_items → api.example.com:443 (requests.get)',
      'main.handle → *:8080 (sendall)',
      'main.save → items.json (open)',
    ]);
  });

  it('pins', async () => {
    assert.deepEqual(await pins('python', 'main.Cart.total'), {
      inputs: ['self: Cart', 'discount: float'],
      output: 'float',
      rows: ['valid(item = item) → bool → ok', 'line_total(item = item, discount = discount) → float → total'],
    });
    assert.deepEqual((await pins('python', 'main.main')).rows, [
      'Cart(owner = "ana") → Cart → cart',
      'add(name = "tea", qty = 3, price = 2.5)',
      'add(name = "cake", qty = 1, price = 4.0)',
      'total(discount = 0.1) → float → t',
      'with_tax(amount = t) → float',
    ]);
  });

  it('trace and failures', { skip: !tc.python }, async () => {
    const t = await run(ex('python', 'trace'));
    assert.deepEqual(t.tr.threads.map((x) => x.name), ['MainThread', 'alice', 'bob']);
    assert.ok(t.tr.objects.some((o) => o.threads.length > 1 && o.label.includes('Ledger')), 'the shared ledger');
    assert.ok((await runtimeWires(t.g, t.tr)).includes('call main.work → main.on_total'));
    const f = await run(ex('python', 'failures'));
    const types = f.tr.exceptions.map((x) => `${x.type} in ${f.tr.fns[x.fn]?.name}`).sort();
    assert.ok(types.some((s) => /ZeroDivisionError in average/.test(s)), types.join(', '));
    assert.ok(types.some((s) => /IndexError in main/.test(s)), types.join(', '));
  });
});
