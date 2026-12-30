/**
 * What the compile check (checks.ts) asks of a family of languages: its files checked by their own compiler or
 * interpreter. What was found in a file is kept as long as the same would be found again, so a checker also says what a
 * file is checked with (`Checking.as`) and what was read for it (`Found`). A new family: a checker in a file of its own
 * here, listed in checks.ts.
 */
import type { Family, LangOf } from '../../../shared/langs';
import type { SourceFile } from '../../analysis/analyze';
import type { Diagnostic } from '../../analysis/model';
import type { ToolAnswers } from '../../exec';
import type { CheckInput } from '../checks';

/** A source file whose language is one of the family's. */
export type FileOf<F extends Family> = SourceFile & { lang: LangOf<F> };

/** The check a checker takes part in: what it was asked, and where it says what it found. */
export interface Check<F extends Family, Own> extends Omit<CheckInput, 'again' | 'onProgress'> {
  signal: AbortSignal;
  timeoutMs: number;
  /** Absolute path, as a tool writes it → graph path. */
  relOf: (abs: string) => string | undefined;
  /** What tools said of themselves before. */
  answers: ToolAnswers;
  /** Whether more units are to be begun: those that are under way are checked to their end, unless the check is stopped (`signal`). */
  wanted(): boolean;
  /** A unit was checked. One that nothing is said of could not be, and is due again the next time. */
  found(unit: FileOf<F>, found: Found<Own>): void;
  /** Why units could not be checked this time. */
  note(text: string): void;
}

/** What came of checking a unit. */
export interface Found<Own> {
  /** Its problems, which may be in other files (a header). */
  problems: Diagnostic[];
  /** When the unit began to be read, and the files and folders that were: once one has changed, it is checked again. */
  began: number;
  read: Iterable<string>;
  /** Where there was no file, though one was looked for: once there is, the unit is checked again. */
  missed?: Iterable<string>;
  /** It may be another matter if it is only tried again: so it is, the next time. */
  unsure?: boolean;
  /** What the checker has to remember of it: plain data. */
  own: Own;
}

/** `Own`: what the checker remembers of a unit, for its notes and for what the unit is checked with. */
export interface Checker<F extends Family, Own = unknown> {
  /** The files it is run on; the rest are checked with them (a C header with the sources including it). */
  units(files: readonly FileOf<F>[]): FileOf<F>[];
  /** These are the units there are, some of which are due. */
  begin(units: readonly FileOf<F>[], c: Check<F, Own>): Promise<Checking<F, Own>>;
}

export interface Checking<F extends Family, Own = unknown> {
  /**
   * What a unit is checked with, in a few letters: the command, the version of the tool. With `own`, what else counts
   * for it since that was found. Undefined when there is nothing to check it with.
   */
  as(unit: FileOf<F>, own?: Own): string | undefined;
  /** Checks these units, as long as more are `wanted`, and says what it found in each (`Check.found`). */
  check(due: readonly FileOf<F>[]): Promise<void>;
  /** What the user should know of how the units were checked, by what is remembered of each. */
  notes(own: readonly Own[]): string[];
}
