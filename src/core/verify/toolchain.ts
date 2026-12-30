/** The compilers and the interpreter that this machine has: the compile check and Run & Trace use the same. Node-only. */
// oxlint-disable-next-line eslint/no-restricted-imports -- asked once a session which tools there are, by tests before they begin
import { spawnSync } from 'child_process';
import { inEnglish } from '../exec';

export interface Toolchain {
  cc?: string;
  cxx?: string;
  python?: string;
  ccKind?: 'gcc' | 'clang';
  cxxKind?: 'gcc' | 'clang';
}

function probe(cmd: string): string | undefined {
  try {
    const r = spawnSync(cmd, ['--version'], { env: inEnglish(process.env), encoding: 'utf8', timeout: 8000, windowsHide: true });
    return r.status === 0 ? `${r.stdout ?? ''}${r.stderr ?? ''}` : undefined;
  } catch {
    return undefined;
  }
}

/** Find a C compiler, a C++ compiler and Python 3 (user settings first). */
export function detectToolchain(pref: { cc?: string; cxx?: string; python?: string } = {}): Toolchain {
  const pick = (cands: (string | undefined)[]) => {
    for (const c of cands) {
      if (!c) continue;
      const out = probe(c);
      if (out) return { cmd: c, kind: (/clang/i.test(out) ? 'clang' : 'gcc') as 'gcc' | 'clang' };
    }
    return undefined;
  };
  const cxx = pick([pref.cxx, 'g++', 'clang++', 'c++']);
  const cc = pick([pref.cc, 'gcc', 'clang', 'cc']);
  let python: string | undefined;
  for (const c of [pref.python, 'python3', 'python']) {
    if (c && /Python 3/.test(probe(c) ?? '')) {
      python = c;
      break;
    }
  }
  return { cc: cc?.cmd, ccKind: cc?.kind, cxx: cxx?.cmd, cxxKind: cxx?.kind, python };
}
