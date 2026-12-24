/**
 * The parts of the runtime that a compiler has to build (runtime/c): the objects a C or C++ program is linked with, and
 * the library that is loaded before a Python program. They are the same for every program, so they are built once and
 * kept (`RunInput.cacheDir`). In containers the shims build them (shims.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import { cCompiler } from '../verify/compiler';
import { BuildCache, type Compile } from './buildcache';
import type { RunInput } from './runner';

type Run = Pick<RunInput, 'toolchain' | 'runtimeDir' | 'cacheDir' | 'workDir' | 'signal'>;

/** How a program is linked, as far as its tracer is built for that. */
export interface Linking {
  /** By the C++ compiler, with the part of the runtime that is written in C++. */
  cxx: boolean;
  /** The C library is part of the program (`-static`). */
  isStatic: boolean;
  /** The C++ library is. */
  staticCxx: boolean;
}

/** What a C or C++ program is linked with to be traced. */
export async function tracerObjects(o: Run, { cxx, isStatic, staticCxx }: Linking): Promise<{ objects: string[] } | { problem: string; log: string }> {
  const { toolchain: tc } = o;
  const cc = cCompiler(tc);
  if (!cc) return { problem: 'no C compiler found for the tracer runtime', log: '' };
  const build = builder(o);
  const cpp = cxx ? ['-DCGT_LANG_CPP'] : [];
  // functions that stand in for a library's find the library's own through the dynamic loader: there is none for a
  // library that is part of the program
  const alone = (within: boolean) => (within ? ['-DCGT_NO_INTERPOSE'] : []);
  const [c, x] = await Promise.all([
    build({ what: ['cg_trace', ...cpp, ...alone(isStatic)].join(' '), cmd: cc.cmd, args: [...cc.flags, '-O2', '-c', 'cg_trace.c', ...cpp, ...alone(isStatic)] }),
    cxx && tc.cxx
      ? build({ what: ['cg_trace_cxx', ...alone(isStatic || staticCxx)].join(' '), cmd: tc.cxx, args: ['-O2', '-std=c++11', '-c', 'cg_trace_cxx.cpp', ...alone(isStatic || staticCxx)] })
      : undefined,
  ]);
  if ('error' in c) return { problem: `tracer runtime did not compile: ${c.error.split('\n')[0]}`, log: c.error };
  return { objects: [c.file, ...(x && 'file' in x ? [x.file] : [])] };
}

/**
 * libcg_io.so (cg_io.c built alone), for runs on Linux: loaded before a Python program, it lets the tracer see the
 * sockets of C extensions too (database drivers, gRPC). Without it, where there is no C compiler or it does not build,
 * the tracer still sees Python's own sockets.
 */
export async function ioLibrary(o: Run): Promise<{ file: string } | { error: string } | undefined> {
  const cc = cCompiler(o.toolchain);
  if (process.platform !== 'linux' || !cc) return undefined;
  // (the tracer looks for this name among what was preloaded)
  return builder(o)({ what: 'libcg_io', cmd: cc.cmd, args: [...cc.flags, '-O2', '-shared', '-fPIC', '-DCGT_IO_STANDALONE', 'cg_io.c', '-ldl'], ending: '.so' });
}

/** Builds in the folder of the sources, or finds what was built of them as they are now. */
function builder({ runtimeDir, cacheDir, workDir, signal }: Run): (c: Omit<Compile, 'cwd'>) => ReturnType<BuildCache['compile']> {
  const cwd = path.join(runtimeDir, 'c');
  const cache = new BuildCache([cacheDir, workDir], { timeoutMs: 120_000, signal });
  cache.look(fs.readdirSync(cwd).map((name) => path.join(cwd, name)));
  return (c) => cache.compile({ ...c, cwd });
}
