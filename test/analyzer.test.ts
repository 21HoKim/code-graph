import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph, Entity, Relation } from '../src/core/analysis/model';
import { ParsePool, type Batch } from '../src/core/analysis/pool';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const WORKER = path.join(ROOT, 'dist', 'parseWorker.js');

async function analyze(dir: string, workers = 0): Promise<CodeGraph> {
  const pool = new ParsePool(WASM, WORKER, workers);
  const session = new AnalysisSession(dir, pool);
  const g = await session.analyze(walk(dir).files);
  pool.dispose();
  return g;
}

/** A folder with these files, given as lines. */
function project(files: Record<string, string[]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
  for (const [name, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), lines.join('\n'));
  }
  return dir;
}

function rel(g: CodeGraph, kind: string, from: string, to: string): Relation | undefined {
  return g.relations.find((r) => r.kind === kind && r.from === from && r.to === to);
}

describe('C++ router sample', () => {
  let g: CodeGraph;
  before(async () => {
    g = await analyze(path.join(ROOT, 'examples', 'cpp/router'), 2);
  });

  it('merges header declarations with out-of-line definitions', () => {
    const start = g.entities.find((e) => e.id === 'cc:net::Router::start');
    assert.ok(start, 'Router::start exists');
    assert.equal(start.def?.file, 'src/net/router.cpp');
    assert.equal(start.decl?.file, 'include/net/router.h');
    assert.equal(start.parent, 'cc:net::Router');
    assert.equal(start.sub, 'method');
  });

  it('detects std::thread and vector<thread>::emplace_back spawns', () => {
    assert.ok(rel(g, 'spawn', 'cc:net::Router::start', 'cc:net::Router::rxLoop'));
    assert.ok(rel(g, 'spawn', 'cc:net::Router::start', 'cc:net::Router::txLoop'));
    const rx = g.entities.find((e) => e.id === 'cc:net::Router::rxLoop')!;
    assert.ok(rx.flags?.includes('threadEntry'));
  });

  it('infers container element types for member calls', () => {
    // ifaces_[port]->send(pkt) with std::vector<std::unique_ptr<Interface>> ifaces_
    assert.ok(rel(g, 'call', 'cc:net::Router::route', 'cc:net::Interface::send'));
    // table_.lookup(...) through a field of type RouteTable
    assert.ok(rel(g, 'call', 'cc:net::Router::route', 'cc:net::RouteTable::lookup'));
  });

  it('records inheritance, includes and object creation', () => {
    assert.ok(rel(g, 'inherit', 'cc:net::EthInterface', 'cc:net::Interface'));
    assert.ok(rel(g, 'include', 'f:src/main.cpp', 'f:include/net/router.h'));
    assert.ok(rel(g, 'instantiate', 'cc:main', 'cc:net::Router'));
    assert.ok(rel(g, 'instantiate', 'cc:main', 'cc:net::EthInterface'));
  });

  it('links C++ to C through extern "C" headers', () => {
    const r = rel(g, 'call', 'cc:net::Packet::checksum', 'cc:crc32');
    assert.ok(r, 'checksum -> crc32');
    assert.equal(g.entities.find((e) => e.id === 'cc:crc32')?.lang, 'c');
  });

  it('keeps internal-linkage functions file-local', () => {
    assert.ok(g.entities.some((e) => e.id === 'cc:build_table@src/crc/crc32.c'));
    const r = rel(g, 'call', 'cc:util::log', 'cc:util::(anonymous)::writeLine@src/util/log.cpp');
    assert.equal(r?.conf, 'exact');
  });

  it('stores argument expressions as the data on the wire', () => {
    const r = rel(g, 'call', 'cc:net::Router::txLoop', 'cc:net::PacketQueue::pop');
    assert.deepEqual(r?.sites?.[0]?.args, ['pkt', '100']);
  });
});

describe('Python pipeline sample', () => {
  let g: CodeGraph;
  before(async () => {
    g = await analyze(path.join(ROOT, 'examples', 'python/pipeline'));
  });
  const id = (p: string) => `py:${p}`;

  it('resolves classes re-exported from a package __init__', () => {
    assert.ok(rel(g, 'instantiate', id('main.py:main'), id('pipeline/runner.py:Runner')));
    assert.ok(rel(g, 'call', id('main.py:main'), id('pipeline/runner.py:Runner.start')));
  });

  it('detects threading.Thread targets and executor.submit', () => {
    assert.ok(rel(g, 'spawn', id('pipeline/runner.py:Runner.start'), id('pipeline/runner.py:Runner._pump')));
    assert.ok(rel(g, 'spawn', id('pipeline/runner.py:Runner.start'), id('pipeline/runner.py:Runner._dispatch')));
    assert.ok(rel(g, 'spawn', id('pipeline/runner.py:Runner._dispatch'), id('pipeline/runner.py:process_frame')));
  });

  it('types self attributes and resolves super()', () => {
    assert.ok(rel(g, 'call', id('pipeline/runner.py:Runner._collect'), id('pipeline/stages.py:Aggregator.add')));
    assert.ok(rel(g, 'call', id('pipeline/sources.py:SensorSource.__init__'), id('pipeline/sources.py:Source.__init__')));
    assert.ok(rel(g, 'inherit', id('pipeline/sources.py:SensorSource'), id('pipeline/sources.py:Source')));
  });

  it('attributes module-level code to the module', () => {
    assert.ok(rel(g, 'call', 'py:mod:main.py', id('main.py:main')));
  });

  it('resolves module attribute calls through imports', () => {
    assert.ok(rel(g, 'call', id('pipeline/runner.py:process_frame'), id('pipeline/stages.py:decode')));
    assert.ok(rel(g, 'import', 'f:pipeline/runner.py', 'f:pipeline/stages.py'));
  });
});

describe('C ring buffer sample', () => {
  it('detects pthread_create thread entries', async () => {
    const g = await analyze(path.join(ROOT, 'examples', 'c/ringbuf'));
    assert.ok(rel(g, 'spawn', 'cc:main', 'cc:producer@main.c'));
    assert.ok(rel(g, 'spawn', 'cc:main', 'cc:consumer@main.c'));
    assert.ok(rel(g, 'call', 'cc:producer@main.c', 'cc:rb_put'));
  });
});

