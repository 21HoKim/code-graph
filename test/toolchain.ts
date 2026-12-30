/** What this machine has to build, run and check the tests' programs, per language. */
import type { Diagnostic, VerifyInfo } from '../src/core/analysis/model';
import { CompileChecks, type CheckInput } from '../src/core/verify/checks';
import type { CompileCommand } from '../src/core/verify/compiledb';
import { detectToolchain } from '../src/core/verify/toolchain';
import { LANGS, type Lang } from '../src/shared/langs';

export const tc = detectToolchain();

/** What builds a language's programs, or runs them where nothing is built. */
export const TOOL: Readonly<Record<Lang, string | undefined>> = { c: tc.cc, cpp: tc.cxx, python: tc.python };

/** The name of a source file in a language: `main.c`, `main.cpp`, `main.py`. */
export const sourceName = (base: string, lang: Lang): string => `${base}.${LANGS[lang].files.source?.[0]}`;

/** Why programs of `lang` cannot run here, for a test's `skip`; false where they can. */
export const noToolchain = (lang: Lang): string | false => !TOOL[lang] && `no ${LANGS[lang].name} toolchain`;

/** What the compile check finds in files of which nothing is known yet. */
export async function checkFiles({ compileCommands, ...o }: Omit<CheckInput, 'compileCommands'> & { compileCommands?: readonly CompileCommand[] }): Promise<VerifyInfo & { diagnostics: Diagnostic[] }> {
  const { diagnostics, info } = await new CompileChecks().check({ ...o, compileCommands: async () => compileCommands });
  return { diagnostics, ...info };
}
