/**
 * What is one language's own and must not reach another's code: C++'s keywords, `#if`, the names an address or a
 * handler is looked up by, how a value, a type or a package is written. Each case is the smallest code that shows the
 * difference, in every language it concerns.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph, Entity, Relation } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { planServices, type ComposeProject } from '../src/core/docker/compose';
import { FunctionTable } from '../src/core/runtime/functiontable';
import { placeHooks, type Hook } from '../src/core/runtime/hooks';
import { PauseSession } from '../src/core/runtime/pauses';
import { mergeTraces, processTrace } from '../src/core/runtime/merge';
import { parseTrace, savedRun, traceDiagnostics, type RunTrace } from '../src/core/runtime/trace';
import { ALL_LANGS, EDITOR_LANGUAGES, FAMILIES, fileKind, LANGS, langsOf, languageOf, SOURCE_ENDINGS, type Lang } from '../src/shared/langs';
import { atOnce } from '../src/shared/slices';
import { folderGraph } from '../src/webview/folderscope';
import { ALL_KINDS, project as projectView } from '../src/webview/projection';
import { buildTree } from '../src/webview/tree';
import { blockPins, type BlockPins } from '../src/webview/pins';
import { argsText, modelOf, retText, valText } from '../src/webview/traceview';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function project(files: Record<string, string[]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-langs-'));
  dirs.push(dir);
  for (const [rel, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), lines.join('\n') + '\n');
  }
  return dir;
}

async function analyze(files: Record<string, string[]>): Promise<CodeGraph> {
  const dir = project(files);
  return new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
}

/** `from → to` of one kind of relation, by qualified names, with how sure it is. */
function rels(g: CodeGraph, kind: Relation['kind']): string[] {
  const names = new Map(g.entities.map((e) => [e.id, e.qname]));
  const name = (id: string) => names.get(id) ?? id;
  return g.relations
    .filter((r) => r.kind === kind)
    .map((r) => `${name(r.from)} → ${name(r.to)}${r.conf === 'exact' ? '' : ` (${r.conf})`}`)
    .sort();
}

const functions = (g: CodeGraph): string[] => g.entities.filter((e: Entity) => e.kind === 'function').map((e) => e.qname).sort();
const syntax = (g: CodeGraph) => (g.diagnostics ?? []).filter((d) => d.source === 'syntax');

