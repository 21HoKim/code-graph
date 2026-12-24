// Cases of codegraph/lang-branch (test/lint-rules.test.ts). A line the rule must report ends in one of the markers
// below; every other line is one it must leave alone. `in the tests too`: also with `{ "only": "branches" }`.
type Row = { separator: string; comment: string };
type Lang = keyof typeof LANGS;
type Family = 'one' | 'other';
type LangOf<F> = F extends 'cc' ? Exclude<Lang, never> : never;

interface Unit {
  lang: Lang;
  family: Family;
  file: string;
}

declare const LANGS: Record<'x' | 'y', Row>;
declare const settings: Map<string, string>;
declare const languages: Map<string, string>;
declare const path: { join(...parts: string[]): string };
declare const hooked: Set<string>;
declare function closing(text: string, at: number, lang: string): number;
declare function langOf(file: string): string;
declare function ofFamily(units: readonly Unit[], family: string): Unit[];
declare class Checker {
  constructor(lang: string);
}

// compared with a name

export const commentOf = (lang: string): string => (lang === 'python' ? '#' : '//'); // reported in the tests too

export const isNative = (u: { lang: string }): boolean => u.lang !== 'python'; // reported in the tests too

export const isCpp = (u: { lang?: string }): boolean => 'cpp' == u.lang!; // reported in the tests too

export const isC = (file: string): boolean => langOf(file) === 'c'; // reported in the tests too

export const nativeFamily = (u: { family?: string }): boolean => u?.family === 'cc'; // reported in the tests too

export const kept = (byId: { langs: string[] }, i: number): boolean => byId.langs[i] !== 'c'; // reported in the tests too

export const isPythonTool = (tool: string): boolean => tool === 'python'; // reported in the tests too

// looked for among some

export const hasHeaders = (u: Unit & { lang: string }): boolean => ['c', 'cpp'].includes(u.lang); // reported in the tests too

export const stops = (lang: string): boolean => new Set(['c', 'cpp', 'python']).has(lang); // reported

export const withPython = (): boolean => hooked.has('python'); // reported in the tests too

const HOOK_LANGS = new Set(['c']); // reported

export const HOOKED = (lang: string): boolean => HOOK_LANGS.has(lang);

// chosen where nothing is said, or by something else

export const langOr = (u: { lang?: string }): string => u.lang ?? 'cpp'; // reported

export const parsed = (text: string, lang = 'cpp'): string => text + lang; // reported

export const guessed = (text: string): string => (text.includes('::') ? 'cpp' : 'c'); // reported

export const record = (file: string): { lang: string; file: string } => ({ lang: 'c', file }); // reported

export function closingBrace(text: string): number {
  const lang = 'c'; // reported
  return closing(text, 0, lang);
}

// handed to a function

export const closingParen = (text: string): number => closing(text, 0, 'cpp'); // reported

export const checker = new Checker('python'); // reported

export const named = languages.get('c'); // reported

// a type of some of them

export type Compiled = 'c' | 'cpp'; // reported

export type Native = Exclude<Lang | 'python', 'python'>; // reported

// what the rule leaves alone

/** The row of the language at hand. */
export const separatorOf = (u: Unit): string => LANGS[u.lang].separator;

/** A table the compiler makes complete. */
const STANDARD: Record<LangOf<'cc'>, string> = { x: '-std=gnu11', y: '-std=c++17' };
export const standardOf = (lang: Lang): string => STANDARD[lang];

/** A case for each: typescript/switch-exhaustiveness-check names a missing one. */
export function compilerOf(lang: 'c' | 'cpp' | 'python' | 'none'): string {
  switch (lang) {
    case 'c':
      return 'cc';
    case 'cpp':
      return 'c++';
    case 'python':
      return 'python3';
    case 'none':
      return '';
  }
}

export const sameLanguage = (a: Unit, b: Unit): boolean => a.lang === b.lang;

/** Code about one family says so. */
export const nativeUnits = (units: readonly Unit[]): Unit[] => ofFamily(units, 'cc');

/** A key on the keyboard, a kind of record, a word: no language. */
export const copies = (key: string): boolean => key === 'c';
export const isCall = (event: readonly unknown[]): boolean => event[0] === 'c';
export const kinds = ['c', 'r', 'x'];
export type Kind = 'c' | 'r' | 'x';
export type Source = 'compiler' | 'linker' | 'python';

/** A setting's name and a folder's. */
export const interpreter = settings.get('python') ?? 'python3';
export const examples = (root: string): string => path.join(root, 'examples', 'python');
