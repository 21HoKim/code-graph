/**
 * What is done with a program before the view lays it out, in every language, by the host and by the page, to lay out
 * its blocks and the wires between them, and with a run to draw its swimlanes, counted in steps: calls of functions and
 * turns of loops (scripts/lint/steps.mjs), the same number on every machine.
 * `npm run lint` holds each to the number in scripts/lint/work.json (scripts/lint/work.mjs), as it does what the view
 * draws (work.ts).
 *
 * Each is counted for a small program and one twelve times its size: a number that grows by much more than twelve
 * times is what makes a large workspace slow.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { includeDirsFromCompileCommands, sourceFiles } from '../src/core/analysis/analyze';
import { extractFile, loadParsers } from '../src/core/analysis/extract';
import { link } from '../src/core/analysis/link';
import type { CodeGraph, FileFacts } from '../src/core/analysis/model';
import { entitiesReady } from '../src/core/analysis/lookup';
import { FunctionTable } from '../src/core/runtime/functiontable';
import { buildHeat } from '../src/core/runtime/heat';
import { exchangesOf } from '../src/core/runtime/ioflow';
import { selectUnits } from '../src/core/runtime/runners/cc';
import { numbersFunctions, parseTrace, readTrace, type IoConn, type IoFlow, type RunIo, type RunTrace } from '../src/core/runtime/trace';
import { TracedSources } from '../src/core/runtime/tracedsources';
import { shownRun, type ShownRun } from '../src/core/runtime/values';
import { CompileChecks, type CheckInput, type ChecksFound } from '../src/core/verify/checks';
import { healthOf } from '../src/core/verify/health';
import { detectToolchain } from '../src/core/verify/toolchain';
import { Workspace } from '../src/core/workspace/workspace';
import { graphFrom, receiveGraph, sendGraph, type GraphSent } from '../src/shared/graphpatch';
import { ALL_LANGS, familyTraits, LANGS, roleOf, type Lang } from '../src/shared/langs';
import { pack, unpacked } from '../src/shared/pack';
import { LaneRows, placesIn, putCalls, putSamples, rowsOf, type Row } from '../src/webview/lanerows';
import { ROWS, TimeScale } from '../src/webview/lanes';
import { layOut, wire } from '../src/webview/layout/layout';
import { Layouts } from '../src/webview/layout/layouts';
import { Placing } from '../src/webview/layout/place';
import type { Places } from '../src/webview/layout/places';
import { RUN_ONLY, sheetOf } from '../src/webview/layout/sheet';
import { Wiring } from '../src/webview/layout/wires';
import { usesReady } from '../src/webview/members';
import { Paintings } from '../src/webview/painting';
import { ALL_KINDS, overLimit, project, type Projection } from '../src/webview/projection';
import { buildTree, type ViewKind, type ViewTree } from '../src/webview/tree';
import { atOnce } from '../src/shared/slices';
import { graphWithRun, modelOf } from '../src/webview/traceview';
import { Trees, Views } from '../src/webview/views';
import { madeUp, measure, shown as sheetFor } from './made-up';
import { crowded } from './pictures';
import { programIn, programsAlikeIn, type SourceFile } from './programs';

/** Something to count: `what` is done with `of`. */
export interface Task {
  of: string;
  what: string;
  run: () => unknown;
  /** Of work that gives way every so often (src/shared/slices.ts), which `run` gives: the most it does before that, as this. */
  held?: string;
}

const MODULES = [10, 120];
/** Every how many modules one opens a connection and a file. */
const TALKING = 10;
const CALLS = 20_000;
const COMMANDS = [100, 1_200];
const MESSAGES = [2_000, 24_000];
const DEPTHS = [1_000, 10_000];
/** Of one thread, in its lane. */
const LANE_CALLS = [10_000, 200_000];

