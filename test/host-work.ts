/**
 * What is done with a program before the view lays it out, in every language, counted in steps: calls of functions and
 * turns of loops (scripts/lint/steps.mjs), the same number on every machine. `npm run lint` holds each to the number
 * in scripts/lint/work.json (scripts/lint/work.mjs), as it does what the view draws (work.ts).
 *
 * Each is counted for a small program and one twelve times its size: a number that grows by much more than twelve
 * times is what makes a large workspace slow.
 */
import { extractFile, loadParsers } from '../src/core/analysis/extract';
import { link } from '../src/core/analysis/link';
import type { CodeGraph, FileFacts } from '../src/core/analysis/model';
import { buildHeat } from '../src/core/runtime/heat';
import { exchangesOf } from '../src/core/runtime/ioflow';
import { numbersFunctions, parseTrace, type IoConn, type IoFlow, type RunIo, type RunTrace, type TraceFn } from '../src/core/runtime/trace';
import { diffGraph } from '../src/shared/graphpatch';
import { ALL_LANGS, LANGS, type Lang } from '../src/shared/langs';
import { ALL_KINDS, buildTree, project } from '../src/webview/projection';
import { augmentGraph, RuntimeMap, TraceModel } from '../src/webview/traceview';
import { programIn } from './programs';

/** Something to count: `what` is done with `of`. */
export interface Task {
  of: string;
  what: string;
  run: () => unknown;
}

const MODULES = [10, 120];
const CALLS = 20_000;
const MESSAGES = [2_000, 24_000];

/** Every task, in order: what one needs from those before it, or besides, is made in between and not counted. */
export async function* tasks(wasmDir: string): AsyncGenerator<Task> {
  const parsers = await loadParsers(wasmDir);
  for (const lang of ALL_LANGS)
    for (const modules of MODULES) {
      const files = programIn(lang, modules);
      const of = `${files.length} files of ${LANGS[lang].name}`;
      const read = async () => {
        const all: FileFacts[] = [];
        for (const f of files) all.push(await extractFile(parsers, f.rel, f.text));
        return all;
      };
      // the grammar's tables are filled with the first file it reads
      let facts = await read();
      yield { of, what: 'thousand steps to read them', run: async () => (facts = await read()) };
      let graph!: CodeGraph;
      yield { of, what: 'thousand steps to link them', run: () => (graph = link(facts, { root: 'made-up' })) };
      const [saved] = files.slice(-1);
      yield {
        of,
        what: 'thousand steps when one is saved',
        run: async () => {
          const now = await extractFile(parsers, saved.rel, `${saved.text}\n`);
          diffGraph(graph, link([...facts.slice(0, -1), now], { root: 'made-up' }), 1);
        },
      };
      const { text, fns } = recorded(lang, graph);
      let run!: RunTrace;
      yield { of, what: `thousand steps to read a run of ${CALLS} calls`, run: () => (run = parseTrace(text, graph, { fns })) };
      yield {
        of,
        what: 'thousand steps to show the run',
        run: () => {
          const model = new TraceModel(run);
          buildHeat(run);
          const ran = augmentGraph(graph, run);
          return new RuntimeMap(model, shown(ran), ran);
        },
      };
      yield { of, what: 'thousand steps to show its functions', run: () => shown(graph) };
    }
  for (const n of MESSAGES) {
    const io = exchanged(n);
    yield { of: `${n} messages of 20 connections`, what: 'thousand steps to find who received them', run: () => exchangesOf(io, { of: [0, 1], links: [{ client: 0, server: 1 }] }) };
  }
}

/** `n` messages, over 20 connections, each received in two parts, by another function each time. */
function exchanged(n: number): RunIo {
  const conns: IoConn[] = [];
  const flow: IoFlow[] = [];
  for (let c = 0; c < 20; c++) {
    const [near, far] = [`10.0.0.2:${5000 + c}`, '10.0.0.3:80'];
    const by = { fn: 0, th: 1, t: c };
    const all = { since: [0, 0], plain: [false, false], cut: [false, false], by } satisfies Partial<IoConn>;
    conns.push({ ep: 0, own: near, other: far, ...all }, { ep: 1, own: far, other: near, ...all });
    for (let i = 0; i < n / 20; i++) flow.push([2 * c, 0, i % 7, 1, 1, 100, i, i], [2 * c + 1, 1, i % 5, 2, 1, 40, i, i], [2 * c + 1, 1, i % 3, 2, 1, 60, i, i]);
  }
  const at = { kind: 'tcp', addr: '10.0.0.3:80' } as const;
  return { eps: [{ ...at, role: 'client' }, { ...at, role: 'server' }], rows: [], conns, flow, lost: 0 };
}

const shown = (g: CodeGraph) => project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });

/** A run of a program as its tracer records it: four threads, calls eight deep, each with an argument and a value. */
function recorded(lang: Lang, g: CodeGraph): { text: string; fns?: TraceFn[] } {
  const functions = g.entities.filter((e) => e.kind === 'function' && e.def);
  const numbered = numbersFunctions(lang);
  const out: unknown[] = [{ k: 'h', schema: 'code-graph-trace/1', lang, clock: 'ns', pid: 1 }];
  if (!numbered) functions.forEach((e, id) => out.push({ k: 'f', id, file: e.def!.file, line: e.def!.line, name: e.name, q: e.qname.split('.').slice(-2).join('.') }));
  const threads = [0, 1, 2, 3];
  for (const id of threads) out.push({ k: 't', id, name: `thread ${id}`, t: id });
  const depth = 8;
  let t = 10;
  for (let c = 0; c < CALLS; c += depth) {
    const th = threads[(c / depth) % threads.length];
    const fn = (d: number) => (c + d * 5) % functions.length;
    for (let d = 0; d < depth; d++) out.push(numbered ? ['c', (t += 100), th, fn(d), '0x7f00', [['v', 'i', String(c)]]] : ['c', (t += 100), th, fn(d), [['v', 'i', String(c)]]]);
    for (let d = depth - 1; d >= 0; d--) out.push(['r', (t += 100), th, fn(d), ['i', String(d)]]);
  }
  out.push({ k: 'end', t, exit: 0, events: 2 * CALLS, dropped: 0 });
  const fns = numbered ? functions.map((e): TraceFn => ({ id: e.id, name: e.qname, file: e.def!.file, line: e.def!.line })) : undefined;
  return { text: out.map((r) => JSON.stringify(r)).join('\n'), fns };
}
