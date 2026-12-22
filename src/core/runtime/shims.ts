/**
 * The CodeGraph folder that traced builds run with — mounted at /codegraph in containers, copied into
 * images that build at image build time, or used where it is for a local custom build:
 *
 *   bin/cg-setup   wraps every C/C++ compiler (gcc, g++-12, x86_64-linux-gnu-gcc, clang++-17, cc, …)
 *                  and Python interpreter found on PATH: links named like them in a shim folder
 *   bin/cg-cc      compiler shim: adds the tracer header to every compile and the runtime to every
 *                  program it links, then runs the real compiler with the shim folders off PATH
 *                  (so ccache and friends cannot loop back)
 *   bin/cg-py      Python shim: scripts and modules under a source root run under the tracer
 *   bin/cg-run     entrypoint: wraps the compilers, runs an optional pre-build, then the command
 *   rt/            tracer runtime (C/C++) and tracer (Python); cgt.dynlist: what traced programs export
 *   rt/py/         sitecustomize on PYTHONPATH: every other Python process (started by full path,
 *                  gunicorn, multiprocessing children) traces itself once it runs workspace code
 *   trace/<svc>/   one trace per process: <host>-<pid>.jsonl
 *
 * All POSIX sh, no symlinks in the folder itself (Windows hosts can write it).
 */
import * as crypto from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ALL_FAMILIES, ofFamily, type Family, type LangOf } from '../../shared/langs';
import type { CodeGraph, Entity } from '../analysis/model';

export const MOUNT = '/codegraph';

/** What the folder brings for the programs of one family. */
interface Part {
  /** Its runtime: files of runtime/, and their places in rt/. */
  readonly files: Readonly<Record<string, string>>;
  /** The commands bin/cg-<family> stands in for, as the patterns of an sh `case`. */
  readonly commands: readonly string[];
  /** That shim. `tag` names what it builds and keeps in the container (see ccShim). */
  readonly shim: (base: string, nfn: number, tag: string) => string;
  /** What the entrypoint does for them, before it wraps any command: lines of sh, `$CG` being the folder. */
  readonly enter: (ioTag: string) => string;
}

const PARTS: Readonly<Record<Family, Part>> = {
  cc: {
    files: {
      'c/cg_trace.h': 'cg_trace.h',
      'c/cg_trace.c': 'cg_trace.c',
      'c/cg_hook.c': 'cg_hook.c',
      'c/cg_proc.c': 'cg_proc.c',
      'c/cg_io.c': 'cg_io.c',
      'c/cg_trace_cxx.cpp': 'cg_trace_cxx.cpp',
      'c/cg_io_cxx.cpp': 'cg_io_cxx.cpp',
    },
    commands: [
      'cc', 'c++', 'gcc', 'g++', 'clang', 'clang++', 'gcc-[0-9]*', 'g++-[0-9]*', 'clang-[0-9]*', 'clang++-[0-9]*',
      '*-*-gcc', '*-*-g++', '*-*-gcc-[0-9]*', '*-*-g++-[0-9]*', '*-*-clang', '*-*-clang++', '*-*-c++', '*-*-cc',
    ],
    shim: (base, nfn, tag) => ccShim(nfn, base, tag),
    enter: enterCc,
  },
  py: {
    files: { 'python/cg_tracer.py': 'cg_tracer.py', 'python/sitecustomize.py': 'py/sitecustomize.py' },
    commands: ['python', 'python3', 'python3.[0-9]', 'python3.[0-9][0-9]'],
    shim: (base) => pyShim(base),
    enter: enterPython,
  },
};

/**
 * The C library functions the runtime stands in for on Linux, to see what a program talks to outside itself
 * (runtime/c/cg_io.c — keep the two in step, a test checks). A traced program exports them, so the libraries it
 * loads (libcurl, libpq, gRPC …) call them too.
 */
