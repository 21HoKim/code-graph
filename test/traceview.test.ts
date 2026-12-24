/**
 * A recorded run for the view (src/webview/traceview.ts): its calls by function, by thread and by time, and what it did
 * on each block and along each wire of a picture. Runs made up in memory, told as a tracer tells them.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CodeGraph } from '../src/core/analysis/model';
import { FunctionTable } from '../src/core/runtime/functiontable';
import { outermost, parseTrace, type RunTrace } from '../src/core/runtime/trace';
import { atOnce } from '../src/shared/slices';
import { ALL_KINDS, project, type ProjectOptions, type Projection } from '../src/webview/projection';
import { augmentGraph, modelOf, type RuntimeMap } from '../src/webview/traceview';
import { buildTree } from '../src/webview/tree';
import { madeUp, numbers } from './made-up';

const CODE = madeUp({ folders: 6, files: 6, methods: 4 });
const FUNCTIONS = CODE.entities.filter((e) => e.kind === 'function');
const THREADS = 5;

/** A run of `graph`'s functions: on each thread calls the code tells of, some it does not, and some of functions still running. */
function run(graph: CodeGraph, calls: number, more: unknown[] = []): RunTrace {
  const random = numbers(0xca11);
  const pick = (n: number) => Math.floor(random() * n);
  const number = new Map(FUNCTIONS.map((e, i) => [e.id, i]));
  const callees = FUNCTIONS.map((e) => graph.relations.filter((r) => r.from === e.id).map((r) => number.get(r.to)!));
  const out: unknown[] = [{ k: 'h', schema: 'code-graph-trace/1', lang: 'cpp', clock: 'ns', pid: 1 }];
  for (let id = 1; id <= THREADS; id++) out.push({ k: 't', id, name: `thread ${id}`, t: id, ...(id > 1 ? { parent: 1, by: id } : {}) });
  const stacks = Array.from({ length: THREADS + 1 }, (): number[] => []);
  let t = 10;
  for (let made = 0; made < calls; t += 1 + pick(3)) {
    const th = 1 + pick(THREADS);
    const stack = stacks[th];
    if (stack.length && random() < 0.45) {
      out.push(['r', t, th, stack.pop()]);
      continue;
    }
    const from = stack.at(-1);
    const near = random();
    const f = from === undefined || near < 0.1 ? pick(FUNCTIONS.length) : near < 0.3 ? stack[pick(stack.length)] : (callees[from][pick(callees[from].length)] ?? from);
    stack.push(f);
    out.push(['c', t, th, f, null, []]);
    made++;
  }
  out.push(...more, { k: 'end', t: t + 100, exit: 0, events: 2 * calls, dropped: 0 });
  const functions = new FunctionTable(FUNCTIONS.map((e) => ({ id: e.id, name: e.qname, file: e.def!.file, line: e.def!.line })));
  return parseTrace(out.map((r) => JSON.stringify(r)).join('\n'), graph, { functions });
}

const inOrder = (threads: Iterable<number>) => [...new Set(threads)].sort((a, b) => a - b);

describe('a run, call by call', () => {
  const tr = run(CODE, 4000);
  const model = atOnce(modelOf(tr));
  const { t, end, th, fn, parent } = tr.spans;
  const all = [...t.keys()];
  const above = (i: number): number[] => (parent[i] < 0 ? [] : [parent[i], ...above(parent[i])]);

  it('has the calls of each function, the threads that made them, and its time: a recursion’s once', () => {
    const outer = all.filter((i) => !above(i).some((p) => fn[p] === fn[i]));
    assert.ok(outer.length < all.length, 'functions call themselves, some through others');
    assert.deepEqual([...atOnce(outermost(tr.spans, model.byThread))].flatMap((x, i) => (x ? [i] : [])), outer);
    model.stats.forEach((stat, f) => {
      const mine = all.filter((i) => fn[i] === f);
      const ns = outer.filter((i) => fn[i] === f).reduce((sum, i) => sum + end[i] - t[i], 0);
      assert.deepEqual(stat, { n: mine.length, ns, threads: inOrder(mine.map((i) => th[i])) }, tr.fns[f].name);
    });
  });

  it('knows which calls begin and end between two moments, in order, and which run at one', () => {
    const random = numbers(3);
    for (let k = 0; k < 200; k++) {
      const a = random() * tr.durationNs;
      const b = a + random() ** 4 * tr.durationNs;
      const ended = all.filter((i) => end[i] > a && end[i] <= b).sort((x, y) => end[x] - end[y] || x - y);
      assert.deepEqual(model.endedIn(a, b, 9999), ended);
      assert.deepEqual(model.endedIn(a, b, 7), ended.slice(0, 7));
      assert.deepEqual(model.startedIn(a, b, 9999), all.filter((i) => t[i] > a && t[i] <= b));
      const running = new Map(all.filter((i) => t[i] <= a && end[i] > a).map((i) => [th[i], i]));
      assert.deepEqual(model.activeAt(a), running);
    }
  });
});