/** Every task, in order: what one needs from those before it, or besides, is made in between and not counted. */
export async function* tasks(wasmDir: string): AsyncGenerator<Task> {
  const parsers = await loadParsers(wasmDir);
  const read = async (files: readonly SourceFile[]) => {
    const all: FileFacts[] = [];
    for (const f of files) all.push(await extractFile(parsers, f.rel, f.text));
    return all;
  };
  for (const lang of ALL_LANGS)
    for (const modules of MODULES) {
      const files = programIn(lang, modules);
      const of = `${files.length} files of ${LANGS[lang].name}`;
      // the grammar's tables are filled with the first file it reads
      let facts = await read(files);
      yield { of, what: 'thousand steps to read them', run: async () => (facts = await read(files)) };
      let graph!: CodeGraph;
      yield { of, what: 'thousand steps to link them', run: () => (graph = link(facts, { root: 'made-up' })) };
      yield { of, what: 'thousand steps to give the view their graph', run: () => receiveGraph(sendGraph({ seq: 1, graph })) };
      const [saved] = files.slice(-1);
      const savedAs = async (text: string) => link([...facts.slice(0, -1), await extractFile(parsers, saved.rel, text)], { root: 'made-up' });
      yield {
        of,
        what: 'thousand steps when one is saved',
        run: async () => {
          const held = { seq: 1, graph };
          receiveGraph(sendGraph({ seq: 2, graph: await savedAs(`${saved.text}\n`) }, held), held);
        },
      };
      yield* openedAgain(of, files, wasmDir);
      yield* checkedAgain(of, lang, files, graph);
      const page = new Page();
      const first = { seq: 1, graph };
      // (all it holds is a line further down)
      const second = { seq: 2, graph: await savedAs(`\n${saved.text}`) };
      const [whole, change] = [sendGraph(first), sendGraph(second, first)];
      const held = 'thousand steps that hold the page, at most';
      yield { of, what: 'thousand steps of the page to show them', held, run: () => page.show(whole) };
      yield { of, what: 'thousand steps of the page ahead of a click', held, run: () => page.ahead() };
      yield { of, what: 'thousand steps of the page to show one saved', held, run: () => page.show(change) };
      if (numbersFunctions(lang)) yield* madeReady(of, files, graph, wasmDir);
      const { text, functions } = recorded(lang, graph);
      let run!: RunTrace;
      const reading = function* (): Generator<void> {
        run = yield* readTrace(text, graph, { functions });
      };
      yield { of, what: `thousand steps to read a run of ${CALLS} calls`, held: 'thousand steps of a run that hold the workspace, at most', run: reading };
      let bytes!: ArrayBuffer;
      yield { of, what: 'thousand steps to give the view the run', run: () => (bytes = pack(shownRun(run))) };
      yield { of, what: 'thousand steps of the page to show the run', held: 'thousand steps of a run that hold the page, at most', run: () => page.showRun(bytes) };
      yield { of, what: 'thousand steps to find where its time went', run: () => buildHeat(run) };
      yield { of, what: 'thousand steps to show its functions', run: () => shown(graph) };
      // connections and files are followed through the functions they are handed to, which are few of all there are
      const talking = programIn(lang, modules, TALKING);
      const said = await read(talking);
      yield { of: `${talking.length} files of ${LANGS[lang].name}, some talking to the outside`, what: 'thousand steps to link them', run: () => link(said, { root: 'made-up' }) };
      // of a name that every file has, a call means one: not to be searched for among all of them
      const alike = await read(programsAlikeIn(lang, 5 * modules));
      yield { of: `${5 * modules} programs of ${LANGS[lang].name}, their files and functions of the same names`, what: 'thousand steps to link them', run: () => link(alike, { root: 'made-up' }) };
    }
  for (const n of COMMANDS) {
    const root = compiledBy(n);
    yield { of: `${n} compile commands of 60 arguments`, what: 'thousand steps to find their include folders', run: () => includeDirsFromCompileCommands(root) };
    fs.rmSync(root, { recursive: true });
  }
  for (const n of MESSAGES) {
    const io = exchanged(n);
    yield { of: `${n} messages of 20 connections`, what: 'thousand steps to find who received them', run: () => exchangesOf(io, { of: [0, 1], links: [{ client: 0, server: 1 }] }) };
  }
  for (const calls of DEPTHS) {
    const run = deep(calls);
    yield { of: `a run ${calls} calls deep`, what: 'thousand steps to show it', run: () => [atOnce(modelOf(run)), buildHeat(run)] };
  }
  yield* pictures();
  yield* lanes();
}