describe('threads started through every spelling of the API (every language)', () => {
  const spawn = (g: CodeGraph, from: string, to: string) => rel(g, 'spawn', from, to);

  it('C++: temporaries, `T t(f)`, `T t{f}`, `using` and aliases, member initializers', async () => {
    const g = await analyze(
      project({
        'server.h': ['#pragma once', '#include <thread>', 'class Server {', 'public:', '  void init(); void acceptLoop(); void heartbeat(); void handle(int s);', '};'],
        'server.cpp': [
          '#include "server.h"',
          'using namespace std;',
          'void Server::init() {',
          '  thread(&Server::heartbeat, this).detach();',
          '  thread(&Server::acceptLoop, this).detach();',
          '}',
          'void Server::acceptLoop() { int s = 0; thread(&Server::handle, this, std::move(s)).detach(); }',
          'void Server::heartbeat() {}',
          'void Server::handle(int s) {}',
        ],
        'forms.cpp': [
          '#include <thread>',
          '#include <future>',
          'void w() {}',
          'int load(int n) { return n; }',
          'namespace ns { void job() {} }',
          'void g1() { std::thread t(w); t.join(); }',
          'void g2() { std::thread t{w}; t.join(); }',
          'void g3() { auto t = std::thread(w); t.join(); }',
          'void g4() { using namespace std; thread t(ns::job); t.join(); }',
          'void g5() { using std::thread; thread t{w}; t.join(); }',
          'void g6() { using Worker = std::thread; Worker t(w); t.join(); }',
          'void g7() { auto r = std::async(std::launch::async, load, 3); }',
          'void g8() { using ns::job; std::jthread t(job); }',
          'namespace b = boost;',
          'void g9() { b::thread t(w); t.join(); }',
        ],
        'pool.cpp': [
          '#include <thread>',
          '#include <vector>',
          'class Pool {',
          '  std::thread rx_;',
          '  std::thread tx_{&Pool::txLoop, this};',
          '  std::vector<std::jthread> workers_;',
          'public:',
          '  Pool() : rx_(&Pool::rxLoop, this) { workers_.emplace_back(&Pool::work, this); }',
          '  void rxLoop() {} void txLoop() {} void work() {}',
          '};',
        ],
      }),
    );
    for (const to of ['heartbeat', 'acceptLoop']) assert.ok(spawn(g, 'cc:Server::init', 'cc:Server::' + to), `thread(&Server::${to}, this) under using namespace std`);
    assert.ok(spawn(g, 'cc:Server::acceptLoop', 'cc:Server::handle'), 'with extra arguments');
    for (const g_ of ['g1', 'g2', 'g3', 'g5', 'g6', 'g9']) assert.equal(spawn(g, 'cc:' + g_, 'cc:w')?.conf, 'exact', g_);
    assert.ok(spawn(g, 'cc:g4', 'cc:ns::job'), 'using namespace std inside the function');
    assert.ok(spawn(g, 'cc:g7', 'cc:load'), 'std::async with a launch policy');
    assert.ok(spawn(g, 'cc:g8', 'cc:ns::job'), 'the function named through `using ns::job;`');
    assert.equal(spawn(g, 'cc:g1', 'cc:w')?.via, 'std::thread');
    assert.ok(spawn(g, 'cc:Pool::Pool', 'cc:Pool::rxLoop'), 'constructor initializer of a thread member');
    assert.ok(spawn(g, 'cc:Pool', 'cc:Pool::txLoop'), 'default member initializer: runs in every constructor');
    assert.ok(spawn(g, 'cc:Pool::Pool', 'cc:Pool::work'), 'emplace_back into a vector of jthread');
  });

  it('C++: `T t(f, ref(x))` builds an object, though the grammar reads a function declaration', async () => {
    // tree-sitter cannot look names up, so `thread t(ns::worker, ref(items));` parses as a function `t` with
    // parameters of the types `ns::worker` and `ref`. C++ makes it a variable whenever one item cannot be a parameter
    // declaration: the extractor applies the same rule with the names it knows.
    const g = await analyze(
      project({
        'main.cpp': [
          '#include <memory>', // 1
          '#include <thread>', // 2
          '#include <vector>', // 3
          'using namespace std;', // 4
          'namespace ns { void worker(vector<int>& items) {} void tick() {} }', // 5
          'struct Cfg { int port; };', // 6
          'struct Router { Router(Cfg c, int p) {} };', // 7
          'struct Timer { Timer(void (*f)()) {} };', // 8
          'struct Widget { Widget(Cfg c) {} };', // 9
          'int make_port(int p) { return p; }', // 10
          'void w2(int a, int b) {}', // 11
          'int main() {', // 12
          '  vector<int> items;', // 13
          '  int a = 1, b = 2, port = 80;', // 14
          '  Cfg cfg;', // 15
          '  thread t1(ns::worker, ref(items));', // 16
          '  std::thread t2(ns::worker, std::ref(items));', // 17
          '  thread t3(w2, move(a), cref(b));', // 18
          '  Router r(cfg, make_port(port));', // 19
          '  Timer tm(ns::tick);', // 20
          '  Widget wd(Cfg);', // 21: a function declaration (Cfg is a type)
          '  int helper(int n, char c);', // 22: a function declaration
          '  t1.join(); t2.join(); t3.join();', // 23
          '  return 0;', // 24
          '}', // 25
          'int run(int argc, char** argv) {', // 26
          '  Router r(Cfg(), std::atoi(argv[1]));', // 27: `(argv[1])` reads as a declarator in parentheses
          '  return 0;', // 28
          '}', // 29
        ],
      }),
    );
    const lines = (kind: string, to: string) => rel(g, kind, 'cc:main', to)?.sites?.map((s) => s.line) ?? [];
    assert.deepEqual(lines('spawn', 'cc:ns::worker'), [16, 17], 'thread t(ns::worker, ref(items)) with and without std::');
    assert.deepEqual(rel(g, 'spawn', 'cc:main', 'cc:ns::worker')?.sites?.map((s) => s.args), [['ref(items)'], ['std::ref(items)']]);
    assert.deepEqual(lines('spawn', 'cc:w2'), [18], 'thread t(f, move(a), cref(b))');
    assert.deepEqual(lines('instantiate', 'cc:Router'), [19], 'Router r(cfg, make_port(port))');
    assert.deepEqual(lines('call', 'cc:make_port'), [19], 'the call inside it');
    assert.deepEqual(lines('instantiate', 'cc:Timer'), [20], 'Timer tm(ns::tick): ns::tick is a function');
    assert.deepEqual(lines('instantiate', 'cc:Widget'), [], 'Widget wd(Cfg) declares a function');
    assert.deepEqual(
      rel(g, 'instantiate', 'cc:run', 'cc:Router')?.sites?.map((s) => [s.line, s.args]),
      [[27, ['Cfg()', 'std::atoi(argv[1])']]],
      'Router r(Cfg(), std::atoi(argv[1])): a call of a subscript',
    );
  });

  it('C++: a bare `thread` is std::thread when an included header says `using namespace std;`, a guess otherwise', async () => {
    const files = (header: string[]) => ({
      'common.h': ['#pragma once', '#include <thread>', ...header],
      'run.cpp': ['#include "common.h"', 'void k() {}', 'void start() { thread t(k); t.join(); }'],
    });
    assert.equal(spawn(await analyze(project(files(['using namespace std;']))), 'cc:start', 'cc:k')?.conf, 'exact');
    assert.equal(spawn(await analyze(project(files([]))), 'cc:start', 'cc:k')?.conf, 'guess');
    const own = await analyze(project({ ...files([]), 'thread.cpp': ['struct thread { thread(void (*f)()); };'] }));
    assert.equal(spawn(own, 'cc:start', 'cc:k'), undefined, 'the workspace has its own `thread`');
    const c = await analyze(project({ 'a.c': ['void thread(int x) {}', 'void use(void) { thread(1); }'] }));
    assert.ok(rel(c, 'call', 'cc:use', 'cc:thread'), 'C: a function named thread is just a function');
  });

  it('C++: workspace names through `using ns::f;`, namespace aliases, block `using namespace` and headers', async () => {
    const g = await analyze(
      project({
        'util.h': [
          '#pragma once',
          'namespace lib { namespace net { void send(int x); class Widget { public: Widget(int); void run(); }; } }',
          'namespace other { void send(int x); }',
          'using namespace lib;',
        ],
        'util.cpp': ['#include "util.h"', 'namespace lib { namespace net { void send(int x) {} Widget::Widget(int) {} void Widget::run() {} } }', 'namespace other { void send(int x) {} }'],
        'use.cpp': [
          '#include "util.h"',
          'namespace ln = lib::net;',
          'using lib::net::Widget;',
          'void a() { ln::send(1); }',
          'void b() { using lib::net::send; send(2); }',
          'void c() { using namespace lib::net; send(3); }',
          'void d(int n) { Widget w(n); w.run(); }',
          'void e() { net::send(5); }',
          'void f() { auto p = new ln::Widget(6); p->run(); }',
        ],
      }),
    );
    const send = 'cc:lib::net::send';
    assert.equal(rel(g, 'call', 'cc:a', send)?.conf, 'exact', 'namespace alias');
    assert.equal(rel(g, 'call', 'cc:b', send)?.conf, 'exact', 'using-declaration in the function');
    assert.equal(rel(g, 'call', 'cc:c', send)?.conf, 'exact', 'using-directive in the function');
    assert.equal(rel(g, 'call', 'cc:e', send)?.conf, 'exact', "the header's using namespace lib");
    assert.equal(rel(g, 'instantiate', 'cc:d', 'cc:lib::net::Widget')?.conf, 'exact', '`Widget w(n);` through `using lib::net::Widget;`');
    assert.ok(rel(g, 'call', 'cc:d', 'cc:lib::net::Widget::run'));
    assert.equal(rel(g, 'instantiate', 'cc:f', 'cc:lib::net::Widget')?.conf, 'exact');
    assert.ok(rel(g, 'call', 'cc:f', 'cc:lib::net::Widget::run'));
    assert.equal(rel(g, 'call', 'cc:b', 'cc:other::send'), undefined);
  });

  it('C++: a `using namespace` of a header counts in a file defining methods of its classes too', async () => {
    const helper = (ns: string) => [`#include "${ns}.hpp"`, `int ${ns}::helper(int n) { return n; }`];
    const g = await analyze(
      project({
        'net.hpp': ['#pragma once', 'namespace net { struct Router { void start(); }; int helper(int n); }', 'using namespace net;'],
        'alt.hpp': ['#pragma once', 'namespace alt { int helper(int n); }'],
        'net.cpp': helper('net'),
        'alt.cpp': helper('alt'),
        // what `Router` is takes the header's directive, and so does `helper` below
        'router.cpp': ['#include "net.hpp"', 'void Router::start() { helper(1); }', 'int total() { return helper(2); }'],
      }),
    );
    assert.equal(rel(g, 'call', 'cc:net::Router::start', 'cc:net::helper')?.conf, 'exact');
    assert.equal(rel(g, 'call', 'cc:total', 'cc:net::helper')?.conf, 'exact');
  });

  it('Python: threading and asyncio under any import name', async () => {
    const g = await analyze(
      project({
        'app.py': [
          'import threading',
          'import threading as th',
          'from threading import Thread',
          'from threading import Thread as T',
          'from concurrent.futures import ThreadPoolExecutor',
          'import asyncio as aio',
          'from asyncio import create_task as spawn_task',
          'def w1(): pass',
          'def w2(): pass',
          'def w3(): pass',
          'def w4(): pass',
          'def w5(): pass',
          'async def c1(): pass',
          'async def c2(): pass',
          'def start():',
          '    threading.Thread(target=w1).start()',
          '    th.Thread(target=w2).start()',
          '    Thread(target=w3).start()',
          '    T(target=w4).start()',
          '    with ThreadPoolExecutor() as ex:',
          '        ex.submit(w5)',
          'async def main():',
          '    aio.create_task(c1())',
          '    spawn_task(c2())',
        ],
      }),
    );
    for (const w of ['w1', 'w2', 'w3', 'w4', 'w5']) assert.ok(spawn(g, 'py:app.py:start', 'py:app.py:' + w), w);
    for (const c of ['c1', 'c2']) assert.ok(spawn(g, 'py:app.py:main', 'py:app.py:' + c), c);
    assert.equal(spawn(g, 'py:app.py:start', 'py:app.py:w2')?.via, 'threading.Thread', 'th.Thread named by its module');
  });
});