describe('the language of a file', () => {
  it('its ending tells it, and its text where two languages share the ending', () => {
    const text = (s: string) => languageOf('a.h', s);
    assert.equal(languageOf('src/a.c'), 'c');
    assert.equal(languageOf('src/A.CPP'), 'cpp');
    assert.equal(languageOf('pkg/mod.py'), 'python');
    assert.equal(languageOf('pkg/mod.pyi'), 'python');
    // a header: C as long as nothing in it is C++'s own; not known from the name alone, so what reads both
    assert.equal(text('int f(struct a *p);'), 'c');
    assert.equal(text('class A;'), 'cpp');
    assert.equal(text('std::size_t f();'), 'cpp');
    assert.equal(languageOf('a.h'), 'cpp');
  });

  it('is asked of the name of the file alone: no source file, a hidden file, a folder with a dot', () => {
    for (const p of ['README.md', 'Makefile', '.c', 'lib/.py', 'a.c/notes', 'x.cs', 'a.c.txt', 'c', '']) assert.equal(languageOf(p), undefined, p);
    assert.equal(languageOf('a.b/c.d.py'), 'python');
    assert.equal(languageOf('C:\\src\\a.b\\main.c'), 'c');
  });

  it('every ending is one kind of file, which the view calls by the first of its list', () => {
    const tags = (p: string) => [fileKind(p)?.role, fileKind(p)?.tag];
    assert.deepEqual(tags('a.c++'), ['source', 'cpp']);
    assert.deepEqual(tags('a.h'), ['header', 'h']);
    assert.deepEqual(tags('a.inl'), ['header', 'hpp']);
    assert.deepEqual(tags('a.pyi'), ['stub', 'pyi']);
    for (const lang of Object.keys(LANGS) as Lang[]) {
      for (const [role, endings] of Object.entries(LANGS[lang].files)) {
        for (const e of endings) {
          assert.equal(e, e.toLowerCase());
          assert.ok(fileKind('a.' + e)?.langs.includes(lang), e);
          assert.equal(fileKind('a.' + e)?.role, role, `${e} is a ${role} in one language and something else in another`);
        }
      }
    }
  });

  it('the menus of VS Code offer CodeGraph for every file and language it reads', () => {
    const { contributes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { contributes: { menus: Record<string, { when?: string }[]> } };
    /** What the conditions on `key` accept: `key =~ /^(a|b)$/` → a, b. */
    const lists = (key: string) =>
      Object.values(contributes.menus)
        .flat()
        .flatMap((m) => [...(m.when ?? '').matchAll(new RegExp(`${key} =~ /\\^(?:\\\\.)?\\(([^)]*)\\)\\$/`, 'g'))])
        .map((m) => m[1].replaceAll('\\', '').split('|').sort());
    const endings = lists('resourceExtname');
    const editors = lists('editorLangId');
    assert.deepEqual([endings.length, editors.length], [1, 3]);
    for (const l of endings) assert.deepEqual(l, [...SOURCE_ENDINGS].sort());
    for (const l of editors) assert.deepEqual(l, [...EDITOR_LANGUAGES].sort());
  });
});

describe('code is read by the rules of its own language', () => {
  it('C: what C++ keeps for itself is a name like any other', async () => {
    const code = [
      'struct template { int class; struct template *this; };',
      'static int new(int private) { return private + 1; }',
      'int delete(struct template *this) { return new(this->class); }',
      'int namespace(struct template *t) { return delete(t->this) + new(0); }',
    ];
    const g = await analyze({ 'names.c': code });
    assert.deepEqual(syntax(g), [], 'read without an error');
    assert.deepEqual(functions(g), ['delete', 'namespace', 'new']);
    assert.deepEqual(rels(g, 'call'), ['delete → new', 'namespace → delete', 'namespace → new']);
    const cls = g.entities.find((e) => e.kind === 'class');
    assert.deepEqual([cls?.qname, cls?.fields?.map((f) => f.name)], ['template', ['class', 'this']]);
  });

  it('a bare `thread(…)` starts a thread in C++ only', async () => {
    const use = ['void work(void) {}', 'void start(void) { thread(work); }'];
    assert.deepEqual(rels(await analyze({ 'a.c': use }), 'spawn'), [], 'C has no std::thread');
    assert.deepEqual(rels(await analyze({ 'a.cpp': ['#include <thread>', 'using namespace std;', ...use] }), 'spawn'), ['start → work']);
  });

  it('`#if` chooses between branches in C and C++; in Python it starts a comment', async () => {
    // each branch opens the same brace: read with one of them, no error
    const cc = ['int f(int a) {', '#if A', '  if (a) {', '#else', '  if (!a) {', '#endif', '    return 1;', '  }', '  return 0;', '}'];
    for (const file of ['a.c', 'a.cpp']) assert.deepEqual(syntax(await analyze({ [file]: cc })), [], file);
    // an error between two such comments is still there, and so are the functions around it
    const g = await analyze({ 'a.py': ['def a():', '    return 1', '#if DEBUG', 'def b(:', '    return 2', '#else', 'def c():', '    return a()', '#endif'] });
    assert.equal(syntax(g).length > 0, true, 'the error is reported');
    assert.deepEqual(rels(g, 'call'), ['a.c → a.a']);
  });

  it('a syntax error is certain in Python; in C and C++ a macro can look like one: a warning', async () => {
    const severity = async (file: string, line: string) => [...new Set(syntax(await analyze({ [file]: [line] })).map((d) => d.severity))];
    assert.deepEqual(await severity('a.py', 'def f(:'), ['error']);
    assert.deepEqual(await severity('a.c', 'int f( { ;'), ['warning']);
    assert.deepEqual(await severity('a.cpp', 'int f( { ;'), ['warning']);
  });
});

describe('names are looked up among the code of the same language', () => {
  it('the handler a server names, and the function an address comes from', async () => {
    const g = await analyze({
      'srv.py': ['import asyncio', 'async def on_client(reader, writer):', '    pass', 'async def serve():', '    await asyncio.start_server(on_client, "127.0.0.1", 9200)'],
      'dial.py': ['import socket', 'def dial(cfg):', '    socket.create_connection(cfg.peer())'],
      'conf.py': ['def peer():', '    return ("10.0.0.1", 5000)'],
      // the same names in C++: neither the handler nor the address of the Python code
      'other.cpp': [
        '#include <arpa/inet.h>',
        'void on_client() {}',
        'sockaddr_in peer() { sockaddr_in a{}; a.sin_port = htons(7000); a.sin_addr.s_addr = inet_addr("10.0.0.2"); return a; }',
      ],
    });
    assert.deepEqual((g.outside ?? []).map((e) => `${e.role} ${e.label} ${e.conf}`).sort(), ['client 10.0.0.1:5000 known', 'server 127.0.0.1:9200 known']);
    const names = new Map([...g.entities.map((e) => [e.id, e.qname] as const), ...(g.outside ?? []).map((e) => [e.id, e.label] as const)]);
    assert.deepEqual(
      g.relations.filter((r) => r.kind === 'net').map((r) => `${names.get(r.from)} → ${names.get(r.to)}`).sort(),
      ['127.0.0.1:9200 → srv.on_client', '127.0.0.1:9200 → srv.serve', 'dial.dial → 10.0.0.1:5000'],
    );
  });
});

/** A function `find` of a `key` with a type and an `n` without, and a member `size`, as the view writes them. */
const WRITTEN: Readonly<Record<Lang, { type: string; written: string[] }>> = {
  c: { type: 'int', written: ['int find(\n    int key,\n    n\n)', 'find()', 'int size;', 'size;'] },
  cpp: { type: 'int', written: ['int find(\n    int key,\n    n\n)', 'find()', 'int size;', 'size;'] },
  python: { type: 'str', written: ['def find(\n    key: str,\n    n,\n) -> str', 'def find()', 'size: str', 'size'] },
};

describe('the view writes each language its own way', () => {
  const functionLevel = (g: CodeGraph, mode: 'files' | 'symbols') =>
    projectView(buildTree(g, mode), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });

  it('declarations: a function with its parameters, a member, each with a type and without one', () => {
    for (const lang of ALL_LANGS) {
      const { type, written } = WRITTEN[lang];
      const { param, member, function: head } = LANGS[lang].writes;
      assert.deepEqual([head('find', [param('key', type), param('n', undefined)], type), head('find', [], undefined), member('size', type), member('size', undefined)], written, lang);
    }
  });

  it('scopes with one scope inside are drawn as one: packages joined by `.`, namespaces by `::`, folders by `/`', async () => {
    const labels = (g: CodeGraph, mode: 'files' | 'symbols') => [...functionLevel(g, mode).nodes.values()].filter((n) => n.t.kind === 'dir' || n.t.kind === 'namespace').map((n) => n.t.label);
    // a package holds its own module (__init__.py) beside the packages in it, unless the view is of one folder
    const py = await analyze({ 'outer/__init__.py': [''], 'outer/inner/__init__.py': [''], 'outer/inner/a.py': ['def f():', '    pass'] });
    assert.deepEqual(labels(py, 'symbols'), ['outer', 'inner']);
    assert.deepEqual(labels(folderGraph(py, 'outer/inner')!, 'symbols'), ['outer.inner']);
    const cpp = await analyze({ 'a.cpp': ['namespace outer { namespace inner { void f() {} void g() { f(); } } }'] });
    assert.deepEqual(labels(cpp, 'symbols'), ['outer::inner']);
    const c = await analyze({ 'outer/inner/a.c': ['int f(void) { return 1; }'], 'outer/inner/b.c': ['int g(void) { return 2; }'] });
    assert.deepEqual(labels(c, 'files'), ['outer/inner']);
  });

  it('what is in no scope: with the other globals in C++, in its file in C, in its module in Python', async () => {
    const g = await analyze({ 'a.cpp': ['void f() {}', 'namespace n { void g() {} }'], 'lib/b.c': ['int h(void) { return 1; }'], 'lib/c.py': ['def k():', '    pass'] });
    const p = functionLevel(g, 'symbols');
    const around = (name: string) => {
      const n = [...p.nodes.values()].find((x) => x.t.entity?.kind === 'function' && x.t.entity.name === name)!;
      const out: string[] = [];
      for (let at = n.parent; at; at = p.nodes.get(at)!.parent) out.push(p.nodes.get(at)!.t.label);
      return out;
    };
    assert.deepEqual({ f: around('f'), g: around('g'), h: around('h'), k: around('k') }, { f: ['(global)'], g: ['n'], h: ['b.c', 'lib'], k: ['c'] });
  });

  /** What `told` says of the pins of each function in `file`, by its name. */
  const pinsOf = <T>(g: CodeGraph, file: string, told: (pins: BlockPins) => T): Record<string, T> => {
    const p = functionLevel(g, 'files');
    const byId = new Map(g.entities.map((e) => [e.id, e]));
    return Object.fromEntries(
      [...p.nodes.values()]
        .filter((n) => n.t.entity?.kind === 'function' && n.t.entity.def?.file === file)
        .map((n) => [n.t.entity!.name, told(blockPins(n, p, { entity: (id) => byId.get(id), ctor: () => undefined })!)]),
    );
  };

  it('a function with no return type written: Python says it gives something back when it returns something', async () => {
    const g = await analyze({
      'a.py': ['def some():', '    return 1', 'def none():', '    pass', 'def typed() -> int:', '    return 1', 'def nothing() -> None:', '    return None'],
      'a.cpp': ['void none() {}', 'int typed() { return 1; }', 'auto some() { return 1; }'],
      'b.c': ['void empty(void) {}', 'int size(void) { return 1; }'],
    });
    const out = (file: string) => pinsOf(g, file, (pins) => pins.output);
    assert.deepEqual(out('a.py'), { some: '', none: undefined, typed: 'int', nothing: undefined });
    assert.deepEqual(out('a.cpp'), { none: undefined, typed: 'int', some: 'auto' });
    assert.deepEqual(out('b.c'), { empty: undefined, size: 'int' });
  });

  it('the object a method runs on: `this` in C++, `self` or the class itself in Python; none for a static method, and in C', async () => {
    const g = await analyze({
      'a.py': ['class Box:', '    def area(self, k):', '        return k', '    @classmethod', '    def make(cls):', '        return cls()', '    @staticmethod', '    def unit():', '        return 1'],
      'a.cpp': ['struct Box {', '  int area(int k) { return k; }', '  static int unit() { return 1; }', '};', 'int alone(int k) { return k; }'],
      'b.c': ['struct box { int k; };', 'int volume(struct box *b) { return b->k; }'],
    });
    const objects = (file: string) => pinsOf(g, file, (pins) => pins.inputs.filter((x) => x.self).map((x) => `${x.name}: ${x.type}`).join());
    assert.deepEqual(objects('a.py'), { area: 'self: Box', make: 'cls: Box', unit: '' });
    assert.deepEqual(objects('a.cpp'), { area: 'this: Box*', unit: '', alone: '' });
    assert.deepEqual(objects('b.c'), { volume: '' });
  });

  it('text values: quoted by Python itself, in quotes from the view in C and C++', () => {
    for (const lang of langsOf('cc')) {
      assert.equal(valText('s', 'abc', lang), '"abc"', lang);
      assert.equal(valText('s', '"abc" he said', lang), '""abc" he said"', `${lang}: a text that starts with a quote is a text all the same`);
      assert.equal(argsText([['name', 's', 'abc'], ['n', 'i', '3']], lang), 'name="abc", n=3', lang);
      assert.equal(retText(['s', 'abc'], lang), '"abc"', lang);
      // a parameter may be called so there: only Python passes the object a method runs on as one
      assert.equal(argsText([['self', 'o', 'node'], ['n', 'i', '3']], lang), 'self=node, n=3', lang);
    }
    assert.equal(valText('s', "'abc'", 'python'), "'abc'");
    assert.equal(valText('s', 'b', 'python'), 'b', 'as the tracer wrote it');
    assert.equal(argsText([['self', 'o', '<A>'], ['name', 's', "'abc'"]], 'python'), "name='abc'");
    assert.equal(valText('s', 'abc', undefined), 'abc', 'not known: as it is');
  });
});

