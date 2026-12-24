/**
 * Build verification with the real toolchain: every source file checked by its language's own compiler or interpreter
 * (checkers/), the problems with workspace-relative paths; health.ts turns them into the red overlay.
 * Node-only (child_process).
 */
// oxlint-disable-next-line eslint/no-restricted-imports -- asked once a session which tools there are, by tests before they begin
import { spawnSync } from 'child_process';
import { ALL_FAMILIES, FAMILIES, ofFamily, type Family } from '../../shared/langs';
import type { SourceFile } from '../analysis/analyze';
import type { Diagnostic, VerifyInfo } from '../analysis/model';
import { relativeTo } from '../paths';
import { ccChecker } from './checkers/cc';
import type { Check, Checker, FileOf } from './checkers/checker';
import { pythonChecker } from './checkers/python';
import type { CompileCommand } from './compiledb';

export interface Toolchain {
  cc?: string;
  cxx?: string;
  python?: string;
  ccKind?: 'gcc' | 'clang';
  cxxKind?: 'gcc' | 'clang';
}

export interface VerifyInput {
  root: string;
  files: readonly SourceFile[];
  includePaths: string[];
  toolchain: Toolchain;
  compileCommands?: CompileCommand[];
  extraFlags?: string[];
  concurrency?: number;
  timeoutMs?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Absolute path → graph path (multi-root workspaces prefix the folder name). Default: relative to root. */
  relOf?: (abs: string) => string | undefined;
}

export interface VerifyResult extends VerifyInfo {
  diagnostics: Diagnostic[];
  /** Diagnostics per checked unit (translation unit or Python file) — lets callers re-check a few units after a save. */
  units: Map<string, Diagnostic[]>;
}

const CHECKERS: { readonly [F in Family]: Checker<F> } = { cc: ccChecker, py: pythonChecker };

function probe(cmd: string): string | undefined {
  try {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return r.status === 0 ? `${r.stdout ?? ''}${r.stderr ?? ''}` : undefined;
  } catch {
    return undefined;
  }
}

/** Find a C compiler, a C++ compiler and Python 3 (user settings first). */
export function detectToolchain(pref: { cc?: string; cxx?: string; python?: string } = {}): Toolchain {
  const pick = (cands: (string | undefined)[]) => {
    for (const c of cands) {
      if (!c) continue;
      const out = probe(c);
      if (out) return { cmd: c, kind: (/clang/i.test(out) ? 'clang' : 'gcc') as 'gcc' | 'clang' };
    }
    return undefined;
  };
  const cxx = pick([pref.cxx, 'g++', 'clang++', 'c++']);
  const cc = pick([pref.cc, 'gcc', 'clang', 'cc']);
  let python: string | undefined;
  for (const c of [pref.python, 'python3', 'python']) {
    if (c && /Python 3/.test(probe(c) ?? '')) {
      python = c;
      break;
    }
  }
  return { cc: cc?.cmd, ccKind: cc?.kind, cxx: cxx?.cmd, cxxKind: cxx?.kind, python };
}

export async function verifyWorkspace(o: VerifyInput): Promise<VerifyResult> {
  const t0 = Date.now();
  const diags: Diagnostic[] = [];
  const units = new Map<string, Diagnostic[]>();
  const notes: string[] = [];
  const checked: VerifyInfo['checked'] = {};
  let total = 0;
  let done = 0;
  const c: Check = {
    ...o,
    relOf: o.relOf ?? relativeTo(o.root),
    timeoutMs: o.timeoutMs ?? 60_000,
    report(unit, problems) {
      let list = units.get(unit);
      if (!list) units.set(unit, (list = []));
      list.push(...problems);
      diags.push(...problems);
    },
    step: () => o.onProgress?.(++done, total),
    note: (text) => notes.push(text),
  };
  const plan = <F extends Family>(family: F): (() => Promise<void>) | undefined => {
    const checker: Checker<F> = CHECKERS[family];
    const mine: FileOf<F>[] = checker.units(ofFamily(o.files, family));
    if (!mine.length) return undefined;
    total += checker.steps(mine);
    return async () => {
      const n = await checker.check(mine, c);
      if (n !== undefined) checked[family] = n;
    };
  };
  const checks = ALL_FAMILIES.map((f) => plan(f));
  // one after the other: each uses the whole machine
  for (const check of checks) if (!o.signal?.aborted) await check?.();

  return { diagnostics: once(diags), units, checked, notes, ms: Date.now() - t0 };
}

/** Each problem once: all units that include a header report what is wrong in it. */
export function once(problems: readonly Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return problems.filter((d) => {
    const k = `${d.file}:${d.line}:${d.col ?? 0}:${d.severity}:${d.message}`;
    return !seen.has(k) && seen.add(k);
  });
}

/** What a check covered, in words: `12 C/C++ units, 3 Python files`. */
export function checkedText(checked: VerifyInfo['checked'], separator = ', '): string {
  const parts = ALL_FAMILIES.flatMap((f) => (checked[f] === undefined ? [] : [`${checked[f]} ${FAMILIES[f].name} ${FAMILIES[f].checks}`]));
  return parts.join(separator) || 'nothing checked';
}
