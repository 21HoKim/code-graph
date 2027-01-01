// Cases of codegraph/file-ending (test/lint-rules.test.ts). A line the rule must report ends in the marker below;
// every other line is one it must leave alone.
declare function roleOf(path: string): 'source' | 'header' | undefined;
declare const vscode: { watch(glob: string): void };
declare const SOURCE_ENDINGS: readonly string[];

// a regular expression that finds a language's files

export const isSource = (f: string): boolean => /\.(c|cc|cpp|cxx|py)$/i.test(f); // reported

export const isHeader = (f: string): boolean => f.match(/\.h(pp|h)?$/) !== null; // reported

export const included = (line: string): boolean => /"[^"]+\.h"/.test(line); // reported

export const location = (line: string): boolean => /^\S+\.py:\d+/.test(line); // reported

export const isPackage = (f: string): boolean => /(^|\/)__init__\.py$/.test(f); // reported

// a text that is an ending, a pattern with one, or a file only one language knows

export const isPython = (f: string): boolean => f.endsWith('.py'); // reported

export const watchHeaders = (): void => vscode.watch('**/*.h'); // reported

export const watchNative = (): void => vscode.watch('**/*.{c,h,cpp}'); // reported

export const packageOf = (dir: string): string => dir + '/__init__.py'; // reported

// what the rule leaves alone

export const isHeaderByTable = (f: string): boolean => roleOf(f) === 'header';

export const watchSources = (): void => vscode.watch(`**/*.{${SOURCE_ENDINGS.join(',')}}`);

/** Other files, any ending, letters without a dot before them. */
export const isObject = (f: string): boolean => /\.(o|obj|a|so|dylib)$/.test(f);
export const isDocument = (f: string): boolean => /\.(md|txt)$/.test(f) || f.endsWith('.json') || f.endsWith('*.md');
export const stem = (f: string): string => f.replace(/\.[^./]+$/, '');
export const isUnsigned = (n: string): boolean => /^\d+[uUlLcCpPhH]*$/.test(n);

/** One certain file. */
export const tracer = 'cg_tracer.py';
export const example = ['src/main.cpp', 'app/main.py'];

/** Words and names with a dot in them. */
export const isCall = (s: string): boolean => s === 'py.call' || s === 'a.c.d';
