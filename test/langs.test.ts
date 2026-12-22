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
import { placeHooks, type Hook } from '../src/core/runtime/hooks';
import { PauseSession } from '../src/core/runtime/pauses';
import { showVal, type TraceFn } from '../src/core/runtime/trace';
import { EDITOR_LANGUAGES, fileKind, LANGS, languageOf, SOURCE_ENDINGS, type Lang } from '../src/shared/langs';
import { folderGraph } from '../src/webview/folderscope';
import { ALL_KINDS, buildTree, project as projectView } from '../src/webview/projection';
import { blockPins } from '../src/webview/pins';
import { argsText, retText, valText } from '../src/webview/traceview';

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

describe('the view writes each language its own way', () => {
  const functionLevel = (g: CodeGraph, mode: 'files' | 'symbols') =>
    projectView(buildTree(g, mode), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });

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

  it('a function with no return type written: Python says it gives something back when it returns something', async () => {
    const g = await analyze({
      'a.py': ['def some():', '    return 1', 'def none():', '    pass', 'def typed() -> int:', '    return 1', 'def nothing() -> None:', '    return None'],
      'a.cpp': ['void none() {}', 'int typed() { return 1; }', 'auto some() { return 1; }'],
    });
    const p = functionLevel(g, 'files');
    const byId = new Map(g.entities.map((e) => [e.id, e]));
    const out = (file: string) =>
      Object.fromEntries(
        [...p.nodes.values()]
          .filter((n) => n.t.entity?.kind === 'function' && n.t.entity.def?.file === file)
          .map((n) => [n.t.entity!.name, blockPins(n, p, { entity: (id) => byId.get(id), ctor: () => undefined })?.output]),
      );
    assert.deepEqual(out('a.py'), { some: '', none: undefined, typed: 'int', nothing: undefined });
    assert.deepEqual(out('a.cpp'), { none: undefined, typed: 'int', some: 'auto' });
  });

  it('text values: quoted by Python itself, in quotes from the view in C and C++', () => {
    for (const lang of ['c', 'cpp'] as const) {
      assert.equal(showVal('s', 'abc', lang), '"abc"', lang);
      assert.equal(showVal('s', '"abc"', lang), '"abc"', `${lang}: not twice`);
      assert.equal(valText('s', 'abc', lang), '"abc"', lang);
      assert.equal(argsText([['name', 's', 'abc'], ['n', 'i', '3']], lang), 'name="abc", n=3', lang);
      assert.equal(retText(['s', 'abc'], lang), '"abc"', lang);
    }
    assert.equal(showVal('s', "'abc'", 'python'), "'abc'");
    assert.equal(showVal('s', 'b', 'python'), 'b', 'as the tracer wrote it');
    assert.equal(valText('s', 'b', 'python'), 'b');
    assert.equal(argsText([['self', 'o', '<A>'], ['name', 's', "'abc'"]], 'python'), "name='abc'");
  });
});

describe('hooks in a workspace of several languages', () => {
  const fn = (id: string, lang: Entity['lang'], file: string): Entity => ({ id, kind: 'function', sub: 'function', name: id, qname: id, lang, def: { file, line: 1, endLine: 2 } }) as Entity;
  const g = {
    files: [],
    relations: [],
    entities: [fn('py1', 'python', 'a.py'), fn('py2', 'python', 'a.py'), fn('c1', 'c', 'a.c'), fn('c2', 'cpp', 'a.cpp')],
  } as unknown as CodeGraph;
  const fns: TraceFn[] = [{ id: 'c1', name: 'c1' }, { id: 'c2', name: 'c2' }];

  it('a call is watched where both functions run in the same program: C and C++ together, Python on its own', () => {
    const placed = (callee: string, caller: string) => placeHooks([{ id: 'h', fn: callee, from: caller }], g, fns).hooks.length;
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
    s.setFunctions([{ id: 'c1', name: 'c1' }]);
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
    const says = (o: { sources?: typeof sources }) => Object.fromEntries(planServices(composed, root, o).plans.map((p) => [p.name, [p.native && 'C/C++', p.python && 'Python'].filter(Boolean).join(' + ')]));
    assert.deepEqual(says({ sources }), { c: 'C/C++', cpp: 'C/C++', py: 'Python', mixed: 'C/C++ + Python', all: 'C/C++ + Python' });
    // not known what is in the workspace: anything
    assert.deepEqual(new Set(Object.values(says({}))), new Set(['C/C++ + Python']));
  });
});