export const IO_FUNCTIONS: readonly string[] = [
  // sockets
  'socket', 'connect', 'bind', 'listen', 'accept', 'accept4', 'send', 'sendto', 'sendmsg', 'recv', 'recvfrom', 'recvmsg',
  'getaddrinfo', 'gethostbyname',
  'sendmmsg', 'recvmmsg',
  // descriptors: sockets and files alike
  'read', 'write', 'readv', 'writev', 'pread', 'pwrite', 'pread64', 'pwrite64', 'preadv', 'pwritev', 'sendfile', 'sendfile64',
  'splice', 'copy_file_range', 'close', 'close_range', 'closefrom', 'dup', 'dup2', 'dup3',
  // files
  'open', 'open64', 'openat', 'openat64', 'creat', 'creat64', 'rename', 'renameat',
  'tmpfile', 'mkstemp', 'mkostemp', 'mkstemps', 'mkostemps',
  'fopen', 'fopen64', 'freopen', 'freopen64', 'fclose', 'fread', 'fwrite', 'fgets', 'fputs', 'fprintf', 'vfprintf', 'getline', 'getdelim',
  'fputc', 'putc', 'fgetc', 'getc', 'fscanf', 'vfscanf', 'dprintf', 'vdprintf',
  'fputc_unlocked', 'putc_unlocked', 'fgetc_unlocked', 'getc_unlocked', 'fwrite_unlocked', 'fread_unlocked', 'fputs_unlocked', 'fgets_unlocked',
  // the standard streams, when they are a file or a socket
  'printf', 'vprintf', 'puts', 'putchar', 'getchar', 'scanf', 'vscanf',
  // glibc: what its headers turn some of the calls above into (_FORTIFY_SOURCE, large files, the C standard asked for)
  '__open_2', '__open64_2', '__openat_2', '__openat64_2', '__getdelim', '__fread_chk', '__fgets_chk', '__fprintf_chk', '__vfprintf_chk',
  '__read_chk', '__pread_chk', '__pread64_chk', '__recv_chk', '__recvfrom_chk',
  'preadv64', 'pwritev64', 'preadv2', 'pwritev2', 'preadv64v2', 'pwritev64v2', 'tmpfile64', 'mkstemp64', 'mkostemp64', 'mkstemps64', 'mkostemps64',
  '_IO_putc', '_IO_getc', '__isoc99_fscanf', '__isoc99_vfscanf', '__isoc23_fscanf', '__isoc23_vfscanf',
  '__isoc99_scanf', '__isoc99_vscanf', '__isoc23_scanf', '__isoc23_vscanf', '__printf_chk', '__vprintf_chk', '__dprintf_chk', '__vdprintf_chk',
];

/**
 * The calls on C++ streams the runtime stands in for (runtime/c/cg_io_cxx.cpp, Linux with GCC's standard library;
 * a test checks the two agree): by their symbols, the patterns of an ld --dynamic-list (one per family — every
 * symbol they match is one of the file's). Exported like IO_FUNCTIONS, so the libraries a program loads count too.
 */
export const IO_STREAM_FUNCTIONS: readonly string[] = [
  // std::ostream: write, put, flush, operator<<, _M_insert; std::istream: read, get, getline, ignore, operator>>, _M_extract
  '_ZNSo5writeEPKcl', '_ZNSo3putEc', '_ZNSo5flushEv', '_ZNSols*', '_ZNSo9_M_insert*',
  '_ZNSi4readEPcl', '_ZNSi8readsomeEPcl', '_ZNSi3get*', '_ZNSi7getline*', '_ZNSi6ignore*', '_ZNSirs*', '_ZNSi10_M_extract*',
  // the free functions: __ostream_insert, __istream_extract, operator<< and operator>> of characters and strings, getline
  '_ZSt16__ostream_insertIcSt11char_traitsIcEE*', '_ZSt17__istream_extractRSiPcl', '_ZStlsISt11char_traitsIcEE*', '_ZStlsIcSt11char_traitsIcESaIcEE*',
  '_ZStrsIcSt11char_traitsIcEE*', '_ZStrsISt11char_traitsIcEE*', '_ZStrsIcSt11char_traitsIcESaIcEE*', '_ZSt7getlineIcSt11char_traitsIcESaIcEE*',
];

/**
 * The functions that make a process, end one or put another program in its place, which the runtime stands in for so that
 * each process has a whole trace of its own (runtime/c/cg_proc.c — a test checks the two agree). Exported like
 * IO_FUNCTIONS: a library that ends the program (a daemon's) ends its trace too.
 */
