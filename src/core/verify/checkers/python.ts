/** Python: compile() of every file in one interpreter, and pyflakes' undefined names if it is installed. */
import { run } from '../../exec';
import type { Diagnostic } from '../../analysis/model';
import type { Checker } from './checker';

export const pythonChecker: Checker<'py'> = {
  units: (files) => files,
  // one interpreter for all of them
  steps: (units) => (units.length ? 1 : 0),
  async check(units, c) {
    const { python } = c.toolchain;
    if (!python) {
      c.note('no Python 3 interpreter found (set codeGraph.verify.python)');
      return undefined;
    }
    const relOf = new Map(units.map((f) => [f.abs, f.rel]));
    const r = await run(python, ['-I', '-c', CHECK], { cwd: c.root, timeoutMs: Math.max(c.timeoutMs, 120_000), signal: c.signal, input: units.map((f) => f.abs).join('\0') });
    c.step();
    if (r.error) {
      c.note(`python: ${r.error}`);
      return undefined;
    }
    const done = r.code === 0;
    if (done) for (const f of units) c.report(f.rel, []);
    for (const line of r.stdout.split('\n')) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as { file: string; line: number; col: number; msg: string };
        const file = relOf.get(j.file) ?? c.relOf(j.file) ?? j.file;
        const d: Diagnostic = { file, line: j.line, col: j.col || undefined, severity: 'error', source: 'python', message: j.msg };
        c.report(file, [d]);
      } catch {
        /* ignore noise */
      }
    }
    if (!done) c.note(`python check failed: ${r.stderr.split('\n').slice(-3).join(' ').trim()}`);
    return done ? units.length : undefined;
  },
};

const CHECK = String.raw`
import sys, json
paths = sys.stdin.read().split('\0')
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
for p in paths:
    if not p: continue
    try:
        src = open(p, 'rb').read()
    except OSError:
        continue
    try:
        compile(src, p, 'exec', dont_inherit=True)
    except SyntaxError as e:
        print(json.dumps({'file': p, 'line': e.lineno or 1, 'col': e.offset or 0, 'msg': type(e).__name__ + ': ' + str(e.msg)}))
        continue
    except ValueError as e:
        print(json.dumps({'file': p, 'line': 1, 'col': 0, 'msg': 'ValueError: ' + str(e)}))
        continue
    if _api is not None:
        r = _R()
        try:
            _api.check(src.decode('utf-8', 'replace'), p, r)
        except Exception:
            pass
        for m in r.out:
            if isinstance(m, _KINDS):
                print(json.dumps({'file': p, 'line': m.lineno, 'col': getattr(m, 'col', 0) + 1, 'msg': (m.message % m.message_args) + ' (pyflakes)'}))
`;