/** Files on disk, in a folder of their own (`root`) with room beside it. */
function onDisk(files: readonly SourceFile[]) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'code-graph-work-'));
  const root = path.join(folder, 'code');
  const write = ({ rel, text }: SourceFile) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  files.forEach(write);
  return { folder, root, write };
}

/** A program that is to be run, where the tracer does not find the functions by itself: for the first time, and again. */
async function* madeReady(of: string, files: readonly SourceFile[], graph: CodeGraph, wasmDir: string): AsyncGenerator<Task> {
  const { folder, root, write } = onDisk(files);
  const sources = sourceFiles(
    files.map(({ rel }) => ({ rel, abs: path.join(root, rel) })),
    graph,
  );
  // (each module needs others, so all of them)
  const start = graph.entities.find((e) => e.kind === 'function' && e.def)!;
  yield { of, what: 'thousand steps to choose the sources of a program', run: () => selectUnits(graph, start, sources) };
  // (what was only just written is read again)
  const written = (at: Date) => sources.forEach((f) => fs.utimesSync(f.abs, at, at));
  const copied = async () => {
    const copies = await TracedSources.open({ files: sources, graph, parsers: () => loadParsers(wasmDir), buildDir: path.join(folder, 'built'), workDir: path.join(folder, 'run') });
    await copies.addAll();
    await copies.close();
    return copies.functions();
  };
  written(new Date(2020, 0));
  yield { of, what: 'thousand steps to put a probe in each function', run: copied };
  yield { of, what: 'thousand steps to find the probes as they were', run: copied };
  const [saved] = files.slice(-1);
  write({ ...saved, text: `${saved.text}\n` });
  written(new Date(2021, 0));
  yield { of, what: 'thousand steps to put them in again when all were written and one has changed', run: copied };
  fs.rmSync(folder, { recursive: true });
}

/** A workspace on disk that was opened before: as it was left, when nothing of it has to be read, and with one file changed since. */
async function* openedAgain(of: string, files: readonly SourceFile[], wasmDir: string): AsyncGenerator<Task> {
  const { folder, root, write } = onDisk(files);
  const nothing = async () => undefined;
  const editor = { tokenTypes: nothing, definition: nothing, refined: nothing, confirmRestart: async () => false, log: nothing };
  // (nothing is run)
  const parts = { wasmDir, parseWorker: __filename, workers: 0, storage: path.join(folder, 'kept'), runtimeDir: '', scratch: '', cache: '' };
  let workspace!: Workspace;
  const open = async () => {
    workspace = new Workspace(editor, parts);
    await workspace.analyze({ folders: [{ abs: root, prefix: '' }], files: files.map((f) => f.rel), includePaths: [], maxFiles: files.length, paths: [] });
    await workspace.graph(undefined);
  };
  await open();
  await workspace.close();
  yield { of, what: 'thousand steps to open them again', run: open };
  await workspace.close();
  const [last] = files.slice(-1);
  write({ rel: last.rel, text: `${last.text}\n` });
  yield { of, what: 'thousand steps to open them again, one changed', run: open };
  await workspace.close();
  fs.rmSync(folder, { recursive: true });
}

/**
 * A compiler that finds nothing wrong and lists what it read, the program's own files alone: which ones of the system real
 * ones read is another matter on every machine.
 */
const COMPILER = `
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  if (args.includes('--version')) console.log('Free Software Foundation');
  else {
    const read = new Set(args.filter((a) => /[.](c|cpp)$/.test(a)));
    for (const file of read) for (const [, other] of fs.readFileSync(file, 'utf8').matchAll(/^#include "(.+)"/gm)) read.add(path.join(path.dirname(file), other));
    fs.writeFileSync(args[args.indexOf('-MF') + 1], 'made: ' + [...read].join(' '));
  }
`;

