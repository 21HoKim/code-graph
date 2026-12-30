/**
 * A traced program does what it does alone: the same output, the same end. Each program here leans on something a
 * tracer puts in its way (the arguments it reads, the functions of the C library or of the interpreter it stands in
 * for, how the program ends), and is run alone and traced. A program that tracing changes belongs here, in every
 * language that can do it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { loadParsers } from '../src/core/analysis/extract';
import type { Lang } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { endingOf, type Ending } from '../src/core/runtime/ending';
import { findEntries, runAndTrace } from '../src/core/runtime/runner';
import { parseTrace, type RunTrace } from '../src/core/runtime/trace';
import { detectToolchain } from '../src/core/verify/toolchain';
import { CACHE } from './traced';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const tc = detectToolchain();
const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cg-unchanged-'));

interface Did {
  output: string;
  /** Its exit code, or the signal that ended it. */
  end: number | string | null;
}

interface Program {
  alone(...args: string[]): Did;
  /** By Run & Trace. */
  traced(...args: string[]): Promise<{ did: Did; trace: RunTrace }>;
  /** Started by itself, traced for what its environment says, as in a container (Python). Not on Windows: a container
   *  runs Linux, and its environment is written that way (`:` between the folders). */
  contained?(...args: string[]): { did: Did; trace: RunTrace };
}

/** The command of the program `compiler` builds from a file. */
function built(compiler: string | undefined, at: string): string[] {
  const exe = path.join(tmp(), windows ? 'alone.exe' : 'alone');
  const r = spawnSync(compiler!, ['-w', at, '-o', exe], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return [exe];
}

/** By the ending of its file: the language of a program, and the command that runs it alone. */
const KINDS = new Map<string, { lang: Lang; command(at: string): string[] }>([
  ['.c', { lang: 'c', command: (at) => built(tc.cc, at) }],
  ['.cpp', { lang: 'cpp', command: (at) => built(tc.cxx, at) }],
  ['.py', { lang: 'python', command: (at) => [tc.python!, at] }],
]);

/** The program in `file`, built where it has to be. */
async function program(file: string, src: string): Promise<Program> {
  const dir = tmp();
  const at = path.join(dir, file);
  fs.writeFileSync(at, src);
  const kind = KINDS.get(path.extname(file))!;
  const cmd = kind.command(at);
  const session = new AnalysisSession(dir, new ParsePool(WASM, undefined, 0));
  const { files } = walk(dir);
  const graph = await session.analyze(files);
  const start = (args: string[], env: Record<string, string> = {}): Did => {
    const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });
    return { output: r.stdout + r.stderr, end: r.status ?? r.signal };
  };
  return {
    alone: (...args) => start(args),
    traced: async (...args) => {
      const r = await runAndTrace({
        root: dir,
        graph,
        files: files.map((f) => ({ abs: f.abs, rel: f.rel, lang: kind.lang })),
        entry: findEntries(graph)[0],
        args,
        toolchain: tc,
        includePaths: session.includePaths,
        buildFlags: ['-w'],
        linkFlags: [],
        runtimeDir: path.join(ROOT, 'runtime'),
        workDir: tmp(),
        cacheDir: CACHE,
        parsers: () => loadParsers(WASM),
        timeoutMs: 60_000,
        maxEvents: 100_000,
        values: true,
      });
      assert.ok(r.trace, `${r.notes.join('\n')}\n${r.output}`);
      return { did: { output: r.output, end: r.trace.exit.signal ?? r.trace.exit.code }, trace: r.trace };
    },
    contained: windows
      ? undefined
      : (...args) => {
          const out = path.join(tmp(), 'trace.jsonl');
          const did = start(args, { PYTHONPATH: path.join(ROOT, 'runtime', 'python'), CODE_GRAPH_TRACE: out, CODE_GRAPH_PY_ROOTS: dir });
          return { did, trace: parseTrace(fs.readFileSync(out, 'utf8'), graph) };
        },
  };
}

/** Both did the same (what a program writes to its two outputs may come in another order). */
function same(what: string, alone: Did, traced: Did): void {
  const told = (d: Did) => ({ lines: d.output.trim().split(/\r?\n/).sort(), end: d.end });
  assert.deepEqual(told(traced), told(alone), what);
}