describe('a run on what the view shows', () => {
  const tr = run(CODE, 4000, [
    // functions 3 and 4 talk to a server: one sends, the other receives
    {
      k: 'io',
      eps: [['tcp', 'client', '10.0.0.3:80', '', '', '', '']],
      rows: [
        [3, 1, 'connect', 0, 1, 0, 20, 20, 0],
        [3, 2, 'send', 0, 4, 500, 30, 60, 0],
        [4, 1, 'recv', 0, 2, 70, 70, 80, 0],
      ],
      lost: 0,
    },
  ]);
  const model = atOnce(modelOf(tr));
  const graph = augmentGraph(CODE, tr);
  const tree = buildTree(graph, 'files');
  const see = (o: Partial<ProjectOptions>): Projection =>
    project(tree, graph, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess', ...o });
  const views = [
    see({ level: 'dir' }),
    see({ level: 'file' }),
    see({ level: 'class' }),
    see({}),
    see({ collapse: new Set(['f:src/part0/Unit0_1.cpp', 'd:src/part2']) }),
    see({ level: 'file', expand: new Set(['f:src/part1/Unit1_2.cpp']) }),
  ];
  const on = (proj: Projection) => atOnce(model.shownOn(proj, graph));
  /** What it did, as text that can be compared: by block, and by wire with the ends it goes between. */
  const told = ({ overlay }: RuntimeMap, proj: Projection) => {
    const ends = new Map(proj.edges.map((e) => [e.id, `${e.src} → ${e.dst} ${e.kind}`]));
    return { blocks: overlay.blocks, wires: new Map([...overlay.wires].map(([id, ran]) => [ends.get(id)!, ran])) };
  };

  it('sums the calls of the functions a block stands for, and those between two blocks on the wire that shows them', () => {
    for (const proj of views) {
      const blocks = new Map<string, { n: number; threads: number[] }>();
      const wires = new Map<string, { n: number; threads: number[] }>();
      const add = (to: typeof blocks, key: string, n: number, threads: readonly number[]) => {
        const had = to.get(key) ?? { n: 0, threads: [] };
        to.set(key, { n: had.n + n, threads: inOrder([...had.threads, ...threads]) });
      };
      const block = (f: number) => (f < 0 ? undefined : proj.repOf(tr.fns[f].id!));
      const wire = (from: number, to: number) => {
        const [a, b] = [block(from), block(to)];
        return a && b && a !== b ? proj.edges.find((e) => e.src === a && e.dst === b && e.kind !== 'net') : undefined;
      };
      model.stats.forEach((stat, f) => stat.n && add(blocks, block(f)!, stat.n, stat.threads));
      for (const [from, to, thread, n] of tr.edges) {
        const e = wire(from, to);
        if (e) add(wires, e.id, n, [thread]);
        else assert.ok(from < 0 || block(from) === block(to), 'a call between two blocks has a wire');
      }
      for (const thread of tr.threads) {
        const e = thread.by !== undefined && thread.entry !== undefined ? wire(thread.by, thread.entry) : undefined;
        if (e) add(wires, e.id, 1, [thread.id]);
      }
      const { overlay } = on(proj);
      const found = new Set(proj.edges.filter((e) => e.rels.every((r) => r.via === 'runtime')).map((e) => e.id));
      const calls = [...overlay.wires].filter(([id]) => proj.edges.find((e) => e.id === id)!.kind !== 'net');
      assert.deepEqual(new Map(calls), new Map([...wires].map(([id, ran]) => [id, { ...ran, observed: found.has(id) }])));
      assert.deepEqual(new Map([...overlay.blocks].filter(([id]) => !id.startsWith('net:'))), blocks);
    }
    assert.ok(views.some((proj) => [...on(proj).overlay.wires.values()].some((w) => w.observed)), 'some calls the code does not tell of');
  });

  it('on a focus: what the whole picture shows on the blocks and wires that are left', () => {
    for (const level of ['file', 'class', 'function'] as const) {
      const whole = see({ level });
      const all = told(on(whole), whole);
      for (const id of ['f:src/part1/Unit1_2.cpp', whole.repOf(FUNCTIONS[3].id)!, whole.repOf(FUNCTIONS[40].id)!]) {
        const some = see({ level, focus: { id, hops: 1 } });
        assert.ok(some.nodes.size < whole.nodes.size);
        const left = told(on(some), some);
        const ends = new Set(some.edges.map((e) => `${e.src} → ${e.dst} ${e.kind}`));
        assert.ok(left.blocks.size > 0 && left.wires.size > 0);
        assert.deepEqual(left.blocks, new Map([...all.blocks].filter(([n]) => some.nodes.has(n))));
        assert.deepEqual(left.wires, new Map([...all.wires].filter(([w]) => ends.has(w))));
      }
    }
  });

  it('has what went to the outside and came from it, on the endpoint and its wires, and when', () => {
    const server = graph.outside!.find((e) => e.run)!.id;
    const [sends, receives] = [3, 4].map((f) => FUNCTIONS[f].id);
    for (const proj of views) {
      const map = on(proj);
      const wire = (from: string, to: string) => proj.edges.find((e) => e.kind === 'net' && e.src === proj.repOf(from) && e.dst === proj.repOf(to))!.id;
      const [out, back] = [wire(sends, server), wire(server, receives)];
      const block = map.overlay.blocks.get(proj.repOf(server)!)!;
      assert.deepEqual([block.n, block.bytes, block.threads], [7, 570, [1, 2]]);
      assert.deepEqual(new Set(map.ioIn(0, 65, 99).map((m) => `${m.edge} ${m.th} ${m.endpoint}`)), new Set([1, 2].map((thread) => `${out} ${thread} ${proj.repOf(server)}`)));
      assert.deepEqual(map.ioIn(65, 90, 99), [{ edge: back, th: 1, endpoint: proj.repOf(server) }]);
      assert.deepEqual(map.ioIn(90, 9999, 99), []);
    }
  });

  it('is worked out once for each picture', () => {
    const [one, other] = views;
    assert.equal(on(one), on(one));
    assert.notEqual(on(one), on(other));
  });
});