/** A workspace that was compile-checked before, when nothing of it has changed since: in the same session, and in the next. */
async function* checkedAgain(of: string, lang: Lang, files: readonly SourceFile[], graph: CodeGraph): AsyncGenerator<Task> {
  const compiler = 'compiler.js';
  const { folder, root } = onDisk([...files, { rel: compiler, text: COMPILER }]);
  const at = (rel: string) => path.join(root, rel);
  const sources = sourceFiles(files.map(({ rel }) => ({ rel, abs: at(rel) })), graph);
  // (what was only just written is checked again)
  const written = new Date(2020, 0);
  for (const file of [at(compiler), ...sources.map((f) => f.abs)]) fs.utimesSync(file, written, written);
  const units = familyTraits(lang).checks === 'units' ? sources.filter((f) => roleOf(f.abs) === 'source') : [];
  const commands = units.map(({ abs }) => ({ file: abs, directory: root, args: [process.execPath, at(compiler), '-c', abs] }));
  const input: CheckInput = { root, files: sources, includePaths: [], toolchain: detectToolchain(), compileCommands: async () => commands };
  const found: ChecksFound[] = [];
  const check = async (checks: CompileChecks, due: number) => {
    const { info, diagnostics } = await checks.check(input);
    if (info.now !== due || diagnostics.length) throw new Error(`${of}: ${info.now} compile-checked instead of ${due}, ${diagnostics.length} problems`);
  };
  const checks = new CompileChecks();
  checks.onChecked = (what) => {
    if (what) found.push(what);
  };
  await check(checks, units.length || sources.length);
  yield { of, what: 'thousand steps to see that a compile check has nothing to do', run: () => check(checks, 0) };
  const next = async () => {
    const restored = new CompileChecks();
    restored.restore(found);
    await check(restored, 0);
  };
  yield { of, what: 'thousand steps of the next session to see it', run: next };
  fs.rmSync(folder, { recursive: true });
}

/** A workspace whose build wrote down `n` commands, which name the same 20 of its folders. */
function compiledBy(n: number): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-graph-work-'));
  const flags = Array.from({ length: 56 }, (_, i) => (i < 20 ? `-I${root}/include/part${i}` : `-DSETTING_${i}="${i}"`)).join(' ');
  const commands = Array.from({ length: n }, (_, i) => ({ directory: root, file: `src/unit${i}.c`, command: `cc ${flags} -c src/unit${i}.c -O2` }));
  fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify(commands));
  return root;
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

/**
 * A picture laid out: the blocks, then the wires, all of the code, and with some among them that only a run found. And
 * what the page does meanwhile, where every step holds up whatever moves: all but the laying out.
 */
function* pictures(): Generator<Task> {
  for (const folders of [1, 12]) {
    const graph = madeUp({ folders, files: 10, methods: 6 });
    const { sheet } = sheetFor(graph, 'function').named;
    const of = `a picture of ${sheet.parent.length} blocks, ${sheet.src.length} wires`;
    let places!: Places;
    yield { of, what: 'thousand steps to place its blocks', run: () => (places = atOnce(new Placing(sheet).place())) };
    const draw = (way = sheet.way) => () => atOnce(wire({ ...sheet, way }, places));
    yield { of, what: 'thousand steps to draw its wires', run: draw() };
    yield { of, what: 'thousand steps when a run found a tenth of them', run: draw(sheet.way.map((w, e) => (e % 10 ? w : RUN_ONLY))) };
    const laid = atOnce(layOut(sheet));
    const [tree, views, layouts] = [buildTree(graph, 'files'), new Views(), new Layouts(async (hear) => (m) => m.t === 'lay' && hear({ id: m.id, laid }))];
    const look = { style: 'circuit', dir: 'RIGHT', measure, counts: () => '2 fn' } as const;
    const show = async () => {
      const { proj } = atOnce(views.of(tree, graph, { level: 'function', expand: [], collapse: [], kinds: [...ALL_KINDS], minConf: 'guess', focus: null }));
      const layout = await layouts.get(atOnce(sheetOf(proj, look)));
      return atOnce(new Paintings().of(layout, { proj, graph, lang: 'en', ...look }));
    };
    yield { of, what: 'thousand steps of the page to show it', run: show };
    yield { of, what: 'thousand steps of the page to show it again', run: show };
  }
  // where the blocks push each other on, room is made in rounds: they end once nothing moves that could be seen
  const { sheet, boxes } = crowded(11);
  yield {
    of: `a crowded picture of ${sheet.parent.length} blocks, ${sheet.src.length} wires`,
    what: 'thousand steps to draw its wires',
    run: () => atOnce(new Wiring(sheet, boxes.slice(), { width: 0, height: 0 }).draw()),
  };
}