/** ... and it did it all: it ended normally, and said something. */
function went(alone: Did): Did {
  assert.equal(alone.end, 0, `alone: ${alone.output}`);
  assert.match(alone.output, /\n./, 'it says what it did');
  return alone;
}

/** The recorded arguments of a function, one text per call. */
const argsOf = (tr: RunTrace, fn: string): string[] =>
  tr.spans.fn.flatMap((f, i) => (tr.fns[f]?.name.split('::').pop() === fn ? [(tr.args[i] ?? []).map((a) => a[2]).join(' ')] : []));

// ---------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------

/** The same in C and C++: `const char *` values that are no text to read, or text without a 0 where the memory ends. */
const TEXTS = [
  '#include <stddef.h>',
  '#include <stdio.h>',
  '#include <string.h>',
  '#ifndef _WIN32',
  '#include <sys/mman.h>',
  '#include <unistd.h>',
  '#endif',
  "/* a value of the caller's own: it is compared and handed back, never read */",
  'static const char *mark(int n) { return (const char *)((size_t)n * 0x4000); }',
  'static int same(const char *a, const char *b) { return a == b; }',
  'static int sum(const char *text, int n) {',
  '  int s = 0;',
  '  for (int i = 0; i < n; i++) s += text[i];',
  '  return s;',
  '}',
  'int main(void) {',
  '  printf("%d\\n", same(mark(1), mark(1)));',
  '  printf("%d\\n", same(mark(1), mark(2)));',
  '  char four[4];',
  '  memcpy(four, "abcd", 4);',
  '  printf("%d\\n", sum(four, 4));',
  '#ifndef _WIN32',
  '  size_t page = (size_t)sysconf(_SC_PAGESIZE);',
  '  char *m = (char *)mmap(0, page * 2, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);',
  "  memset(m, 'z', page);",
  '  munmap(m + page, page);',
  '  printf("%d\\n", sum(m + page - 5, 5));',
  '#endif',
  '  return 0;',
  '}',
].join('\n');

describe('a pointer that is no text to read stays an address, and the program goes on (C, C++)', () => {
  for (const [lang, file, ok] of [['C', 'texts.c', tc.cc], ['C++', 'texts.cpp', tc.cxx]] as const) {
    it(lang, { skip: !ok && `no ${lang} compiler` }, async () => {
      const p = await program(file, TEXTS);
      const { did, trace } = await p.traced();
      same(`${lang}: pointers handed on`, went(p.alone()), did);
      assert.deepEqual(argsOf(trace, 'same'), ['0x4000 0x4000', '0x4000 0x8000']);
      if (!windows) assert.equal(argsOf(trace, 'sum')[1], 'zzzzz 5', 'a text without its end: as far as the memory goes');
    });
  }
});

// ---------------------------------------------------------------------------
// calls that fail
// ---------------------------------------------------------------------------

