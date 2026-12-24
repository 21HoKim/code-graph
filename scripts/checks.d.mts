// The types of checks.mjs, for the test that imports it (test/checks.test.ts).

/** What a check came to: passed, failed, or a note on why this machine cannot run it. */
export type Outcome = boolean | string;

export interface Check {
  name: string;
  /** The jobs of the workflows that run it. */
  jobs: string[];
  /** Whether a changed file calls for it; every change does without it. */
  of?: (file: string) => boolean;
}

export const CHECKS: readonly Check[];
export function calledFor(files: readonly string[] | undefined): Check[];
export function runChecks(
  checks: readonly { name: string; run: (machine: object) => Outcome | Promise<Outcome> }[],
  machine: object,
  opts: { logs: string; passed: Readonly<Record<string, string>>; note: (check: string, outcome: string) => void },
): Promise<boolean>;