export const PROCESS_FUNCTIONS: readonly string[] = [
  '_exit', '_Exit', 'quick_exit', 'execve', 'execv', 'execvp', 'execvpe', 'execl', 'execlp', 'execle', 'fexecve', 'daemon', 'clone', '_Fork',
];

/** Every function of the C library the runtime stands in for, by the name the linker knows it by. */
const STAND_INS: readonly string[] = [...PROCESS_FUNCTIONS, ...IO_FUNCTIONS];

/**
 * The probes the instrumented code calls (runtime/c/cg_trace.h declares the same names; a test checks): defined by
 * the runtime in the program, so a shared library built from the workspace leaves them to be found when it is
 * loaded — on macOS by telling the linker so (`-U`), which refuses undefined symbols in a library by default.
 */
export const PROBE_FUNCTIONS = [
  'cgt_enter', 'cgt_at', 'cgt_leave', 'cgt_values', 'cgt_rets', 'cgt_note_exception', 'cgt_cal_set',
  'cgt_arg_i', 'cgt_arg_u', 'cgt_arg_d', 'cgt_arg_b', 'cgt_arg_s', 'cgt_arg_p', 'cgt_arg_c', 'cgt_arg_o',
  'cgt_ret_i', 'cgt_ret_u', 'cgt_ret_d', 'cgt_ret_b', 'cgt_ret_s', 'cgt_ret_p', 'cgt_ret_c', 'cgt_ret_o',
];

/**
 * What a traced program exports to the libraries it loads (an ld --dynamic-list): the runtime's functions, the thread
 * starts (their threads start through the runtime's), PROCESS_FUNCTIONS and IO_FUNCTIONS — but not those in `own` — and
 * IO_STREAM_FUNCTIONS.
 */
export function dynamicList(own: Iterable<string> = []): string {
  const skip = new Set(own);
  return `{ cgt_*; pthread_create; thrd_create; ${[...STAND_INS.filter((f) => !skip.has(f)), ...IO_STREAM_FUNCTIONS].join('; ')}; };\n`;
}

/** Whether the linker knows a function by its bare name. */
const BARE_SYMBOL: Readonly<Record<LangOf<'cc'>, (e: Entity) => boolean>> = {
  c: () => true,
  cpp: (e) => !!e.flags?.includes('extern "C"'),
};

/**
 * Functions of the workspace that the linker knows by the name of one the runtime stands in for (an old program's own
 * getline, a server's own daemon): the program's own definition wins over the runtime's, and must not be exported for the
 * libraries' calls to land in.
 */
export function ownStandIns(graph: CodeGraph): string[] {
  const names = new Set(STAND_INS);
  const own = ofFamily(graph.entities, 'cc').filter((e) => e.kind === 'function' && e.def && names.has(e.name) && !e.flags?.includes('static') && BARE_SYMBOL[e.lang](e));
  return [...new Set(own.map((e) => e.name))].sort();
}

/**
 * `s` as one word of POSIX sh, whatever it holds: in single quotes, each `'` closed, escaped and opened again. The
 * folder the scripts are seen at can be anywhere for a local build (VS Code's own storage on macOS is under
 * `Application Support`).
 */