const C_FAILING = `#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <unistd.h>

static void *nowhere(void) { return (void *)0x4000; }
static void show(const char *what, long r) { printf("%s: %ld %s\\n", what, r, r < 0 ? strerror(errno) : ""); }

/* a path that ends where the memory does, without its 0 */
static char *unended(void) {
  size_t page = (size_t)sysconf(_SC_PAGESIZE);
  char *m = (char *)mmap(0, page * 2, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
  memset(m, 'z', page);
  munmap(m + page, page);
  return m + page - 5;
}

static void files(void) {
  show("open", open(nowhere(), O_RDONLY));
  show("open at the top", open((char *)-3, O_RDONLY));
  show("open unended", open(unended(), O_RDONLY));
  show("openat", openat(AT_FDCWD, nowhere(), O_RDONLY));
  show("creat", creat(nowhere(), 0600));
  show("fopen", fopen(nowhere(), "r") ? 0 : -1);
  show("rename", rename(nowhere(), "/no/such/file"));
  show("missing", open("/no/such/file", O_RDONLY));
#ifdef O_TMPFILE
  show("open temporary", open(nowhere(), O_TMPFILE | O_RDWR, 0600));
#endif
}

static struct sockaddr_in loopback(int port) {
  struct sockaddr_in a;
  memset(&a, 0, sizeof a);
  a.sin_family = AF_INET;
  a.sin_port = htons((unsigned short)port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return a;
}

static void sockets(void) {
  struct sockaddr_in to = loopback(9);
  struct iovec v = {"hello", 5};
  struct msghdr m;
  memset(&m, 0, sizeof m);
  m.msg_name = nowhere();
  m.msg_namelen = sizeof to;
  m.msg_iov = &v;
  m.msg_iovlen = 1;
  int udp = socket(AF_INET, SOCK_DGRAM, 0), tcp = socket(AF_INET, SOCK_STREAM, 0);
  show("connect", connect(tcp, nowhere(), sizeof to));
  show("connect, longer than an address", connect(tcp, (struct sockaddr *)&to, 4096));
  show("connect, no such descriptor", connect(12345, nowhere(), sizeof to));
  show("sendto", sendto(udp, "x", 1, 0, nowhere(), sizeof to));
  show("sendto, no such descriptor", sendto(12345, "x", 1, 0, nowhere(), sizeof to));
  show("sendmsg", sendmsg(udp, nowhere(), 0));
  show("sendmsg, the name", sendmsg(udp, &m, 0));
  show("recvmsg", recvmsg(udp, nowhere(), MSG_DONTWAIT));
  show("bind", bind(udp, nowhere(), sizeof to));
#ifdef __linux__
  show("recvmmsg", recvmmsg(udp, nowhere(), 3, MSG_DONTWAIT, 0));
#endif
  close(udp);
  close(tcp);
}

/* a datagram taken without asking for its address (the length is left as it came), then with too little room for it */
static void received(void) {
  int s = socket(AF_INET, SOCK_DGRAM, 0), c = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in at = loopback(0), from;
  socklen_t len = sizeof at;
  char b[8];
  show("bind to a free port", bind(s, (struct sockaddr *)&at, sizeof at));
  getsockname(s, (struct sockaddr *)&at, &len);
  sendto(c, "ping", 4, 0, (struct sockaddr *)&at, sizeof at);
  len = sizeof from;
  show("taken", recvfrom(s, b, sizeof b, 0, (struct sockaddr *)&from, &len));
  for (int i = 0; i < 3; i++) sendto(s, "pong", 4, 0, (struct sockaddr *)&from, sizeof from);
  show("no address", recvfrom(c, b, sizeof b, 0, 0, nowhere()));
  struct { struct sockaddr to; char next[64]; } room;
  memset(&room, 'z', sizeof room);
  len = 2;
  show("little room", recvfrom(c, b, sizeof b, 0, &room.to, &len));
  show("the whole length", (long)len);
  struct iovec v = {b, sizeof b};
  struct msghdr m;
  memset(&m, 0, sizeof m);
  m.msg_name = &room.to;
  m.msg_namelen = 2;
  m.msg_iov = &v;
  m.msg_iovlen = 1;
  show("little room for recvmsg", recvmsg(c, &m, 0));
  close(s);
  close(c);
}

int main(void) {
  files();
  sockets();
  received();
  return 0;
}
`;

/** What C++ adds: the standard library's streams on a path that cannot be read, and calls made from a class. */
const CPP_FAILING = `#include <arpa/inet.h>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <sys/socket.h>
#include <unistd.h>

static const char *nowhere() { return reinterpret_cast<const char *>(0x4000); }

class Tries {
 public:
  void show(const std::string &what, long r) { std::printf("%s: %ld %s\\n", what.c_str(), r, r < 0 ? std::strerror(errno) : ""); }
  void streams() {
    std::ifstream in(nowhere());
    show("ifstream", in.is_open());
    std::ofstream out;
    out.open(nowhere(), std::ios::app);
    show("ofstream", out.is_open());
    std::ifstream missing("/no/such/file");
    show("missing", missing.is_open());
    show("rename", std::rename(nowhere(), "/no/such/file"));
  }
  void sockets() {
    const int udp = ::socket(AF_INET, SOCK_DGRAM, 0);
    const sockaddr *to = reinterpret_cast<const sockaddr *>(nowhere());
    show("connect", ::connect(udp, to, sizeof(sockaddr_in)));
    show("sendto", ::sendto(udp, "x", 1, 0, to, sizeof(sockaddr_in)));
    show("sendmsg", ::sendmsg(udp, reinterpret_cast<const msghdr *>(nowhere()), 0));
    ::close(udp);
  }
};

int main() {
  Tries t;
  t.streams();
  t.sockets();
  return 0;
}
`;

