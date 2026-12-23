/**
 * The compile check of a workspace, its problems kept file by file, so that a save checks only the files it touches
 * again and the others keep what was found in them.
 */
import { roleOf } from '../../shared/langs';
import { push } from '../../shared/table';
import type { SourceFile } from '../analysis/analyze';
import type { CodeGraph, Diagnostic, VerifyInfo } from '../analysis/model';
import { once, verifyWorkspace, type VerifyInput } from './verify';

/** The problems of a workspace, and what was checked to find them. */
export interface Checked {
  diagnostics: Diagnostic[];
  info: VerifyInfo;
}

export class CompileChecks {
  private units = new Map<string, Diagnostic[]>();
  private info?: VerifyInfo;

  /** Checks `files`, or those of them in `only`: the problems of all of them, and what was checked this time. */
  async check(o: VerifyInput, only?: ReadonlySet<string>): Promise<Checked & { now: VerifyInfo }> {
    const files: readonly SourceFile[] = only ? o.files.filter((f) => only.has(f.rel)) : o.files;
    const { checked, notes, ms, units } = await verifyWorkspace({ ...o, files });
    o.signal?.throwIfAborted();
    const there = new Set(o.files.map((f) => f.rel));
    const again = new Set(files.map((f) => f.rel));
    for (const unit of this.units.keys()) if (!only || again.has(unit) || !there.has(unit)) this.units.delete(unit);
    for (const [unit, problems] of units) this.units.set(unit, problems);
    const now = { checked, notes, ms };
    const before = only && this.info;
    this.info = before ? { checked: { ...checked, ...before.checked }, notes: notes.length ? notes : before.notes, ms } : now;
    return { diagnostics: once([...this.units.values()].flat()), info: this.info, now };
  }
}

/** The files to check again after `saved` were: those of them that are checked by themselves, and all that include one. */
export function unitsAffectedBy(saved: readonly string[], g: CodeGraph): string[] {
  const includers = new Map<string, string[]>();
  for (const { kind, from, to } of g.relations) if (kind === 'include' && from.startsWith('f:') && to.startsWith('f:')) push(includers, to.slice(2), from.slice(2));
  const affected = new Set(saved);
  for (const file of affected) for (const by of includers.get(file) ?? []) affected.add(by);
  return [...affected].filter((f) => roleOf(f) === 'source');
}
