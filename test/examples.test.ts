/**
 * The feature examples (examples/<language>/features/<feature>/) say in their README what to look for. These tests
 * check the same things, so an example never promises what CodeGraph no longer does.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph, Relation } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import type { RunTrace } from '../src/core/runtime/trace';
import { ALL_LANGS, LANGS, languageOf } from '../src/shared/langs';
import { tc } from './toolchain';
import { CACHE } from './traced';
import * as fs from 'node:fs';
import * as os from 'node:os';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
/** The runtime sees who starts each thread through its pthread_create trampoline; on Windows that is guessed from the code. */
const parentsSeen = process.platform !== 'win32';
/** C11 <threads.h> is optional in the standard: Apple's C library has none. */
const c11Threads = !!tc.cc && spawnSync(tc.cc, ['-fsyntax-only', '-x', 'c', '-'], { input: '#include <threads.h>\n', stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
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
  const { memberUses } = await import('../src/webview/members');
  const mi = memberUses(g);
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
    cacheDir: CACHE,
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
  });
  assert.ok(r.trace, [...r.notes, ...r.buildDiagnostics.map((d) => `${d.file}:${d.line}: ${d.message}`), r.output].join('\n'));
  return { tr: r.trace!, g };
}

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
  const { project, ALL_KINDS } = await import('../src/webview/projection');
  const { buildTree } = await import('../src/webview/tree');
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

describe('the same examples in every language', () => {
  const folders = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? [d.name] : [])).sort();
  for (const readme of ['README.md', 'README.ko.md']) {
    const text = fs.readFileSync(path.join(ROOT, 'examples', readme), 'utf8');
    for (const lang of ALL_LANGS) {
      const { name } = LANGS[lang];
      const dir = path.join(ROOT, 'examples', lang);

      it(`${name}: a folder for every feature examples/${readme} lists, each with what to look for and code to see it in`, () => {
        // `| `<lang>/features/classes` (C: `structs`) | …`: the languages in brackets call theirs so
        const rows = [...text.matchAll(/^\| `<[^>]+>\/features\/(\w+)`(?: \((.+?)`(\w+)`\))? \|/gm)];
        assert.ok(rows.length > 9, `${rows.length} features listed`);
        const listed = rows.map(([, feature, whose, own]) => (whose?.split(/[^\w+#]+/).includes(name) ? own : feature));
        assert.deepEqual(folders(path.join(dir, 'features')), listed.sort());
        for (const feature of listed) {
          assert.ok(fs.existsSync(path.join(dir, 'features', feature, 'README.md')), `${feature}/README.md`);
          assert.ok(walk(path.join(dir, 'features', feature)).files.some((f) => languageOf(f.rel) === lang), `${feature}: a ${name} file`);
        }
      });

      it(`${name}: its folder and its programs, listed in examples/${readme}`, () => {
        assert.ok(new RegExp(`^[├└]─ ${lang}/ `, 'm').test(text), `examples/${lang} in the tree of folders`);
        const listed = [...text.matchAll(/^\| `(\w+)\/(\w+)` \| ([^|]+?) \|/gm)].filter((m) => m[1] === lang);
        assert.ok(listed.length, 'a program that looks like real code');
        assert.deepEqual(listed.map((m) => m[2]).sort(), folders(dir).filter((d) => d !== 'features'));
        assert.deepEqual(listed.filter((m) => m[3] !== name), []);
      });
    }
  }
});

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
    if (parentsSeen) assert.ok(t.tr.threads.filter((x) => x.name !== 'main').every((x) => x.parent === 1));
    assert.ok(t.tr.objects.some((o) => o.threads.length > 1 && o.label.includes('counter')), 'the shared counter');
    assert.deepEqual(await runtimeWires(t.g, t.tr), ['call add → report']);
    const f = await run(ex('c', 'failures'));
    assert.equal(f.tr.exit.crash, 'SIGSEGV', JSON.stringify(f.tr.exit));
    assert.equal(f.tr.fns[f.tr.exceptions[0]?.fn]?.name, 'read_slot');
    const c = await run(ex('c', 'calls'));
    assert.deepEqual(await runtimeWires(c.g, c.tr), ['call apply → square']);
    if (!c11Threads) return; // the threads example starts one with thrd_create
    const th = await run(ex('c', 'threads'));
    assert.equal(th.tr.threads.length, 5);
    if (parentsSeen) assert.ok(th.tr.threads.filter((x) => x.id !== 1).every((x) => x.parent === 1 && th.tr.fns[x.by!]?.name === 'main'));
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
    if (!parentsSeen) return;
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
