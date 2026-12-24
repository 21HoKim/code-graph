// The types of work.mjs, for the tests that import it (test/lint-rules.test.ts).

/** What was counted (test/work.ts, test/host-work.ts): per picture or program, how much was done for each thing. */
export type Work = Record<string, Record<string, number>>;

/** scripts/lint/work.json: the counts, and a note to its reader. */
export interface WorkJson {
  $comment?: string;
  [of: string]: Readonly<Record<string, number>> | string | undefined;
}

export interface Counted {
  of: string;
  what: string;
  count: number | undefined;
  kept: number | undefined;
}

export function compareWork(now: Work, json: WorkJson): { grown: Counted[]; shrunk: Counted[]; fresh: Counted[] };
export function loweredWork(json: WorkJson, now: Work): WorkJson;
export function sizesOf(dir: string): Record<string, number>;