describe('a run of programs in two languages', () => {
  const entities = [
    { id: 'cc:net::Node', kind: 'class', sub: 'class', name: 'Node', qname: 'net::Node', lang: 'cpp', def: { file: 'node.cpp', line: 1, endLine: 9 } },
    { id: 'cc:net::Node::take', kind: 'function', sub: 'method', name: 'take', qname: 'net::Node::take', lang: 'cpp', parent: 'cc:net::Node', def: { file: 'node.cpp', line: 3, endLine: 5 } },
    { id: 'cc:net::Node::send', kind: 'function', sub: 'method', name: 'send', qname: 'net::Node::send', lang: 'cpp', parent: 'cc:net::Node', def: { file: 'node.cpp', line: 6, endLine: 8 } },
    { id: 'py:peer.Peer', kind: 'class', sub: 'class', name: 'Peer', qname: 'peer.Peer', lang: 'python', def: { file: 'peer.py', line: 1, endLine: 9 } },
    { id: 'py:peer.Peer.take', kind: 'function', sub: 'method', name: 'take', qname: 'peer.Peer.take', lang: 'python', parent: 'py:peer.Peer', def: { file: 'peer.py', line: 2, endLine: 4 } },
    { id: 'py:peer.Peer.send', kind: 'function', sub: 'method', name: 'send', qname: 'peer.Peer.send', lang: 'python', parent: 'py:peer.Peer', def: { file: 'peer.py', line: 5, endLine: 7 } },
  ] as Entity[];
  const g = { files: [], relations: [], entities } as unknown as CodeGraph;
  const at = (id: string) => entities.find((e) => e.id === id)!.def!;

  /** The same program in each language, as its runtime writes it: `take` is given a text and gives it to `send`, which ends the program. */
  const programs: Record<'cpp' | 'python', { lines: string[]; functions?: FunctionTable }> = {
    cpp: {
      functions: new FunctionTable(['cc:net::Node::take', 'cc:net::Node::send'].map((id) => ({ id, name: id.slice(3), file: 'node.cpp', line: at(id).line }))),
      lines: [
        '{"k":"h","schema":"code-graph-trace/1","lang":"cpp","clock":"ns","pid":7,"mono":100}',
        `["c",10,1,0,"0x10",[["text","s","it's"],["self","o","const net::Node&","0x20"]]]`,
        `["c",20,1,1,"0x10",[["text","s","it's"]]]`,
        '["x",30,1,1,"SIGSEGV","invalid memory access",7]',
        '{"k":"stack","th":1,"fids":[0,1]}',
      ],
    },
    python: {
      lines: [
        '{"k":"h","schema":"code-graph-trace/1","lang":"python","clock":"ns","pid":7,"mono":200}',
        '{"k":"f","id":4,"file":"peer.py","line":2,"name":"take","q":"Peer.take"}',
        '{"k":"f","id":9,"file":"peer.py","line":5,"name":"send","q":"Peer.send"}',
        `["c",10,1,4,[["self","o","<Peer>","0x10"],["text","s","\\"it's\\""]]]`,
        `["c",20,1,9,[["self","o","<Peer>","0x10"],["text","s","\\"it's\\""]]]`,
        '["x",30,1,9,"ValueError","no peer",6]',
        '["x",40,1,4,"ValueError","no peer",3]',
        '{"k":"exc","t":50,"th":1,"type":"ValueError","msg":"no peer","frames":[[4,3],[9,6]],"uncaught":true}',
      ],
    },
  };
  const run = (lang: 'cpp' | 'python') => parseTrace(programs[lang].lines.join('\n'), g, { functions: programs[lang].functions });
  // whichever comes first: neither program's language is the run's
  const both = (order: readonly ('cpp' | 'python')[]) =>
    mergeTraces(
      order.map((lang) => ({ name: lang, trace: { ...run(lang), clock: undefined } })),
      g,
      { command: 'compose' },
    );

  /** What the view says of the calls of `lang`'s program. */
  const shown = (tr: RunTrace, lang: Lang) => {
    const m = atOnce(modelOf(tr));
    const spans = tr.spans.t.map((_, i) => i).filter((i) => m.langOf(i) === lang);
    return {
      calls: spans.map((i) => `${tr.fns[tr.spans.fn[i]].name}(${argsText(tr.args[i], m.langOf(i))})`),
      objects: tr.objects.map((o) => `${o.label} ×${o.n}: ${m.sightings(o.id).map((s) => `${s.role} ${s.name}`).join(', ')}`),
      failures: tr.exceptions.filter((x) => x.uncaught && m.langOf(x.span ?? -1) === lang).map((x) => `${x.type} ${x.frames?.map(([f]) => tr.fns[f].name).join(' → ')}`),
      problems: traceDiagnostics(tr, g).filter((d) => languageOf(d.file) === lang).map((d) => `${d.file}:${d.line} ${d.message.replace(/ \(thread.*/, '')}`),
    };
  };

  const expected = {
    cpp: {
      calls: [`net::Node::take(text="it's", self=const net::Node&)`, `net::Node::send(text="it's")`],
      objects: 'Node ×2: self this, self this',
      failures: ['SIGSEGV net::Node::take → net::Node::send'],
      problems: ['node.cpp:7 SIGSEGV: invalid memory access'],
    },
    python: {
      calls: [`Peer.take(text="it's")`, `Peer.send(text="it's")`],
      objects: '<Peer> ×2: self self, self self',
      failures: ['ValueError Peer.take → Peer.send'],
      problems: ['peer.py:6 ValueError: no peer'],
    },
  };

  it('one program alone', () => {
    for (const lang of ['cpp', 'python'] as const) assert.deepEqual(shown(run(lang), lang), { ...expected[lang], objects: [expected[lang].objects] }, lang);
  });

  it('both together, whichever started first, and each of them cut out again', () => {
    for (const order of [['cpp', 'python'], ['python', 'cpp']] as const) {
      const tr = both(order);
      for (const lang of order) {
        const objects = order.map((l) => expected[l].objects);
        const got = shown(tr, lang);
        assert.deepEqual({ ...got, objects: [...got.objects].sort() }, { ...expected[lang], objects: objects.sort() }, `${lang} of ${order.join(' + ')}`);
        const alone = processTrace(tr, lang, g)!;
        assert.equal(alone.lang, lang);
        assert.deepEqual(shown(alone, lang), { ...expected[lang], objects: [expected[lang].objects] }, `${lang} cut out of ${order.join(' + ')}`);
      }
    }
  });

  it('a run that an earlier version saved: each program gets its language from its functions, a fault ends its program', () => {
    const { procs, ...rest } = both(['python', 'cpp']);
    const old = {
      ...rest,
      exceptions: rest.exceptions.map(({ uncaught, ...x }) => (x.type === 'SIGSEGV' ? x : { ...x, uncaught })),
      procs: procs!.map(({ lang: _lang, ...p }) => p),
    } as RunTrace;
    const tr = savedRun(JSON.parse(JSON.stringify(old)) as RunTrace);
    assert.deepEqual(tr.procs?.map((p) => p.lang), ['python', 'cpp']);
    for (const lang of ['cpp', 'python'] as const) assert.deepEqual(shown(tr, lang), shown(both(['python', 'cpp']), lang), lang);
  });

  it('a program in a language not known here: its calls and what it wrote, nothing said of its rules', () => {
    const lines = programs.python.lines.map((l) => l.replace('"lang":"python"', '"lang":"brainfuck"'));
    const tr = parseTrace(lines.join('\n'), g);
    assert.equal(tr.lang, undefined);
    assert.deepEqual(tr.fns.map((f) => f.name), ['Peer.take', 'Peer.send']);
    assert.equal(argsText(tr.args[0], atOnce(modelOf(tr)).langOf(0)), `self=<Peer>, text="it's"`);
  });
});

