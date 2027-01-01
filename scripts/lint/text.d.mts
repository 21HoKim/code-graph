// The types of text.mjs, for the test that imports it (test/lint-text.test.ts).

export interface Found {
  line: number;
  message: string;
}

export function bareExcuses(file: string, text: string): Found[];
export function privateIn(text: string, words?: readonly string[]): Found[];
export function titleProblem(title: string): string | undefined;
export function wordsOf(text: string): string[];
