// Cases of codegraph/lang-branch (test/lint-rules.test.ts). A line the rule must report ends in the marker below;
// every other line is one it must leave alone.
type Lang = 'c' | 'cpp' | 'python';

interface Unit {
  lang: Lang;
  file: string;
}

export const extensionOf = (lang: Lang): string => (lang === 'python' ? '.py' : '.c'); // reported

export const isNative = (u: Unit): boolean => u.lang !== 'python'; // reported

export const isCpp = (u: Unit): boolean => 'cpp' == u.lang; // reported

const EXTENSION: Record<Lang, string> = { c: '.c', cpp: '.cpp', python: '.py' };

export const extensionByTable = (lang: Lang): string => EXTENSION[lang];

export function compilerOf(lang: Lang): string {
  switch (lang) {
    case 'c':
      return 'cc';
    case 'cpp':
      return 'c++';
    case 'python':
      return 'python3';
  }
}

export const sameLanguage = (a: Unit, b: Unit): boolean => a.lang === b.lang;

export const isPythonTool = (tool: string): boolean => tool === 'python';