describe('several functions of one name (every language)', () => {
  /** Every function of a name: where it is defined and first declared. */
  const places = (g: CodeGraph, qname: string) =>
    g.entities
      .filter((e) => e.kind === 'function' && e.qname === qname)
      .map((e) => `(${(e.params ?? []).map((p) => p.type).join(', ')}) ${e.def ? `${e.def.file}:${e.def.line}` : 'not defined'}, ${e.decl ? `${e.decl.file}:${e.decl.line}` : 'not declared'}`)
      .sort();

  it('C++: a declaration goes with the definition of its parameters, or with the only one of as many', async () => {
    const g = await analyze(
      project({
        'shape.h': [
          'struct Shape {', // 1
          '  void draw(int x);', // 2
          '  void draw(const char *name);', // 3
          '  void draw(size x, size y);', // 4: defined by the name behind the alias
          '  void draw(int x, int y, int z);', // 5: defined nowhere, and declared again below
          '  void fade(int by);', // 6
          '};', // 7
          'void draw(int x, int y, int z);', // 8
        ],
        'shape.cpp': [
          '#include "shape.h"', // 1
          'void Shape::draw(const char *name) {}', // 2
          'void Shape::draw(int x) {}', // 3
          'void Shape::draw(unsigned x, unsigned y) {}', // 4
          'void Shape::fade(unsigned by) {}', // 5: the only one of the name, whatever its parameters
        ],
        'use.cpp': ['#include "shape.h"', 'void use(Shape &s) { s.draw(1, 2); s.draw("x"); }'],
      }),
    );
    assert.deepEqual(places(g, 'Shape::draw'), [
      '(const char*) shape.cpp:2, shape.h:3',
      '(int) shape.cpp:3, shape.h:2',
      '(int, int, int) not defined, shape.h:5',
      '(unsigned, unsigned) shape.cpp:4, shape.h:4',
    ]);
    assert.deepEqual(places(g, 'Shape::fade'), ['(unsigned) shape.cpp:5, shape.h:6']);
    assert.deepEqual(places(g, 'draw'), ['(int, int, int) not defined, shape.h:8'], 'a function outside the class is another one');
  });

  it('C and C++: a function that is a file’s own is one of each file; two programs that define the same share nothing', async () => {
    for (const ending of ['c', 'cpp']) {
      const program = (name: string) => ['#include <stdio.h>', 'static void usage(void) { puts("usage"); }', `int send(int n) { return n; }`, `int run_${name}(void) { usage(); return send(1); }`];
      const g = await analyze(project({ [`a/main.${ending}`]: program('a'), [`b/main.${ending}`]: program('b'), [`c.${ending}`]: ['int send(int n);', 'int other(void) { return send(2); }'] }));
      const called = (from: string, name: string) => {
        const [r, ...more] = g.relations.filter((x) => x.kind === 'call' && x.from === `cc:${from}` && g.entities.find((e) => e.id === x.to)!.name === name);
        assert.equal(more.length, 0);
        return { file: g.entities.find((e) => e.id === r.to)!.def?.file, conf: r.conf };
      };
      for (const x of ['a', 'b']) {
        assert.equal(called(`run_${x}`, 'usage').file, `${x}/main.${ending}`);
        // a file that defines `send` calls its own: with the other one it would not link
        assert.deepEqual(called(`run_${x}`, 'send'), { file: `${x}/main.${ending}`, conf: 'exact' });
      }
      // of the two the nearest, which nothing but the build says for certain
      assert.equal(called('other', 'send').conf, 'likely');
    }
  });

  it('C++: thousands of overloads of one name, each declaration with its definition, in no more time than any other functions take', async () => {
    const n = 8000;
    const types = Array.from({ length: n }, (_, i) => `struct T${i} {};`);
    const heads = types.map((_, i) => `void show(const T${i} &x)`);
    const dir = project({ 'show.h': [...types, ...heads.map((h) => `${h};`)], 'show.cpp': ['#include "show.h"', ...heads.map((h) => `${h} {}`)] });
    const g = await analyze(dir);
    const shown = g.entities.filter((e) => e.name === 'show');
    assert.equal(shown.length, n);
    for (const e of shown) assert.equal(e.def!.line, e.decl!.line - n + 1, e.id);
    // a tenth of a second; each compared with every other, it took ten
    assert.ok(g.stats.linkMs < 2000, `linked in ${g.stats.linkMs} ms`);
  });

  /** What a function calls, as `where it is defined: how sure`. */
  const callsOf = (g: CodeGraph, from: string) =>
    g.relations
      .filter((r) => /^(?:call|spawn|instantiate)$/.test(r.kind) && r.from === from)
      .map((r) => ({ to: g.entities.find((e) => e.id === r.to)!, conf: r.conf }))
      .map(({ to, conf }) => `${to.qname} ${(to.def ?? to.decl)!.file}: ${conf}`)
      .sort();

  it('a call of the file’s own function is sure, whatever other files call theirs (every language)', async () => {
    const c = (name: string) => ['static int step(int n) { return n; }', `int run_${name}(void) { return step(1); }`];
    const py = ['def step(n):', '    return n', 'def run():', '    return step(1)'];
    const g = await analyze(project({ 'a.c': c('a'), 'b.c': c('b'), 'c/a.cpp': c('c'), 'c/b.cpp': c('d'), 'one/work.py': py, 'two/work.py': py }));
    assert.deepEqual(callsOf(g, 'cc:run_a'), ['step a.c: exact']);
    assert.deepEqual(callsOf(g, 'cc:run_b'), ['step b.c: exact']);
    assert.deepEqual(callsOf(g, 'cc:run_c'), ['step c/a.cpp: exact']);
    assert.deepEqual(callsOf(g, 'cc:run_d'), ['step c/b.cpp: exact']);
    assert.deepEqual(callsOf(g, 'py:one/work.py:run'), ['work.step one/work.py: exact']);
    assert.deepEqual(callsOf(g, 'py:two/work.py:run'), ['work.step two/work.py: exact']);
  });

  it('C and C++: what is a source’s own is not called from another file, unless a file includes that source', async () => {
    const g = await analyze(
      project({
        'own.c': ['static int send(int n) { return n; }', 'int own(void) { return send(1); }'],
        'other.c': ['#include <sys/socket.h>', 'int other(void) { return send(1); }'],
        // the parts of one unit see each other's
        'all.c': ['#include "part1.c"', '#include "part2.c"'],
        'part1.c': ['static int helper(int n) { return n; }'],
        'part2.c': ['int part(void) { return helper(1); }'],
        'inline.h': ['static inline int twice(int n) { return 2 * n; }'],
        'user.c': ['#include "inline.h"', 'int user(void) { return twice(1); }'],
        'x.cpp': ['namespace {', 'struct Item { void go() {} };', 'void prepare() {}', '}', 'void inX() { prepare(); Item().go(); }'],
        'y.cpp': ['namespace {', 'struct Item { void go() {} };', 'void prepare() {}', '}', 'void inY() { prepare(); Item().go(); }'],
        'z.cpp': ['void inZ() { prepare(); }'],
      }),
    );
    assert.deepEqual(callsOf(g, 'cc:own'), ['send own.c: exact']);
    assert.deepEqual(callsOf(g, 'cc:other'), [], 'the system’s');
    assert.deepEqual(callsOf(g, 'cc:part'), ['helper part1.c: exact']);
    assert.deepEqual(callsOf(g, 'cc:user'), ['twice inline.h: exact']);
    assert.deepEqual(callsOf(g, 'cc:inX').slice(0, 1), ['(anonymous)::Item x.cpp: likely']);
    assert.ok(callsOf(g, 'cc:inX').includes('(anonymous)::prepare x.cpp: exact'));
    assert.ok(callsOf(g, 'cc:inY').includes('(anonymous)::prepare y.cpp: exact'));
    assert.deepEqual(callsOf(g, 'cc:inZ'), []);
  });

  it('C and C++: of several definitions a declaration goes with the nearest', async () => {
    for (const ending of ['c', 'cpp']) {
      const g = await analyze(
        project({
          'a/net.h': ['int run(int n);'],
          [`a/net.${ending}`]: ['#include "net.h"', 'int run(int n) { return n; }'],
          'b/net.h': ['int run(int n);'],
          [`b/net.${ending}`]: ['#include "net.h"', 'int run(int n) { return n; }'],
          // which file defines what it declares, only the include tells
          'include/last.h': ['int run(int n);'],
          [`z/last.${ending}`]: ['#include "../include/last.h"', 'int run(int n) { return n; }'],
          [`b/main.${ending}`]: ['#include "net.h"', 'int use(void) { return run(1); }'],
        }),
      );
      assert.deepEqual(places(g, 'run'), [`(int) a/net.${ending}:2, a/net.h:1`, `(int) b/net.${ending}:2, b/net.h:1`, `(int) z/last.${ending}:2, include/last.h:1`]);
      assert.deepEqual(callsOf(g, 'cc:use'), [`run b/net.${ending}: likely`]);
    }
  });

  it('C and C++: one of several is known by its file, whatever comes or goes beside it', async () => {
    const main = ['struct Part { int n; };', 'int main(void) { return 0; }'];
    const files: Record<string, string[]> = { 'b/main.cpp': main, 'c/main.cpp': main, 'd/main.cpp': [...main, '#ifdef TWO', 'int main(void) { return 2; }', '#endif'] };
    const ids = async (more: Record<string, string[]>) => new Set((await analyze(project({ ...more, ...files }))).entities.map((e) => e.id));
    const before = await ids({});
    assert.deepEqual([...before].filter((id) => id.includes('main@')), ['cc:main@b/main.cpp', 'cc:main@c/main.cpp', 'cc:main@d/main.cpp', 'cc:main@d/main.cpp#1']);
    const after = await ids({ 'a/main.cpp': main });
    assert.deepEqual([...before].filter((id) => !after.has(id)), []);
  });

  it('C++: `::f` is the one of the global scope, whatever the scopes around have by that name', async () => {
    const g = await analyze(
      project({
        'near.h': [
          'struct Part { void go() {} };',
          'struct Base { void go() {} };',
          'void put(int n) {}',
          'namespace net { void put(int n) {} void only(int n) {} }',
          'namespace app { namespace net { void put(int n) {} } struct Part { void go() {} }; struct Base { void go() {} }; }',
        ],
        'main.cpp': [
          '#include <sys/socket.h>',
          '#include <thread>',
          '#include "near.h"',
          'namespace app {',
          'struct Link : ::Base {',
          '  void send(int n) { ::send(fd_, &n, 1, 0); }',
          '  void put(int n) { ::put(n); }',
          '  void scoped(int n) { ::net::put(n); net::put(n); }',
          '  void none(int n) { ::only(n); }',
          '  void started(int n) { std::thread t(::put, n); t.join(); }',
          '  void made() { new ::Part(); }',
          '  void local() { ::Part p; p.go(); }',
          '  void member() { part_.go(); }',
          '  void base() { go(); }',
          '  ::Part part_;',
          '  int fd_;',
          '};',
          '}',
          'using net::only;',
          'void used() { ::only(1); }',
        ],
      }),
    );
    const of = (name: string) => callsOf(g, `cc:app::Link::${name}`);
    assert.deepEqual(of('send'), [], 'the system’s, not itself');
    assert.deepEqual(of('put'), ['put near.h: exact']);
    assert.deepEqual(of('scoped'), ['app::net::put near.h: exact', 'net::put near.h: exact']);
    assert.deepEqual(of('started'), ['put near.h: exact']);
    assert.deepEqual(of('made'), ['Part near.h: exact']);
    assert.deepEqual(of('local'), ['Part::go near.h: likely']);
    assert.deepEqual(of('member'), ['Part::go near.h: likely']);
    assert.deepEqual(of('base'), ['Base::go near.h: exact']);
    assert.deepEqual(callsOf(g, 'cc:used'), ['net::only near.h: exact']);
    assert.ok(rel(g, 'inherit', 'cc:app::Link', 'cc:Base'));
  });

  it('Python: a name says what is called only where a single function or class has it', async () => {
    const g = await analyze(
      project({
        'a.py': ['class One:', '    def only_here(self): pass', '    def in_both(self): pass'],
        'b.py': ['class Two:', '    def in_both(self): pass', '', 'def alone(): pass'],
        'use.py': ['def use(x):', '    x.only_here()', '    x.in_both()', '    alone()'],
      }),
    );
    const called = g.relations.filter((r) => r.kind === 'call' && r.from === 'py:use.py:use').map((r) => [r.to, r.conf]);
    assert.deepEqual(called, [['py:a.py:One.only_here', 'guess'], ['py:b.py:alone', 'guess']]);
  });
});

