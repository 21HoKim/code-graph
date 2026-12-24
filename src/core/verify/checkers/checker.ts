/**
 * What the compile check (verify.ts) asks of a family of languages: its files checked by their own compiler or
 * interpreter, the problems reported as they come. A new family: a checker in a file of its own here, listed in
 * verify.ts.
 */
import type { Family, LangOf } from '../../../shared/langs';
import type { SourceFile } from '../../analysis/analyze';
import type { Diagnostic } from '../../analysis/model';
import type { VerifyInput } from '../verify';

/** A source file whose language is one of the family's. */
export type FileOf<F extends Family> = SourceFile & { lang: LangOf<F> };

/** The check a checker takes part in: what it was asked, and where it says what it found. */
export interface Check extends Omit<VerifyInput, 'files' | 'onProgress'> {
  timeoutMs: number;
  /** Absolute path → graph path. */
  relOf: (abs: string) => string | undefined;
  /** A unit was checked: its problems, which may be in other files (a header). Called again, it adds to them. */
  report(unit: string, problems: Diagnostic[]): void;
  /** One of the checker's steps is over. */
  step(): void;
  /** What the user should know of how the check went. */
  note(text: string): void;
}

export interface Checker<F extends Family> {
  /** The files it is run on; the rest are checked with them (a C header with the sources including it). */
  units(files: FileOf<F>[]): FileOf<F>[];
  /** How many steps checking these units takes, for the progress shown. */
  steps(units: FileOf<F>[]): number;
  /** Checks them; the number checked, or undefined when the family's tool did not do its work. */
  check(units: FileOf<F>[], c: Check): Promise<number | undefined>;
}