describe('what the linker knows a function by', () => {
  it('C++ says `extern "C"` where it is the bare name: not of a method, not of a function inside `extern "C++"`', async () => {
    const g = await analyze({
      'a.h': ['#ifdef __cplusplus', 'extern "C" {', '#endif', 'int first(void);', '#ifdef __cplusplus', '}', '#endif'],
      'a.cpp': [
        '#include "a.h"',
        'int first() { return 1; }',
        'extern "C" int second(void) { return 2; }',
        'extern "C" {',
        'struct Box { int size() { return 3; } };',
        'namespace n { int third() { return 3; } }',
        'static int inner() { return 4; }',
        'extern "C++" { int fourth() { return 4; } }',
        '}',
        'int fifth() { return inner(); }',
      ],
    });
    const linkage = Object.fromEntries(g.entities.filter((e) => e.kind === 'function').map((e) => [e.qname, !!e.flags?.includes('extern "C"')]));
    assert.deepEqual(linkage, { first: true, second: true, 'Box::size': false, 'n::third': true, inner: false, fourth: false, fifth: false });
  });
});

describe('hooks in a workspace of several languages', () => {
  const fn = (id: string, lang: Entity['lang'], file: string): Entity => ({ id, kind: 'function', sub: 'function', name: id, qname: id, lang, def: { file, line: 1, endLine: 2 } }) as Entity;
  const g = {
    files: [],
    relations: [],
    entities: [fn('py1', 'python', 'a.py'), fn('py2', 'python', 'a.py'), fn('c1', 'c', 'a.c'), fn('c2', 'cpp', 'a.cpp')],
  } as unknown as CodeGraph;
  const functions = new FunctionTable([{ id: 'c1', name: 'c1' }, { id: 'c2', name: 'c2' }]);

  it('a call is watched where both functions run in the same program: C and C++ together, Python on its own', () => {
    const placed = (callee: string, caller: string) => placeHooks([{ id: 'h', fn: callee, from: caller }], g, functions).hooks.length;
    assert.equal(placed('py1', 'py2'), 1);
    assert.equal(placed('c1', 'c2'), 1);
    assert.equal(placed('py1', 'c1'), 0);
    assert.equal(placed('c1', 'py1'), 0);
  });

  it('a C or C++ hook is said to stop nowhere only once the build is known, a Python one at once', () => {
    const hooks: Hook[] = [
      { id: 'c', fn: 'c1' },
      { id: 'cpp', fn: 'c2' },
      { id: 'py', fn: 'py1', from: 'c1' },
      { id: 'gone', fn: 'nothing' },
    ];
    const s = new PauseSession({ graph: g, hooks, onChange: () => undefined });
    assert.deepEqual(s.state().unplaced, ['py', 'gone']);
    s.setFunctions(new FunctionTable([{ id: 'c1', name: 'c1' }]));
    assert.deepEqual(s.state().unplaced, ['cpp', 'py', 'gone'], 'c2 is not part of this build');
  });
});