describe('Python: modules in folders without `__init__.py`', () => {
  const helpers = ['def greet(name):', '    return name', 'class Bell:', '    def ring(self): pass'];
  const calls = (g: CodeGraph, from: string) => g.relations.filter((r) => r.kind === 'call' && r.from === from).map((r) => `${r.to} ${r.conf}`);

  it('are found by every form of import, from the root and from beside them', async () => {
    const g = await analyze(
      project({
        'pkg/helpers.py': helpers,
        'pkg/deep/more.py': ['def more(): pass'],
        'named.py': ['from pkg.helpers import greet', 'def f(): greet("x")'],
        'module.py': ['from pkg import helpers', 'def f(): helpers.greet("x")'],
        'dotted.py': ['import pkg.helpers', 'def f(): pkg.helpers.greet("x")'],
        'other.py': ['import pkg.deep.more as m', 'def f(): m.more()'],
        'typed.py': ['from pkg.helpers import Bell', 'def f(b: Bell): b.ring()'],
        'pkg/deep/up.py': ['from ..helpers import greet', 'from . import more', 'def f():', '    greet("x")', '    more.more()'],
      }),
    );
    for (const file of ['named', 'module', 'dotted', 'pkg/deep/up']) assert.ok(calls(g, `py:${file}.py:f`).includes('py:pkg/helpers.py:greet exact'), file);
    for (const file of ['other', 'pkg/deep/up']) assert.ok(calls(g, `py:${file}.py:f`).includes('py:pkg/deep/more.py:more exact'), file);
    assert.deepEqual(calls(g, 'py:typed.py:f'), ['py:pkg/helpers.py:Bell.ring likely']);
    assert.ok(rel(g, 'import', 'f:named.py', 'f:pkg/helpers.py'));
    assert.equal(g.diagnostics, undefined);
  });

  it('of several the one of the own project, with `__init__.py` or without; one that is not there is none', async () => {
    const g = await analyze(
      project({
        'one/pkg/__init__.py': [],
        'one/pkg/helpers.py': helpers,
        'one/main.py': ['from pkg.helpers import greet', 'def f(): greet("x")'],
        'two/pkg/helpers.py': helpers,
        'two/main.py': ['from pkg.helpers import greet', 'def f(): greet("x")'],
        'two/pkg/lost.py': ['from .gone import greet', 'from other.helpers import greet as g', 'def f(): g("x")'],
      }),
    );
    assert.deepEqual(calls(g, 'py:one/main.py:f'), ['py:one/pkg/helpers.py:greet exact']);
    assert.deepEqual(calls(g, 'py:two/main.py:f'), ['py:two/pkg/helpers.py:greet exact']);
    assert.deepEqual(calls(g, 'py:two/pkg/lost.py:f'), []);
    assert.deepEqual(g.diagnostics?.map((d) => d.message), ["cannot resolve relative import '.gone'"]);
  });
});

