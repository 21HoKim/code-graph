// Cases of codegraph/lang-branch in a file named after a language: it is about that one and may write its name, but
// decides by none.
declare function pieces(text: string, lang: string): string[];

const LANG = 'python';

export const tokens = (text: string): string[] => pieces(text, 'python');

export const entry = (file: string): { lang: string; file: string } => ({ lang: 'python', file });

export const own = (e: { lang: string }): boolean => e.lang === LANG;

export const other = (e: { lang: string }): boolean => e.lang !== 'python'; // reported in the tests too

export type Some = 'cpp' | 'python'; // reported