describe('Compose: what a service can run', () => {
  it('is what its container sees of the workspace: C and C++, Python, or both', () => {
    const root = project({ 'c/a.c': [''], 'cpp/a.cpp': [''], 'py/a.py': [''] });
    const service = (...folders: string[]) => ({ image: 'x', volumes: folders.map((f) => ({ type: 'bind', source: path.join(root, f), target: `/${f || 'all'}` })) });
    const composed: ComposeProject = { name: 'p', services: { c: service('c'), cpp: service('cpp'), py: service('py'), mixed: service('cpp', 'py'), all: service('') } };
    const sources = [
      { abs: '', rel: 'c/a.c', lang: 'c' as const },
      { abs: '', rel: 'cpp/a.cpp', lang: 'cpp' as const },
      { abs: '', rel: 'py/a.py', lang: 'python' as const },
    ];
    const says = (o: { sources?: typeof sources }) => Object.fromEntries(planServices(composed, root, o).plans.map((p) => [p.name, p.families.map((f) => FAMILIES[f].name).join(' + ')]));
    assert.deepEqual(says({ sources }), { c: 'C/C++', cpp: 'C/C++', py: 'Python', mixed: 'C/C++ + Python', all: 'C/C++ + Python' });
    // not known what is in the workspace: anything
    assert.deepEqual(new Set(Object.values(says({}))), new Set(['C/C++ + Python']));
  });
});