describe('where a class\'s objects live', () => {
  it('finds members, parameters and returns by scope, even partly qualified, and keeps same names apart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-usage-'));
    fs.writeFileSync(
      path.join(dir, 'shop.hpp'),
      [
        'namespace shop {',
        'namespace billing {',
        'class Address { public: int zip; };',
        'class Note { public: int id; };',
        'class Customer { public: Note note; Address address; };',
        'class Order { public: billing::Customer customer; };',
        '}',
        'namespace shipping {',
        'class Address { public: int zip; };',
        'class Customer { public: Address address; };',
        '}',
        '}',
        'struct Store { void take(const shop::billing::Order& o); shop::billing::Customer make(); ::shop::shipping::Customer other; };',
      ].join('\n'),
    );
    const g = await analyze(dir);
    const { typeUsages } = await import('../src/webview/usage');
    const cls = (q: string) => g.entities.find((e) => e.kind === 'class' && e.qname === q)!;
    const holders = (q: string) => typeUsages(g, cls(q)).holders.map((u) => `${g.entities.find((e) => e.id === u.id)!.qname}.${u.name}`).sort();
    assert.deepEqual(holders('shop::billing::Customer'), ['shop::billing::Order.customer'], 'written as billing::Customer inside shop::billing::Order');
    assert.deepEqual(holders('shop::billing::Address'), ['shop::billing::Customer.address'], 'not shipping::Customer, whose Address is shipping::Address');
    assert.deepEqual(holders('shop::shipping::Address'), ['shop::shipping::Customer.address']);
    assert.deepEqual(holders('shop::shipping::Customer'), ['Store.other'], '::shop::shipping::Customer, fully qualified from the global scope');
    const u = typeUsages(g, cls('shop::billing::Order'));
    assert.deepEqual(u.takers.map((t) => t.name), ['o']);
    assert.deepEqual(typeUsages(g, cls('shop::billing::Customer')).givers.map((t) => t.type), ['shop::billing::Customer']);
  });

  it('C: the same struct name in two files is the one of the file (or its headers) that writes it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-usage-c-'));
    fs.writeFileSync(path.join(dir, 'buf.h'), ['typedef struct buffer buffer_t;', 'struct pool { buffer_t* free; };', 'void buf_init(buffer_t* b);'].join('\n'));
    fs.writeFileSync(path.join(dir, 'buf.c'), ['#include "buf.h"', 'struct buffer { int len; };', 'struct cache { struct buffer* head; };', 'void buf_init(buffer_t* b) { b->len = 0; }'].join('\n'));
    fs.writeFileSync(path.join(dir, 'net.c'), ['struct buffer { char data[64]; };', 'struct conn { struct buffer in; };'].join('\n'));
    fs.writeFileSync(path.join(dir, 'anon.c'), ['typedef struct { int x; } point_t;', 'struct shape { point_t origin; };'].join('\n'));
    const g = await analyze(dir);
    const { typeUsages } = await import('../src/webview/usage');
    const buffers = g.entities.filter((e) => e.kind === 'class' && e.name === 'buffer');
    assert.equal(buffers.length, 2);
    const inFile = (f: string) => buffers.find((b) => b.def?.file === f)!;
    const names = (e: Entity) => typeUsages(g, e).holders.map((u) => `${g.entities.find((x) => x.id === u.id)!.name}.${u.name}`).sort();
    assert.deepEqual(names(inFile('buf.c')), ['cache.head', 'pool.free'], 'pool is in buf.h, written as the typedef buffer_t declared there');
    assert.deepEqual(names(inFile('net.c')), ['conn.in']);
    assert.deepEqual(typeUsages(g, inFile('buf.c')).takers.map((t) => t.name), ['b'], 'buffer_t* b');
    const point = g.entities.find((e) => e.kind === 'class' && e.name === 'point_t')!;
    assert.deepEqual(names(point), ['shape.origin'], 'an anonymous struct named by its typedef');
  });

  it('C++: a `using` or `typedef` name for a class counts as the class', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-usage-alias-'));
    fs.writeFileSync(path.join(dir, 'net.hpp'), ['namespace net {', 'struct Packet { int len; };', 'using Frame = Packet;', 'typedef Packet Datagram;', 'using FramePtr = Packet*;', '}'].join('\n'));
    fs.writeFileSync(path.join(dir, 'link.hpp'), ['#include "net.hpp"', 'struct Link { net::Frame last; net::Datagram first; void send(const net::Frame& f); };'].join('\n'));
    const g = await analyze(dir);
    const { typeUsages } = await import('../src/webview/usage');
    const pkt = g.entities.find((e) => e.kind === 'class' && e.qname === 'net::Packet')!;
    assert.deepEqual(pkt.aliases?.sort(), ['Datagram', 'Frame'], 'not FramePtr, a pointer');
    const u = typeUsages(g, pkt);
    assert.deepEqual(u.holders.map((h) => h.name ?? '').sort(), ['first', 'last']);
    assert.deepEqual(u.takers.map((t) => t.name), ['f']);
  });

  it('Python: the same class name in two modules is the one the file imports', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-usage-py-'));
    fs.mkdirSync(path.join(dir, 'app'));
    fs.writeFileSync(path.join(dir, 'app', '__init__.py'), 'from .models import User\n');
    fs.writeFileSync(path.join(dir, 'app', 'models.py'), ['class User:', '    pass', 'class Config:', '    pass'].join('\n'));
    fs.writeFileSync(path.join(dir, 'app', 'legacy.py'), ['class Config:', '    pass'].join('\n'));
    fs.writeFileSync(
      path.join(dir, 'app', 'service.py'),
      [
        'from typing import TYPE_CHECKING, Optional',
        'from .models import Config',
        'from . import legacy as old',
        'from .legacy import Config as LegacyConfig',
        'from app import User',
        'if TYPE_CHECKING:',
        '    from .models import Config as Settings',
        'class Service:',
        '    def __init__(self, cfg: Config, prev: "LegacyConfig", back: old.Config, opt: Optional[Settings] = None):',
        '        self.cfg: Config | None = cfg',
        '        self.users: list[User] = []',
        '    def legacy(self) -> "old.Config":',
        '        return old.Config()',
      ].join('\n'),
    );
    const g = await analyze(dir);
    const { typeUsages } = await import('../src/webview/usage');
    const cls = (file: string, name: string) => g.entities.find((e) => e.kind === 'class' && e.name === name && e.def?.file === file)!;
    const modern = typeUsages(g, cls('app/models.py', 'Config'));
    const old = typeUsages(g, cls('app/legacy.py', 'Config'));
    assert.deepEqual(modern.takers.map((t) => t.name), ['cfg'], 'Config from .models');
    assert.deepEqual(modern.holders.map((h) => h.name), ['cfg'], 'self.cfg: Config | None');
    assert.deepEqual(old.takers.map((t) => t.name), ['prev'], '"LegacyConfig" (string annotation, imported under another name)');
    assert.deepEqual(old.givers.map((t) => t.type), ['"old.Config"'], 'a module imported under another name');
    const users = typeUsages(g, cls('app/models.py', 'User'));
    assert.deepEqual(users.holders.map((h) => h.name), ['users'], 'list[User], re-exported by the package');
    // each parameter on its own: which file's Config it names
    const { typesOf, Writer } = await import('../src/webview/usage');
    const index = typesOf(g);
    const svc = g.entities.find((e) => e.qname.endsWith('Service.__init__'))!;
    const fileOf = (type: string) => [...index.classesIn(type, new Writer(svc))].map((id) => g.entities.find((e) => e.id === id)!.def!.file);
    assert.deepEqual(
      Object.fromEntries((svc.params ?? []).filter((p) => p.type).map((p) => [p.name, fileOf(p.type!)])),
      { cfg: ['app/models.py'], prev: ['app/legacy.py'], back: ['app/legacy.py'], opt: ['app/models.py'] },
      'opt: Optional[Settings] comes from an import under `if TYPE_CHECKING:`',
    );
  });
});