/** What the page works out of a graph or a run it is sent (src/webview/main.ts `take`, `toShow`), and ahead of being asked for it (ahead.ts). */
class Page {
  private readonly trees = new Trees();
  private readonly views = new Views();
  /** The graph as it was sent, and what is shown: that one, or with a run on it. */
  private on?: { seq: number; graph: CodeGraph };
  private shown?: { graph: CodeGraph; tree: ViewTree };

  *show(sent: GraphSent): Generator<void> {
    const graph = yield* graphFrom(sent, this.on);
    if (!graph) throw new Error('a change of another graph');
    this.on = { seq: sent.seq, graph };
    yield* this.look(graph);
  }

  *showRun(bytes: ArrayBuffer): Generator<void> {
    const model = yield* modelOf(yield* unpacked<ShownRun>(bytes));
    const graph = yield* graphWithRun(this.on!.graph, model.tr);
    yield* model.shownOn(yield* this.look(graph), graph);
  }

  *ahead(): Generator<void> {
    const { tree, graph } = this.shown!;
    for (const level of tree.levels) if (level !== 'file') yield* this.sheet(level);
    yield* usesReady(graph);
  }

  private *look(graph: CodeGraph): Generator<void, Projection> {
    yield* entitiesReady(graph);
    const tree = yield* this.trees.of(graph, { mode: 'files', folder: null, pairSources: true });
    this.shown = { graph, tree: tree! };
    yield* healthOf(graph, graph.diagnostics ?? []);
    return yield* this.sheet('file');
  }

  private *sheet(level: ViewKind): Generator<void, Projection> {
    const { tree, graph } = this.shown!;
    const { proj } = yield* this.views.of(tree, graph, { level, expand: [], collapse: [], kinds: [...ALL_KINDS], minConf: 'guess', focus: null });
    if (!overLimit(proj)) yield* sheetOf(proj, { style: 'circuit', dir: 'RIGHT', measure, counts: () => '2 fn' });
    return proj;
  }
}

/** Calls inside calls, every one of another function: what is worked out of them grows with their number, not with their depth. */
function deep(calls: number): RunTrace {
  const events = [{ k: 'h', schema: 'code-graph-trace/1', lang: 'c', clock: 'ns', pid: 1 }, ...Array.from({ length: calls }, (_, i) => ['c', i, 1, i, null, []])];
  const functions = new FunctionTable(Array.from({ length: calls }, (_, i) => ({ id: '', name: `f${i}` })));
  return parseTrace(events.map((e) => JSON.stringify(e)).join('\n'), madeUp({ folders: 1, files: 1, methods: 1 }), { functions });
}