export function shWord(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Clean PATH (without the shim folders) and find_real NAME — shared by the shims. */
const FIND_REAL = `shimdirs=":\${CODE_GRAPH_SHIM_DIRS:-/tmp/codegraph-bin:$CG/bin}:"
clean=; _ifs=$IFS; IFS=:
for _d in $PATH; do case "$shimdirs" in *":$_d:"*) ;; *) clean="\${clean:+$clean:}$_d" ;; esac; done
IFS=$_ifs
find_real() {
  _ifs=$IFS; IFS=:
  for _d in $clean \${CODE_GRAPH_REAL_PATH:-}; do
    if [ -n "$_d" ] && [ -x "$_d/$1" ] && [ ! -d "$_d/$1" ]; then IFS=$_ifs; echo "$_d/$1"; return 0; fi
  done
  IFS=$_ifs; return 1
}`;

/**
 * Compiler shim (cg-cc), run under the name of the compiler it stands in for.
 *
 * `tag` names the runtime build cached in the container (/tmp/codegraph-rt-<tag>): it changes with the
 * runtime's source and the number of functions, so a container kept from an earlier run (or another
 * CodeGraph version) does not link a stale runtime.
 */
export function ccShim(nfn: number, base = MOUNT, tag = String(Math.max(1, nfn))): string {
  const n = Math.max(1, nfn);
  return `#!/bin/sh
# CodeGraph Run & Trace — stands in for the compiler of the same name. Compiles with the tracer header
# and links the tracer runtime into every program, then runs the real compiler.
CG=${shWord(base)}
self=\${0##*/}
${FIND_REAL}
real=$(find_real "$self") || { echo "codegraph: no $self on PATH" >&2; exit 127; }
PATH=$clean; export PATH
link=1; shared=0; static=0; staticxx=0; rpath=0
for a in "$@"; do
  case "$a" in
    --version|-v|-dumpversion|-dumpfullversion|-dumpmachine|-dumpspecs|-print-*|--print-*|-###|--help) exec "$real" "$@" ;;
    -E|-M|-MM) exec "$real" "$@" ;;
    -c|-S) link=0 ;;
    -shared|-dynamiclib|-bundle) shared=1 ;;
    -static|-static-pie) static=1 ;;
    -static-libstdc++) staticxx=1 ;;
    -Wl,-rpath*|-Wl,--rpath*|-Wl,-R*|-Wl,*,-rpath*) rpath=1 ;;
  esac
done
[ -n "\${CODE_GRAPH_SERVICE:-}" ] && : > "$CG/trace/$CODE_GRAPH_SERVICE/.compiled" 2>/dev/null
if [ $link = 0 ]; then exec "$real" -include "$CG/rt/cg_trace.h" "$@"; fi
# a shared library: its probes call the program's tracer, found when it is loaded (on ELF systems they are weak
# references; Apple's linker is told each one may stay undefined)
if [ $shared = 1 ]; then
  if [ "$(uname -s 2>/dev/null)" = Darwin ]; then
    exec "$real" -include "$CG/rt/cg_trace.h" "$@" ${PROBE_FUNCTIONS.map((f) => `-Wl,-U,_${f}`).join(' ')}
  fi
  exec "$real" -include "$CG/rt/cg_trace.h" "$@"
fi

# linking a program: build the runtime once (C++ links also get the C++ part), then link it in
case "$self" in *++*) cxx=1 ;; *) cxx=0 ;; esac
rt=/tmp/codegraph-rt-${tag}; mkdir -p "$rt" 2>/dev/null && [ -w "$rt" ] || rt=$(mktemp -d)
cc=$(find_real gcc || find_real cc || find_real clang) || cc=
# (each flag and file one word, quoted: the folders may hold spaces)
if [ $cxx = 1 ]; then rtc="$rt/cg_trace_cpp"; lang=-DCGT_LANG_CPP; else rtc="$rt/cg_trace_c"; lang=; fi
# a static program has no dynamic loader to find the real pthread_create with: no thread-start trampoline
if [ $static = 1 ]; then rtc="$rtc-static.o"; alone=-DCGT_NO_INTERPOSE; else rtc="$rtc.o"; alone=; fi
if [ ! -f "$rtc" ]; then
  if [ -n "$cc" ]; then "$cc" -O2 -c "$CG/rt/cg_trace.c" -o "$rtc.$$" -DCGT_NFN=${n} \${lang:+"$lang"} \${alone:+"$alone"}
  else "$real" -x c -O2 -c "$CG/rt/cg_trace.c" -o "$rtc.$$" -DCGT_NFN=${n} \${lang:+"$lang"} \${alone:+"$alone"}; fi && mv -f "$rtc.$$" "$rtc"
fi
rtx=
if [ $cxx = 1 ]; then
  # the stand-ins for the stream calls find the C++ standard library's own through the dynamic loader: not when it
  # is linked into the program
  rtx="$rt/cg_trace_cxx.o"; xflags=
  if [ $static = 1 ] || [ $staticxx = 1 ]; then rtx="$rt/cg_trace_cxx-static.o"; xflags=-DCGT_NO_INTERPOSE; fi
  if [ ! -f "$rtx" ]; then
    "$real" -O2 -std=c++11 \${xflags:+"$xflags"} -c "$CG/rt/cg_trace_cxx.cpp" -o "$rtx.$$" && mv -f "$rtx.$$" "$rtx"
  fi
fi
# exported to the libraries the program loads: the runtime (shared libraries built with probes call it) and its
# socket and file functions (cgt.dynlist). GNU ld's option, and Linux is where the runtime stands in for the C library
dyn=; [ $static = 0 ] && [ "$(uname -s 2>/dev/null)" = Linux ] && dyn="-Wl,--dynamic-list=$CG/rt/cgt.dynlist"
# an -rpath as RPATH, not RUNPATH: libraries found there load theirs from there too (Boost.JSON → Boost.Container)
dtags=; [ $rpath = 1 ] && [ "$(uname -s 2>/dev/null)" = Linux ] && dtags=-Wl,--disable-new-dtags
exec "$real" -include "$CG/rt/cg_trace.h" "$@" "$rtc" \${rtx:+"$rtx"} -pthread \${dyn:+"$dyn"} \${dyn:+-ldl} \${dtags:+"$dtags"}
`;
}

/** Python shim (cg-py): workspace scripts and modules run under the tracer, everything else as is. */
export function pyShim(base = MOUNT): string {
  return `#!/bin/sh
# CodeGraph Run & Trace — stands in for the Python interpreter of the same name. A script or module
# under a source root (CODE_GRAPH_PY_ROOTS) runs under the tracer; anything else runs as it is.
CG=${shWord(base)}
self=\${0##*/}
${FIND_REAL}
real=$(find_real "$self") || { echo "codegraph: no $self on PATH" >&2; exit 127; }
PATH=$clean; export PATH
if [ -z "\${CODE_GRAPH_TRACE:-}" ] || [ -z "\${CODE_GRAPH_PY_ROOTS:-}" ]; then exec "$real" "$@"; fi
root_of() {
  _ifs=$IFS; IFS=:
  for _r in $CODE_GRAPH_PY_ROOTS; do
    case "$1" in "$_r"|"$_r"/*) IFS=$_ifs; echo "$_r"; return 0 ;; esac
  done
  IFS=$_ifs; return 1
}
# The interpreter's own options come first, then what it runs: read without changing the arguments, so that each
# word reaches the interpreter as it was given (spaces and all). \`opts\`: how many words the options are; \`ran\`: how
# many words then name what it runs (\`-m mod\`, \`-mmod\`, \`-- script\`, \`script\`), which the tracer's own take the place of.
opts=0; ran=0; mod=; script=; next=
for a in "$@"; do
  case "$next" in
    value) next=; opts=$((opts + 1)); continue ;;
    module) mod=$a; ran=2; break ;;
    script) script=$a; ran=2; break ;;
  esac
  case "$a" in
    -c|-|--version|-V|--help|-h) exec "$real" "$@" ;;
    -m) next=module ;;
    -m*) mod=\${a#-m}; ran=1; break ;;
    -X|-W|-Q) opts=$((opts + 1)); next=value ;;
    --) next=script ;;
    -*) opts=$((opts + 1)) ;;
    *) script=$a; ran=1; break ;;
  esac
done
root=
if [ -n "$mod" ]; then
  # python -m finds the module in the current folder first, then on the roots
  top=\${mod%%.*}
  _ifs=$IFS; IFS=:
  for r in "$PWD" $CODE_GRAPH_PY_ROOTS; do
    if [ -e "$r/$top" ] || [ -e "$r/$top.py" ]; then root=$(root_of "$r") && break; fi
  done
  IFS=$_ifs
elif [ -f "$script" ]; then
  case "$script" in /*) ;; *) script=$PWD/$script ;; esac
  root=$(root_of "$script") || root=
fi
[ -n "$root" ] || exec "$real" "$@"
# the options, then the tracer and its own arguments in place of what it runs, then the program's arguments: the
# words go round to the back in that order (the options first, then the program's arguments after the tracer's)
rest=$(($# - opts - ran))
i=0; while [ $i -lt $opts ]; do set -- "$@" "$1"; shift; i=$((i + 1)); done
shift $ran
set -- "$@" "$CG/rt/cg_tracer.py" --root "$root" --out "$CODE_GRAPH_TRACE" --max-events "\${CODE_GRAPH_MAX_EVENTS:-200000}" --values "\${CODE_GRAPH_VALUES:-1}"
if [ -n "$mod" ]; then set -- "$@" --module "$mod"; else set -- "$@" "$script"; fi
i=0; while [ $i -lt $rest ]; do set -- "$@" "$1"; shift; i=$((i + 1)); done
# (the sitecustomize leaves the process this starts to the tracer; its children trace themselves)
CODE_GRAPH_PY_SHIM_PID=$$; export CODE_GRAPH_PY_SHIM_PID
exec "$real" "$@"
`;
}

/** Finds the commands of every family on PATH (and in CODE_GRAPH_REAL_PATH) and links the shims under their names. */
export function setupScript(base = MOUNT): string {
  return `#!/bin/sh
# CodeGraph Run & Trace — usage: cg-setup DIR. Links a shim named like every C/C++ compiler and Python
# interpreter on PATH into DIR (only for those that exist, so build scripts that probe still see the truth).
CG=${shWord(base)}
dir=\${1:-/tmp/codegraph-bin}
mkdir -p "$dir" 2>/dev/null || exit 0
shimdirs=":\${CODE_GRAPH_SHIM_DIRS:-$dir:$CG/bin}:$dir:"
_ifs=$IFS; IFS=:
for d in $PATH \${CODE_GRAPH_REAL_PATH:-}; do
  case "$shimdirs" in *":$d:"*) continue ;; esac
  [ -d "$d" ] || continue
  IFS=$_ifs
  for f in "$d"/*; do
    n=\${f##*/}
    case "$n" in
      *-ar|*-ar-[0-9]*|*-nm|*-nm-[0-9]*|*-ranlib|*-ranlib-[0-9]*|*-config|*-dump|*-cov|*-cov-[0-9]*|*-tool|*-gdb|*-lto-dump*) continue ;;
${ALL_FAMILIES.map((f) => `      ${PARTS[f].commands.join('|')}) kind=${f} ;;`).join('\n')}
      *) continue ;;
    esac
    if [ ! -x "$f" ] || [ -d "$f" ]; then continue; fi
    [ -e "$dir/$n" ] && continue
    ln -s "$CG/bin/cg-$kind" "$dir/$n" 2>/dev/null || cp "$CG/bin/cg-$kind" "$dir/$n" 2>/dev/null
  done
  IFS=:
done
IFS=$_ifs
exit 0
`;
}