/** ... and from Python, the C library called directly, as an extension does. */
const PY_FAILING = `import ctypes
import os
import socket

libc = ctypes.CDLL(None, use_errno=True)
nowhere = ctypes.c_void_p(0x4000)


def show(what, r):
    print("%s: %d %s" % (what, r, os.strerror(ctypes.get_errno()) if r < 0 else ""))


def sockets():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        fd = udp.fileno()
        show("connect", libc.connect(fd, nowhere, 16))
        show("sendto", libc.sendto(fd, b"x", 1, 0, nowhere, 16))
        show("sendmsg", libc.sendmsg(fd, nowhere, 0))
        show("recvmsg", libc.recvmsg(fd, nowhere, socket.MSG_DONTWAIT))
        show("bind", libc.bind(fd, nowhere, 16))


if __name__ == "__main__":
    show("open", libc.open(nowhere, os.O_RDONLY))
    sockets()
`;

describe('a call that fails for an address it cannot read fails, and nothing more (every language)', () => {
  for (const [lang, file, src, ok] of [['C', 'failing.c', C_FAILING, tc.cc], ['C++', 'failing.cpp', CPP_FAILING, tc.cxx], ['Python', 'failing.py', PY_FAILING, tc.python]] as const) {
    it(lang, { skip: (!ok && `no ${lang} toolchain`) || (windows && 'the calls are POSIX') }, async () => {
      const p = await program(file, src);
      const alone = went(p.alone());
      assert.match(alone.output, /connect: -1 \S/);
      const { did, trace } = await p.traced();
      same(`${lang}: failing calls`, alone, did);
      // the calls it could not reach anything with are not things it talked to; what it did try and miss is
      if (linux && lang !== 'Python') assert.ok(trace.io?.eps.some((e) => e.addr === '/no/such/file'), JSON.stringify(trace.io?.eps));
    });
  }
});

// ---------------------------------------------------------------------------
// functions a tracer stands in for
// ---------------------------------------------------------------------------

/** The interpreter's own functions, used in every way but a plain call: kept in a class, pickled, compared, asked for their names. */
const PY_BUILTINS = `import copy
import inspect
import io
import os
import pathlib
import pickle
import shutil
import tempfile


class Kept:
    """Functions of the interpreter kept in a class: called on an object, they do not get it."""

    open = os.open
    read = os.read
    close = os.close
    rename = os.rename
    text = io.open


def tried(f):
    try:
        return f()
    except Exception as e:
        return "%s: %s" % (type(e).__name__, e)


def kept(p):
    k = Kept()
    fd = k.open(p, os.O_RDWR | os.O_CREAT)
    k.read(fd, 1)
    k.close(fd)
    k.text(p).close()
    k.rename(p, p + "2")
    k.rename(src=p + "2", dst=p)
    return sorted(os.listdir(os.path.dirname(p)))


def paths(d):
    a = pathlib.Path(d, "a")
    a.write_text("text")
    a.rename(pathlib.Path(d, "b"))
    return pathlib.Path(d, "b").read_text()


def main():
    d = tempfile.mkdtemp()
    print("kept in a class", tried(lambda: kept(os.path.join(d, "kept"))))
    print("pathlib", tried(lambda: paths(d)))
    for name in ("open", "read", "close", "rename", "dup2"):
        f = getattr(os, name)
        print("os." + name, f.__name__, f.__qualname__, tried(lambda: inspect.signature(f)))
        print("pickled, copied", tried(lambda: [g(f) == f for g in (lambda x: pickle.loads(pickle.dumps(x)), copy.copy, copy.deepcopy)]))
    print("open", open is io.open, open.__name__, tried(lambda: inspect.signature(open)))
    print("one function", len({os.open, os.open, copy.deepcopy(os.open)}))
    print("by descriptor", [f in os.supports_dir_fd for f in (os.open, os.rename)], shutil.rmtree.avoids_symlink_attacks)
    shutil.rmtree(d)
    print("removed", not os.path.exists(d))


if __name__ == "__main__":
    main()
`;

describe('the functions a tracer stands in for are the ones they were (Python)', () => {
  it('started by Run & Trace, and by itself as in a container', { skip: !tc.python && 'no Python' }, async () => {
    const p = await program('kept.py', PY_BUILTINS);
    const alone = went(p.alone());
    same('started by Run & Trace', alone, (await p.traced()).did);
    if (p.contained) same('started by itself', alone, p.contained().did);
  });
});

