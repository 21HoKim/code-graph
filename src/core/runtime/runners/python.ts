/** Python: a script or a package run by the interpreter under the tracer (runtime/python/cg_tracer.py); nothing is built. */
import * as crypto from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ofFamily } from '../../../shared/langs';
import { run } from '../../exec';
import { cCompiler } from '../../verify/compiler';
import type { EntryPoint, RunInput } from '../runner';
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
    const tracer = path.join(o.runtimeDir, 'python', 'cg_tracer.py');
    const program = o.entry.module ? ['--module', o.entry.module] : [path.join(o.root, ...o.entry.file.split('/'))];
    const io = o.io === false ? undefined : await ioLibrary(o);
    return {
      cmd: python,
      args: ['-X', 'utf8', tracer, '--root', o.root, '--out', traceFile, '--max-events', String(o.maxEvents), '--values', o.values ? '1' : '0', ...program, ...o.args],
      env: { PYTHONUNBUFFERED: '1', ...(io && { LD_PRELOAD: [io, ...(env.LD_PRELOAD ? [env.LD_PRELOAD] : [])].join(':') }) },
      title: o.entry.module ? `python -m ${o.entry.module}` : `python ${o.entry.file}`,
    };
  },
};

/**
 * libcg_io.so (runtime/c/cg_io.c built alone) for runs on Linux: preloaded, it lets the tracer see the sockets of C
 * extensions too (database drivers, gRPC). Built once per runtime version when there is a cache folder; without a C
 * compiler the tracer still sees Python's own sockets.
 */
async function ioLibrary(o: RunInput): Promise<string | undefined> {
  const cc = cCompiler(o.toolchain);
  if (process.platform !== 'linux' || !cc) return undefined;
  const src = path.join(o.runtimeDir, 'c', 'cg_io.c');
  let tag: string;
  try {
    tag = crypto.createHash('sha1').update(fs.readFileSync(src)).digest('hex').slice(0, 10);
  } catch {
    return undefined;
  }
  const dir = o.cacheDir ? path.join(o.cacheDir, `io-${tag}`) : o.workDir;
  const lib = path.join(dir, 'libcg_io.so');
  if (fs.existsSync(lib)) return lib;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${lib}.${process.pid}`;
  const r = await run(cc.cmd, [...cc.flags, '-O2', '-shared', '-fPIC', '-DCGT_IO_STANDALONE', src, '-o', tmp, '-ldl'], { cwd: dir, timeoutMs: 120_000, signal: o.signal });
  if (r.code !== 0) {
    fs.rmSync(tmp, { force: true });
    o.log?.(`run: libcg_io.so did not build (${r.stderr.trim().split('\n')[0] ?? ''}): the sockets of C extensions are not recorded`);
    return undefined;
  }
  fs.renameSync(tmp, lib);
  return lib;
}
