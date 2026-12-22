/** What this machine has to build and run the tests' programs, per language. */
import { detectToolchain } from '../src/core/verify/verify';
import { LANGS, type Lang } from '../src/shared/langs';

export const tc = detectToolchain();

/** What builds a language's programs, or runs them where nothing is built. */
const TOOL: Readonly<Record<Lang, string | undefined>> = { c: tc.cc, cpp: tc.cxx, python: tc.python };

/** The name of a source file in a language: `main.c`, `main.cpp`, `main.py`. */
export const sourceName = (base: string, lang: Lang): string => `${base}.${LANGS[lang].files.source?.[0]}`;

/** Why programs of `lang` cannot run here, for a test's `skip`; false where they can. */
export const noToolchain = (lang: Lang): string | false => !TOOL[lang] && `no ${LANGS[lang].name} toolchain`;