// ---------------------------------------------------------------------------
// how it ends
// ---------------------------------------------------------------------------

/** Every way the interpreter ends a program, each with what comes after the program's last line: other threads, atexit functions. */
const PY_ENDS = `import atexit
import os
import sys
import tempfile
import threading
import time


class Silent(Exception):
    def __str__(self):
        raise RuntimeError("no text")


def fails(text="bad value"):
    raise ValueError(text)


def says_nothing():
    raise Silent()


def leaves():
    sys.exit()


def goes_on(folder):
    time.sleep(0.2)
    print("the folder is there:", os.path.isdir(folder), flush=True)


def shows(kind, value, tb):
    if kind is SystemExit:
        return
    functions = []
    while tb is not None:
        functions.append(tb.tb_frame.f_code.co_name)
        tb = tb.tb_next
    print("the program's own:", kind.__name__, value, functions, value.__traceback__ is not None, flush=True)


def shows_and_leaves(kind, value, tb):
    sys.exit(7)


def bye():
    print("bye", flush=True)


def tried(f):
    try:
        f()
    except Exception as e:
        return type(e).__name__
    return "nothing"


def ends(how):
    atexit.register(bye)
    if how == "a message":
        sys.exit("no input file")
    if how == "a number":
        sys.exit(3)
    if how == "its own hook":
        sys.excepthook = shows
        fails()
    if how == "its own hook, that exits":
        sys.excepthook = shows_and_leaves
        fails()
    if how == "threads":
        threading.excepthook = lambda args: shows(args.exc_type, args.exc_value, args.exc_traceback)
        for f in (leaves, fails):
            t = threading.Thread(target=f)
            t.start()
            t.join()
    if how == "an exception without a text":
        print(tried(says_nothing), sys.excepthook is sys.__excepthook__, flush=True)
    if how == "a thread that goes on":
        threading.Thread(target=goes_on, args=(kept.name,)).start()
        fails("x" * 250)


if __name__ == "__main__":
    kept = tempfile.TemporaryDirectory()
    ends(sys.argv[1])
`;

const CRASH: Ending = { kind: 'crash', detail: 'ValueError' };
const PY_ENDINGS: Record<string, Ending> = {
  'a message': { kind: 'failed', detail: '1' },
  'a number': { kind: 'failed', detail: '3' },
  'its own hook': CRASH,
  'its own hook, that exits': CRASH,
  'a thread that goes on': CRASH,
  'an exception without a text': { kind: 'ok' },
  threads: { kind: 'ok' },
};

describe('a program ends as it does alone, and the trace says how (Python)', () => {
  for (const [how, ending] of Object.entries(PY_ENDINGS)) {
    it(`by ${how}`, { skip: !tc.python && 'no Python' }, async () => {
      const p = await program('ends.py', PY_ENDS);
      const alone = p.alone(how);
      const ways = new Map([['Run & Trace', await p.traced(how)]]);
      if (p.contained) ways.set('itself', p.contained(how));
      for (const [by, { did, trace }] of ways) {
        same(`started by ${by}`, alone, did);
        assert.deepEqual(endingOf(trace.exit), ending, `started by ${by}: ${JSON.stringify(trace.exit)}`);
        const calls = (fn: string) => trace.calls.reduce((n, [f, c]) => n + (trace.fns[f].name === fn ? c : 0), 0);
        assert.equal(calls('bye'), 1, `started by ${by}: what runs at the end is traced`);
        const uncaught = trace.exceptions.filter((x) => x.uncaught);
        const thrown = trace.exceptions.filter((x) => x.type === 'ValueError');
        assert.equal(uncaught.length, how === 'threads' || ending === CRASH ? 1 : 0, JSON.stringify(trace.exceptions));
        assert.equal(thrown.length, uncaught.length, 'told once, with where it came from');
        if (how === 'threads') assert.deepEqual(trace.threads.map((t) => t.entry !== undefined && trace.fns[t.entry].name), ['<module>', 'leaves', 'fails'], 'a thread each');
        if (how === 'a thread that goes on') {
          const main = trace.spans.fn.findIndex((f) => trace.fns[f].name === '<module>');
          assert.ok(uncaught[0].t <= trace.spans.end[main], 'when it left, not when the program had ended');
        }
      }
    });
  }
});
