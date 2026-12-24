/** Python: a script or a package run by the interpreter under the tracer (runtime/python/cg_tracer.py); nothing of it is built. */
import * as path from 'path';
import { ofFamily } from '../../../shared/langs';
import { folderAmong } from '../../files';
import type { EntryPoint } from '../runner';
import { ioLibrary } from '../runtimeparts';
import type { Launcher } from './launcher';

export const pythonLauncher: Launcher = {
  /** Scripts with a `__main__` guard, and packages with a `__main__.py`. */
  entries(g) {
    const out: EntryPoint[] = [];
    for (const e of ofFamily(g.entities, 'py')) {
      const file = (e.def ?? e.decl)?.file;
      if (!file || !e.flags?.includes('entry')) continue;
      if (/(^|\/)__main__\.py$/.test(file) && file.includes('/')) {
        const pkg = file.split('/').slice(0, -1).join('.');
        out.push({ family: 'py', file, entity: e.id, module: pkg, label: `python -m ${pkg}` });
      } else out.push({ family: 'py', file, entity: e.id, label: `python ${file}` });
    }
    return out;
  },

  async prepare(o, { traceFile, env, note }) {
    const { python } = o.toolchain;
    if (!python) {
      note('No Python 3 interpreter found (set codeGraph.verify.python).');
      return { problems: [], output: '' };
    }
    const tracer = path.join(o.runtimeDir, 'python');
    // where something can be kept, the tracer is compiled by the first run only
    const start = o.cacheDir ? [path.join(tracer, 'cg_start.py'), folderAmong(path.join(o.cacheDir, 'python'), tracer)] : [path.join(tracer, 'cg_tracer.py')];
    const program = o.entry.module ? ['--module', o.entry.module] : [path.join(o.root, ...o.entry.file.split('/'))];
    const library = o.io === false ? undefined : await ioLibrary(o);
    if (library && 'error' in library) o.log?.(`run: libcg_io.so did not build (${library.error.trim().split('\n')[0]}): the sockets of C extensions are not recorded`);
    const io = library && 'file' in library ? library.file : undefined;
    return {
      cmd: python,
      args: ['-X', 'utf8', ...start, '--root', o.root, '--out', traceFile, '--max-events', String(o.maxEvents), '--values', o.values ? '1' : '0', ...program, ...o.args],
      env: { PYTHONUNBUFFERED: '1', ...(io && { LD_PRELOAD: [io, ...(env.LD_PRELOAD ? [env.LD_PRELOAD] : [])].join(':') }) },
      title: o.entry.module ? `python -m ${o.entry.module}` : `python ${o.entry.file}`,
    };
  },
};