describe('where members are read and written', () => {
  const sites = async (g: CodeGraph) => {
    const { memberUses } = await import('../src/webview/members');
    const mi = memberUses(g);
    const q = (id: string) => g.entities.find((e) => e.id === id)!.qname;
    // "Class.member" → ["R fn", "W fn"]
    return (cls: string, member: string) => {
      const c = g.entities.find((e) => e.kind === 'class' && e.qname === cls)!;
      return (mi.of(c.id).get(member) ?? []).map((s) => `${s.write ? 'W' : 'R'} ${q(s.fn)}`).sort();
    };
  };

  it('C++: chains through member types, this->, bare members, base classes; reads and writes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-members-'));
    fs.writeFileSync(
      path.join(dir, 'cfg.hpp'),
      [
        'namespace app {',
        'struct Peer { int port; };',
        'struct Link { Peer peer; int retries; };',
        'struct Settings { Link link; };',
        'struct Base { int id; };',
        'class Client : public Base {',
        ' public:',
        '  explicit Client(const Settings& s) : cfg_(s), sent_(0) {}',
        '  void connect();',
        '  int count() const { return sent_; }',
        ' private:',
        '  Settings cfg_;',
        '  int sent_;',
        '};',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'client.cpp'),
      [
        '#include "cfg.hpp"',
        'namespace app {',
        'void Client::connect() {',
        '  int port = cfg_.link.peer.port;',
        '  this->cfg_.link.retries = 3;',
        '  sent_++;',
        '  id = port;',
        '}',
        'void tune(Settings& s, Link* l) {',
        '  s.link.peer.port = 8080;',
        '  int* r = &l->retries;',
        '  (void)r;',
        '}',
        'int shadow() { int sent_ = 1; return sent_; }',
        '}',
      ].join('\n'),
    );
    const at = await sites(await analyze(dir));
    assert.deepEqual(at('app::Peer', 'port'), ['R app::Client::connect', 'W app::tune'], 'cfg_.link.peer.port, s.link.peer.port = …');
    assert.deepEqual(at('app::Link', 'retries'), ['W app::Client::connect', 'W app::tune'], 'this->…retries = 3, &l->retries');
    assert.deepEqual(at('app::Settings', 'link'), ['R app::Client::connect', 'R app::tune'], 'on the way to the member');
    assert.deepEqual(at('app::Client', 'sent_'), ['R app::Client::count', 'W app::Client::Client', 'W app::Client::connect'], 'bare name in a method, ++, the constructor\'s initializer list; not the local in shadow()');
    assert.deepEqual(at('app::Base', 'id'), ['W app::Client::connect'], 'a member of the base class');
  });

  it('C: struct members through typed parameters', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-members-c-'));
    fs.writeFileSync(path.join(dir, 'buf.c'), ['struct buffer { int len; char* data; };', 'void reset(struct buffer* b) { b->len = 0; }', 'int size(const struct buffer* b) { return b->len; }'].join('\n'));
    const at = await sites(await analyze(dir));
    assert.deepEqual(at('buffer', 'len'), ['R size', 'W reset']);
  });

  it('Python: self and typed parameters, through attribute types (also taken from a typed parameter)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-members-py-'));
    fs.writeFileSync(
      path.join(dir, 'svc.py'),
      [
        'class Peer:',
        '    def __init__(self, port: int):',
        '        self.port = port',
        'class Settings:',
        '    def __init__(self):',
        '        self.peer = Peer(1)',
        'class Client:',
        '    def __init__(self, cfg: Settings):',
        '        self.cfg = cfg',
        '        self.sent = 0',
        '    def connect(self):',
        '        self.sent += 1',
        '        return self.cfg.peer.port',
        'def tune(s: Settings):',
        '    s.peer.port = 8080',
      ].join('\n'),
    );
    const at = await sites(await analyze(dir));
    assert.deepEqual(at('svc.Peer', 'port'), ['R svc.Client.connect', 'W svc.Peer.__init__', 'W svc.tune']);
    assert.deepEqual(at('svc.Client', 'sent'), ['W svc.Client.__init__', 'W svc.Client.connect']);
    assert.deepEqual(at('svc.Client', 'cfg'), ['R svc.Client.connect', 'W svc.Client.__init__']);
  });
});

