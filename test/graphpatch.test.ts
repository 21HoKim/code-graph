import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, statAll, walk } from '../src/core/analysis/analyze';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { applyGraphPatch, diffGraph, receiveGraph, same, sendGraph, type GraphPatch, type NumberedGraph } from '../src/shared/graphpatch';
import { numbers } from './made-up';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');

/** What the view receives: the graph as JSON. */
const wire = <T>(g: T): T => JSON.parse(JSON.stringify(g)) as T;
const kept = (p: GraphPatch) => [p.entities, p.relations, p.files].flat().reduce((n, r) => n + ('keep' in r ? r.keep : 0), 0);
const added = (p: GraphPatch) => [p.entities, p.relations, p.files].flat().reduce((n, r) => n + ('add' in r ? r.add.length : 0), 0);

/** An example workspace copied, analyzed, edited with `edit`, analyzed again in the same session (as a save is). */
async function saved(example: string, edit: (dir: string) => void): Promise<{ before: CodeGraph; after: CodeGraph }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-patch-'));
  fs.cpSync(path.join(ROOT, 'examples', example), dir, { recursive: true });
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const before = await session.analyze(walk(dir).files);
  edit(dir);
  // a later modification time, as a save gives
  const later = new Date(Date.now() + 5000);
  for (const f of walk(dir).files) fs.utimesSync(f.abs, later, later);
  const after = await session.analyze(await statAll(walk(dir).files));
  return { before, after };
}

function roundTrip(before: CodeGraph, after: CodeGraph): GraphPatch {
  const frozen = JSON.stringify(before);
  const p = diffGraph(before, after);
  assert.ok(p, 'a small change is sent as a patch');
  // across the wire, applied to the view's copy of the graph before
  const view = wire(before) as CodeGraph;
  const got = applyGraphPatch(view, wire(p) as GraphPatch);
  assert.deepEqual(wire(got), wire(after), 'the view rebuilds the graph sent, item for item');
  assert.equal(JSON.stringify(before), frozen, 'the graph before is left as it was');
  assert.ok(added(p) < kept(p), 'most of it kept');
  return p;
}

const append = (file: string, text: string) => (dir: string) => fs.appendFileSync(path.join(dir, file), text);

describe('graph patches: a saved file sent as what changed (every language)', () => {
  const cases: [string, string, (dir: string) => void][] = [
    ['C: a function added', 'c/features', append('calls/main.c', '\nint added_after(int x) { return x + 1; }\n')],
    ['C++: a function added', 'cpp/features', append('calls/main.cpp', '\nint added_after(int x) { return x + 1; }\n')],
    ['Python: a function added', 'python/features', append('calls/main.py', '\n\ndef added_after(x):\n    return x + 1\n')],
    ['C: lines inserted at the top (everything below moves)', 'c/features', (d) => fs.writeFileSync(path.join(d, 'calls/main.c'), '/* a\n   b */\n' + fs.readFileSync(path.join(d, 'calls/main.c'), 'utf8'))],
    ['Python: a file removed', 'python/features', (d) => fs.rmSync(path.join(d, 'calls/main.py'))],
  ];
  for (const [name, example, edit] of cases) {
    it(name, async () => {
      const { before, after } = await saved(example, edit);
      assert.notDeepEqual(wire(before.entities), wire(after.entities), 'the edit changed the graph');
      roundTrip(before, after);
    });
  }

  it('a call removed: the relations after it keep their numbers right', async () => {
    const { before, after } = await saved('cpp/features', (d) => {
      const f = path.join(d, 'calls/main.cpp');
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      // a call of an overload (the only call to it) made a comment
      const i = lines.findIndex((l) => l.includes('g::distance(p, 3.0)'));
      assert.ok(i > 0);
      lines[i] = '//' + lines[i];
      fs.writeFileSync(f, lines.join('\n'));
    });
    const p = roundTrip(before, after);
    assert.equal(p.relationIds, 'index');
  });

  it('nothing changed: all kept, in a few runs', async () => {
    const { before, after } = await saved('python/pipeline', () => undefined);
    const p = diffGraph(before, after)!;
    assert.equal(added(p), 0);
    assert.ok(p.entities.length <= 1 && p.relations.length <= 1 && p.files.length <= 1, JSON.stringify(p.entities).slice(0, 200));
    assert.deepEqual(wire(applyGraphPatch(wire(before), wire(p))), wire(after));
  });
});

const graph = (ents: string[], rels: [string, string][]): CodeGraph => ({
  schema: 1,
  root: 'w',
  generatedAt: 't',
  files: [{ path: 'a.c', lang: 'c', lines: 1 } as CodeGraph['files'][number]],
  entities: ents.map((id) => ({ id, kind: 'function', name: id, qname: id, lang: 'c' }) as CodeGraph['entities'][number]),
  relations: rels.map(([from, to], i) => ({ id: 'r' + i, kind: 'call', from, to, conf: 'exact', count: 1 })),
  stats: {} as CodeGraph['stats'],
});

