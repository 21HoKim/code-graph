/**
 * Golden snapshots: what CodeGraph finds in every example, and what a run of the deterministic ones records, kept as
 * sorted text in test/golden/. A change anywhere in analysis or tracing fails here first; when the change is meant,
 * the snapshots are rewritten and the pull request shows exactly what moved:
 *
 *   UPDATE_GOLDEN=1 npm test
 *
 * Only what stays the same from run to run is written: no timestamps, durations, absolute paths or counts that
 * depend on timing.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import type { RunTrace } from '../src/core/runtime/trace';
import { ALL_LANGS, type Lang } from '../src/shared/langs';
import { noToolchain, tc } from './toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const GOLDEN = path.join(ROOT, 'test', 'golden');
const UPDATE = process.env.UPDATE_GOLDEN === '1';

/** Every example folder: the programs (examples/<lang>/<name>) and the feature folders (examples/<lang>/features/*). */
function exampleDirs(): string[] {
  const out: string[] = [];
  const base = path.join(ROOT, 'examples');
  for (const lang of fs.readdirSync(base).sort()) {
    const dir = path.join(base, lang);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      if (!fs.statSync(p).isDirectory()) continue;
      if (name === 'features') for (const f of fs.readdirSync(p).sort()) out.push(path.join(p, f));
      else out.push(p);
    }
  }
  return out.filter((d) => fs.statSync(d).isDirectory());
}

/** The programs of examples/<lang>/ whose run is the same every time (no timers, no input): their trace summary is a snapshot too. */
const TRACED: Readonly<Record<Lang, readonly string[]>> = {
  c: ['ringbuf', 'features/trace'],
  cpp: ['router', 'features/trace'],
  python: ['features/trace'],
};