describe('return statements (every language)', () => {
  // One rule for every extractor: a call inside a `return` is a call of the function, and a function's returns
  // are its own — those of a lambda, nested function or local class inside it are not.
  let g: CodeGraph;
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-returns-'));
    fs.writeFileSync(
      path.join(dir, 'a.cpp'),
      [
        'int g() { return 1; }', // 1
        'int h() { return 2; }', // 2
        'struct B { int b() { return 3; } };', // 3
        'B make() { return B(); }', // 4
        'int f() { return g(); }', // 5
        'int pick(bool ok) { return ok ? g() : h(); }', // 6
        'int chain() { return make().b(); }', // 7
        'void run() {', // 8
        '  auto k = [] { return g(); };', // 9
        '  struct Local { int m() { return h(); } };', // 10
        '  k();', // 11
        '}', // 12
        'int twice(int x) {', // 13
        '  if (x < 0) return -1;', // 14
        '  return', // 15
        '    g();', // 16
        '}', // 17
      ].join('\n'),
    );
    fs.writeFileSync(path.join(dir, 'b.c'), ['static int cg(void) { return 1; }', 'int cf(void) { return cg(); }', 'int ct(int ok) { return ok ? cg() : cf(); }'].join('\n'));
    fs.writeFileSync(
      path.join(dir, 'p.py'),
      [
        'def pg(): return 1', // 1
        'def ph(): return 2', // 2
        'def pf(): return pg()', // 3
        'def pt(ok): return pg() if ok else ph()', // 4
        'async def pa(): return 1', // 5
        'async def pw(): return await pa()', // 6
        'def gen(): yield 1', // 7
        'def pgen(): yield from gen()', // 8
        'def outer():', // 9
        '    def inner():', // 10
        '        return pg()', // 11
        '    k = lambda: ph()', // 12
        '    inner()', // 13
      ].join('\n'),
    );
    g = await analyze(dir);
  });
  const fn = (q: string) => g.entities.find((e) => e.kind === 'function' && (e.qname === q || e.qname.endsWith('.' + q)))!;

  it('C++: a call in a return is a call of the function', () => {
    assert.ok(rel(g, 'call', 'cc:f', 'cc:g'), 'return g();');
    assert.ok(rel(g, 'call', 'cc:pick', 'cc:g') && rel(g, 'call', 'cc:pick', 'cc:h'), 'return ok ? g() : h();');
    assert.ok(rel(g, 'call', 'cc:chain', 'cc:make') && rel(g, 'call', 'cc:chain', 'cc:B::b'), 'return make().b();');
    assert.ok(rel(g, 'call', 'cc:twice', 'cc:g'), 'a return spread over two lines');
  });

  it('C++: returns of lambdas and local classes stay theirs', () => {
    assert.deepEqual(fn('run').rets, [], 'a void function with a lambda and a local class returns nothing itself');
    assert.deepEqual(fn('twice').rets, [14, 15]);
    assert.deepEqual(fn('f').rets, [5]);
  });

  it('C: a call in a return is a call of the function', () => {
    assert.ok(g.relations.some((r) => r.kind === 'call' && r.from === 'cc:cf' && r.to.startsWith('cc:cg')));
    assert.ok(g.relations.some((r) => r.kind === 'call' && r.from === 'cc:ct' && r.to === 'cc:cf'));
    assert.deepEqual(fn('ct').rets, [3]);
  });

  it('Python: calls in return, await and yield from; nested functions and lambdas return for themselves', () => {
    const id = (n: string) => `py:p.py:${n}`;
    assert.ok(rel(g, 'call', id('pf'), id('pg')));
    assert.ok(rel(g, 'call', id('pt'), id('pg')) && rel(g, 'call', id('pt'), id('ph')));
    assert.ok(rel(g, 'call', id('pw'), id('pa')), 'return await pa()');
    assert.ok(rel(g, 'call', id('pgen'), id('gen')), 'yield from gen()');
    assert.deepEqual(fn('outer').rets, [], 'the return in inner() and the lambda are not outer()\'s');
    assert.deepEqual(fn('inner').rets, [11]);
    assert.deepEqual(fn('pgen').rets, [8]);
  });
});