function enterCc(): string {
  return `
# CC / CXX given as a full path to a compiler (no arguments after it): wrap that compiler by name, and remember where
# the real one is
compiler_path() { case "$1" in /*) [ -x "$1" ] && [ "\${1#* }" = "$1" ] ;; *) return 1 ;; esac; }
if compiler_path "\${CC:-}"; then
  CODE_GRAPH_REAL_PATH="\${CODE_GRAPH_REAL_PATH:+$CODE_GRAPH_REAL_PATH:}\${CC%/*}"; CC=\${CC##*/}; export CC
fi
if compiler_path "\${CXX:-}"; then
  CODE_GRAPH_REAL_PATH="\${CODE_GRAPH_REAL_PATH:+$CODE_GRAPH_REAL_PATH:}\${CXX%/*}"; CXX=\${CXX##*/}; export CXX
fi
export CODE_GRAPH_REAL_PATH`;
}

function enterPython(ioTag: string): string {
  return `
# Python: libcg_io.so (rt/cg_io.c built alone, with the image's own compiler) preloaded, so the tracer sees the
# sockets of C extensions too (database drivers, gRPC); without a compiler it sees Python's own sockets
if [ -n "\${CODE_GRAPH_TRACE:-}" ] && [ -n "\${CODE_GRAPH_PY_ROOTS:-}" ] && [ "\${CODE_GRAPH_IO:-1}" != 0 ] && [ "$(uname -s 2>/dev/null)" = Linux ]; then
  io=/tmp/codegraph-${ioTag}/libcg_io.so
  if [ ! -f "$io" ] && cc=$(command -v gcc || command -v cc || command -v clang) && mkdir -p "\${io%/*}" 2>/dev/null; then
    "$cc" -O2 -shared -fPIC -DCGT_IO_STANDALONE "$CG/rt/cg_io.c" -o "$io.$$" -ldl >/dev/null 2>&1 && mv -f "$io.$$" "$io"
    rm -f "$io.$$"
  fi
  if [ -f "$io" ]; then LD_PRELOAD="$io\${LD_PRELOAD:+:$LD_PRELOAD}"; export LD_PRELOAD; fi
fi
# every Python process traces itself (however it is started); the image's PYTHONPATH stays after it
if [ -n "\${CODE_GRAPH_TRACE:-}" ] && [ -n "\${CODE_GRAPH_PY_ROOTS:-}" ]; then
  PYTHONPATH="$CG/rt/py\${PYTHONPATH:+:$PYTHONPATH}"; export PYTHONPATH
fi`;
}

