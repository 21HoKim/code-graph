// The types of work.mjs, for the tests that import it (test/lint-rules.test.ts).

/** What was counted (test/work.ts): per picture, how much was drawn for each thing done. */
export type Work = Record<string, Record<string, number>>;

/** scripts/lint/work.json: the counts, and a note to its reader. */
export interface WorkJson {
  $comment?: string;
  [picture: string]: Readonly<Record<string, number>> | string | undefined;
}

export interface Counted {
  picture: string;
  what: string;
  count: number | undefined;
  kept: number | undefined;
}

export function compareWork(now: Work, json: WorkJson): { grown: Counted[]; shrunk: Counted[]; fresh: Counted[] };
export function loweredWork(json: WorkJson, now: Work): WorkJson;