describe('where the value of a call goes (every language)', () => {
  // One rule for every extractor: the variable or member a call's value is stored in, `return` when the caller hands
  // it straight back, nothing when it is used inside an expression, passed on or dropped.
  let g: CodeGraph;
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-into-'));
    fs.writeFileSync(
      path.join(dir, 'a.cpp'),
      [
        'struct Point { Point(int x, int y) {} };', // 1
        'struct Cfg { int port; };', // 2
        'int g(int a) { return a; }', // 3
        'int h() { return 1; }', // 4
        'int f(Cfg& cfg) {', // 5
        '  int n = g(1);', // 6
        '  cfg.port = h();', // 7
        '  n += g(n);', // 8
        '  Point p(1, 2);', // 9
        '  Point* q = new Point(3, 4);', // 10
        '  int m = static_cast<int>(h());', // 11
        '  int k{(h())};', // 12
        '  g(g(n));', // 13
        '  if (h() > 1) n = 0;', // 14
        '  return g(n);', // 15
        '}', // 16
      ].join('\n'),
    );
    fs.writeFileSync(path.join(dir, 'b.c'), ['static int cg(int v) { return v; }', 'int cf(void) {', '  int r = cg(1);', '  r = (int)cg(r);', '  return cg(r);', '}'].join('\n'));
    fs.writeFileSync(
      path.join(dir, 'p.py'),
      [
        'class Peer:', // 1
        '    def __init__(self, host):', // 2
        '        self.host = host', // 3
        'def pg(x=1): return x', // 4
        'async def pa(): return 1', // 5
        'async def main():', // 6
        '    peer = Peer("h")', // 7
        '    peer.host = pg()', // 8
        '    n = pg(x=2)', // 9
        '    n += pg()', // 10
        '    a, b = pg(), 2', // 11
        '    v = await pa()', // 12
        '    if (w := pg()):', // 13
        '        print(pg())', // 14
        '    return pg(n)', // 15
      ].join('\n'),
    );
    g = await analyze(dir);
  });
  /** `line → into` of every site of the relations from `from` to `to` */
  const into = (from: string, to: string) =>
    Object.fromEntries(
      g.relations
        .filter((r) => r.from === from && r.to === to)
        .flatMap((r) => r.sites ?? [])
        .map((s) => [s.line, s.into ?? '-']),
    );

  it('C++: declarations, assignments, members, objects made, casts and parentheses, return', () => {
    assert.deepEqual(into('cc:f', 'cc:g'), { 6: 'n', 8: 'n', 13: '-', 15: 'return' });
    assert.deepEqual(into('cc:f', 'cc:h'), { 7: 'cfg.port', 11: 'm', 12: 'k', 14: '-' });
    assert.deepEqual(into('cc:f', 'cc:Point'), { 9: 'p', 10: 'q' });
  });

  it('C: declarations, assignments through a cast, return', () => {
    const cg = g.entities.find((e) => e.qname === 'cg')!.id;
    assert.deepEqual(into('cc:cf', cg), { 3: 'r', 4: 'r', 5: 'return' });
  });

  it('Python: assignments to names and attributes, augmented, await, walrus, return; nothing in a tuple or an argument', () => {
    const id = (n: string) => `py:p.py:${n}`;
    assert.deepEqual(into(id('main'), id('pg')), { 8: 'peer.host', 9: 'n', 10: 'n', 11: '-', 13: 'w', 14: '-', 15: 'return' });
    assert.deepEqual(into(id('main'), id('pa')), { 12: 'v' });
    assert.deepEqual(into(id('main'), id('Peer')), { 7: 'peer' });
  });
});

describe('robustness & incremental updates', () => {
  it('what the parse workers read is the same whether it is kept, as bytes, or not', async () => {
    const pool = new ParsePool(WASM, WORKER, 2);
    const files = walk(path.join(ROOT, 'examples')).files;
    const kept: Batch[] = [];
    const [plain, asBytes] = [await pool.read(files), await pool.read(files, { keep: (batch) => kept.push(batch) })];
    pool.dispose();
    assert.ok(files.length > 24, `${files.length} files are more than one batch`);
    assert.deepEqual(new Set(kept), new Set(asBytes));
    // (bytes hold what JSON does; how long it took is another time each time)
    const said = (batches: readonly Batch[]) => batches.map((b) => JSON.stringify(b.facts.value.map((f) => ({ ...f, parseMs: 0 }))));
    assert.deepEqual(said(asBytes), said(plain));
  });

  it('survives syntax errors and only re-parses changed files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
    fs.writeFileSync(path.join(dir, 'a.py'), 'def f(:\n    return g(\n\ndef g():\n    pass\n');
    fs.writeFileSync(path.join(dir, 'b.cpp'), 'int h() { return 1 +; }\nint k() { return h(); }\n');
    const pool = new ParsePool(WASM, WORKER, 0);
    const session = new AnalysisSession(dir, pool);
    let parsed = 0;
    session.onRead = ({ files }) => (parsed += files.length);
    const g1 = await session.analyze(walk(dir).files);
    assert.equal(parsed, 2);
    assert.ok(g1.entities.some((e) => e.name === 'k'));
    assert.ok(rel(g1, 'call', 'cc:k', 'cc:h'));
    // touch one file
    fs.writeFileSync(path.join(dir, 'b.cpp'), 'int h() { return 1; }\nint k() { return h() + h(); }\nint m() { return k(); }\n');
    const g2 = await session.analyze(walk(dir).files);
    assert.equal(parsed, 3, 'only the changed file is parsed again');
    assert.ok(rel(g2, 'call', 'cc:m', 'cc:k'));
    pool.dispose();
  });

  it('names that are also built-in object properties: members and receivers called constructor, toString, valueOf', async () => {
    // fields are kept in plain records: a receiver named like a built-in property must not be read as a field's type
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
    fs.writeFileSync(
      path.join(dir, 'names.cpp'),
      [
        'struct Part { void run() {} };',
        'class Box {',
        ' public:',
        '  void f() { toString.run(); valueOf.run(); constructor.run(); }',
        '  void g() { part.run(); }',
        ' private:',
        '  Part part;',
        '};',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'names.py'),
      ['class Box:', '    def f(self):', '        return self.toString.run(), self.valueOf.run(), self.constructor.run()', ''].join('\n'),
    );
    const g = await analyze(dir);
    assert.ok(rel(g, 'call', 'cc:Box::g', 'cc:Part::run'), 'a typed member still resolves');
    assert.ok(g.entities.some((e) => e.qname === 'Box::f'));
  });
});
