/** Python: compile() of every file, and pyflakes' undefined names if it is installed, by the interpreter that runs the project. */
import type { Diagnostic } from '../../analysis/model';
import { digestOf } from '../../digest';
import { run, type Ran } from '../../exec';
import { PROCESSES, several } from '../../several';
import type { Checker, FileOf } from './checker';

/** So many files are given to an interpreter at once: it takes longer to start than to check a few. */
const BATCH = 100;
/** An interpreter has at least this long for them. */
const LEAST_MS = 120_000;

type File = FileOf<'py'>;

export const pythonChecker: Checker<'py', null> = {
  units: (files) => [...files],
  async begin(_units, c) {
    const { python, notes } = await whichPython();
    return {
      as: (f) => python && digestOf([python, f.abs]),
      notes: () => notes,
      async check(due) {
        const batches: File[][] = [];
        for (let i = 0; i < due.length; i += BATCH) batches.push(due.slice(i, i + BATCH));
        let works = true;
        await several(batches, PROCESSES, async (batch) => void (works = (await checkAll(batch)) && works), () => works && c.wanted());
      },
    };

    /** The interpreter with all it checks by, as it says itself. */
    async function whichPython(): Promise<{ python?: string; notes: string[] }> {
      const { python } = c.toolchain;
      if (!python) return { notes: ['no Python 3 interpreter found (set codeGraph.verify.python)'] };
      const r = await c.answers.ask(python, ['-I', '-c', WHO], { cwd: c.root, signal: c.signal });
      return r.code === 0 ? { python: `${python} ${r.stdout}`, notes: [] } : { notes: [why(r)] };
    }

    /** Checks files one after the other; false when the interpreter cannot. */
    async function checkAll(files: readonly File[]): Promise<boolean> {
      let left = files;
      while (left.length && !c.signal.aborted) {
        const began = Date.now();
        const timeoutMs = Math.max(c.timeoutMs, LEAST_MS);
        const r = await run(c.toolchain.python!, ['-I', '-c', CHECK], { cwd: c.root, timeoutMs, signal: c.signal, behind: true, input: left.map((f) => f.abs).join('\0') });
        const [begun, ...lines] = r.stdout.split('\n').slice(0, -1);
        if (begun === undefined) {
          if (!c.signal.aborted) c.note(why(r));
          return false;
        }
        const found = (f: File, problems: Diagnostic[]) => c.found(f, { problems, began, read: [f.abs], own: null });
        lines.forEach((line, i) => {
          // (nothing: it is not there any more)
          const problems = JSON.parse(line) as [line: number, col: number, message: string][] | null;
          if (problems) found(left[i], problems.map(([at, col, message]) => ({ file: left[i].rel, line: at, col: col || undefined, severity: 'error', source: 'python', message })));
        });
        left = left.slice(lines.length);
        // (it is over, or what was said was more than is read of a tool at once)
        if (!left.length || c.signal.aborted || (r.code === 0 && lines.length)) continue;
        // the interpreter itself ended while it checked this file: the others go on without it
        const ended = r.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : 'ended the interpreter';
        found(left[0], [{ file: left[0].rel, line: 1, severity: r.timedOut ? 'warning' : 'error', source: 'python', message: `compile check ${ended}` }]);
        left = left.slice(1);
      }
      return true;
    }
  },
};

const why = (r: Ran): string => (r.error ? `python: ${r.error}` : `python check failed: ${r.stderr.split('\n').slice(-3).join(' ').trim()}`);

/** What the interpreter is, and the pyflakes it would use: another one finds other problems. */
const WHO = String.raw`
import os, sys
from importlib.util import find_spec
print(sys.version, sys.executable)
try:
    p = find_spec('pyflakes').origin
    print(p, os.stat(p).st_mtime, os.stat(p).st_size)
except Exception:
    pass
`;

/** Says that it has begun, then a line for each file as soon as it is checked: its problems, or null where there is none. */
const CHECK = String.raw`
import sys, json
paths = sys.stdin.buffer.read().decode('utf-8', 'surrogateescape').split('\0')
try:
    from pyflakes import api as _api, messages as _M
    class _R:
        def __init__(self): self.out = []
        def unexpectedError(self, *a): pass
        def syntaxError(self, *a): pass
        def flake(self, m): self.out.append(m)
    _KINDS = (_M.UndefinedName, _M.UndefinedLocal, _M.UndefinedExport)
except Exception:
    _api = None
def problems(p):
    try:
        with open(p, 'rb') as f:
            src = f.read()
    except OSError:
        return None
    try:
        compile(src, p, 'exec', dont_inherit=True)
    except SyntaxError as e:
        return [[e.lineno or 1, e.offset or 0, type(e).__name__ + ': ' + str(e.msg)]]
    except Exception as e:
        return [[1, 0, type(e).__name__ + ': ' + str(e)]]
    if _api is None:
        return []
    r = _R()
    try:
        _api.check(src.decode('utf-8', 'replace'), p, r)
    except Exception:
        pass
    return [[m.lineno, getattr(m, 'col', 0) + 1, (m.message % m.message_args) + ' (pyflakes)'] for m in r.out if isinstance(m, _KINDS)]
print('begun', flush=True)
for p in paths:
    print(json.dumps(problems(p)), flush=True)
`;
