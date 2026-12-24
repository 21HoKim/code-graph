/** The view tree (src/webview/tree.ts): where everything in a graph is, by file and by symbol, in every language. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { AnalysisSession, statAll, walk } from '../src/core/analysis/analyze';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { receiveGraph, sendGraph } from '../src/shared/graphpatch';
import { ALL_LANGS, LANGS } from '../src/shared/langs';
import { buildTree, hasSymbolsMode, levelWord, pairSources, type ViewTree } from '../src/webview/tree';

const ROOT = path.resolve(__dirname, '..');

async function sample(name: string): Promise<CodeGraph> {
  const pool = new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0);
  const dir = path.join(ROOT, 'examples', name);
  return new AnalysisSession(dir, pool).analyze(walk(dir).files);
}

let g: CodeGraph;
let py: CodeGraph;
let c: CodeGraph;
before(async () => {
  [g, py, c] = await Promise.all([sample('cpp/router'), sample('python/pipeline'), sample('c/ringbuf')]);
});

describe('language-aware levels', () => {
  it('C++ has every level', () => {
    assert.deepEqual(buildTree(g, 'files').levels, ['dir', 'file', 'namespace', 'class', 'function']);
    assert.ok(hasSymbolsMode(g));
  });

  it('Python has no namespace level and no symbols grouping', () => {
    assert.deepEqual(buildTree(py, 'files').levels, ['dir', 'file', 'class', 'function']);
    assert.equal(hasSymbolsMode(py), false);
    const t = buildTree(py, 'symbols');
    assert.ok(!t.walk.some((n) => n.kind === 'namespace' && !n.outside), 'packages/modules are not namespaces');
    assert.equal(t.get('e:py:pkg:pipeline')?.kind, 'dir');
    assert.equal(t.get('e:py:mod:pipeline/runner.py')?.kind, 'file');
  });

  it('C has neither namespaces nor classes (structs are not a level)', () => {
    assert.deepEqual(buildTree(c, 'files').levels, ['file', 'function']);
    const t = buildTree(c, 'symbols');
    assert.ok(!t.walk.some((n) => n.kind === 'namespace' && !n.outside), 'no "(global)" namespace for C');
    assert.equal(hasSymbolsMode(c), false, 'a struct is written in one file: grouping by symbols shows no more than by files');
  });

  it('folders and files are packages and modules where all the code is Python', () => {
    const words = (graph?: CodeGraph) => (['dir', 'file', 'class'] as const).map((l) => levelWord(l, graph));
    assert.deepEqual(words(py), ['package', 'module', 'class']);
    for (const other of [g, c, { ...py, files: [...py.files, ...c.files] }, undefined]) assert.deepEqual(words(other), ['dir', 'file', 'class']);
  });

  it('marks Python package folders', () => {
    const t = buildTree(py, 'files');
    assert.equal(t.get('d:pipeline')?.tag, 'pkg');
  });
});

describe('view tree', () => {
  it('without pairing, places out-of-line methods in a class fragment of the defining file', () => {
    const t = buildTree(g, 'files', { pairSources: false });
    const node = t.nodeFor('cc:net::Router::start')!;
    const cls = t.get(node.parent!)!;
    assert.equal(cls.kind, 'class');
    assert.equal(cls.fragment, true);
    assert.equal(t.get(cls.parent!)!.kind, 'namespace');
    assert.ok(cls.id.startsWith('f:src/net/router.cpp|'));
  });

  it('puts a source inside the header it implements', () => {
    const pairs = pairSources(g);
    assert.equal(pairs.get('src/net/router.cpp'), 'include/net/router.h');
    assert.equal(pairs.get('src/crc/crc32.c'), 'src/crc/crc32.h');
    assert.ok(!pairs.has('src/main.cpp'), 'main.cpp implements no header');
    const t = buildTree(g, 'files');
    const log = t.get('f:src/util/log.cpp')!;
    assert.equal(log.parent, 'f:src/util/log.h', 'log.cpp keeps its own helpers inside log.h');
    assert.ok(log.children.length);
    // router.cpp only implements what router.h declares: no empty block, the header stands for it
    assert.ok(!t.get('f:src/net/router.cpp'));
    assert.equal(t.nodeFor('f:src/net/router.cpp')?.id, 'f:include/net/router.h');
  });

  it('keeps what the header declares at the header level, without fragments', () => {
    const t = buildTree(g, 'files');
    const start = t.nodeFor('cc:net::Router::start')!;
    assert.ok(start.id.startsWith('f:include/net/router.h|'), start.id);
    assert.equal(start.loc?.file, 'src/net/router.cpp', 'opening it still goes to the body');
    assert.ok(!t.walk.some((n) => n.fragment && n.id.startsWith('f:include/net/router.h')));
  });

  it('keeps class data members, with container element types', () => {
    const router = g.entities.find((e) => e.id === 'cc:net::Router')!;
    assert.ok(router.fields?.some((f) => f.name === 'table_' && f.type === 'RouteTable'));
    const table = g.entities.find((e) => e.id === 'cc:net::RouteTable')!;
    assert.ok(table.fields?.some((f) => f.name === 'routes_' && /vector<.*Route>/.test(f.type ?? '')), JSON.stringify(table.fields));
  });

  it('C: members typed as written, and the typedef name as an alias', () => {
    const rb = c.entities.find((e) => e.kind === 'class' && e.name === 'ringbuf')!;
    assert.deepEqual(rb.aliases, ['ringbuf_t']);
    assert.ok(rb.fields?.some((f) => f.name === 'data' && f.type === 'int*'), JSON.stringify(rb.fields));
    assert.equal(rb.fields?.filter((f) => f.type === 'size_t').length, 4, 'size_t cap, head, tail, count');
  });

  it('Python: every self attribute is a member, typed when the value tells', () => {
    const runner = py.entities.find((e) => e.qname === 'pipeline.runner.Runner')!;
    const names = runner.fields?.map((f) => f.name);
    assert.deepEqual(names?.slice(0, 3), ['sources', 'inbox', 'aggregator']);
    assert.equal(runner.fields?.find((f) => f.name === 'sources')?.type, 'list[Source]', 'self.sources = sources: the parameter\'s type');
    assert.equal(runner.fields?.find((f) => f.name === 'aggregator')?.type, 'Aggregator');
  });

  it('merges a class across files in symbols mode', () => {
    const t = buildTree(g, 'symbols');
    const router = t.get('e:cc:net::Router')!;
    const names = new Set(router.children.map((c) => t.get(c)!.label));
    assert.ok(names.has('start') && names.has('rxLoop') && names.has('Router'));
  });

  it('compacts single-child folder chains', () => {
    const t = buildTree(g, 'files');
    assert.ok(t.walk.some((n) => n.kind === 'dir' && n.label === 'include/net'));
  });
});

describe('the tree after a save', () => {
  /** The graphs a view holds before and after `edit`: what did not change is the same in both. */
  async function saved(example: string, edit: (dir: string, was: CodeGraph) => void): Promise<[CodeGraph, CodeGraph]> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-tree-'));
    fs.cpSync(path.join(ROOT, 'examples', example), dir, { recursive: true });
    const session = new AnalysisSession(dir, new ParsePool(path.join(ROOT, 'dist', 'wasm'), undefined, 0));
    const first = { seq: 0, graph: await session.analyze(walk(dir).files) };
    edit(dir, first.graph);
    const later = new Date(Date.now() + 5000);
    for (const f of walk(dir).files) fs.utimesSync(f.abs, later, later);
    const next = { seq: 1, graph: await session.analyze(await statAll(walk(dir).files)) };
    return [first.graph, receiveGraph(sendGraph(next, first), first)!];
  }

  /** The tree of the graph after is the one made afresh; returns the files whose nodes are not those of the tree before. */
  function follows([was, is]: readonly [CodeGraph, CodeGraph], pairs = true): string[] {
    const old = buildTree(was, 'files', { pairSources: pairs });
    const plain = ({ mode, levels, roots, walk: nodes, end, depth }: ViewTree) => ({ mode, levels, roots, nodes, end, depth });
    const tree = buildTree(is, 'files', { pairSources: pairs, known: old.held });
    assert.deepEqual(plain(tree), plain(buildTree(is, 'files', { pairSources: pairs })));
    for (const e of is.entities) assert.equal(tree.nodeFor(e.id)?.entity ?? e, e, e.id);
    const kept = new Set(old.walk);
    return [...new Set(tree.walk.filter((n) => n.entity && n.kind !== 'file' && !kept.has(n)).map((n) => n.id.slice(2, n.id.indexOf('|'))))];
  }

  const EDITS: Readonly<Record<string, (file: string) => void>> = {
    'all of it moved by a line': (file) => fs.writeFileSync(file, `\n${fs.readFileSync(file, 'utf8')}`),
    'nothing left in it': (file) => fs.writeFileSync(file, ''),
    'the file gone': (file) => fs.rmSync(file),
  };
  for (const lang of ALL_LANGS)
    for (const [what, edit] of Object.entries(EDITS))
      it(`${LANGS[lang].name}, ${what}: what the other files hold is taken as it was`, async () => {
        let file = '';
        const [was, is] = await saved(`${lang}/features`, (dir, { files, entities }) => {
          // a file whose names no other has (of two programs' `main` each is told from the other by its number)
          const names = new Map<string, Set<string>>();
          const placed = entities.filter((e) => e.kind !== 'namespace').flatMap((e) => (e.def ? [{ name: e.qname, in: e.def.file }] : []));
          for (const e of placed) names.set(e.name, (names.get(e.name) ?? new Set()).add(e.in));
          file = files.find((f) => placed.some((e) => e.in === f.path) && placed.every((e) => e.in !== f.path || names.get(e.name)!.size === 1))!.path;
          edit(path.join(dir, file));
        });
        // (what one file declares and another defines is of both)
        const own = new Set(was.entities.map((e) => [e.def?.file, e.decl?.file]).filter((both) => both.includes(file)).flat());
        for (const graphs of [[was, is], [is, was]] as const) assert.deepEqual(follows(graphs).filter((f) => !own.has(f)), []);
      });

  it('a scope that changes elsewhere changes what is in it here', async () => {
    const graphs = await saved('cpp/router', (dir) => {
      const at = path.join(dir, 'include/net/router.h');
      fs.writeFileSync(at, `// saved\n${fs.readFileSync(at, 'utf8')}`);
    });
    // the methods written in router.cpp are drawn in the class, which is in router.h
    assert.deepEqual(follows(graphs, false).sort(), ['include/net/router.h', 'src/net/router.cpp']);
  });

  it('a file read for what it declares only, and then analyzed', () => {
    const f = c.files.find((x) => c.entities.some((e) => (e.def ?? e.decl)?.file === x.path))!;
    const part: CodeGraph = { ...c, partial: { paths: [], dependencies: 0, analyzed: 0, total: c.files.length, limit: 1 }, files: c.files.map((x) => (x === f ? { ...x, partial: 'dependency' as const } : x)) };
    const { path: file } = f;
    assert.deepEqual(follows([part, c]), [file]);
    assert.ok(buildTree(part, 'files').within(`f:${file}`).every((n) => n.partial === 'dependency'), 'all in it says so');
  });
});
