/**
 * C and C++ compilers (gcc, clang and what is called like them): what they are called with for each of the two
 * languages, and what they print. For the compile check and the builds of Run & Trace. Node-only.
 */
import * as path from 'path';
import type { LangOf } from '../../shared/langs';
import type { Diagnostic } from '../analysis/model';
import { relativeTo } from '../paths';
import { isMissingHeaderMessage } from './buildflags';
import type { Toolchain } from './verify';

/** What differs between the languages where CodeGraph calls a compiler with a command of its own. */
export interface CompiledAs {
  /** The language as its people write it. */
  name: string;
  /** Which compiler of the toolchain, and the setting naming it (`codeGraph.verify.cc`). */
  compiler: 'cc' | 'cxx';
  /** What `-x` calls it. */
  x: 'c' | 'c++';
  /** The standard, when the project says nothing. */
  std: string;
}

export const COMPILED_AS: Readonly<Record<LangOf<'cc'>, CompiledAs>> = {
  c: { name: 'C', compiler: 'cc', x: 'c', std: '-std=gnu11' },
  cpp: { name: 'C++', compiler: 'cxx', x: 'c++', std: '-std=c++17' },
};

/** A compiler for the runtimes' C sources: the C compiler, or the C++ one told that they are C. */
export function cCompiler(tc: Toolchain): { cmd: string; flags: string[] } | undefined {
  if (tc.cc) return { cmd: tc.cc, flags: [] };
  return tc.cxx ? { cmd: tc.cxx, flags: ['-x', COMPILED_AS.c.x] } : undefined;
}

export function diagFlags(kind: 'gcc' | 'clang' | undefined): string[] {
  return kind === 'clang' ? ['-fno-color-diagnostics', '-ferror-limit=8'] : ['-fdiagnostics-color=never', '-fmax-errors=8'];
}

/** Turn a real compile command into a syntax-only check. */
export function syntaxOnly(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '-MF' || a === '-MT' || a === '-MQ') {
      i++;
      continue;
    }
    if (a === '-c' || /^-M{1,2}D?$/.test(a) || a === '-MP' || /^-o[./\w]/.test(a) && !/^-o(bjc|penmp)/.test(a)) continue;
    out.push(a);
  }
  out.push('-fsyntax-only');
  return out;
}

/** A problem as gcc and clang print it: file, line, column, how bad, the text. */
export const DIAG = /^((?:[A-Za-z]:)?[^:\n]+):(\d+):(?:(\d+):)?\s+(fatal error|error|warning):\s+(\S.*|)$/;

/** A diagnostic in a file outside the workspace (a library's header), with the workspace line that includes it. */
export interface ElsewhereDiagnostic {
  /** Absolute path of the outside file. */
  file: string;
  line: number;
  severity: Diagnostic['severity'];
  message: string;
  /** The nearest #include in the workspace that leads to it, when the compiler printed the include chain. */
  via?: { file: string; line: number; col?: number };
}

const INCLUDED_FROM = /^(?:In file included from|from)\s+((?:[A-Za-z]:)?[^:\s][^:\n]*):(\d+)(?::(\d+))?[:,]$/;

/**
 * gcc / clang diagnostics → workspace-relative Diagnostics. Diagnostics in files outside the workspace come back
 * apart (`elsewhere`), each with the workspace #include that leads to it, read from the include chain the compiler
 * prints before it: gcc lists it innermost first (`In file included from a.h:3,` then `from b.cpp:5:`), clang
 * outermost first (one `In file included from` line each).
 */
export function parseCompilerOutput(
  text: string,
  cwd: string,
  root: string,
  source: Diagnostic['source'] = 'compiler',
  relOf: (abs: string) => string | undefined = relativeTo(root),
): { diags: Diagnostic[]; elsewhere: ElsewhereDiagnostic[] } {
  const diags: Diagnostic[] = [];
  const elsewhere: ElsewhereDiagnostic[] = [];
  let chain: { abs: string; line: number; col?: number }[] = [];
  let gccOrder = false;
  let lastWasChain = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const inc = INCLUDED_FROM.exec(line);
    if (inc) {
      if (line.startsWith('from')) gccOrder = true; // gcc's continuation lines
      else if (!lastWasChain || gccOrder) {
        chain = [];
        gccOrder = false;
      }
      chain.push({ abs: path.resolve(cwd, inc[1]), line: Number(inc[2]), col: inc[3] ? Number(inc[3]) : undefined });
      lastWasChain = true;
      continue;
    }
    lastWasChain = false;
    const m = DIAG.exec(line);
    if (!m) continue;
    const abs = path.resolve(cwd, m[1]);
    const rel = relOf(abs);
    const severity: Diagnostic['severity'] = m[4] === 'warning' ? 'warning' : 'error';
    if (!rel) {
      const innermostFirst = gccOrder ? chain : [...chain].reverse();
      let via: ElsewhereDiagnostic['via'];
      for (const c of innermostFirst) {
        const r = relOf(c.abs);
        if (r) {
          via = { file: r, line: c.line, col: c.col };
          break;
        }
      }
      elsewhere.push({ file: abs, line: Number(m[2]), severity, message: m[5].trim(), via });
    } else {
      diags.push({ file: rel, line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined, severity, source, message: m[5].trim() });
    }
    chain = [];
    gccOrder = false;
  }
  return { diags, elsewhere };
}

/**
 * Errors in outside files, put on the workspace line that includes them. A header the outside file includes that is
 * not found is a warning when the command was CodeGraph's own (`exact` false): the real build gives the folder that
 * holds it some way CodeGraph did not read, so it says nothing about the workspace's code; with the build's own command
 * the build fails the same way, and it stays an error.
 */
export function placeElsewhere(list: ElsewhereDiagnostic[], o: { exact: boolean; source?: Diagnostic['source'] }): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const e of list) {
    if (e.severity !== 'error' || !e.via) continue;
    const missing = isMissingHeaderMessage(e.message);
    const where = `${e.file}:${e.line}`;
    const message =
      missing && !o.exact
        ? `${where}: ${e.message} — a header of a library included here needs a header that is not in any folder the compiler searches, a folder below them, or pkg-config on this machine; the build that compiles it gives that folder some way CodeGraph does not read (add it to codeGraph.verify.extraFlags, or give the project a compile_commands.json). The rest of this file was not checked`
        : `${where}: ${e.message} (in a file included here)`;
    out.push({ file: e.via.file, line: e.via.line, col: e.via.col, severity: missing && !o.exact ? 'warning' : 'error', source: o.source ?? 'compiler', message });
  }
  return out;
}

/** GNU ld / lld / ld64 undefined symbols. */
export function parseLinkerErrors(text: string): string[] {
  const syms = new Set<string>();
  for (const m of text.matchAll(/undefined reference to [`'‘]([^'’`]+)['’`]/g)) syms.add(m[1]);
  for (const m of text.matchAll(/undefined symbol: (.+)$/gm)) syms.add(m[1].trim());
  for (const m of text.matchAll(/^[ \t]*"(.+?)", referenced from:/gm)) syms.add(m[1].replace(/^_/, ''));
  return [...syms];
}