/**
 * Entrypoint wrapper: what each family needs, its commands wrapped, optional pre-build, then the service's own command.
 * `ioTag` names the libcg_io.so build cached in the container, like the runtime's tag (see ccShim).
 */
export function runScript(base = MOUNT, ioTag = 'io'): string {
  return `#!/bin/sh
# CodeGraph Run & Trace — runs the service's own command with its compilers and interpreters wrapped
CG=${shWord(base)}
# what the build creates in the traced copy stays removable from the host (containers often run as root)
umask 0000
PATH=\${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}${ALL_FAMILIES.map((f) => PARTS[f].enter(ioTag)).join('')}
home=\${CODE_GRAPH_SHIM_HOME:-/tmp/codegraph-bin}
CODE_GRAPH_SHIM_DIRS="$home:$CG/bin"; export CODE_GRAPH_SHIM_DIRS
sh "$CG/bin/cg-setup" "$home"
PATH="$home:$CG/bin:$PATH"; export PATH
if [ -n "\${CODE_GRAPH_PREBUILD:-}" ]; then sh -c "$CODE_GRAPH_PREBUILD" || exit $?; fi
exec "$@"
`;
}

/**
 * Writes the CodeGraph folder: runtime sources, the scripts and one trace folder per service.
 * `base` is where it will be seen by the build (/codegraph in containers, the folder itself locally);
 * `own`: the workspace's own functions named like the runtime's (ownStandIns), not exported.
 */
