// The types of baseline.mjs, for the tests that import it (test/lint-rules.test.ts).

/** A finding of a lint rule: the rule as .oxlintrc.json writes it, the file relative to the repository. */
export interface Finding {
  rule: string;
  file: string;
  line: number;
  column: number;
  message: string;
  help?: string;
}

/** The baseline file: a note to its reader, and the counts per rule and file. */
export interface BaselineJson {
  $comment?: string;
  [rule: string]: Readonly<Record<string, number>> | string | undefined;
}

export interface Grown {
  rule: string;
  file: string;
  count: number;
  allowed: number;
  findings: Finding[];
}

export interface Shrunk {
  rule: string;
  file: string;
  count: number;
  allowed: number;
}

export function countFindings(findings: readonly Finding[]): Map<string, Map<string, number>>;
export function baselineCounts(json: BaselineJson): Map<string, Map<string, number>>;
export function compare(findings: readonly Finding[], json: BaselineJson): { grown: Grown[]; shrunk: Shrunk[] };
export function lowered(json: BaselineJson, findings: readonly Finding[]): BaselineJson;
export function withRule(json: BaselineJson, findings: readonly Finding[], rule: string): BaselineJson | undefined;
