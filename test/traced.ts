/** Programs written by a test, run and traced as Run & Trace does. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { findEntries, runAndTrace, type RunInput, type RunResult } from '../src/core/runtime/runner';
import { tc } from './toolchain';

export const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
export const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `cc-test-${name}-`));

/** The program `text`, in a folder of its own, analyzed and run. */
export async function traced(name: string, file: string, text: string, extra: Partial<RunInput> = {}): Promise<{ r: RunResult; g: CodeGraph }> {
  const dir = tmp(name);
  fs.writeFileSync(path.join(dir, file), text);
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const g = await session.analyze(files);
  const entry = findEntries(g)[0];
  assert.ok(entry, `entry point in ${file}`);
  const r = await runAndTrace({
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
    workDir: tmp(`${name}-run`),
    parsers: () => loadParsers(WASM),
    timeoutMs: 20000,
    maxEvents: 200000,
    values: true,
    ...extra,
  });
  assert.ok(r.ok, `${file} ran: ${r.notes.join('; ')}\n${r.output}`);
  return { r, g };
}
