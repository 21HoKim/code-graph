/**
 * What the page has ready before it draws: the tree of a graph and what each state of the view shows of it, worked out
 * once (src/webview/views.ts), how a layout is painted (src/webview/painting.ts), and what flows along each wire of a
 * picture (src/webview/currents.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CodeGraph, RelationKind } from '../src/core/analysis/model';
import { CUT, currentsOf, DASHED, DEAD, RETURNS } from '../src/webview/currents';
import type { Overlay } from '../src/webview/overlay';
import { Paintings, type Look } from '../src/webview/painting';
import { ALL_KINDS, overLimit, project } from '../src/webview/projection';
import { buildTree } from '../src/webview/tree';
import type { RuntimeOverlay } from '../src/webview/traceview';
import { Trees, Views, type Grouping } from '../src/webview/views';
import { atOnce } from '../src/shared/slices';
import { drawn, madeUp } from './made-up';

const state = { level: 'function' as const, expand: [] as string[], collapse: [] as string[], kinds: [...ALL_KINDS], minConf: 'guess' as const, focus: null };
const shownBy = (views: Views, ...asked: Parameters<Views['of']>) => atOnce(views.of(...asked));
const file = (folder: number, i: number) => `f:src/part${folder}/Unit${folder}_${i}.cpp`;

describe('the tree of a graph, kept for how its blocks are grouped', () => {
  const graph = madeUp({ folders: 3, files: 3, methods: 3 });
  const files: Grouping = { mode: 'files', folder: null, pairSources: true };
  const byPath = (trees: Trees, g: CodeGraph, by: Grouping) => atOnce(trees.of(g, by))!.held;

  it('is there again as long as graph and grouping are the same', () => {
    const trees = new Trees();
    const one = atOnce(trees.of(graph, files));
    assert.equal(atOnce(trees.of(graph, { ...files })), one);
    assert.notEqual(atOnce(trees.of({ ...graph }, files)), one);
    assert.equal(atOnce(trees.of(graph, { ...files, mode: 'symbols' }))!.mode, 'symbols');
    assert.equal(atOnce(trees.of(graph, { ...files, folder: 'src/none' })), undefined);
  });

  it('takes over what files hold that did not change, also from a tree of one folder to that of all', () => {
    const trees = new Trees();
    const all = byPath(trees, graph, files);
    const alone = byPath(trees, graph, { ...files, folder: 'src/part1' });
    assert.ok(alone.size > 0 && alone.size < all.size);
    for (const [path, held] of alone) assert.equal(held, all.get(path));
    // one file of another folder changes meanwhile
    const at = graph.entities.findIndex((e) => e.kind === 'function' && e.def!.file.includes('part0'));
    const entities = graph.entities.map((e, i) => (i === at ? { ...e, name: 'renamed' } : e));
    const now = byPath(trees, { ...graph, entities }, files);
    assert.deepEqual([...now].filter(([path, held]) => held !== all.get(path)).map(([path]) => path), [graph.entities[at].def!.file]);
  });
});

describe('how a layout is painted', () => {
  it('is there at once when it was asked for just before, and worked out anew when it looks different', () => {
    const { graph, proj, layout, input } = drawn(madeUp({ folders: 2, files: 3, methods: 3 }), 'function');
    const look: Look = { ...input, graph, proj, lang: 'en' };
    const paintings = new Paintings();
    const { pic, currents } = atOnce(paintings.of(layout, look));
    assert.equal(atOnce(paintings.of(layout, { ...look })).pic, pic);
    assert.deepEqual(currents.ids, pic.wires.ids);
    // (begun, and gone on with by who asks for the same)
    const other = { ...look, style: 'network' as const };
    paintings.of(layout, other).next();
    assert.equal(atOnce(paintings.of(layout, other)).pic.style, 'network');
    assert.notEqual(atOnce(paintings.of(layout, look)).pic, pic);
  });
});

describe('what the view shows, kept by its state', () => {
  const graph = madeUp({ folders: 2, files: 4, methods: 4 });
  const tree = buildTree(graph, 'files');

  it('the same state shows the same, whatever the order its lists are in; another is worked out', () => {
    const views = new Views();
    const one = shownBy(views, tree, graph, { ...state, collapse: [file(0, 1), file(1, 2)] });
    const options = { level: state.level, minConf: state.minConf, expand: new Set<string>(), collapse: new Set([file(0, 1), file(1, 2)]), kinds: new Set(ALL_KINDS) };
    assert.deepEqual([...one.proj.nodes], [...project(tree, graph, options).nodes]);
    assert.deepEqual([one.folded, [...one.collapse]], [[], [file(0, 1), file(1, 2)]]);
    assert.equal(shownBy(views, tree, graph, { ...state, collapse: [file(1, 2), file(0, 1)], kinds: [...ALL_KINDS].reverse() }), one);
    const others = [
      { collapse: [file(0, 1)] },
      { collapse: [file(0, 1)], expand: [file(1, 2)] },
      { level: 'class' as const },
      { minConf: 'exact' as const },
      { kinds: ['call' as const] },
      { focus: { id: file(0, 1), hops: 1 } },
      { focus: { id: file(0, 1), hops: 2 } },
    ].map((o) => shownBy(views, tree, graph, { ...state, ...o }));
    assert.equal(new Set([one, ...others]).size, others.length + 1);
  });

  it('is worked out anew for another tree or graph', () => {
    const views = new Views();
    const one = shownBy(views, tree, graph, state);
    const changed: CodeGraph = { ...graph, relations: graph.relations.slice(1) };
    const other = shownBy(views, tree, changed, state);
    assert.notEqual(other, one);
    assert.equal(shownBy(views, tree, changed, state), other);
    assert.notEqual(shownBy(views, buildTree(changed, 'files'), changed, state), other);
  });

  const large = madeUp({ folders: 16, files: 30, methods: 6 });
  const largeTree = buildTree(large, 'files');

  it('one that is being worked out ahead is gone on with by who asks for it', () => {
    const views = new Views();
    const [ahead, asked] = [views.of(largeTree, large, state), views.of(largeTree, large, state)];
    const all = [...views.of(largeTree, { ...large }, state)].length;
    for (let i = 0; i < all / 2; i++) ahead.next();
    let left = 0;
    let step = asked.next();
    for (; !step.done; step = asked.next()) left++;
    assert.ok(left < 0.6 * all, `${left} of ${all} steps were left`);
    assert.equal(shownBy(views, largeTree, large, state), step.value);
  });

  it('too much for a picture: the state it is folded to shows the same, with nothing left to fold', () => {
    const views = new Views();
    const { proj, folded, expand, collapse } = shownBy(views, largeTree, large, state);
    assert.ok(folded.length > 0 && !overLimit(proj));
    const kept = shownBy(views, largeTree, large, { ...state, expand: [...expand], collapse: [...collapse] });
    assert.equal(kept.proj, proj);
    assert.deepEqual(kept.folded, []);
    // the block opened last folds after the others: another picture
    const opened = shownBy(views, largeTree, large, state, folded[0]);
    assert.ok(!opened.folded.includes(folded[0]) && !opened.collapse.has(folded[0]));
    assert.equal(shownBy(views, largeTree, large, state, folded[0]), opened);
    assert.notEqual(shownBy(views, largeTree, large, state).proj, opened.proj);
  });

  it('keeps no more than a few of the largest pictures: those asked for last', () => {
    const views = new Views();
    const closing = (i: number) => shownBy(views, largeTree, large, { ...state, collapse: ['d:src/part0', 'd:src/part1', 'd:src/part2', 'd:src/part3', file(4, i)] });
    const first = closing(0);
    const second = closing(1);
    let of = 0;
    for (let i = 2; of < 60_000; i++) {
      assert.equal(closing(0), first, 'asked for in between, it stays');
      const { proj } = closing(i);
      of += proj.nodes.size + proj.edges.length;
    }
    assert.equal(closing(0), first);
    assert.notEqual(closing(1), second);
  });
});

describe('what flows along the wires', () => {
  const kinds: RelationKind[] = ['call', 'include', 'inherit', 'spawn'];
  const code = madeUp({ folders: 2, files: 5, methods: 6 });
  const graph: CodeGraph = { ...code, relations: code.relations.map((r, i) => ({ ...r, kind: kinds[i % 4], conf: i % 3 ? 'exact' : 'guess', count: 1 + (i % 5) })) };
  const { proj, pic } = drawn(graph, 'function');
  const traits = (e: (typeof proj.edges)[number]) => (e.returns ? RETURNS : 0) | (e.conf === 'guess' || e.kind === 'include' || e.kind === 'inherit' ? DASHED : 0);

  it('its kind and how often, for every wire in the order they are drawn, along the line it has', () => {
    const c = currentsOf(proj, pic);
    assert.deepEqual([c.ids, c.start, c.points, c.style], [pic.wires.ids, pic.wires.start, pic.wires.points, 'circuit']);
    assert.deepEqual([...c.kind].map((k) => c.kinds[k]), proj.edges.map((e) => e.kind));
    assert.deepEqual([...c.weight], proj.edges.map((e) => e.count));
    assert.deepEqual([...c.traits], proj.edges.map(traits));
    assert.ok(new Set(c.traits).size > 2, 'wires of several sorts');
  });

  it('nothing where a run did not go or the code is cut; a wire without a line is left out', () => {
    const [ran, still, cut, , lost] = proj.edges;
    const runtime: RuntimeOverlay = { blocks: new Map(), wires: new Map([ran, cut].map((e) => [e.id, { n: 70, threads: [1], observed: false }])) };
    const overlay: Overlay = { blocks: new Map(), zones: new Map(), wires: new Map([[cut.id, 'cut']]) };
    const drawnOf = proj.edges.filter((e) => e !== lost);
    const { wires, style } = pic;
    const c = currentsOf(proj, { style, wires: { ...wires, ids: drawnOf.map((e) => e.id) } }, overlay, runtime);
    const of = (e: typeof ran) => [c.weight[c.ids.indexOf(e.id)], c.traits[c.ids.indexOf(e.id)]];
    assert.deepEqual(of(ran), [70, traits(ran)]);
    assert.deepEqual(of(still), [still.count, traits(still) | DEAD]);
    assert.deepEqual(of(cut), [70, traits(cut) | CUT]);
    assert.deepEqual([...c.kind].map((k) => c.kinds[k]), drawnOf.map((e) => e.kind));
  });
});