export function writeCodegraphDir(dir: string, runtimeDir: string, nfn: number, services: string[], base = MOUNT, own: Iterable<string> = []): void {
  const rt = path.join(dir, 'rt');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(rt, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const digest = (files: readonly string[]): string => {
    const hash = crypto.createHash('sha1');
    for (const f of files) hash.update(fs.readFileSync(path.join(rt, f)));
    return hash.digest('hex').slice(0, 10);
  };
  const scripts: [string, string][] = [];
  for (const f of ALL_FAMILIES) {
    const { files, shim } = PARTS[f];
    for (const [from, to] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(rt, to)), { recursive: true });
      fs.copyFileSync(path.join(runtimeDir, from), path.join(rt, to));
    }
    scripts.push([`cg-${f}`, shim(base, nfn, `${Math.max(1, nfn)}-${digest(Object.values(files))}`)]);
  }
  fs.writeFileSync(path.join(rt, 'cgt.dynlist'), dynamicList(own));
  scripts.push(['cg-setup', setupScript(base)], ['cg-run', runScript(base, `io-${digest(['cg_io.c'])}`)]);
  for (const [name, text] of scripts) {
    const p = path.join(bin, name);
    fs.writeFileSync(p, text, { mode: 0o755 });
    fs.chmodSync(p, 0o755);
  }
  const trace = path.join(dir, 'trace');
  fs.mkdirSync(trace, { recursive: true });
  for (const s of services) fs.mkdirSync(path.join(trace, s), { recursive: true });
  // containers may run as another user
  for (const d of [trace, ...services.map((s) => path.join(trace, s))]) {
    try {
      fs.chmodSync(d, 0o777);
    } catch {
      /* not ours to change */
    }
  }
}