describe('graph patches: the rules', () => {
  it('most of the graph changed: sent whole', () => {
    assert.equal(diffGraph(graph(['a', 'b', 'c'], []), graph(['x', 'y', 'z'], [])), undefined);
  });

  it('whatever was put in, taken out, changed or moved, and wherever: only that is sent', () => {
    const random = numbers(11);
    const below = (n: number) => Math.floor(random() * n);
    let made = 0;
    const some = (n: number) => Array.from({ length: n }, () => `e${made++}`);
    for (let i = 0; i < 300; i++) {
      const before = some(400);
      const after = [...before];
      let changed = 0;
      for (let edits = 1 + below(4); edits > 0; edits--) {
        // of a few items, or of a file full of them
        const n = 1 + below(random() < 0.5 ? 5 : 90);
        const at = below(after.length);
        const what = below(3);
        if (what !== 0) after.splice(at, n);
        if (what !== 1) after.splice(at, 0, ...some(n));
        if (what !== 1) changed += n;
      }
      const [a, b] = [graph(before, []), graph(after, [])];
      const p = diffGraph(a, b);
      if (!p) continue;
      assert.deepEqual(applyGraphPatch(a, p), b);
      assert.ok(added(p) <= changed, `${added(p)} sent, ${changed} are new`);
    }
    // moved: kept, from where they were
    const [first, rest] = [some(100), some(300)];
    const p = diffGraph(graph([...first, ...rest], []), graph([...rest, ...first], []))!;
    assert.deepEqual(p.entities, [{ from: 100, keep: 300 }, { from: 0, keep: 100 }]);
  });

  it('relations not numbered by place keep the ids they have', () => {
    const a = graph(['a', 'b'], [['a', 'b'], ['b', 'a']]);
    const b = graph(['a', 'b'], [['a', 'b'], ['b', 'a']]);
    b.relations[0].id = 'own';
    const p = diffGraph(a, b)!;
    assert.equal(p.relationIds, undefined);
    assert.deepEqual(wire(applyGraphPatch(wire(a), wire(p))), wire(b));
  });

  it('a patch beyond the graph it is applied to is refused', () => {
    const a = graph(['a', 'b', 'c', 'd'], []);
    const p = diffGraph(a, graph(['a', 'b', 'c', 'd', 'e'], []))!;
    assert.throws(() => applyGraphPatch(graph(['a'], []), p), /out of range/);
  });

  it('equal as the view receives them: a field set to undefined is a field not there', () => {
    assert.ok(same({ a: 1, b: undefined }, { a: 1 }));
    assert.ok(same({ a: [1, { c: 'x' }] }, { a: [1, { c: 'x' }] }));
    assert.ok(!same({ a: [1, 2] }, { a: [1, 2, 3] }));
    assert.ok(!same({ a: 1 }, { a: 1, b: 2 }));
    assert.ok(!same({ a: null }, { a: {} }));
    assert.ok(!same([], {}));
    assert.ok(same({ id: 'r1', n: 1 }, { id: 'r2', n: 1 }, 'id'));
  });
});

describe('a graph on its way to the view: numbered, so that a change is told of the graph the view holds', () => {
  const all = Array.from({ length: 500 }, (_, i) => `e${i}`);
  const of = (seq: number, ...more: string[]): NumberedGraph => ({ seq, graph: graph([...all, ...more], []) });
  const [one, two, three] = [of(1), of(2, 'added'), of(3, 'added', 'and another')];

  it('to a view that holds none, all of it', () => {
    const sent = sendGraph(one);
    assert.deepEqual([sent.seq, sent.base], [1, undefined]);
    assert.deepEqual(receiveGraph(sent), wire(one.graph));
  });

  it('to a view that holds the one before, what changed, and what did not stays the same object', () => {
    const sent = sendGraph(two, one);
    assert.deepEqual([sent.seq, sent.base], [2, 1]);
    assert.ok(sent.bytes!.byteLength < sendGraph(two).bytes!.byteLength / 5);
    const held = { seq: 1, graph: wire(one.graph) };
    const got = receiveGraph(sent, held)!;
    assert.deepEqual(got, wire(two.graph));
    assert.equal(got.entities[3], held.graph.entities[3]);
  });

  it('to a view that holds it already, nothing but its number', () => {
    const sent = sendGraph(two, two);
    assert.deepEqual(sent, { seq: 2 });
    assert.equal(receiveGraph(sent, two), two.graph);
  });

  it('a change of a graph the view does not hold is of no use to it: it has to ask for all of it', () => {
    const sent = sendGraph(three, two);
    assert.equal(receiveGraph(sent, one), undefined);
    assert.equal(receiveGraph(sent), undefined);
    assert.equal(receiveGraph(sendGraph(three, three), two), undefined);
  });

  it('when most of it changed, all of it', () => {
    const other: NumberedGraph = { seq: 4, graph: graph(['x', 'y', 'z'], []) };
    assert.equal(sendGraph(other, three).base, undefined);
  });
});