const rel = (dir: string) => path.relative(ROOT, dir).split(path.sep).join('/');
const fileOf = (kind: 'analysis' | 'trace', dir: string) => path.join(GOLDEN, kind, rel(dir).replace(/^examples\//, '').replace(/\//g, '__') + '.txt');

/** JSON with sorted keys, so the text does not depend on the order fields were set in. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x,
  );
}

function header(title: string): string[] {
  return [`# ${title}`, '# Written by test/golden.test.ts. After an intended change: UPDATE_GOLDEN=1 npm test', ''];
}

/** The graph as sorted lines: files, stats, every entity and every relation with all their fields. */
function graphText(dir: string, g: CodeGraph): string {
  const label = new Map<string, string>();
  for (const e of g.entities) label.set(e.id, `${e.kind} ${e.qname}`);
  for (const f of g.files) label.set(f.id, `file ${f.path}`);
  for (const ep of g.outside ?? []) label.set(ep.id, `outside ${ep.label}`);
  const name = (id: string | undefined) => (id ? (label.get(id) ?? id) : '-');
  const { parseMs: _p, linkMs: _l, ...stats } = g.stats as unknown as Record<string, unknown>;
  const files = g.files.map((f) => `${f.path} ${f.lang} ${f.lines}${f.names ? ' names=' + stable(f.names) : ''}`).sort();
  const entities = g.entities
    .map((e) => {
      const { id: _id, kind, qname, parent, ...rest } = e as unknown as Record<string, unknown> & { kind: string; qname: string; parent?: string };
      return `${kind} ${qname}${parent ? `  in ${name(parent)}` : ''}  ${stable(rest)}`;
    })
    .sort();
  const relations = g.relations
    .map((r) => {
      const { id: _id, kind, from, to, ...rest } = r as unknown as Record<string, unknown> & { kind: string; from: string; to: string };
      return `${kind}  ${name(from)}  ->  ${name(to)}  ${stable(rest)}`;
    })
    .sort();
  return [
    ...header(`${rel(dir)}: analysis`),
    '[stats]',
    stable(stats),
    '',
    `[files] ${files.length}`,
    ...files,
    '',
    `[entities] ${entities.length}`,
    ...entities,
    '',
    `[relations] ${relations.length}`,
    ...relations,
    '',
    ...(g.outside?.length
      ? [`[outside] ${g.outside.length}`, ...g.outside.map(({ id: _id, label: l, ...rest }) => `${l}  ${stable(rest)}`).sort(), '']
      : []),
  ].join('\n');
}

/** What a run did, without its timing: exit code, the functions that ran, who called whom, the threads and who started them. */
function traceText(dir: string, tr: RunTrace): string {
  const fn = (i: number | undefined) => (i === undefined || i < 0 ? '?' : (tr.fns[i]?.name ?? '?'));
  const ran = new Set<string>();
  const calls = new Set<string>();
  for (let i = 0; i < tr.spans.fn.length; i++) {
    ran.add(fn(tr.spans.fn[i]));
    const p = tr.spans.parent[i];
    if (p >= 0) calls.add(`${fn(tr.spans.fn[p])} -> ${fn(tr.spans.fn[i])}`);
  }
  const threads = tr.threads;
  const byId = new Map(threads.map((t) => [t.id, t]));
  const threadLines = threads
    .map((t) => {
      const parent = t.parent === undefined ? '-' : byId.get(t.parent)?.entry !== undefined ? fn(byId.get(t.parent)!.entry) : 'main thread';
      return `${t.entry !== undefined ? fn(t.entry) : 'main thread'}  started by  ${parent}`;
    })
    .sort();
  return [
    ...header(`${rel(dir)}: run trace (deterministic program)`),
    `[exit] ${tr.exit?.code ?? '?'}${tr.truncated ? ' truncated' : ''}`,
    '',
    `[ran] ${ran.size}`,
    ...[...ran].sort(),
    '',
    `[calls] ${calls.size}`,
    ...[...calls].sort(),
    '',
    `[threads] ${threadLines.length}`,
    ...threadLines,
    '',
  ].join('\n');
}

async function analyzeDir(dir: string): Promise<{ g: CodeGraph; session: AnalysisSession; files: ReturnType<typeof walk>['files'] }> {
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  return { g: await session.analyze(files), session, files };
}

/** Compares with the snapshot; with UPDATE_GOLDEN=1 rewrites it instead. */
function check(file: string, actual: string): void {
  if (UPDATE) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== actual) fs.writeFileSync(file, actual);
    return;
  }
  const shown = path.relative(ROOT, file);
  assert.ok(fs.existsSync(file), `${shown} is missing — run UPDATE_GOLDEN=1 npm test and commit it`);
  // a checkout may turn the snapshots' line ends into CRLF (git on Windows): the lines are what is compared
  const expected = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (expected === actual) return;
  const want = new Set(expected.split('\n'));
  const got = new Set(actual.split('\n'));
  const gone = [...want].filter((l) => !got.has(l)).slice(0, 15);
  const added = [...got].filter((l) => !want.has(l)).slice(0, 15);
  assert.fail(
    `${shown} changed. If this is intended, run UPDATE_GOLDEN=1 npm test and commit the snapshot.\n` +
      gone.map((l) => `- ${l}`).join('\n') +
      '\n' +
      added.map((l) => `+ ${l}`).join('\n'),
  );
}

describe('golden: analysis of every example', () => {
  for (const dir of exampleDirs()) {
    it(rel(dir), async () => {
      const { g } = await analyzeDir(dir);
      check(fileOf('analysis', dir), graphText(dir, g));
    });
  }
});

describe('golden: runs of the deterministic examples', () => {
  for (const [lang, dir] of ALL_LANGS.flatMap((l) => TRACED[l].map((name) => [l, path.join(ROOT, 'examples', l, name)] as const))) {
    it(rel(dir), { skip: noToolchain(lang) }, async () => {
      const { g, session, files } = await analyzeDir(dir);
      const entry = findEntries(g)[0];
      assert.ok(entry, `entry point in ${rel(dir)}`);
      const res = await runAndTrace({
        root: dir,
        graph: g,
        files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: g.files.find((x) => x.path === f.rel)!.lang })),
        entry,
        args: [],
        toolchain: tc,
        includePaths: session.includePaths,
        buildFlags: [],
        linkFlags: [],
        runtimeDir: path.join(ROOT, 'runtime'),
        workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cc-golden-')),
        cacheDir: CACHE,
        parsers: () => loadParsers(WASM),
        timeoutMs: 20000,
        maxEvents: 200000,
        values: true,
      });
      assert.ok(res.trace, res.notes.join('\n'));
      check(fileOf('trace', dir), traceText(dir, res.trace!));
    });
  }
});
