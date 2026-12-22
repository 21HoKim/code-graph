import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, statAll, walk } from '../src/core/analysis/analyze';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { applyGraphPatch, diffGraph, same, type GraphPatch } from '../src/shared/graphpatch';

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
  const p = diffGraph(before, after, 7);
  assert.ok(p, 'a small change is sent as a patch');
  assert.equal(p.base, 7);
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
    const p = diffGraph(before, after, 1)!;
    assert.equal(added(p), 0);
    assert.ok(p.entities.length <= 1 && p.relations.length <= 1 && p.files.length <= 1, JSON.stringify(p.entities).slice(0, 200));
    assert.deepEqual(wire(applyGraphPatch(wire(before), wire(p))), wire(after));
  });
});

describe('graph patches: the rules', () => {
  const graph = (ents: string[], rels: [string, string][]): CodeGraph => ({
    schema: 1,
    root: 'w',
    generatedAt: 't',
    files: [{ path: 'a.c', lang: 'c', lines: 1 } as CodeGraph['files'][number]],
    entities: ents.map((id) => ({ id, kind: 'function', name: id, qname: id, lang: 'c' }) as CodeGraph['entities'][number]),
    relations: rels.map(([from, to], i) => ({ id: 'r' + i, kind: 'call', from, to, conf: 'exact', count: 1 })),
    stats: {} as CodeGraph['stats'],
  });

  it('most of the graph changed: sent whole', () => {
    assert.equal(diffGraph(graph(['a', 'b', 'c'], []), graph(['x', 'y', 'z'], []), 0), undefined);
  });

  it('relations not numbered by place keep the ids they have', () => {
    const a = graph(['a', 'b'], [['a', 'b'], ['b', 'a']]);
    const b = graph(['a', 'b'], [['a', 'b'], ['b', 'a']]);
    b.relations[0].id = 'own';
    const p = diffGraph(a, b, 0)!;
    assert.equal(p.relationIds, undefined);
    assert.deepEqual(wire(applyGraphPatch(wire(a), wire(p))), wire(b));
  });

  it('a patch beyond the graph it is applied to is refused', () => {
    const a = graph(['a', 'b', 'c', 'd'], []);
    const p = diffGraph(a, graph(['a', 'b', 'c', 'd', 'e'], []), 0)!;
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