/** A thread's swimlane, 1600 px wide on a screen of two pixels a px: the calls of a recorded run, the samples of a live one. */
function* lanes(): Generator<Task> {
  const rows = new LaneRows();
  const put = (run: (first: number) => void, selected = false) => () => {
    rows.clear(1600, 2);
    const [first] = Array.from({ length: ROWS }, (_, d) => rows.add(d * 4, [92, 225, 255, 1], selected ? [255, 255, 255, 1] : undefined));
    run(first);
  };
  const alphas = Array.from({ length: ROWS }, (_, d) => 0.9 - d * 0.1);
  for (const n of LANE_CALLS) {
    const of = `a thread with ${n} calls`;
    const spans = { t: [] as number[], end: [] as number[], depth: [] as number[] };
    for (let i = 0; i < n; i++) {
      const depth = i % ROWS;
      const begins = (i - depth) * 100;
      spans.t.push(begins + depth);
      spans.end.push(begins + 90 * ROWS - depth);
      spans.depth.push(depth);
    }
    let calls: readonly Row[] = [];
    yield { of, what: 'thousand steps to sort them by depth', run: () => (calls = rowsOf([...spans.t.keys()], spans)) };
    let selected: readonly Int32Array[] = [];
    yield { of, what: 'thousand steps to find those of the selected block', run: () => (selected = calls.map((row) => placesIn(row, (call) => call % 11 === 0))) };
    const draw = (from: number, to: number, some = false) =>
      put((first) => calls.forEach((row, d) => putCalls(rows, first + d, row, new TimeScale(n * 100 * from, n * 100 * to, 1600), alphas[d], some ? { places: selected[d], alpha: 1 } : undefined)), some);
    yield { of, what: 'thousand steps to draw them all', run: draw(0, 1) };
    yield { of, what: 'thousand steps to draw them all, some selected', run: draw(0, 1, true) };
    yield { of, what: 'thousand steps to draw a hundredth of them', run: draw(0.4, 0.41) };
  }
  const minutes = 20;
  const times = Array.from({ length: minutes * 240 }, (_, i) => i * 250);
  const samples = { times, depth: (k: number) => k % (ROWS + 1), last: 250 };
  const draw = (seconds: number) => put((first) => putSamples(rows, first, samples, new TimeScale(minutes * 60_000 - seconds * 1000, minutes * 60_000, 1600), alphas));
  const of = `a thread watched for ${minutes} minutes`;
  yield { of, what: 'thousand steps to draw all of them', run: draw(minutes * 60) };
  yield { of, what: 'thousand steps to draw the last 30 seconds', run: draw(30) };
}

const shown = (g: CodeGraph) => project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });

/** A run of a program as its tracer records it: four threads, calls eight deep, each with an argument and a value. */
function recorded(lang: Lang, g: CodeGraph): { text: string; functions?: FunctionTable } {
  const called = g.entities.filter((e) => e.kind === 'function' && e.def);
  const numbered = numbersFunctions(lang);
  const out: unknown[] = [{ k: 'h', schema: 'code-graph-trace/1', lang, clock: 'ns', pid: 1 }];
  if (!numbered) called.forEach((e, id) => out.push({ k: 'f', id, file: e.def!.file, line: e.def!.line, name: e.name, q: e.qname.split('.').slice(-2).join('.') }));
  const threads = [0, 1, 2, 3];
  for (const id of threads) out.push({ k: 't', id, name: `thread ${id}`, t: id });
  const depth = 8;
  let t = 10;
  for (let c = 0; c < CALLS; c += depth) {
    const th = threads[(c / depth) % threads.length];
    const fn = (d: number) => (c + d * 5) % called.length;
    for (let d = 0; d < depth; d++) out.push(numbered ? ['c', (t += 100), th, fn(d), '0x7f00', [['v', 'i', String(c)]]] : ['c', (t += 100), th, fn(d), [['v', 'i', String(c)]]]);
    for (let d = depth - 1; d >= 0; d--) out.push(['r', (t += 100), th, fn(d), ['i', String(d)]]);
  }
  out.push({ k: 'end', t, exit: 0, events: 2 * CALLS, dropped: 0 });
  const functions = numbered ? new FunctionTable(called.map((e) => ({ id: e.id, name: e.qname, file: e.def!.file, line: e.def!.line }))) : undefined;
  return { text: out.map((r) => JSON.stringify(r)).join('\n'), functions };
}
