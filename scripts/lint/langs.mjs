/**
 * The languages and families of src/shared/langs.ts, for the rules that look for code deciding by them: a language
 * added to the table is known to the rules at once. The table is TypeScript without imports, so its text is all it
 * takes to read it.
 */
import { transformSync } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const source = fs.readFileSync(new URL('../../src/shared/langs.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
const table = await import(`data:text/javascript,${encodeURIComponent(code)}`);

/** What code names a language or a family by (`c`, `cpp`, `python` …, `cc`, `py` …). */
export const NAMES = new Set([...table.ALL_LANGS, ...table.ALL_FAMILIES]);

/** The endings of their files, without the dot. */
export const ENDINGS = table.SOURCE_ENDINGS;

/** `text` as a regular expression that matches it alone. */
export const literally = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NAMED = new RegExp(`(?:^|[-.])(?:${[...NAMES].map(literally).join('|')})(?=[-.])`);

/** Whether a file is about one language or family, named after it: `link/python.ts`, `runners/cc.ts`, `net-cpp.ts`. */
export const aboutOne = (file) => NAMED.test(path.basename(file));
