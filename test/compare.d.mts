// The types of compare.mjs, for the test that imports it (test/compare.test.ts).

/** One measurement judged. */
export interface Judged {
  name: string;
  status: 'ok' | 'new' | 'slower' | 'broken' | 'over';
}

export const ROUNDS: number;
export const LEAST: (runs: number[]) => number;
export function judge(measured: { name: string; unit: string; before: number[]; after: number[]; ratio: number; slack: number; most?: number; says?: (runs: number[]) => number; errors?: string[] }): Judged;
export function settled(measure: () => void | Promise<void>, judged: () => Judged[]): Promise<Judged[]>;
