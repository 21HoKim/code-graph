"""CodeGraph runtime tracer for Python (standard library only).

    python cg_tracer.py --root ROOT --out TRACE [--max-events N] [--values 0|1]
                        (--module MOD | SCRIPT) [ARGS...]

Runs SCRIPT (or ``-m MOD``) like ``python`` would and records, for code under
ROOT only, every call / return / exception per thread together with a short
summary of argument and return values and the identity (``id()``) of
non-primitive objects, so the viewer can follow one object across calls and
threads. Python 3.12+ uses ``sys.monitoring`` (code outside ROOT is disabled
after its first call, so libraries cost almost nothing); older versions fall
back to ``sys.setprofile``.

``start_auto()`` (called by the sitecustomize next to this file) traces a
whole process however it was started, with the settings from the environment
(CODE_GRAPH_TRACE, CODE_GRAPH_PY_ROOTS, …); its trace file is only created
once code under a root runs.

A process made by os.fork (multiprocessing's too) writes a trace of its own,
beside its parent's, from the moment it was made: it is in the calls its
parent had made, and goes on in them (`Tracer.after_fork`). The trace ends
where the process does, with os._exit too, or becomes another program
(os.exec…).

Either way the interpreter ends the program itself: what it was told to say,
its exit code, its own ``sys.excepthook``, its threads and atexit functions.
The trace ends last, and says how: the exit code, the exception no one caught
("crash"), the signal that stopped it ("stopped"). A stop (a signal, or the
viewer's file where there are none) ends trace and process from a thread of
the tracer's own (see `Tracer.stop`): the program may be anywhere.

With CODE_GRAPH_LIVE=1 a viewer can follow the program while it runs: a file
beside the trace (its name and ".live") says what runs right now (each thread's
call stack, call counts, caller → callee counts), written over every 200 ms.

Every call is also timed (the time the tracer spends in its own callbacks taken
out): the "prof" record at the end says, per function, its own and total time,
its longest call and its CPU time — what the heat view shows. The CPU time is
the own time less what the function waited, which is looked at only where the
program ran for longer than a few calls take (`_LONG`). What a traced call
costs outside the part the callbacks time of themselves is measured once at the
end (an empty function called in a loop, traced and not, its events written and
not) and written along, for the viewer to take out of every call.

It also records what the program talks to outside itself — the addresses it
connects to and serves on (with the bytes sent and received) and the files it
opens — per function, in the "io" record at the end (see `_Io`).
CODE_GRAPH_IO=0 turns that off.

With CODE_GRAPH_CONTROL (a folder shared with the viewer), hooks stop the
program at a function or at one caller → callee call when a condition on its
arguments holds (see `_Control`; the same control file as the C/C++ runtime,
runtime/c/cg_hook.c).

Output: JSON lines (schema code-graph-trace/1), see src/core/runtime/trace.ts.
"""
import _thread
import atexit
import binascii
import errno
import functools
import itertools
import json
import opcode
import os
import runpy
import sys
import threading
import time
import types
import weakref

_now = time.perf_counter_ns  # CLOCK_MONOTONIC on Linux, like the C/C++ runtime
# The same clock in seconds, and the CPU time of the thread that reads it: what every call reckons with
# (`Tracer.callbacks`), which the interpreter does quicker with these than with whole numbers of this size
_clock = time.perf_counter
_cpu = getattr(time, "thread_time", None)
_T0 = _now()
_WALL0 = time.time_ns()
_MISSING = object()
_SKIP_DIRS = {"site-packages", "dist-packages", ".venv", "venv", "env", "__pycache__", "node_modules", ".tox", ".git"}
# part of the function they are written in, as the interpreter has it since 3.12 (PEP 709); before, each ran as a function
# of its own (a generator expression does still: its calls come one at a time, whenever a value is asked of it)
_COMPREHENSIONS = {"<listcomp>", "<setcomp>", "<dictcomp>"}
_NEVER = float("inf")
_OUTSIDE = 1 << 14  # functions that are not the program's, known at once (`Tracer.first`)

# -- what the threads count (times in seconds, as `_clock` tells them) -------------------------------------------------
# The CPU clock, which takes longer to read than most calls take, is read after the program has run for this long
# without a call beginning or ending: whether it waited is told of such stretches, a shorter one counts as work
_LONG = 10e-6 if _cpu else _NEVER
# ... and after this long whatever the calls: what a thread waited in many short ones is not the next long one's
_STALE = 1e-3


def _ns(seconds):
    return round(seconds * 1e9)


class _Sum:
    """Calls added up."""
    __slots__ = ("again", "again_inner", "again_time", "ended", "in_longest", "inner", "longest", "open", "shortest",
                 "time", "waited", "written")

    def __init__(self):
        self.ended = self.open = self.written = 0  # that are over, that are not when the trace ends, that it has events of
        self.time, self.inner = 0.0, 0  # how long they took, the traced calls inside them
        self.again, self.again_time, self.again_inner = 0, 0.0, 0  # those of them inside a call of the same function
        self.longest, self.in_longest, self.shortest = 0.0, 0, _NEVER
        self.waited = 0.0  # how long the function itself waited, not one it called

    def add(self, more, handed=False):
        """`more` calls. `handed`: a process's parent made them (`Tracer.inherit`) and counts them; what they took in this
        one counts here."""
        self.time += more.time
        self.inner += more.inner
        self.again_time += more.again_time
        self.again_inner += more.again_inner
        self.waited += more.waited
        if handed:
            return
        self.ended += more.ended
        self.open += more.open
        self.written += more.written
        self.again += more.again
        if more.longest > self.longest:
            self.longest, self.in_longest = more.longest, more.in_longest
        self.shortest = min(self.shortest, more.shortest)


class _Code:
    """A function of the program: its code, its number, and its arguments' names as events begin them (`_arguments`)."""
    __slots__ = ("args", "code", "fid")

    def __init__(self, code, fid, args):
        self.code, self.fid, self.args = code, fid, args


class _Function:
    """A function on one thread: the rows of the calls it makes, by the code called (its `id`: a code object compares, and
    hashes, by all it holds), and how many of its own calls are open."""
    __slots__ = ("open", "out")

    def __init__(self):
        self.open, self.out = 0, {}


class _Row(_Sum):
    """The calls one function makes to another on one thread. `by`: the number of the one that calls (-1: none that is
    traced)."""
    __slots__ = ("args", "by", "code", "fid", "fn", "handed", "out")

    def __init__(self, by, called, fn, handed=False):
        _Sum.__init__(self)
        self.by, self.fn, self.out, self.handed = by, fn, fn.out, handed
        self.fid, self.code, self.args = called.fid, called.code, called.args


class _Thread:
    """A thread of the program: the calls it is in, and what it has counted. It alone changes this, so counting takes no
    lock, and no thread takes back what another counted meanwhile.

    A call it is in is a tuple: the row that counts it, `run` and `over` when it began, and the call around it. `top` is
    the innermost one; the outermost is in one of nobody's, whose function has the number -1. As long as nothing is called
    or ends, the thread's time goes on from `last`: `run` is brought up to date when something does, and leaves out what
    the tracer takes."""
    __slots__ = ("begun", "book", "cpu", "cpu_at", "cpu_seen", "due", "extra", "fns", "id", "last", "name", "other", "over",
                 "plain", "rows", "run", "sched", "sched0", "slot", "top")

    def __init__(self, number, book, at):
        self.id, self.name = number, "thread-%d" % number
        self.book = book  # where the events of its calls go (the tracer, or a `_Trial`)
        self.extra = 0  # what a call has to do besides counting (`Tracer.tell`)
        self.slot = None  # where libcg_io.so reads which function runs (`_Io.bind_thread`)
        self.fns, self.rows = {}, []
        self.top = _Row(-1, _Code(None, -1, ()), _Function()), 0.0, 0, None
        self.run, self.over = 0.0, 0  # the time the program had, the calls that are over
        # how many were over when the tracer had nothing left to do for them but to count (None: it still has), and what of its
        # time was not for these
        self.plain, self.other = None, 0.0
        # the scheduler's account of it at its start (native id, time on a CPU, time waiting for one) and over its life:
        # how much a busy machine stretched its calls (src/core/runtime/trace.ts readProfile)
        self.sched0 = self.sched = None
        self.cpu_seen = None  # its CPU clock when a stop signal landed on it
        self.starts(at)

    def starts(self, at):
        """Its time goes on from `at` (`_clock`)."""
        self.begun = self.last = at
        self.cpu = _cpu() if _cpu else 0.0
        self.cpu_at = now = _clock()  # (what the tracer did since `at` is no wait)
        self.due = now + _STALE if _cpu else _NEVER

    def spent(self):
        """The time the tracer took."""
        return self.last - self.begun - self.run

    def shift(self, d):
        """The process stood still for `d` seconds (`_Control`): no part of the trace."""
        self.last += d
        self.begun += d
        self.cpu_at += d
        self.due += d

    def look(self, was, a, b, row, cpu=None):
        """The program ran from `was` to `a`, in the function of `row`, and the tracer from there to `b`: reads the thread's
        CPU clock (`cpu`, where that has been done) for how much of the program's part it waited. A callback takes far less
        than `_LONG`: one that took more saw a function for the first time, or waited, or the whole process stood still,
        which tells nothing of what others cost."""
        if b - a > _LONG:
            self.other += b - a
        if cpu is None:
            cpu = _cpu()
        waited, ran = (b - self.cpu_at) - (cpu - self.cpu), a - was
        if waited < 0:  # a clock that goes in large steps (Windows): it was ahead, and is that much behind next time
            cpu += waited
        elif ran > _LONG:
            row.waited += min(waited, ran)
        self.cpu, self.cpu_at, self.due = cpu, b, b + _STALE

    def row(self, called, handed=False):
        """The running function calls `called` (a `_Code`) for the first time."""
        fn = self.fns.get(called.fid)
        if fn is None:
            fn = self.fns[called.fid] = _Function()
        by = self.top[0]
        row = _Row(by.fid, called, fn, handed)
        self.rows.append(row)
        if not handed:
            by.out[id(called.code)] = row
        return row

    def calls(self):
        """The calls it is in, the outermost first."""
        out, call = [], self.top
        while call[3] is not None:
            out.append(call)
            call = call[3]
        out.reverse()
        return out

    def stack(self):
        """The numbers of the functions it is in, the outermost first."""
        return [call[0].fid for call in self.calls()]

    def counted(self, end=None):
        """What it has counted: (caller, callee, handed) → a `_Sum`. `end`: the trace ends then (`_clock`), and the calls it
        is in count up to that moment."""
        out = {}
        for row in list(self.rows):  # (from a list: it may be counting now)
            out.setdefault((row.by, row.fid, row.handed), _Sum()).add(row)
        calls = self.calls() if end is not None else ()
        met, run, inside = set(), self.run + max(0.0, end - self.last) if calls else 0.0, len(calls)
        for row, began, over, _around in calls:
            inside -= 1
            one = _Sum()
            one.open = 1
            one.time = one.longest = one.shortest = max(0.0, run - began)
            one.inner = one.in_longest = self.over - over + inside
            if row.fid in met:
                one.again, one.again_time, one.again_inner = 1, one.time, one.inner
            met.add(row.fid)
            out[row.by, row.fid, row.handed].add(one)
        return out


class _Local(_thread._local):
    """Each thread's `_Thread`, as `s`. The class's own is that of a thread the trace does not know: it has no rows, so the
    first call there finds none, and is looked into (`Tracer.first`)."""
    s = _Thread(0, None, 0.0)


# -- calibration: a function doing nothing called in a loop (fids -2 and -3 while it runs); it takes an argument and
#    returns it, as most functions do, so the events written for it are like theirs ----------------------------------
_CAL_N = 250  # calls in one go: over before the machine interrupts it, most of the time
_CAL_GOES = 6  # the first only warms up


def _cal_empty(x):
    return x


def _cal_loop(n):
    f = _cal_empty
    for i in range(n):
        f(i)


class _Trial:
    """Where the calibration's events go (as the program's go to the `Tracer`): nowhere, once they are made."""
    zero = 0.0
    room = 2 * _CAL_N
    max_events = sys.maxsize

    def __init__(self):
        self.buf = []
        self.event = itertools.count(1).__next__

    def flush(self):
        del self.buf[:]


# -- the values of a call, as JSON: [kind, text, identity, size] without the first bracket, so that an argument's name goes
#    before them (src/core/runtime/trace.ts); text made by hand, as json.dumps takes six times as long ----------------
_quote = json.encoder.encode_basestring  # as json.dumps(…, ensure_ascii=False) writes a text
_PLAIN = {int, float, str, bool, type(None)}
_SHOWN = 60  # characters of a container
_LARGE = 10 ** _SHOWN  # numbers from here on, and below -_LARGE, are longer than that
_LEAST = -_LARGE


def _of_int(v):
    return f'"i","{v}"]' if -10 ** 15 < v < 10 ** 15 else f'"i","int({v.bit_length()} bits)"]'


def _of_text(v):
    return f'"s",{_quote(repr(v) if len(v) <= 48 else repr(v[:48]) + "…")}]'


def _of_bytes(v):
    return f'"s",{_quote(repr(bytes(v[:32])) + ("…" if len(v) > 32 else ""))}]'


def _cut(v):
    return v[:_SHOWN] if type(v) is str else v


def _written_out(v, t):
    """A small container of plain values as the program would write it, or the beginning of that; None for any other. (A
    text in it may be as long as memory: only what is shown of it is looked at.)"""
    if len(v) > (4 if t is dict else 8):
        return None
    cut = False
    for part in (v, v.values()) if t is dict else (v,):
        for x in part:
            kind = type(x)
            if kind is str:
                if len(x) > _SHOWN:
                    cut = True
            elif kind is int:
                if not _LEAST < x < _LARGE:
                    return None
            elif kind not in _PLAIN:
                return None
    if cut:
        v = {_cut(a): _cut(b) for a, b in v.items()} if t is dict else t([_cut(x) for x in v])
    text = repr(v)
    return text if len(text) <= _SHOWN else text[:_SHOWN - 1] + "…"


def _of_container(v):
    t, n = type(v), len(v)
    try:
        text = _written_out(v, t)
    except Exception:  # noqa: BLE001 - another thread changes it meanwhile: its type alone
        text = None
    return f'"c",{_quote(text or f"{t.__name__}[{n}]")},"{id(v):#x}",{n}]'


def _of_object(v):
    try:
        return '"o",%s,"%#x"]' % (_quote(type(v).__qualname__), id(v))
    except Exception:  # noqa: BLE001 - a class may be of a class that says anything there
        return f'"o","object","{id(v):#x}"]'


_VALUES = {
    type(None): lambda _: '"n","None"]',
    bool: lambda v: '"b","True"]' if v else '"b","False"]',
    int: _of_int,
    float: lambda v: f'"d","{v!r}"]',
    str: _of_text,
    bytes: _of_bytes,
    bytearray: _of_bytes,
    **dict.fromkeys((list, tuple, set, frozenset, dict), _of_container),
}


def _arguments(code):
    """The names of a function's arguments, each with what its value follows in an event."""
    n = code.co_argcount + code.co_kwonlyargcount + (1 if code.co_flags & 0x04 else 0) + (1 if code.co_flags & 0x08 else 0)
    return tuple((name, f"[{_quote(name)},") for name in code.co_varnames[:n])


def _values_of(names, frame):
    """The values of the names (`_arguments`) in a frame: [[name, kind, …], …]; null when they cannot be read."""
    out = []
    try:
        loc = frame.f_locals
        for name, begins in names:
            if name in loc:
                v = loc[name]
                out.append(begins + _VALUES.get(type(v), _of_object)(v))
    except Exception:  # noqa: BLE001 - locals that cannot be read: none
        return "null"
    return f"[{','.join(out)}]"


# -- before Python 3.12: what the hook of sys.setprofile is not told, read from the instruction the frame is at ---------
_ENDS = {opcode.opmap["RETURN_VALUE"], opcode.opmap["YIELD_VALUE"]}
_YIELD_FROM = opcode.opmap.get("YIELD_FROM", -1)  # up to 3.10; the frame waits at the instruction before it
_RESUME = opcode.opmap.get("RESUME", -1)  # 3.11
_WAITS = 0x20 | 0x80 | 0x200  # code flags: a generator, a coroutine, both


def _raised(frame):
    """A call that ends with None: does an exception leave it? (No, for one thrown into a generator that does not catch
    it: it waits where it yielded.)"""
    code, at = frame.f_code.co_code, frame.f_lasti
    return at < 0 or not (code[at] in _ENDS or (at + 2 < len(code) and code[at + 2] == _YIELD_FROM))


def _goes_on(frame):
    """A call: is it a generator or coroutine that waited, and goes on?"""
    code, at = frame.f_code.co_code, frame.f_lasti
    return at >= 0 and not (code[at] == _RESUME and code[at + 1] & 3 == 0)


def _said(exc):
    """An exception's message, as its program tells it (which may itself fail: that is no error of the traced call)."""
    try:
        return str.__str__(str(exc))[:300]  # (of a class of the program's that is a str, the text alone)
    except Exception:  # noqa: BLE001 - whatever the program's __str__ raises
        return ""


def _status(code):
    """The exit code that `sys.exit(code)` ends the process with."""
    return code if isinstance(code, int) else (0 if code is None else 1)


def _hostname():
    try:
        import socket

        return socket.gethostname().split(".")[0] or "host"
    except Exception:  # noqa: BLE001 - no host name: a generic one
        return "host"


# the interpreter's own, whatever the program (or this tracer, see _stand_in) puts in their place
_open = open
_close = os.close
_os_open = os.open
_exit = os._exit
_sleep = time.sleep
_start_thread = _thread.start_new_thread


def _own_thread(fn):
    """A thread of the tracer's own: not traced, not in the trace's list of threads, and taking none of the program's
    signals, which go to the threads that get them untraced (one that waits for them with signal.sigwait, say)."""
    import signal

    if not hasattr(signal, "pthread_sigmask"):  # Windows
        return _start_thread(fn, ())
    faults = {signal.SIGSEGV, signal.SIGBUS, signal.SIGFPE, signal.SIGILL}  # of the thread itself
    was = signal.pthread_sigmask(signal.SIG_BLOCK, signal.valid_signals() - faults)
    try:
        return _start_thread(fn, ())
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, was)


def _aside(fd):
    """Another descriptor for the file of `fd`, out of the program's way: the ones it opens have the numbers they would
    have without the tracer, and a daemon that closes what it was left with rarely comes that far (runtime/c/cg_trace.c
    `cgt_fopen` takes the same ones)."""
    try:
        import fcntl
        import resource
    except ImportError:  # Windows
        return fd
    most = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
    try:
        far = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, most - 24 if 64 <= most < 1024 else 1000)
    except (OSError, ValueError, OverflowError):  # no more to be had
        return fd
    _close(fd)
    return far


# How the tracer writes text: what is no character by itself (Python has such for the bytes of a file name that are no
# text, a program may have them in a message) as the escape JSON has for it, rather than not at all
_TEXT = {"encoding": "utf-8", "errors": "backslashreplace"}
_OURS = os.O_WRONLY | os.O_CREAT | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOINHERIT", 0) | getattr(os, "O_BINARY", 0)


def _open_new(path, first=0):
    """A new file, and its name: path, or path.1, path.2 … when another process already wrote there (from number `first`
    on). None: there are as many as there can be (MAX_TRACES in src/core/runtime/processes.ts)."""
    for i in range(1000):
        n = (first + i) % 1000
        name = path if n == 0 else f"{path}.{n}"
        try:
            fd = _os_open(name, _OURS | os.O_EXCL, 0o666)
        except FileExistsError:
            continue
        return _open(_aside(fd), "w", **_TEXT), name
    return None


# the tracer's own files, and where `_Io.kept` has their descriptors
_TRACE, _PICTURE = 0, 1


def _live():
    """Whether a viewer follows the run."""
    return os.environ.get("CODE_GRAPH_LIVE", "0") not in ("", "0")


def _picture_of(file):
    """The file of the live picture beside a trace (src/core/runtime/live.ts)."""
    return file + ".live"


def _program():
    """What the program is called: the name of its script, or of its package when it was started with -m."""
    first = (getattr(sys, "argv", None) or [""])[0]
    name = os.path.basename(first)
    if name == "__main__.py":
        name = os.path.basename(os.path.dirname(os.path.abspath(first)))
    return "python" if name in ("", "-c", "-m") else name


# -- what the program talks to outside itself --------------------------------------------------------------------------
_CODE_FILES = (".py", ".pyc", ".pyo", ".pyd", ".pyi", ".so", ".pth")
_MAX_EPS = 2048
_MAX_CONNS = 16384  # connections whose bytes are told in order, and the rows of all of them: as in cg_io.c
_MAX_FLOWS = 65536
_FLOW_GAP = 1000000  # ns
_NO_ROW = (None, None)
_CONN_PLAIN, _CONN_CUT = 1, 4  # flags of "conns": shifted by the direction (0 out, 1 in)


def _mode_of(mode, flags):
    """r, w or rw: an open() mode ("rb", "a+", …) or, for os.open, its flags."""
    if isinstance(mode, str):
        if "+" in mode:
            return "rw"
        return "r" if "r" in mode or not any(c in mode for c in "wax") else "w"
    if isinstance(flags, int):
        acc = flags & 3  # O_ACCMODE
        return "w" if acc == os.O_WRONLY else "rw" if acc == os.O_RDWR else "r"
    return "r"


class _Home:
    """What a stand-in is bound to (`_stand_in`): the module of its function, for whoever pickles or copies it, which look
    the function up there by name."""

    def __init__(self, module):
        self.__name__ = module

    def __getattr__(self, name):
        return getattr(sys.modules[self.__name__], name)

    def __reduce__(self):
        import importlib

        return importlib.import_module, (self.__name__,)

    def __deepcopy__(self, memo):
        return self

    def __repr__(self):
        return "<module %r>" % self.__name__


class _Signature:
    """What a stand-in names as the function it wraps: `inspect.signature` finds the arguments of the one it replaces here
    (worked out when it asks: `inspect` takes long to import)."""

    def __init__(self, orig):
        self.orig = orig

    @property
    def __signature__(self):
        import inspect

        sig = inspect.signature(self.orig)
        bound = inspect.Parameter("self", inspect.Parameter.POSITIONAL_ONLY)  # the one a bound method leaves out
        return sig.replace(parameters=[bound, *sig.parameters.values()])


def _stand_in(module, name, fn):
    """Puts `fn` in the place of `module.name`, a function of the interpreter written in C, so that the program can go on
    using it as one. A plain Python function would not do: kept as a class attribute it takes the instance for its first
    argument (pathlib keeps os.open, os.rename and io.open that way before Python 3.11), it cannot be sent to another
    process (multiprocessing), and the sets of os that say what a function supports do not know it (shutil.rmtree then
    follows symbolic links). A bound method does all three as the C function does. `fn` takes what it is bound to first."""
    orig = getattr(module, name)
    functools.update_wrapper(fn, orig)
    fn.__wrapped__ = _Signature(orig)
    new = types.MethodType(fn, _Home(module.__name__))
    for known in ("supports_dir_fd", "supports_fd", "supports_follow_symlinks", "supports_effective_ids"):
        functions = getattr(os, known, ())
        if orig in functions:
            functions.add(new)
    setattr(module, name, new)
    return new


def _after_import(name, fn):
    """fn() once module `name` is imported (now, when it is already)."""
    if name in sys.modules:
        fn()
        return
    import importlib.util

    # (not of importlib.abc's class: that takes 20 ms to import, and brings 40 modules the program may never ask for)
    class Finder:
        busy = False

        def find_spec(self, fullname, path=None, target=None):
            if fullname != name or Finder.busy:
                return None
            Finder.busy = True
            try:
                spec = importlib.util.find_spec(fullname)
            finally:
                Finder.busy = False
            loader = getattr(spec, "loader", None)
            if loader is None or not hasattr(loader, "exec_module"):
                return None
            o_exec = loader.exec_module

            def exec_module(module):
                o_exec(module)
                try:
                    sys.meta_path.remove(finder)
                except ValueError:
                    pass
                try:
                    fn()
                except Exception as e:  # noqa: BLE001 - never break the program
                    sys.stderr.write("codegraph: %s: %s\n" % (name, e))

            loader.exec_module = exec_module
            return spec

    finder = Finder()
    sys.meta_path.insert(0, finder)


class _FileKinds:
    """The file object classes of `_counted_file_classes`, by kind (text, random, writer, reader, raw)."""

    def __init__(self, kinds):
        self.kinds = kinds

    def __getitem__(self, kind):
        return self.kinds[kind]

    @staticmethod
    def mark(f, ep):
        """f's reads and writes are counted on endpoint ep from now on (None: not)."""
        if ep is not None:
            f._cg_ep = ep
        return f


def _counted_file_classes(io):
    """Subclasses of the io module's file classes whose reads and writes count on the program's function that makes
    them (`_Io.count`), with the bytes handed over: the outermost object the program calls counts, the layers below it
    (a text file's buffer, a buffer's descriptor) do not — they move the same bytes later, when the buffer fills or
    is flushed, often in another function. Each object counts once it is marked with its endpoint (`_cg_ep`)."""
    import _io

    inside = threading.local()  # a counted call under way on this thread: the layers it calls do not count

    def text_bytes(f, s):
        if not isinstance(s, str):
            return 0
        if s.isascii():
            return len(s)
        try:
            return len(s.encode(f.encoding or "utf-8", f.errors or "strict"))
        except Exception:  # noqa: BLE001 - an encoding that fails on the text: counted in characters
            return len(s)

    def size(f, r):
        if r is None:
            return 0
        if isinstance(r, int):
            return r
        if isinstance(r, str):
            return text_bytes(f, r)
        if isinstance(r, list):  # readlines
            return sum(size(f, x) for x in r)
        try:
            return len(r)
        except TypeError:
            return 0

    def counted(orig, inbound, of_text_arg=False):
        op = "read" if inbound else "write"

        def method(self, *a, **k):
            ep = getattr(self, "_cg_ep", None)
            if ep is None or getattr(inside, "on", False) or not io.on:
                return orig(self, *a, **k)
            inside.on = True
            try:
                r = orig(self, *a, **k)
            except io.AGAIN:
                raise
            except OSError:
                inside.on = False
                io.count(op, ep, 0, True)
                raise
            finally:
                inside.on = False
            io.count(op, ep, text_bytes(self, a[0]) if of_text_arg and a else size(self, r))
            return r

        return functools.update_wrapper(method, orig)

    def make(base, reads, writes, text=False, meta=type):
        ns = {}
        for name in reads:
            if hasattr(base, name):
                ns[name] = counted(getattr(base, name), True)
        for name in writes:
            if hasattr(base, name):
                ns[name] = counted(getattr(base, name), False, text)
        orig_close = base.close

        def close(self):
            ep = getattr(self, "_cg_ep", None)
            fd = None
            if ep is not None:
                try:
                    fd = self.fileno()
                except Exception:  # noqa: BLE001 - closed, detached
                    pass
            try:
                return orig_close(self)
            finally:
                if fd is not None and io.fds.get(fd) == ep:
                    io.fds.pop(fd, None)

        ns["close"] = functools.update_wrapper(close, orig_close)
        ns["__module__"] = base.__module__
        ns["__qualname__"] = base.__qualname__
        return meta(base.__name__, (base,), ns)

    reads = ("read", "read1", "readinto", "readinto1", "readline", "readall", "__next__")
    kinds = {
        "text": make(_io.TextIOWrapper, ("read", "readline", "__next__"), ("write",), text=True),
        "random": make(_io.BufferedRandom, reads, ("write",)),
        "writer": make(_io.BufferedWriter, (), ("write",)),
        "reader": make(_io.BufferedReader, reads, ()),
    }

    class _SameFileIO(type):
        """io.FileIO is this class while the program runs: every io.FileIO still passes for one"""

        def __instancecheck__(cls, obj):
            return isinstance(obj, _io.FileIO)

        def __subclasscheck__(cls, sub):
            return issubclass(sub, _io.FileIO)

    raw = make(_io.FileIO, ("read", "readinto", "readall", "readline", "__next__"), ("write",), meta=_SameFileIO)
    o_init = _io.FileIO.__init__

    def __init__(self, file, mode="r", closefd=True, opener=None):
        try:
            o_init(self, file, mode, closefd, opener)
        except OSError:
            io.opened(file, mode, failed=True)
            raise
        ep = io.opened(file, mode, fd=self.fileno())
        if ep is None and isinstance(file, int) and io.on:
            ep = io.file_endpoint(file, mode)
        _FileKinds.mark(self, ep)

    raw.__init__ = functools.update_wrapper(__init__, o_init)
    kinds["raw"] = raw
    return _FileKinds(kinds)


class _Conn:
    """A connection the program made or took, and its bytes in the order they went ("conns" and "flow" of cg_io.c)."""
    __slots__ = ("ep", "own", "other", "since", "at", "flags", "by", "flow", "shared")

    def __init__(self, ep, own, other):
        self.ep, self.own, self.other = ep, own, other
        self.since = [0, 0]  # bytes sent and received before this process counted
        self.at = [0, 0]  # ... and so far
        self.flags = 0
        self.by = None  # (fid, thread, time) that connected or accepted it
        self.flow = ([], [])  # per direction [fid, thread, n, bytes, first, last]
        self.shared = False  # by a datagram socket that serves many: with nobody's address asked, whose bytes are not known

    def forked(self):
        self.since = list(self.at)
        self.by = None
        self.flow = ([], [])


class _Io:
    """What the program talks to outside itself as it runs — the addresses it connects to and serves on, with the bytes
    sent and received, and the files it opens — counted per (function, thread, operation, endpoint) and written as the
    "io" record at the end, the same record the C/C++ runtime writes (runtime/c/cg_io.c, which explains its fields).

    Files: open() and what is made with it (io.open, pathlib, os.fdopen, tempfile), io.FileIO, os.open with os.read,
    os.write …, os.rename / os.replace — each read and write counted where the program makes it (`patch_files`).
    Sockets: the methods of socket.socket and ssl.SSLSocket. When libcg_io.so (cg_io.c built alone) is preloaded, it
    counts every socket of the process instead, those of C extensions (database drivers, gRPC) too, and this tracer
    tells it which function runs on each thread (`bind_thread`)."""

    AGAIN = (BlockingIOError, InterruptedError)

    def __init__(self, tracer):
        self.tracer = tracer
        self.lock = threading.RLock()  # re-entrant: counting may run a finalizer of the program's that writes a file
        self.on = False
        self.native = None  # libcg_io.so, when preloaded and started
        self.kept = [-1, -1]  # the descriptors of the tracer's own files, which are not the program's to close (`keep`)
        self.ssl = False
        self.skip = ()
        self.reset()

    def reset(self):
        self.eps = []
        self.index = {}
        self.rows = {}
        self.names = {}  # ip → the name looked up for it
        self.socks = weakref.WeakKeyDictionary()  # socket → its endpoint (-1: none)
        self.acting = threading.local()  # v: (call, fid) the I/O made right in that call counts for (see `act`)
        self.fds = {}  # descriptor of a file the program opened → its endpoint
        self.servers = weakref.WeakKeyDictionary()  # an asyncio server's socket → the function that set it up
        self.waiters = weakref.WeakKeyDictionary()  # socket → [fid waiting to write, fid waiting to read] (`wait`)
        self.lost = 0
        self.conns = []
        self.over = weakref.WeakKeyDictionary()  # socket → its connection (a datagram socket: the one used last)
        self.ends = {}  # (own address, the other end's) → the connection made between them last
        self.peers = {}  # datagrams: (endpoint, own address, other) → the "connection"
        self.flows = 0

    def forked(self):
        """In a process made by os.fork: it counts for itself, from its own time 0. What its parent knew of its files and
        sockets holds for it too: a connection the parent accepted is a server's in the child that answers it."""
        self.lock = threading.RLock()
        self.rows = {}
        self.lost = 0
        for c in self.conns:  # they go on where they are
            c.forked()
        self.flows = 0
        # the functions have new numbers
        self.waiters = weakref.WeakKeyDictionary()
        self.servers = weakref.WeakKeyDictionary()
        self.acting = threading.local()
        if self.native is not None:
            try:
                self.native.cgio_reset(_T0)
            except Exception:  # noqa: BLE001 - never break the program
                pass

    def keep(self, file, fd):
        """The tracer's `file` (_TRACE, _PICTURE) has descriptor `fd` from now on (-1: none)."""
        self.kept[file] = fd
        if self.native is not None:
            self.native.cgio_keep(file, fd)

    def start(self):
        if os.environ.get("CODE_GRAPH_IO", "1") in ("0", "false", "off"):
            return
        try:
            self.skip = self.interpreter_dirs()
            native = self.start_native()
            self.patch_files()
            if not native:
                self.patch_sockets()
            _after_import("asyncio", self.patch_asyncio)
            self.on = True
        except Exception as e:  # noqa: BLE001 - never break the program
            sys.stderr.write("codegraph: not recording the program's files and sockets: %s\n" % e)

    def interpreter_dirs(self):
        """Folders whose files are the interpreter's and its libraries' (the standard library, site-packages, this tracer)."""
        dirs = {os.path.dirname(os.__file__), os.path.dirname(os.path.realpath(__file__))}
        dirs.update(p for p in sys.path if p and ("site-packages" in p or "dist-packages" in p))
        try:
            import site

            dirs.update(site.getsitepackages())
            dirs.add(site.getusersitepackages())
        except Exception:  # noqa: BLE001 - a site module without them (an old virtualenv's): sys.path alone
            pass
        return tuple(d.rstrip(os.sep) + os.sep for d in dirs if d)

    # -- counting ---------------------------------------------------------------------------------------------------
    def endpoint(self, kind, role, addr, host="", local="", peer="", mode=""):
        if not self.tracer.values:
            addr = host = local = peer = ""
        key = (kind, role, addr, host or "", local or "", peer or "", mode)
        i = self.index.get(key)
        if i is not None:
            return i
        with self.lock:
            i = self.index.get(key)
            if i is None:
                if len(self.eps) >= _MAX_EPS:
                    return -1
                i = self.index[key] = len(self.eps)
                self.eps.append(list(key))
            return i

    def connection(self, ep, own, other):
        """A connection of endpoint `ep` between two addresses (None: no room, or addresses are not to be told)."""
        if ep < 0 or not self.tracer.values or len(self.conns) >= _MAX_CONNS:
            return None
        c = _Conn(ep, own, other)
        self.conns.append(c)
        self.ends[(own, other)] = c
        return c

    def follow(self, conn, inbound, fid, t, now, nbytes):
        """`nbytes` more on a connection: a row of its own, or more of the last one (see CGT_IO_GAP in cg_io.c). No lock:
        a row is written by its own thread alone."""
        d = 1 if inbound else 0
        if conn.flags and conn.flags & (_CONN_CUT << d):
            return
        flow = conn.flow[d]
        r = flow[-1] if flow else _NO_ROW
        if r[0] == fid and r[1] == t and (now - r[5] < _FLOW_GAP or self.flows >= _MAX_FLOWS // 2) and t:
            r[2] += 1
            r[3] += nbytes
            r[5] = now
        elif self.flows < _MAX_FLOWS:
            self.flows += 1
            flow.append([fid, t, 1, nbytes, now, now])
        else:
            conn.flags |= _CONN_CUT << d
            return
        conn.at[d] += nbytes

    def count(self, op, ep, nbytes=0, failed=False, fid=None, conn=None):
        """One more `op` on endpoint `ep` (over connection `conn`) by the function running on this thread (-1 outside
        traced functions), or by function `fid` (one that waited for it, see `wait`)."""
        if ep is None or ep < 0:
            self.lost += 1
            return
        waiter = fid
        t, call, fid = self.where()  # (thread 0: one that ran no traced function)
        acting = getattr(self.acting, "v", None)
        if acting is not None and acting[0] is call:
            fid = acting[1]  # the loop works for a function of the program (`act`); its callees count for themselves
            if fid is None:
                return  # counted where the program meets the data instead
        if fid < -1:
            fid = -1  # the calibration's
        if waiter is not None:
            fid = waiter
        now = _now() - _T0
        if conn is not None:
            if op in ("connect", "accept"):
                conn.by = (fid, t, now)
            elif nbytes > 0:
                self.follow(conn, op == "recv", fid, t, now, nbytes)
        key = (fid, t, op, ep)
        if not t:  # a row that several threads count in; each other one is its thread's own, no lock for it (see `Tracer.write`)
            self.lock.acquire()
        try:
            r = self.rows.get(key) or self.rows.setdefault(key, [0, 0, now, now, 0])
            r[0] += 1
            if nbytes > 0:
                r[1] += nbytes
            r[3] = now
            if failed:
                r[4] += 1
        finally:
            if not t:
                self.lock.release()

    # -- files ------------------------------------------------------------------------------------------------------
    def file_endpoint(self, file, mode=None, flags=None):
        """The endpoint of a file the program opens (None: not one of the program's — its code, the interpreter's).
        A file with no name (os.open of a folder with O_TMPFILE, tempfile.TemporaryFile) is "<folder>/(temporary)",
        as in cg_io.c."""
        if isinstance(file, int):
            return self.fds.get(file, self.fd_endpoint(file, mode))
        path = os.fsdecode(os.fspath(file))
        if path.endswith(_CODE_FILES) or "__pycache__" in path:
            return None
        path = os.path.abspath(path)
        if path.startswith(self.skip):
            return None
        tmp = getattr(os, "O_TMPFILE", 0)
        if tmp and isinstance(flags, int) and flags & tmp == tmp:
            path = os.path.join(path, "(temporary)")
        return self.endpoint("file", "file", path, mode=_mode_of(mode, flags))

    def fd_endpoint(self, fd, mode):
        """A descriptor opened elsewhere (inherited, by a C extension), made a file object (os.fdopen, open(fd)):
        its file, where the system tells it (Linux); None for anything but a file."""
        try:
            import stat

            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return None
            path = os.readlink("/proc/self/fd/%d" % fd)
        except (OSError, ValueError):
            return None
        if path.endswith(" (deleted)"):  # unlinked, or never named (O_TMPFILE): "/tmp/#1234 (deleted)"
            path = os.path.join(os.path.dirname(path), "(temporary)")
        return self.file_endpoint(path, mode)

    def opened(self, file, mode=None, flags=None, failed=False, fd=None):
        """`file` opened (or not): counted, and descriptor fd followed. Its endpoint (None: not followed)."""
        if not self.on or isinstance(file, int):
            return self.fds.get(file) if self.on and isinstance(file, int) else None
        try:
            ep = self.file_endpoint(file, mode, flags)
            if ep is None:
                return None
            self.count("open", ep, 0, failed)
            if fd is not None and ep >= 0:
                self.fds[fd] = ep
            return ep
        except Exception:  # noqa: BLE001 - never break the program
            return None

    def moved_fd(self, fd, inbound, nbytes, failed=False):
        """Bytes read or written through descriptor fd of a file the program opened."""
        ep = self.fds.get(fd)
        if ep is not None and self.on:
            self.count("read" if inbound else "write", ep, nbytes if nbytes and nbytes > 0 else 0, failed)

    def patch_files(self):
        """open() and everything made with it (io.open, pathlib, os.fdopen, tempfile …) returns a file object whose
        reads and writes are counted on the function that makes them, with the bytes it hands over (a text file:
        those of its characters, encoded) — not when the buffer goes to the file, which may be in another function
        (a member file written by log(), flushed by close or at exit). io.FileIO made directly, and os.open with
        os.read, os.write and the rest on its descriptor, the same."""
        import builtins
        import io as _io

        io = self
        o_open, o_os_open, o_rename, o_replace = builtins.open, os.open, os.rename, os.replace
        cls = _counted_file_classes(self)
        self.file_classes = cls

        def wrap(f, file, mode, buffering, newline, opener, closefd, ep):
            """f made again with counted layers: the outermost is the one the program calls"""
            if isinstance(f, _io.TextIOWrapper):
                enc, errs, lb, wt = f.encoding, f.errors, f.line_buffering, f.write_through
                t = cls["text"](f.detach(), enc, errs, newline, lb, wt)
                t.mode = mode
                return cls.mark(t, ep)
            for base, name in ((_io.BufferedRandom, "random"), (_io.BufferedWriter, "writer"), (_io.BufferedReader, "reader")):
                if isinstance(f, base):
                    raw = f.detach()
                    size = buffering if buffering > 1 else getattr(raw, "_blksize", 0)
                    return cls.mark(cls[name](raw, size if size > 1 else _io.DEFAULT_BUFFER_SIZE), ep)
            return f

        def open(_, file, mode="r", buffering=-1, encoding=None, errors=None, newline=None, closefd=True, opener=None):
            if buffering == 0 and isinstance(mode, str) and "b" in mode and "t" not in mode and io.on and encoding is None and errors is None and newline is None:
                return cls["raw"](file, mode, closefd, opener=opener)  # unbuffered: the descriptor's own file object
            try:
                f = o_open(file, mode, buffering, encoding, errors, newline, closefd, opener)
            except OSError:
                io.opened(file, mode, failed=True)
                raise
            if not io.on:
                return f
            try:
                fd = f.fileno()
                # an opener's os.open named the file already (tempfile opens a folder with O_TMPFILE that way)
                ep = io.fds.get(fd) if opener is not None else None
                if ep is None:
                    ep = io.opened(file, mode, fd=fd)
                if ep is None and isinstance(file, int):
                    ep = io.file_endpoint(file, mode)
                return f if ep is None else wrap(f, file, mode, buffering, newline, opener, closefd, ep)
            except Exception:  # noqa: BLE001 - never break the program
                return f

        def os_open(_, path, flags, mode=0o777, *, dir_fd=None):
            try:
                fd = o_os_open(path, flags, mode, dir_fd=dir_fd)
            except OSError:
                io.opened(path, flags=flags, failed=True)
                raise
            io.opened(path, flags=flags, fd=fd)
            return fd

        def moved(orig):
            def move(_, src, dst, *, src_dir_fd=None, dst_dir_fd=None):
                try:
                    r = orig(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
                except OSError:
                    io.opened(src, "r", failed=True)
                    io.opened(dst, "w", failed=True)
                    raise
                io.opened(src, "r")  # read from where it was, written where it is now: the way a copy is shown
                io.opened(dst, "w")
                return r

            return move

        _io.open = _stand_in(builtins, "open", open)
        _io.FileIO = cls["raw"]
        _stand_in(os, "open", os_open)
        _stand_in(os, "rename", moved(o_rename))
        _stand_in(os, "replace", moved(o_replace))
        self.patch_fds()

    def patch_fds(self):
        """os.read, os.write and the like on the descriptor of a file the program opened; os.close forgets it."""
        io = self

        def fd_call(name, inbound, nbytes, fd_of=lambda a: a[0]):
            orig = getattr(os, name, None)
            if orig is None:
                return

            def call(_, *a, **k):
                try:
                    r = orig(*a, **k)
                except io.AGAIN:
                    raise
                except OSError:
                    if a:
                        io.moved_fd(fd_of(a), inbound, 0, True)
                    raise
                if a:
                    io.moved_fd(fd_of(a), inbound, nbytes(r, a))
                return r

            _stand_in(os, name, call)

        def size(r, a):
            return r if isinstance(r, int) else len(r)

        fd_call("read", True, size)
        fd_call("pread", True, size)
        fd_call("readv", True, size)
        fd_call("preadv", True, size)
        fd_call("write", False, size)
        fd_call("pwrite", False, size)
        fd_call("writev", False, size)
        fd_call("pwritev", False, size)

        def across(name, make):
            """os.sendfile and the like: from one descriptor (read) to another (written), like cg_io.c"""
            orig = getattr(os, name, None)
            if orig is None:
                return

            def call(src, dst, args, named):
                try:
                    r = orig(*args, **named)
                except io.AGAIN:
                    raise
                except OSError:
                    io.moved_fd(src, True, 0, True)
                    io.moved_fd(dst, False, 0, True)
                    raise
                io.moved_fd(src, True, r)
                io.moved_fd(dst, False, r)
                return r

            _stand_in(os, name, make(call))

        across("sendfile", lambda call: lambda _, out_fd, in_fd, *a, **k: call(in_fd, out_fd, (out_fd, in_fd) + a, k))
        across("copy_file_range", lambda call: lambda _, src, dst, *a, **k: call(src, dst, (src, dst) + a, k))
        across("splice", lambda call: lambda _, src, dst, *a, **k: call(src, dst, (src, dst) + a, k))

        o_close, o_closerange, o_dup, o_dup2 = os.close, os.closerange, os.dup, os.dup2

        def close(_, fd):
            if fd in io.kept and fd >= 0:  # not one the program has opened
                raise OSError(errno.EBADF, os.strerror(errno.EBADF))
            io.fds.pop(fd, None)
            return o_close(fd)

        def closerange(_, lo, hi):
            for fd in [f for f in list(io.fds) if lo <= f < hi]:  # list(): another thread opens and closes files meanwhile
                io.fds.pop(fd, None)
            for own in sorted(io.kept):
                if lo <= own < hi:
                    o_closerange(lo, own)
                    lo = own + 1
            return o_closerange(lo, hi)

        def dup(_, fd):
            r = o_dup(fd)
            if fd in io.fds:
                io.fds[r] = io.fds[fd]
            return r

        def dup2(_, fd, fd2, *a, **k):
            if fd2 in io.kept and fd2 >= 0:
                io.tracer.make_way(fd2)
            r = o_dup2(fd, fd2, *a, **k)
            io.fds.pop(fd2, None)
            if fd in io.fds:
                io.fds[fd2] = io.fds[fd]
            return r

        for f in (close, closerange, dup, dup2):
            _stand_in(os, f.__name__, f)

    # -- sockets ----------------------------------------------------------------------------------------------------
    @staticmethod
    def kind(sock):
        import socket as S

        try:
            fam, typ = sock.family, sock.type
        except Exception:  # noqa: BLE001 - not a socket of the standard library: not counted
            return None
        if fam in (S.AF_INET, S.AF_INET6):
            return "tcp" if typ == S.SOCK_STREAM else "udp" if typ == S.SOCK_DGRAM else None
        if fam == getattr(S, "AF_UNIX", None):
            return "unix"
        return None

    @staticmethod
    def is_ip(host):
        import socket as S

        for fam in (S.AF_INET, S.AF_INET6):
            try:
                S.inet_pton(fam, host)
                return True
            except (OSError, ValueError, TypeError):  # noqa: PERF203 - two tries at most, once per address
                pass
        return False

    def text(self, a):
        """(address, ip) of a socket address: "1.2.3.4:80", "[::1]:80", "*:80" (any), a unix socket's path ("@name":
        abstract); the ip alone ("" when it is a name, or any)."""
        if isinstance(a, (str, bytes)):
            if isinstance(a, bytes):
                a = a.decode("utf-8", "replace")
            if a.startswith("\0"):
                a = "@" + a[1:].rstrip("\0").replace("\0", "@")
            return a, ""
        if not isinstance(a, tuple) or len(a) < 2:
            return "", ""
        host, port = a[0], a[1]
        if isinstance(host, bytes):
            host = host.decode("ascii", "replace")
        host = str(host)
        if host.startswith("::ffff:") and "." in host:
            host = host[7:]  # an IPv4 client of a dual-stack server
        if host in ("", "0.0.0.0", "::"):
            return "*:%s" % port, ""
        ip = host if self.is_ip(host) else ""
        return ("[%s]:%s" % (host, port) if ":" in host else "%s:%s" % (host, port)), ip

    @staticmethod
    def own_ip(sock):
        try:
            a = sock.getsockname()
            return a[0] if isinstance(a, tuple) and a[0] not in ("0.0.0.0", "::") else ""
        except OSError:
            return ""

    def client(self, sock, kind, address, failed):
        """The endpoint a client socket reaches: where it connected (the address it was given, a name resolved)."""
        addr, ip = self.text(address)
        host = address[0] if isinstance(address, tuple) and address and not ip and addr[:1] != "*" else ""
        if not failed:
            try:
                addr, ip = self.text(sock.getpeername())
            except OSError:
                pass  # still connecting
        host = host or self.names.get(ip, "")
        return self.endpoint(kind, "client", addr, host if host != ip else "", "" if failed else self.own_ip(sock))

    def link(self, sock, ep, peer=None):
        """`sock` just connected, or was accepted from `peer`: its connection. A unix socket's two ends have one path, and
        are told apart by the process that connected."""
        import socket as S

        self.over.pop(sock, None)
        try:
            if sock.family in (S.AF_INET, S.AF_INET6):
                own = self.text(sock.getsockname())[0]
                other = self.text(peer)[0] if peer is not None else self.eps[ep][2]
            elif sock.type != S.SOCK_STREAM:
                return None
            elif peer is None:
                own, other = "#%d" % os.getpid(), ""
            else:
                import struct

                pid = struct.unpack("3i", sock.getsockopt(S.SOL_SOCKET, S.SO_PEERCRED, 12))[0]
                if pid <= 0:
                    return None
                own, other = "", "#%d" % pid
        except (OSError, AttributeError):  # no SO_PEERCRED (macOS)
            return None
        c = self.connection(ep, own, other)
        if c is not None:
            self.over[sock] = c
        return c

    def peer(self, sock, ep, other):
        """The "connection" of a datagram socket with the address `other`."""
        c = self.over.get(sock)
        if c is not None and c.ep == ep and c.other == other:
            return c
        try:
            own = self.text(sock.getsockname())[0]
        except OSError:
            return None
        c = self.peers.get((ep, own, other))
        if c is None:
            c = self.connection(ep, own, other)
            if c is None:
                return None
            c.shared = self.eps[ep][1] == "server"
            self.peers[(ep, own, other)] = c
        self.over[sock] = c
        return c

    def connected(self, sock, address, failed):
        if not self.on:
            return
        try:
            if not self.ssl and "ssl" in sys.modules:
                self.patch_ssl()
            kind = self.kind(sock)
            if kind is None:
                return
            ep = self.client(sock, kind, address, failed)
            conn = None
            if not failed:
                self.socks[sock] = ep
                conn = self.link(sock, ep)
            self.count("connect", ep, 0, failed, conn=conn)
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def server(self, sock, kind):
        """The endpoint a socket serves on (its own address), -1 for none (an address the system picked)."""
        try:
            addr, _ = self.text(sock.getsockname())
        except OSError:
            return -1
        if not addr or addr.endswith(":0"):
            return -1
        return self.endpoint(kind, "server", addr)

    def bound(self, sock):
        import socket as S

        if not self.on:
            return
        try:
            kind = self.kind(sock)
            if kind == "udp" or (kind == "unix" and sock.type == S.SOCK_DGRAM):
                ep = self.server(sock, kind)
                if ep >= 0:
                    self.socks[sock] = ep
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def listening(self, sock, failed=False):
        if not self.on:
            return
        try:
            kind = self.kind(sock)
            if kind is None:
                return
            ep = self.server(sock, kind)
            if not failed:
                self.socks[sock] = ep
            self.count("listen", ep, 0, failed)
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def accepted(self, sock, conn, address, failed=False):
        if not self.on:
            return
        try:
            if not self.ssl and "ssl" in sys.modules:
                self.patch_ssl()
            kind = self.kind(sock)
            if kind is None:
                return
            if failed:
                self.count("accept", self.ep_of(sock), 0, True)
                return
            if kind == "unix":
                ep = self.ep_of(sock)  # its path says it all
            else:
                try:
                    own, _ = self.text(conn.getsockname())
                except OSError:
                    own = ""
                ep = self.endpoint(kind, "server", own, peer=self.text(address)[1])
            self.socks[conn] = ep
            self.count("accept", ep, 0, False, self.waited(sock, True), self.link(conn, ep, address))
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def ep_of(self, sock):
        """A socket's endpoint: where it connected or serves (connect, listen, bind of a datagram socket); a socket
        connected elsewhere (made from a descriptor) is looked at once; one wrapped for TLS goes on with the connection of
        the socket it was made from, which has the same addresses. -1: none, a datagram socket
        that sends to (or hears from) an address per call — its own port, picked by the system, serves nothing."""
        ep = self.socks.get(sock)
        if ep is not None:
            return ep
        ep = -1
        kind = self.kind(sock)
        if kind is not None:
            try:
                peer = sock.getpeername()
                known = self.ends.get((self.text(sock.getsockname())[0], self.text(peer)[0]))
                if known is None:
                    ep = self.client(sock, kind, peer, False)
                else:
                    ep = known.ep
                    self.over[sock] = known
            except OSError:
                pass
        try:
            self.socks[sock] = ep
        except TypeError:
            pass
        return ep

    def wait(self, sock, inbound):
        """A non-blocking socket had nothing to move yet ("again"): the function that asked hands it to an event loop,
        and the move that follows counts for it, wherever the loop makes it (as in cg_io.c)."""
        if not self.on:
            return
        try:
            w = self.waiters.get(sock)
            if w is None:
                w = self.waiters[sock] = [None, None]
            w[1 if inbound else 0] = self.current_fid()
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def waited(self, sock, inbound):
        """The function the move now made on sock was waited for by, if not the running one (None)."""
        w = self.waiters.get(sock) if self.waiters else None
        if w is None:
            return None
        fid, w[1 if inbound else 0] = w[1 if inbound else 0], None
        return fid if fid is not None and fid != self.current_fid() else None

    def moved(self, sock, inbound, nbytes, failed=False, plain=False):
        """`nbytes` moved on a connected socket; `plain`: counted decrypted, not as they go over the wire."""
        if not self.on:
            return
        try:
            ep = self.ep_of(sock)
            if ep >= 0:
                conn = self.over.get(sock)
                if conn is not None:
                    if conn.shared:
                        conn = None
                    elif plain:
                        conn.flags |= _CONN_PLAIN << (1 if inbound else 0)
                self.count("recv" if inbound else "send", ep, nbytes, failed, self.waited(sock, inbound), conn)
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def datagram(self, sock, inbound, address, nbytes, failed=False):
        """Sent to or received from `address`: on the socket's endpoint when it serves (a reply to a client) or is
        connected, else on that address."""
        if not self.on:
            return
        try:
            ep = self.ep_of(sock)
            serves = ep >= 0 and self.eps[ep][1] == "server"
            if ep >= 0 and self.eps[ep][0] == "tcp":  # connected: the address given means nothing
                self.moved(sock, inbound, nbytes, failed)
                return
            if address is not None and (ep < 0 or (not inbound and not serves)):
                kind = self.kind(sock)
                if kind is None:
                    return
                addr, ip = self.text(address)
                host = address[0] if isinstance(address, tuple) and not ip and addr[:1] != "*" else self.names.get(ip, "")
                ep = self.endpoint(kind, "client", addr, host)
            if ep >= 0:
                other = self.text(address)[0] if address is not None else ""
                conn = self.peer(sock, ep, other) if other and nbytes > 0 and self.eps[ep][0] == "udp" else self.over.get(sock)
                self.count("recv" if inbound else "send", ep, nbytes, failed, self.waited(sock, inbound), conn)
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def looked_up(self, host, result):
        """getaddrinfo(host): the addresses it gave are known by that name from now on."""
        if not self.on or not isinstance(host, (str, bytes)):
            return
        try:
            name = host.decode() if isinstance(host, bytes) else host  # novermin - bytes.decode, never str.decode
            if not name or self.is_ip(name):
                return
            for r in result[:16]:
                ip = self.text(r[4])[1]
                if ip:
                    self.names[ip] = name
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def patch_sockets(self):
        import socket as S

        io = self
        C = S.socket
        again = self.AGAIN + ((S.timeout,) if S.timeout not in self.AGAIN else ())

        def size(data):
            try:
                with memoryview(data) as m:
                    return m.nbytes
            except TypeError:
                return 0

        def wrap(name, make):
            orig = getattr(C, name, None)
            if orig is not None:
                w = functools.wraps(orig)(make(orig))
                setattr(C, name, w)

        def connect_(orig):
            def connect(sock, address):
                try:
                    r = orig(sock, address)
                except again:
                    io.connected(sock, address, False)  # a non-blocking connect on its way
                    raise
                except OSError:
                    io.connected(sock, address, True)
                    raise
                io.connected(sock, address, False)
                return r

            return connect

        def connect_ex_(orig):
            def connect_ex(sock, address):
                r = orig(sock, address)
                if r not in (errno.EALREADY, errno.EISCONN):  # asked again: the same connection
                    io.connected(sock, address, r not in (0, errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EINTR))
                return r

            return connect_ex

        def bind_(orig):
            def bind(sock, address):
                r = orig(sock, address)
                io.bound(sock)
                return r

            return bind

        def listen_(orig):
            def listen(sock, *a):
                try:
                    r = orig(sock, *a)
                except OSError:
                    io.listening(sock, True)
                    raise
                io.listening(sock)
                return r

            return listen

        def accept_(orig):
            def accept(sock):
                try:
                    conn, address = orig(sock)
                except again as e:
                    if isinstance(e, BlockingIOError):
                        io.wait(sock, True)
                    raise
                except OSError:
                    io.accepted(sock, None, None, True)
                    raise
                io.accepted(sock, conn, address)
                return conn, address

            return accept

        looks = getattr(S, "MSG_PEEK", 0) | getattr(S, "MSG_ERRQUEUE", 0)

        def stays(flags, a):
            """a receive that takes nothing: it only looks at the data (`flags`: which argument has them)"""
            return flags is not None and len(a) > flags and isinstance(a[flags], int) and a[flags] & looks

        def stream_(inbound, nbytes, flags=None):
            def make(orig):
                def call(sock, *a, **k):
                    try:
                        r = orig(sock, *a, **k)
                    except again as e:
                        if isinstance(e, BlockingIOError):  # not a timeout: nothing yet, a loop will be told
                            io.wait(sock, inbound)
                        raise
                    except OSError:
                        io.moved(sock, inbound, 0, True)
                        raise
                    if not stays(flags, a):
                        io.moved(sock, inbound, nbytes(r, a))
                    return r

                return call

            return make

        def dgram_(inbound, nbytes, address, flags=None):
            def make(orig):
                def call(sock, *a, **k):
                    try:
                        r = orig(sock, *a, **k)
                    except again as e:
                        if isinstance(e, BlockingIOError):  # not a timeout: nothing yet, a loop will be told
                            io.wait(sock, inbound)
                        raise
                    except OSError:
                        io.moved(sock, inbound, 0, True)
                        raise
                    if not stays(flags, a):
                        io.datagram(sock, inbound, address(r, a, k), nbytes(r, a))
                    return r

                return call

            return make

        wrap("connect", connect_)
        wrap("connect_ex", connect_ex_)
        wrap("bind", bind_)
        wrap("listen", listen_)
        wrap("accept", accept_)
        wrap("send", stream_(False, lambda r, a: r))
        wrap("sendall", stream_(False, lambda r, a: size(a[0]) if a else 0))
        wrap("recv", stream_(True, lambda r, a: len(r), 1))
        wrap("recv_into", stream_(True, lambda r, a: r, 2))
        # sendto(data, address) or sendto(data, flags, address); sendmsg(buffers, ancdata, flags, address)
        wrap("sendto", dgram_(False, lambda r, a: r, lambda r, a, k: a[-1] if len(a) >= 2 else k.get("address")))
        wrap("sendmsg", dgram_(False, lambda r, a: r, lambda r, a, k: a[3] if len(a) >= 4 else k.get("address")))
        wrap("recvfrom", dgram_(True, lambda r, a: len(r[0]), lambda r, a, k: r[1], 1))
        wrap("recvfrom_into", dgram_(True, lambda r, a: r[0], lambda r, a, k: r[1], 2))
        wrap("recvmsg", dgram_(True, lambda r, a: len(r[0]), lambda r, a, k: r[3], 2))
        o_gai = S.getaddrinfo

        @functools.wraps(o_gai)
        def getaddrinfo(host, *a, **k):
            r = o_gai(host, *a, **k)
            io.looked_up(host, r)
            return r

        S.getaddrinfo = getaddrinfo

    def patch_ssl(self):
        """TLS moves its bytes through ssl.SSLSocket's own methods (not those of socket.socket). Wrapped once ssl is
        imported, before its first socket connects."""
        self.ssl = True
        if self.native is not None:
            return  # libcg_io.so counts the encrypted bytes
        import ssl

        io = self
        C = ssl.SSLSocket
        again = self.AGAIN + (ssl.SSLWantReadError, ssl.SSLWantWriteError)

        def counted(name, inbound, nbytes):
            orig = getattr(C, name, None)
            if orig is None:
                return

            @functools.wraps(orig)
            def call(sock, *a, **k):
                try:
                    r = orig(sock, *a, **k)
                except again:
                    raise
                except OSError:
                    io.moved(sock, inbound, 0, True)
                    raise
                if getattr(sock, "_sslobj", None) is not None:  # unwrapped: socket.socket's methods count it
                    io.moved(sock, inbound, nbytes(r), plain=True)
                return r

            setattr(C, name, call)

        counted("send", False, lambda r: r)
        counted("write", False, lambda r: r)
        counted("read", True, lambda r: r if isinstance(r, int) else len(r))

    # -- I/O done by an event loop for the program ------------------------------------------------------------------
    def where(self):
        """What this thread runs: its number (0: the trace does not know it), its innermost traced call (None: it is in
        none), and the function of that (-1)."""
        s = self.tracer.local.s
        call = s.top
        return s.id, None if call[3] is None else call, call[0].fid

    def current_fid(self):
        return self.where()[2]

    def act(self, fid, sock=None):
        """Until `unact`, the I/O that this thread makes right in the call it is in counts for function fid, not for the
        one running (an event loop's: asyncio.run under <module>). fid None: not counted at all — the program's side
        counts it where it meets the data; with libcg_io.so the reads of `sock` are left out meanwhile. A token for
        `unact`."""
        prev = getattr(self.acting, "v", None)
        self.acting.v = (self.where()[1], fid)
        slot = old = fd = None
        if self.native is not None:
            if fid is None:
                try:
                    fd = sock.fileno() if sock is not None else -1
                except Exception:  # noqa: BLE001 - a closed socket: no descriptor
                    fd = -1
                if fd >= 0:
                    self.native.cgio_quiet(fd, 1)
            else:
                slot = self.tracer.local.s.slot
                if slot is not None:
                    old = slot[0]
                    slot[0] = fid
        return (prev, slot, old, fd)

    def unact(self, token):
        prev, slot, old, fd = token
        self.acting.v = prev
        if slot is not None:
            slot[0] = old
        if fd is not None and fd >= 0:
            self.native.cgio_quiet(fd, 0)

    def handed(self, sock, inbound, nbytes, plain):
        """`nbytes` received (inbound) or sent on `sock`, met by the program where it counts them (`act` left them
        out where the socket moved them); `plain`: decrypted."""
        if not self.on or sock is None:
            return
        if self.native is not None:
            try:
                self.native.cgio_moved(sock.fileno(), (1 if inbound else 0) + (2 if plain else 0), nbytes)
            except Exception:  # noqa: BLE001 - never break the program
                pass
            return
        token = self.act(self.current_fid())
        try:
            self.moved(sock, inbound, nbytes, plain=plain)
        finally:
            self.unact(token)

    def user_fid(self, fn):
        """The tracer's id of fn when it is a function of the program (None: the standard library's, a builtin)."""
        code = getattr(getattr(fn, "__func__", fn), "__code__", None)
        if code is None:
            return None
        try:
            return self.tracer.fid(code)
        except Exception:  # noqa: BLE001 - a function the tracer cannot place: none
            return None

    def patch_asyncio(self):
        """asyncio reads a connection's socket when the event loop finds it ready, writes what the socket could not
        take at once later, and accepts connections for a server — in the loop's own functions, under asyncio.run.
        They count for the program's function that meets the data instead:

          reads     the protocol method the loop hands them to (data_received, buffer_updated, datagram_received of a
                    protocol class of the program) or, for streams, the StreamReader call that returns them (read,
                    readline, readexactly, readuntil), on the function awaiting it
          writes    the function that last wrote to the transport (its first try is made right there)
          accepts   the function that set the server up (create_server, start_server)"""
        try:
            from asyncio import base_events, selector_events as se, streams
        except Exception:  # noqa: BLE001 - an asyncio without these modules: left as it is
            return
        io = self
        ST, DT, Loop = se._SelectorSocketTransport, se._SelectorDatagramTransport, se.BaseSelectorEventLoop

        def receiver(transport, names):
            """the program's function the loop gives what it reads to (None: the standard library's own protocol)"""
            p = getattr(transport, "_protocol", None)
            p = getattr(p, "_app_protocol", p)  # TLS: the application's protocol under asyncio's own
            for name in names:
                m = getattr(type(p), name, None)
                if m is not None:
                    return io.user_fid(m)
            return None

        def reading(orig, names):
            @functools.wraps(orig)
            def read_ready(self, *a, **k):
                if not io.on:
                    return orig(self, *a, **k)
                token = io.act(receiver(self, names), getattr(self, "_sock", None))
                try:
                    return orig(self, *a, **k)
                finally:
                    io.unact(token)

            return read_ready

        def acting_as(attr, orig):
            @functools.wraps(orig)
            def call(self, *a, **k):
                fid = getattr(self, attr, None)
                if fid is None or not io.on:
                    return orig(self, *a, **k)
                token = io.act(fid)
                try:
                    return orig(self, *a, **k)
                finally:
                    io.unact(token)

            return call

        def noting(attr, orig):
            @functools.wraps(orig)
            def call(self, *a, **k):
                if io.on:
                    try:
                        setattr(self, attr, io.current_fid())
                    except Exception:  # noqa: BLE001 - an object that takes no new attribute (__slots__): not marked
                        pass
                return orig(self, *a, **k)

            return call

        for cls, name, names in (
            (ST, "_read_ready__data_received", ("data_received",)),
            (ST, "_read_ready__get_buffer", ("buffer_updated",)),
            (DT, "_read_ready", ("datagram_received",)),
        ):
            if hasattr(cls, name):
                setattr(cls, name, reading(getattr(cls, name), names))
        for cls in (ST, DT):
            for name in ("write", "writelines", "sendto"):
                if name in cls.__dict__:
                    setattr(cls, name, noting("_cg_writer", cls.__dict__[name]))
            for name in ("_write_ready", "_write_send", "_write_sendmsg"):
                if name in cls.__dict__:
                    setattr(cls, name, acting_as("_cg_writer", cls.__dict__[name]))
        # a server's connections: accepted for the function that set it up
        o_serve = Loop._start_serving

        @functools.wraps(o_serve)
        def _start_serving(self, protocol_factory, sock, *a, **k):
            if io.on:
                io.servers[sock] = io.current_fid()
            return o_serve(self, protocol_factory, sock, *a, **k)

        Loop._start_serving = _start_serving
        o_accept = Loop._accept_connection

        @functools.wraps(o_accept)
        def _accept_connection(self, protocol_factory, sock, *a, **k):
            fid = io.servers.get(sock) if io.on else None
            if fid is None:
                return o_accept(self, protocol_factory, sock, *a, **k)
            token = io.act(fid)
            try:
                return o_accept(self, protocol_factory, sock, *a, **k)
            finally:
                io.unact(token)

        Loop._accept_connection = _accept_connection

        # streams: what a StreamReader returns, on the coroutine awaiting it
        R = streams.StreamReader

        def socket_of(reader):
            tr = getattr(reader, "_transport", None)
            ts = tr.get_extra_info("socket") if tr is not None else None
            return getattr(ts, "_sock", ts)

        def decrypted(reader):
            tr = getattr(reader, "_transport", None)
            return tr is not None and tr.get_extra_info("sslcontext") is not None

        import contextvars

        reading_stream = contextvars.ContextVar("codegraph_stream_read", default=False)  # per task: readline → readuntil

        def stream_read(orig):
            @functools.wraps(orig)
            async def read(self, *a, **k):
                if reading_stream.get():
                    return await orig(self, *a, **k)
                mark = reading_stream.set(True)
                try:
                    r = await orig(self, *a, **k)
                finally:
                    reading_stream.reset(mark)
                if io.on and r:
                    io.handed(socket_of(self), True, len(r), decrypted(self))
                return r

            return read

        for name in ("read", "readline", "readexactly", "readuntil"):
            if name in R.__dict__:
                setattr(R, name, stream_read(R.__dict__[name]))
        del base_events

    # -- libcg_io.so ------------------------------------------------------------------------------------------------
    def start_native(self):
        """Starts libcg_io.so when it is preloaded (Linux, Run & Trace builds it where a C compiler is)."""
        if "libcg_io" not in os.environ.get("LD_PRELOAD", ""):
            return False
        try:
            import ctypes

            lib = ctypes.CDLL(None)
            lib.cgio_start.argtypes = [ctypes.c_longlong, ctypes.c_int]
            lib.cgio_slot.argtypes = [ctypes.c_int]
            lib.cgio_slot.restype = ctypes.c_void_p
            lib.cgio_dump.restype = ctypes.c_void_p
            lib.cgio_free.argtypes = [ctypes.c_void_p]
            lib.cgio_shift.argtypes = [ctypes.c_longlong]
            lib.cgio_quiet.argtypes = [ctypes.c_int, ctypes.c_int]
            lib.cgio_moved.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_longlong]
            lib.cgio_reset.argtypes = [ctypes.c_longlong]
            lib.cgio_keep.argtypes = [ctypes.c_int, ctypes.c_int]
            if not lib.cgio_start(_T0, 1 if self.tracer.values else 0):
                return False
        except (OSError, AttributeError):
            return False
        self.native = lib
        for file, fd in enumerate(self.kept):
            lib.cgio_keep(file, fd)
        self.c_int = ctypes.c_int
        self.string_at = ctypes.string_at
        return True

    def bind_thread(self, t):
        """This thread is the tracer's thread t. Where libcg_io.so reads which of its functions runs, for the tracer to
        write at every call (slot[0]); None: it counts nothing here."""
        if self.native is None:
            return None
        try:
            return memoryview(self.c_int.from_address(self.native.cgio_slot(t))).cast("B").cast("i")
        except Exception:  # noqa: BLE001 - never break the program
            return None

    def native_dump(self):
        try:
            p = self.native.cgio_dump()
            if not p:
                return None
            try:
                return json.loads("{" + self.string_at(p).decode("utf-8", "replace") + "}")
            finally:
                self.native.cgio_free(p)
        except Exception:  # noqa: BLE001 - no counts from the native library: Python's own
            return None

    # -- the record -------------------------------------------------------------------------------------------------
    def own_ips(self):
        """This machine's (container's) own addresses, from /etc/hosts (Docker writes the container's there)."""
        out = []
        try:
            import socket as S

            name = S.gethostname()
            with _open("/etc/hosts", encoding="utf-8", errors="replace") as f:
                for line in f:
                    parts = line.split("#")[0].split()
                    if len(parts) >= 2 and name in parts[1:] and not parts[0].startswith(("127.", "::1", "fe80:")):
                        out.append(parts[0])
        except Exception:  # noqa: BLE001 - no host name or hosts file: no addresses of its own
            pass
        return out

    def record(self):
        """The "io" record, or None when nothing was seen. Stops counting."""
        self.on = False
        with self.lock:
            rows = [[f, t, op, ep] + list(r) for (f, t, op, ep), r in list(self.rows.items())]
            eps = [list(e) for e in self.eps]
            used_here = [c for c in list(self.conns) if c.by or c.flow[0] or c.flow[1]]
            conns = [[c.ep, c.own, c.other, c.since[0], c.since[1], c.flags] + list(c.by or (-2, 0, 0)) for c in used_here]
            flow = [[i, d] + list(r) for i, c in enumerate(used_here) for d in (0, 1) for r in list(c.flow[d])]
            if self.tracer.forked:  # its parent's, but for those it used itself
                used = sorted({r[3] for r in rows})
                eps = [eps[i] for i in used]
                at = {i: n for n, i in enumerate(used)}
                for r in rows:
                    r[3] = at[r[3]]
                for c in conns:
                    c[0] = at[c[0]]
        ips = self.own_ips()
        lost = self.lost
        if self.native is not None:
            nat = self.native_dump()
            if nat:
                base, first = len(eps), len(conns)
                eps += nat.get("eps", [])
                rows += [r[:3] + [r[3] + base] + r[4:] for r in nat.get("rows", []) if len(r) >= 9]
                conns += [[c[0] + base] + c[1:] for c in nat.get("conns", [])]
                flow += [[r[0] + first] + r[1:] for r in nat.get("flow", [])]
                ips += [ip for ip in nat.get("ips", []) if ip not in ips]
                lost += nat.get("lost", 0)
        if not eps:
            return None
        return {"k": "io", "eps": eps, "rows": rows, "conns": conns, "flow": flow, "ips": ips, "lost": lost}

_HEX = "0123456789abcdefABCDEF"


def _unpct(s):
    """A word of the control file: %XX bytes (UTF-8) back as text (src/core/runtime/hooks.ts `pct`)."""
    if "%" not in s:
        return s
    out = bytearray()
    i = 0
    while i < len(s):
        h = s[i + 1:i + 3]
        if s[i] == "%" and len(h) == 2 and h[0] in _HEX and h[1] in _HEX:
            out.append(int(h, 16))
            i += 3
        else:
            out += s[i].encode("utf-8")
            i += 1
    return out.decode("utf-8", "replace")


class _Val:
    """A value as a hook's condition sees it, with the C/C++ runtime's rules (runtime/c/cg_hook.c `cgt_val`):
    n nil · x number · b bool · s string (or bytes) · c container (its size) · o anything else."""
    __slots__ = ("t", "x", "s")

    def __init__(self, t, x=0, s=""):
        self.t, self.x, self.s = t, x, s

    @staticmethod
    def of(v, missing=False):
        if missing or v is None:
            return _Val("n")
        t = type(v)
        if t is bool:
            return _Val("b", 1 if v else 0)
        if t is int or t is float:
            return _Val("x", v)
        if t is str or t is bytes or t is bytearray:
            return _Val("s", 0, v)
        if t in (list, tuple, set, frozenset, dict):
            return _Val("c", len(v))
        return _Val("o")

    def truthy(self):
        t = self.t
        return (False if t == "n" else self.x != 0 if t in ("x", "b") else len(self.s) > 0 if t == "s"
                else self.x > 0 if t == "c" else True)


def _same_kind(a, b):
    """Two strings to compare: both text, or both bytes (a text literal against bytes as its UTF-8)."""
    x, y = a.s, b.s
    if isinstance(x, str) != isinstance(y, str):
        x = x.encode("utf-8") if isinstance(x, str) else bytes(x)
        y = y.encode("utf-8") if isinstance(y, str) else bytes(y)
    return x, y


def _compare(a, b, op):
    num = a.t in ("x", "b") and b.t in ("x", "b")
    if num:
        x, y = a.x, b.x
    elif a.t == "s" and b.t == "s":
        x, y = _same_kind(a, b)
    elif a.t == "n" or b.t == "n":
        return (a.t == b.t) if op == "==" else (a.t != b.t) if op == "!=" else False
    else:
        return op == "!="
    if op == "==":
        return x == y
    if op == "!=":
        return x != y
    if op == "<":
        return x < y
    if op == "<=":
        return x <= y
    if op == ">":
        return x > y
    return x >= y


def _eval(rpn, values):
    """Whether a condition (postfix, src/core/runtime/hooks.ts `parseCondition`) holds for a call's arguments
    (`values`: name → value). A malformed one never holds."""
    if not rpn:
        return True
    st = []
    for k in rpn:
        if len(k) > 1 and k[1] == ":" and k[0] in "anbs":
            v = k[2:]
            if k[0] == "a":
                st.append(_Val.of(values.get(v), v not in values))
            elif k[0] == "n":
                try:
                    st.append(_Val("x", float(v) if any(c in v for c in ".eEn") else int(v)))
                except ValueError:
                    return False
            elif k[0] == "b":
                st.append(_Val("b", 1 if v == "1" else 0))
            else:
                st.append(_Val("s", 0, _unpct(v)))
            continue
        if k == "nil":
            st.append(_Val("n"))
            continue
        if k in ("len", "!"):
            if not st:
                return False
            v = st.pop()
            if k == "!":
                st.append(_Val("b", 0 if v.truthy() else 1))
            elif v.t == "s":
                st.append(_Val("x", len(v.s.encode("utf-8")) if isinstance(v.s, str) else len(v.s)))
            elif v.t == "c":
                st.append(_Val("x", v.x))
            else:
                st.append(_Val("n"))
            continue
        if len(st) < 2:
            return False
        b = st.pop()
        a = st.pop()
        if k == "&&":
            r = a.truthy() and b.truthy()
        elif k == "||":
            r = a.truthy() or b.truthy()
        elif k == "has":
            if a.t != "s" or b.t != "s":
                r = False
            else:
                x, y = _same_kind(a, b)
                r = y in x
        elif k in ("==", "!=", "<", "<=", ">", ">="):
            try:
                r = _compare(a, b, k)
            except TypeError:
                r = False
        else:
            return False
        st.append(_Val("b", 1 if r else 0))
    return len(st) == 1 and st[0].truthy()


class _Control:
    """Hooks that stop the program at a function, or at one caller → callee call, when a condition on the call's
    arguments holds (src/core/runtime/hooks.ts writes the control file; runtime/c/cg_hook.c reads the same).

    Every 50 ms a thread of its own reads CONTROL/control; the program writes what its threads do to
    CONTROL/ev-<process>.jsonl. A thread stops once its call's arguments are in (`at`), at a hooked function whose
    condition holds, and waits until the viewer lets that pause go. While one is stopped the process is stopped:
    every other thread stops at its next call or return (one blocked in a system call or in untraced code goes on
    until it reaches one), and the time stopped is taken out of every clock of the trace. "One step" lets one thread
    go to its next call, the others staying stopped."""

    def __init__(self, tracer, folder):
        self.tr = tracer
        self.dir = folder
        self.tok = "%d-%x" % (os.getpid(), time.time_ns() & 0xFFFFFFFFFF)
        self.cond = threading.Condition()
        self.seq = None
        self.on = False
        self.hold_ext = False
        self.runs = -1
        self.stepgen = 1
        self.hooks = []  # (id, callee key, caller key or None, postfix condition)
        self.rel = {}  # pause → let go for one step
        self.nstep = 0
        # the pauses threads wait in now → made by a hook or a step (the others hold for it). Whether the process is
        # stopped is decided from them and the pauses let go (`rel`), not from the threads still waiting: a pause the
        # viewer let go stops nothing from that moment on, before its thread wakes
        self.waiting = {}
        self.steps = {}  # thread → the step generation it goes by
        self.known = {}  # fid → (file, first line, name, qualified name)
        self.callers = []  # per hook: the fids its caller key matches
        self.pseq = 0
        self.told = False  # the viewer has been told of this process (`_ev`)
        self.frz = None  # when the clock stopped (perf counter)
        self.held_ns = 0
        self.held_n = 0

    def start(self):
        self._read(True)  # the hooks as they are when the program starts: its first calls already stop
        _own_thread(self._loop)

    # -- matching functions to hooks -------------------------------------------------------------------------
    @staticmethod
    def _matches(key, info):
        if key is None:
            return False
        kfile, kline, kname, kqual = key
        rel, first, name, qual = info
        if name != kname:
            return False
        # the workspace's path and the tracer's (relative to its root: in a container, a shorter one)
        if not (rel == kfile or rel.endswith("/" + kfile) or kfile.endswith("/" + rel)):
            return False
        if 0 <= kline - first <= 6:  # decorators move co_firstlineno above the def line
            return True
        return bool(kqual) and (qual == kqual or qual.endswith("." + kqual)) and 0 <= kline - first <= 40

    def see(self, fid, info):
        """A function got its fid: which hooks stop at it, which take calls from it."""
        with self.cond:
            self.known[fid] = info
            self._match(fid, info)
        self.tr.tell()

    def _match(self, fid, info):
        hooked = [i for i, h in enumerate(self.hooks) if self._matches(h[1], info)]
        if hooked:
            self.tr.hooked[fid] = hooked
        else:
            self.tr.hooked.pop(fid, None)
        for i, h in enumerate(self.hooks):
            if h[2] is not None and self._matches(h[2], info):
                self.callers[i].add(fid)

    # -- the control file ------------------------------------------------------------------------------------
    def _read(self, first=False):
        """Reads the control file when it changed; False once it is gone (it was there before)."""
        try:
            with _open(os.path.join(self.dir, "control"), "rb") as f:
                text = f.read(256 * 1024).decode("utf-8", "replace")
        except FileNotFoundError:
            return first or self.seq is None
        except OSError:
            return True
        lines = text.split("\n")
        head = lines[0].split()
        if len(head) < 3 or head[0] != "cgc" or head[1] != "1" or head[2] == self.seq:
            return True
        self._apply(head[2], lines[1:])
        return True

    def _loop(self):
        while not self.tr.done:
            _sleep(0.05)
            if not self._read():
                break  # the viewer is done with this run: everyone goes on
        with self.cond:
            self.on = False
            self.rel = {}
            self.hooks = []
            self.tr.hooked.clear()
            self.hold_ext = False
            self.steps.clear()
            self.nstep = 0
            self._update()
            self.cond.notify_all()
        self.tr.tell()

    @staticmethod
    def _key(w):
        if w[0] == "-":
            return None
        return (_unpct(w[0]), int(w[1]), _unpct(w[2]), "" if w[3] == "-" else _unpct(w[3]))

    def _apply(self, seq, lines):
        hold, runs, rel, hooks = False, 0, {}, []
        for line in lines:
            w = line.split()
            if len(w) == 2 and w[0] == "hold":
                hold = w[1] == "1"
            elif len(w) == 2 and w[0] == "run":
                runs = int(w[1])
            elif len(w) == 4 and w[0] == "go" and w[1] == self.tok:
                rel[int(w[2])] = w[3] == "1"
            elif len(w) >= 11 and w[0] == "hook" and w[2] == "py":
                try:
                    hooks.append((w[1], self._key(w[3:7]), self._key(w[7:11]), w[11:]))
                except (ValueError, IndexError):
                    pass
        with self.cond:
            self.seq = seq
            self.on = True
            self.hold_ext = hold
            self.rel = rel
            if runs > self.runs:
                if self.runs >= 0:  # a resume: every step still going ends
                    self.stepgen += 1
                    self.steps.clear()
                    self.nstep = 0
                self.runs = runs
            if hooks != self.hooks:
                self.hooks = hooks
                self.callers = [set() for _ in hooks]
                self.tr.hooked.clear()
                for fid, info in list(self.known.items()):
                    self._match(fid, info)
            self._update()
            self.cond.notify_all()
        self.tr.tell()

    # -- stopping ------------------------------------------------------------------------------------------------
    def _update(self):
        """Under the lock: stopped while a hook or a step holds a thread, a thread steps (or is let go to step), or
        the viewer says so, and the threads holding for it go once it is not; the clock stands still while a thread
        waits and none is stepping."""
        if self.tr.ending:  # nothing changes any more (`end`)
            return
        held = origins = steps = 0
        for pid, origin in self.waiting.items():
            r = self.rel.get(pid)
            if r is None:
                held += 1
                origins += origin
            elif r:
                steps += 1
        stop = self.on and (self.hold_ext or origins > 0 or self.nstep + steps > 0)
        if self.tr.halt and not stop:
            self.cond.notify_all()
        if stop != self.tr.halt:
            self.tr.halt = stop
            self.tr.tell()
        want = held > 0 and self.nstep + steps == 0
        if want and self.frz is None:
            self.frz = _now()
        elif not want and self.frz is not None:
            self._shift(_now() - self.frz)
            self.frz = None

    def end(self):
        """The trace ends (the tracer's `ending` is set): the clock goes on, and nothing stops the process any more."""
        with self.cond:
            self.tr.halt = False
            if self.frz is not None:
                self._shift(_now() - self.frz)
                self.frz = None

    def _shift(self, d):
        """The time stopped leaves the trace: later times move back by it, and no thread has run in it."""
        global _T0  # noqa: PLW0603 - the trace's start time, which every event is measured from
        _T0 += d
        self.tr.zero = _T0 / 1e9
        for s in list(self.tr.states.values()):
            s.shift(d / 1e9)
        self.held_ns += d
        self.held_n += 1
        lib = self.tr.io.native
        if lib is not None:
            try:
                lib.cgio_shift(d)
            except Exception:  # noqa: BLE001 - never break the program
                pass

    def _ev(self, obj):
        try:
            says = [obj]
            if not self.told:
                self.told = True
                says.insert(0, {"k": "hello", "tok": self.tok, "pid": os.getpid(), "lang": "python", "exe": _program(),
                                "root": self.tr.root[:-1] or "/", "svc": os.environ.get("CODE_GRAPH_SERVICE", "")})
            # opened each time: a daemon may close every descriptor meanwhile, and its next file have this one's number
            with _open(os.path.join(self.dir, "ev-%s.jsonl" % self.tok), "a", **_TEXT) as f:
                f.write("".join(json.dumps(x, separators=(",", ":"), ensure_ascii=False) + "\n" for x in says))
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def _fns(self, fids):
        return {str(f): list(self.known[f]) for f in fids if f in self.known}

    def pause(self, s, why, hook, fid, at, frame=None):
        """The thread stops here until the viewer lets this pause go (a hold: until the process is no longer
        stopped)."""
        tr, t, stack = self.tr, s.id, s.stack()
        rec = {"k": "pause", "t": 0, "th": t, "tid": getattr(threading, "get_native_id", lambda: 0)(),
               "name": s.name, "why": why, "at": at, "fid": fid, "stack": stack}
        if hook is not None:
            rec["hook"] = hook
        if frame is not None:  # recorded values or not: it is one stop
            rec["args"] = json.loads(_values_of(_arguments(frame.f_code), frame)) or []
            rec["frames"] = self._frames(frame)
        rec["fns"] = self._fns(set(stack) | {fid})
        with self.cond:
            if self.steps.pop(t, None) == self.stepgen:
                self.nstep -= 1
            self.pseq += 1
            pid = rec["id"] = self.pseq
            self.waiting[pid] = why != "hold"
            self._update()
            rec["t"] = (self.frz if self.frz is not None else _now()) - _T0
            self._ev(rec)
            step = False
            while True:
                if tr.stopping:  # for good: nothing more of the program runs
                    self.cond.wait()
                    continue
                r = self.rel.get(pid)
                if r is not None:
                    step = r
                    break
                if not self.on or tr.done or (why == "hold" and not tr.halt):
                    break
                self.cond.wait(0.2)
            del self.waiting[pid]
            if step and self.on:
                self.steps[t] = self.stepgen
                self.nstep += 1
            self._update()
            go = {"k": "go", "id": pid, "t": _now() - _T0}
            if step:
                go["step"] = True
            self._ev(go)

    def _frames(self, frame):
        """The workspace's frames of the stopped thread, innermost first: each one's function, line and locals."""
        out = []
        f = frame
        while f is not None and len(out) < 8:
            of = self.tr.known.get(id(f.f_code))
            if of is not None:
                loc = []
                try:
                    for name, v in list(f.f_locals.items())[:24]:
                        if not name.startswith("__"):
                            loc.append([name] + json.loads("[" + _VALUES.get(type(v), _of_object)(v)))
                except Exception:  # noqa: BLE001 - a value that fails to show: the locals shown so far
                    pass
                out.append([of.fid, f.f_lineno or 0, loc])
            f = f.f_back
        return out

    def stepping(self, t):
        return self.steps.get(t) == self.stepgen

    def hold(self, s, fid, at):
        """A call or a return while the process is stopped: the thread stops before it records anything."""
        if self.tr.done or self.stepping(s.id):
            return
        self.pause(s, "hold", None, fid, at)

    def at(self, s, frame, hooks=True):
        """The arguments of the thread's innermost call are in: a step ends here, a hook whose caller and condition hold
        stops it (not a generator resuming: `hooks` false)."""
        if self.tr.done:
            return
        fid, caller = s.top[0].fid, s.top[0].by
        if self.stepping(s.id):
            self.pause(s, "step", None, fid, "call", frame)
            return
        hit = None
        idx = self.tr.hooked.get(fid) if hooks else None
        if idx:
            values = None
            for i in idx:
                try:
                    h = self.hooks[i]
                except IndexError:
                    continue
                if h[2] is not None and caller not in self.callers[i]:
                    continue
                if h[3] and values is None:
                    values = self._values(frame)
                if _eval(h[3], values or {}):
                    hit = h[0]
                    break
        if hit is not None:
            self.pause(s, "hook", hit, fid, "call", frame)
        elif self.tr.halt:
            self.pause(s, "hold", None, fid, "call", frame)

    @staticmethod
    def _values(frame):
        try:
            loc = frame.f_locals
            return {name: loc[name] for name, _ in _arguments(frame.f_code) if name in loc}
        except Exception:  # noqa: BLE001 - locals that cannot be read: none
            return {}


class Tracer:
    def __init__(self, root, out, max_events, values, lazy=False):
        roots = list(root) if isinstance(root, (list, tuple)) else [root]
        self.roots = tuple(os.path.realpath(r).rstrip(os.sep) + os.sep for r in roots if r)
        # file paths are relative to the one root, or to / when there are several
        self.root = self.roots[0] if len(self.roots) == 1 else os.sep
        here = os.path.dirname(os.path.realpath(__file__))
        self.own_files = {os.path.join(here, name) for name in ("cg_tracer.py", "cg_start.py")}
        self.program = None  # what `main` ran
        self.limit = max_events
        self.values = values
        self.pattern = out
        self.lazy = lazy
        # re-entrant: whatever allocates may run a finalizer of the program's, which calls its functions
        self.lock = threading.RLock()
        self.io = _Io(self)
        self.tool = None  # the tracer's number among the tools of sys.monitoring (from Python 3.12 on)
        self.profile = None  # the hook of sys.setprofile, before (each thread sets it for itself)
        # The functions, by the `id` of their code (what is in it is kept, so no other gets that id): the program's, and
        # what the hook of sys.setprofile passes over. The callbacks hold these two and `local` (`callbacks`)
        self.known, self.outside = {}, {}
        self.code_fid = {}  # code → its number: read once more (importlib.reload), it is the same function
        self.files = {}  # a file of code, as the interpreter names it → as the trace does (None: not the program's)
        self.local = _Local()
        folder = os.environ.get("CODE_GRAPH_CONTROL", "")
        self.ctl = _Control(self, folder) if folder else None
        # a process made by os.fork: by which process, in how many calls, whether that one's trace says what a traced
        # call costs (`take_off`), whether there is nothing to tell of it
        self.forked = 0
        self.within = 0
        self.measured = False
        self.passing = False
        self.forks = 0  # the processes it made: the number its next child looks for a file from
        self.pic = self.pictured = None  # the file of the live picture, and the checksum of what it holds (`picture`)
        self.reset()
        self.out = None if lazy else self.open()
        if hasattr(os, "register_at_fork"):
            os.register_at_fork(before=self.before_fork, after_in_parent=self.after_fork_in_parent, after_in_child=self.after_fork)

    def reset(self):
        self.zero = _T0 / 1e9  # the trace's time 0 on the clock of its calls (`_clock`)
        self.buf = []
        self.room = 1  # what may wait in it: the first record that begins a trace makes its file at once (`flush`)
        self.flushing = False
        # The number of an event is taken in one step: a thread set aside between reading a count and writing it would
        # take back what the others counted meanwhile
        self.event = itertools.count(1).__next__
        self.max_events = self.limit
        self.full = self.limit < 1  # there are no more to be written
        self.known.clear()
        self.code_fid.clear()
        self.nfn = 0
        self.keep = False
        self.local.__dict__.clear()
        self.threads = {}  # the interpreter's identifier of a thread → its `_Thread`
        self.states = {}  # its number → its `_Thread`
        self.nth = 0
        self.ended = {}  # what the threads that are gone counted (`_Thread.counted`)
        self.trial = None  # the calibration's `_Thread`
        # hooks (see _Control): the process is stopped; fid → the hooks that stop at it
        self.halt = False
        self.hooked = {}
        # how the program ends (`uncaught`, sys.exit), for the trace's last record
        self.exit_code, self.crash, self.stopped = 0, None, None
        self.stopping = False  # asked to end (`stop`)
        self.ending = False  # its last records are being taken and written (`finish`)
        self.done = False
        self.started = _T0, _WALL0  # (hooks move the clock on, `_Control._shift`)
        self.pid = os.getpid()
        self.tell()

    def begun(self):
        """Whether there is anything to tell of this process: code under a root ran in it. One made by os.fork may be in
        the middle of such code, and then become another program without running any more of it."""
        if not self.within:
            return self.keep or bool(self.nfn)
        return self.keep or self.counted() or any(s.over for s in list(self.states.values()))

    def open(self):
        """This process's trace: its file, what it says of itself written first (whoever follows the run, or stops it, knows
        of the process from now on). None: no file is to be had, it goes untraced."""
        new = _open_new(self.pattern.replace("{pid}", str(os.getpid())).replace("{host}", _hostname()), self.forks)
        if new is None:
            self.done = True
            self.uninstall()
            return None
        out, self.file = new
        self.io.keep(_TRACE, out.fileno())
        if _live():
            self.open_picture()
        self.room = 4000
        head = {"k": "h", "schema": "code-graph-trace/1", "lang": "python", "root": self.root[:-1] or "/", "clock": "ns",
                "pid": self.pid, "ppid": self.forked or os.getppid(), "exe": _program(), "python": sys.version.split()[0],
                "argv": getattr(sys, "argv", [""])[1:], "mono": self.started[0], "wall": self.started[1]}
        if len(self.roots) > 1:
            head["roots"] = [r[:-1] for r in self.roots]
        out.write(json.dumps(head, separators=(",", ":"), ensure_ascii=False) + "\n")
        out.flush()
        return out

    def withdraw(self):
        """There is nothing to tell of this process: the file it began with goes."""
        out, self.out = self.out, None
        if out is not None:
            self.io.keep(_TRACE, -1)
            out.close()
            os.unlink(self.file)
            self.room = 1
        if self.close_picture():
            os.unlink(_picture_of(self.file))

    def make_way(self, fd):
        """The program puts a file of its own on descriptor `fd`, one of the tracer's (os.dup2): that file takes another."""
        import fcntl

        with self.lock:
            other = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, fd + 1)
            if self.io.kept[_PICTURE] == fd:
                was, self.pic = self.pic, _open(other, "wb", 0)
                self.io.keep(_PICTURE, other)
            else:
                self.out.flush()
                was, self.out = self.out, _open(other, "w", **_TEXT)
                self.io.keep(_TRACE, other)
            was.close()  # (which it can be from now on)

    # -- fork: the child writes a trace of its own --------------------------------
    def before_fork(self):
        self.lock.acquire()  # no thread writes until the fork is made: the child would have what its file still held
        try:
            self.flush()
            if self.out is not None and not self.out.closed:
                self.out.flush()
        except Exception:  # noqa: BLE001 - never break the program
            pass

    def after_fork_in_parent(self):
        self.forks += 1
        if self.lock._is_owned():
            self.lock.release()

    def after_fork(self):
        """In the new process, before any of the program runs in it. Should its own trace not come about, it goes untraced:
        what the tracer holds here is the parent's, and a lock of that one's nobody would ever give back."""
        if self.done:
            return
        self.lock = threading.RLock()
        try:
            self.begin_child(sys._getframe(1))
        except Exception:  # noqa: BLE001 - never break the program
            self.out = None
            self.done = True
            self.uninstall()

    def begin_child(self, maker):
        """The new process has this thread alone, and goes on in the calls the thread was in, which its parent made. They
        are open from its beginning (its time 0, the moment it was made); its functions get numbers of their own. Its trace
        has its first line at once: it may sleep for long before it calls anything (see `open`). `maker`: the frame that
        forked."""
        global _T0, _WALL0
        _T0, _WALL0 = _now(), time.time_ns()
        s = self.threads.get(threading.get_ident())
        codes = [call[0].code for call in s.calls()] if s is not None else []
        self.measured = (self.begun() or self.within > 0) and (self.measured or self.counted())
        self.io.keep(_TRACE, -1)
        self.out = None  # the parent's (flushed) file
        self.close_picture()
        self.forked = self.pid
        self.within = len(codes)
        self.reset()
        self.io.forked()
        if maker.f_code.co_name == "_execute_child" and maker.f_globals.get("__name__") == "subprocess":
            self.passing = True  # it runs the program's preexec_fn, and becomes another program
            return
        self.out = self.open()
        if self.out is None:
            return
        if self.ctl is not None:  # a process of its own, with hooks of its own
            self.ctl = _Control(self, self.ctl.dir)
        self.inherit(codes)
        self.start_live()  # threads do not survive a fork
        self.start_control()
        for s in self.states.values():
            s.starts(_clock())  # making the trace took none of the calls' time

    def inherit(self, codes):
        """The first thread of a process made by os.fork, in the calls of its parent's that it goes on in."""
        ident = threading.get_ident()
        cur = threading._active.get(ident)
        for of_parent in ("_cc_parent", "_cc_by"):  # the thread that started it is not here
            getattr(cur, "__dict__", {}).pop(of_parent, None)
        if not codes:
            return  # known once it runs code under a root (`thread`)
        self.nth = 1
        s = self.local.s = self.states[1] = self.threads[ident] = _Thread(1, self, _clock())
        for code in codes:
            self.fid(code)
            row = s.row(self.known[id(code)], handed=True)
            row.fn.open = 1 + row.fn.open
            s.top = row, 0.0, 0, s.top
        s.name = cur.name if cur is not None else "MainThread"
        native = getattr(threading, "get_native_id", lambda: None)()
        if _sched(native) is not None:
            s.sched0 = native, 0, 0  # the scheduler's account of it began with it
        s.slot = self.io.bind_thread(1)
        if s.slot is not None:
            s.slot[0] = s.top[0].fid
        self.tell()
        self.write({"k": "t", "id": 1, "name": s.name, "t": 0, "in": s.stack()})

    # -- live: what runs right now, for a viewer following the run -----------------
    def start_control(self):
        if self.ctl is not None:
            self.ctl.start()

    def start_live(self):
        if _live():
            _own_thread(self._live_loop)

    def _live_loop(self):
        spent, least = 0, 0.05  # the first one soon: short programs are seen too
        while not self.done:
            _sleep(max(least, 20 * spent))  # the longer one takes, the later the next: a twentieth of the time at most
            least = 0.2
            a = _now()
            try:
                self.picture()
            except Exception:  # noqa: BLE001 - the next one tries again
                pass
            spent = (_now() - a) / 1e9

    def picture(self, end=False):
        """The live picture, for a viewer that follows the run: every thread's open calls right now, and the calls so far,
        by function and by caller → callee. Its file holds the latest one alone, written over the one before, with a
        checksum behind the text for who reads it in the middle of that: the same as the C runtime's (`cgt_picture` in
        runtime/c/cg_trace.c)."""
        with self.lock:
            if self.done and not end or not self.begun():
                return
            self.flush()  # the trace says what the functions are that the picture names
            if self.out is None or self.pic is None:
                return
            self.out.flush()
            alive = {self.threads[i].id for i in list(threading._active) if i in self.threads}
            stacks, calls, edges = [], {}, {k[:2]: n.ended for k, n in self.ended.items() if not k[2]}
            for s in list(self.states.values()):
                is_in = [call[0] for call in s.calls()]
                if s.id in alive:
                    stacks.append([s.id, s.name, [row.fid for row in is_in]])
                for rows, ended in ((is_in, False), (list(s.rows), True)):
                    for row in rows:
                        if not row.handed:
                            edges[row.by, row.fid] = edges.get((row.by, row.fid), 0) + (row.ended if ended else 1)
            for (_, b), n in edges.items():
                calls[b] = calls.get(b, 0) + n
            now = {"th": stacks, "calls": [[f, n] for f, n in calls.items()], "edges": [[a, b, n] for (a, b), n in edges.items()]}
            if end:
                now["end"] = True
            text = json.dumps(now, separators=(",", ":"), ensure_ascii=False).encode(**_TEXT)
            crc = binascii.crc32(text)
            if crc == self.pictured:  # nothing has happened since
                return
            self.pictured = crc
            self.pic.seek(0)
            self.pic.write(text + b"\t%08x\n" % crc)

    def open_picture(self):
        try:
            self.pic = _open(_aside(_os_open(_picture_of(self.file), _OURS | os.O_TRUNC, 0o666)), "wb", 0)
        except OSError:
            return  # the trace goes on without it
        self.io.keep(_PICTURE, self.pic.fileno())

    def close_picture(self):
        """Whether there was one."""
        pic, self.pic, self.pictured = self.pic, None, None
        if pic is None:
            return False
        self.io.keep(_PICTURE, -1)
        pic.close()
        return True

    # -- output ---------------------------------------------------------------
    def write(self, obj):
        """Keeps a record until there are enough of them to write. The lock is not taken for it: a thread that the
        interpreter sets aside while it holds one stops all others at their next record, and from then on they hand the
        lock and the interpreter to each other at every call (4 to 5 times slower, measured with 2 threads and with 4)."""
        line = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
        if self.ending:  # by another thread: this one waits until it has (`finish`)
            with self.lock:
                pass
        self.buf.append(line)
        if len(self.buf) >= self.room:
            self.flush()

    def flush(self):
        with self.lock:
            if not self.buf or self.flushing:  # (from inside: a finalizer of the program's that runs while it writes)
                return
            if self.out is None:
                if self.passing or not self.begun():
                    # no workspace code ran yet: no file; forget the threads seen so far
                    if len(self.buf) >= 4000 and not self.within:
                        del self.buf[:]
                        self.threads, self.states, self.nth = {}, {}, 0
                    return
                self.out = self.open()
                if self.out is None:
                    del self.buf[:]
                    return
            if not self.out.closed:
                self.flushing = True
                try:
                    n = len(self.buf)  # what other threads add meanwhile stays for the next time
                    lines = self.buf[:n]
                    del self.buf[:n]
                    self.out.write("\n".join(lines) + "\n")
                finally:
                    self.flushing = False

    # -- identities -----------------------------------------------------------
    def fid(self, code):
        """The number of a function of the program's; None for code that is in no file under a root."""
        of = self.known.get(id(code))
        if of is not None:
            return of.fid
        name = code.co_filename
        if not name or name.startswith("<") or code.co_name in _COMPREHENSIONS:
            return None
        file = self.files.get(name, _MISSING)
        if file is _MISSING:
            file = self.files[name] = self.place(name)
        if file is None:
            return None
        with self.lock:
            of = self.known.get(id(code))
            if of is not None:
                return of.fid
            f = self.code_fid.get(code)
            if f is None:
                f = self.code_fid[code] = self.nfn
                self.nfn += 1
                line, q = code.co_firstlineno, getattr(code, "co_qualname", code.co_name)
                self.write({"k": "f", "id": f, "file": file, "line": line, "name": code.co_name, "q": q})
                if self.ctl is not None:
                    self.ctl.see(f, (file, line, code.co_name, q))
            if self.tool is not None:
                self.watch(code)
            self.known[id(code)] = _Code(code, f, _arguments(code) if self.values else ())
        return f

    def place(self, name):
        """A file of code as the trace names it, from the root on; None when it is under none, or is a library's there."""
        real = os.path.realpath(name)
        if real in self.own_files or not real.startswith(self.roots):
            return None
        file = real[len(self.root):].replace(os.sep, "/")
        return None if any(part in _SKIP_DIRS for part in file.split("/")[:-1]) else file

    def thread(self, starts=None, at=None):
        """The thread that runs, which the trace knows from now on. `starts`: the thread object of one that starts just now
        (the identifier the interpreter gives it may have been that of a thread that has ended). `at`: when it is first
        seen (`_clock`; now)."""
        s = self.local.s
        if starts is None and (s is self.trial or self.states.get(s.id) is s):
            return s
        ident = threading.get_ident()
        with self.lock:
            had = self.threads.get(ident)
            if had is not None and starts is None:  # (a library in C may give it new thread-local values at every call)
                self.local.s = had
                return had
            self.nth += 1
            s = self.states[self.nth] = self.threads[ident] = _Thread(self.nth, self, _clock() if at is None else at)
        if had is not None:
            self.gone(had)
        native = getattr(threading, "get_native_id", lambda: None)()
        account = _sched(native)
        if account is not None:
            s.sched0 = native, account[0], account[1]
        s.slot = self.io.bind_thread(s.id)
        # threading._active is filled a moment after the thread starts, and has no thread that another library
        # started (asking threading.current_thread() would add it there, for the program to find)
        cur = starts or threading._active.get(ident)
        if cur is not None:
            s.name = cur.name
        self.write({"k": "t", "id": s.id, "name": s.name, "parent": getattr(cur, "_cc_parent", None),
                    "by": getattr(cur, "_cc_by", None),
                    "t": _now() - _T0, "daemon": bool(getattr(cur, "daemon", False))})
        self.tell()
        self.local.s = s
        return s

    # -- calls ------------------------------------------------------------------
    def callbacks(self):
        """What makes the functions that the interpreter calls as a call begins and as it ends. All that every call costs is
        in them, for the time it takes the program; what few of them need is in the methods they call.

        The time from the end of one callback to the beginning of the next is the program's (`_Thread.run`), all other the
        tracer's. Each of them reads the clock first and last, and writes the thread's clocks last, one after the other, so
        that another thread that looks at them finds them in step."""
        local, known, clock, long = self.local, self.known, _clock, _LONG
        first, held, astray, say_begin, say_end = self.first, self.held, self.astray, self.say_begin, self.say_end

        def beginning(fresh, unknown=None):
            """`fresh`: it is a call, not a generator that goes on. `unknown`: what the interpreter is told of code that is
            not the program's."""
            def begins(code, at, _exc=None):
                a = clock()
                s = local.s
                around = s.top
                try:
                    row = around[0].out[id(code)]
                except KeyError:
                    row = first(code, a)
                    if row is None:
                        return unknown
                    s = local.s
                    around = s.top
                extra = s.extra
                if extra > 3:
                    a = held(s, row.fid, "enter")
                    if a is None:
                        return None
                was = s.last
                run = s.run + a - was
                s.top = row, run, s.over, around
                row.fn.open += 1
                slot = s.slot
                if slot is not None:
                    slot[0] = row.fid
                if extra:
                    say_begin(s, row, at, a, fresh)
                b = clock()
                if b - was > long:
                    s.look(was, a, b, around[0])
                s.run = run
                s.last = b
                return None

            return begins

        def ending(raised):
            """`raised`: by an exception, which is told as the call's value."""
            def ends(code, at, value):
                a = clock()
                s = local.s
                row, began, before, around = s.top
                if row.code is not code:
                    if id(code) not in known or not astray(s, code, at, ends):
                        return
                    row, began, before, around = s.top
                extra = s.extra
                if extra > 3:
                    a = held(s, row.fid, "leave")
                    if a is None:
                        return
                was = s.last
                run = s.run + a - was
                took = run - began
                over = s.over
                inside = over - before
                s.top = around
                row.ended += 1
                row.time += took
                s.over = over + 1
                if took > row.longest:
                    row.longest = took
                    row.in_longest = inside
                if took < row.shortest:
                    row.shortest = took
                if inside:
                    row.inner += inside
                fn = row.fn
                fn.open = left = fn.open - 1
                if left:
                    row.again += 1
                    row.again_time += took
                    row.again_inner += inside
                slot = s.slot
                if slot is not None:
                    slot[0] = around[0].fid
                if extra:
                    say_end(s, row, at, a, value, raised)
                b = clock()
                if b - was > long or b > s.due:
                    s.look(was, a, b, row)
                s.run = run
                s.last = b

            return ends

        return beginning, ending

    def first(self, code, at):
        """The running function calls `code` for the first time on this thread (at `at`, `_clock`): the row of such calls.
        None: it is not the program's, or nothing is recorded any more."""
        if self.ending:  # by another thread: this one waits until it has (`finish`)
            with self.lock:
                pass
        if not self.done and self.fid(code) is not None:
            return self.thread(at=at).row(self.known[id(code)])
        if self.profile is not None:
            if self.done:
                sys.setprofile(None)  # only a thread itself can take its hook off
            else:
                if len(self.outside) >= _OUTSIDE:  # (a program may make code without end)
                    self.outside.clear()
                self.outside[id(code)] = code
        return None

    def held(self, s, fid, at):
        """A call begins or ends while the process is stopped (`_Control`) or another thread ends the trace: this one waits.
        The clock when it goes on; None: the trace has ended, nothing is recorded any more."""
        if self.halt:
            self.ctl.hold(s, fid, at)
        if self.ending or self.done:
            with self.lock:
                pass
            if self.done:
                if self.profile is not None:
                    sys.setprofile(None)  # only a thread itself can take its hook off
                return None
        return _clock()

    def astray(self, s, code, at, ends):
        """A call of `code` ends that is not the innermost one: whether it is open at all. If so, those inside it end first,
        of which the interpreter has not told (a library that switches between stacks of its own)."""
        call = s.top
        while call is not None and call[0].code is not code:
            call = call[3]
        if call is None:
            return False
        while s.top is not call:
            ends(s.top[0].code, at, _MISSING)
        return True

    def tell(self):
        """What the calls of every thread have to do besides counting, after something it follows from has changed: 1 for
        events to be written, 2 for hooks that may stop them, 4 for waiting before anything else (`held`). No lock: whoever
        changes something meanwhile tells it too, and one that finds what it told out of date tells it anew."""
        while True:
            now = self.full, bool(self.hooked), self.halt, self.ending or self.done
            self.extra = extra = (0 if now[0] else 1) + (2 if now[1] else 0) + (4 if now[2] or now[3] else 0)
            for s in list(self.states.values()):
                s.extra = extra
                if not now[0] or now[1]:
                    s.plain = None
                elif s.plain is None:
                    s.plain, s.other = s.over, s.spent()
            if now == (self.full, bool(self.hooked), self.halt, self.ending or self.done):
                return

    # -- events -----------------------------------------------------------------
    def say_begin(self, s, row, at, a, fresh):
        """The thread's call `row` began at `a`: its event, and the hook that stops it. `at`: its frame, where
        sys.setprofile tells of it."""
        if self.profile is not None:
            fresh = not (row.code.co_flags & _WAITS and _goes_on(at))
        elif row.args or s.extra != 1:
            at = sys._getframe(2)
        if s.extra & 1:
            book = s.book
            if book.event() <= book.max_events:
                row.written += 1
                args = _values_of(row.args, at) if fresh and row.args else "null"
                book.buf.append(f'["c",{int((a - book.zero) * 1e9)},{s.id},{row.fid},{args}]')
                if len(book.buf) >= book.room:
                    book.flush()
            else:
                self.full = True
                self.tell()
        if s.extra > 1 and (self.halt or (fresh and row.fid in self.hooked)):
            self.ctl.at(s, at, fresh)

    def say_end(self, s, row, at, a, value, raised):
        """The thread's call `row` ended at `a`: its event."""
        book = s.book
        if not s.extra & 1:
            return
        if book.event() > book.max_events:
            self.full = True
            self.tell()
            return
        call = f"{int((a - book.zero) * 1e9)},{s.id},{row.fid}"
        if raised:
            told = f'["x",{call},{_quote(type(value).__name__)},{_quote(_said(value))},{sys._getframe(2).f_lineno or 0}]'
        elif value is None and self.profile is not None and _raised(at):
            told = f'["x",{call},null,null,{at.f_lineno or 0}]'  # which one is not told
        elif self.values and value is not _MISSING:
            told = f'["r",{call},[{_VALUES.get(type(value), _of_object)(value)}]'
        else:
            told = f'["r",{call},null]'
        book.buf.append(told)
        if len(book.buf) >= book.room:
            book.flush()

    # -- what the threads counted -------------------------------------------------
    def counted(self):
        """Whether there was any call."""
        return bool(self.ended) or any(not row.handed for s in list(self.states.values()) for row in list(s.rows))

    def did(self, s, calls):
        """What a thread did, as the trace has it once it or the trace has ended: its time (CPU, callbacks, the scheduler's
        account), the events the callbacks only counted and their time for them, and the calls it made
        (`_Thread.counted`)."""
        cpu = sum(n.time for (by, _, _), n in calls.items() if by < 0) - sum(n.waited for n in calls.values())
        spent, plain = s.spent(), s.plain is not None
        return {"k": "agg", "threads": [[s.id, _ns(cpu) if _cpu else 0, _ns(spent), *(s.sched or (0, 0)),
                                         2 * (s.over - s.plain) if plain else 0, _ns(spent - s.other) if plain else 0]],
                "edges": [[by, fid, s.id, n.ended + n.open] for (by, fid, handed), n in calls.items() if not handed]}

    def gone(self, s):
        """The thread has ended for good (another one has its identifier: until then the interpreter may run something in
        it, a destructor say). What it did is written, and added to what the others counted: a program that starts one
        thread after another does not keep them all."""
        with self.lock:
            if self.done or s.top[3] is not None:  # (a call it was in ends with the trace)
                return
            calls = s.counted()
            self.write(self.did(s, calls))
            for key, n in calls.items():
                self.ended.setdefault(key, _Sum()).add(n)
            self.states.pop(s.id, None)

    def wind_up(self, end):
        """The trace ends at `end` (`_clock`): what each thread did (`did`), and the calls of all (`_Thread.counted`). Calls
        that still run (a server stopped, a thread blocked for good) count up to that moment."""
        idents = {s.id: ident for ident, s in self.threads.items()}
        did, every = [], {}
        for key, n in self.ended.items():
            every.setdefault(key, _Sum()).add(n)
        for s in list(self.states.values()):
            if s.sched is None:
                self.sched_take(s)
            if s.top[3] is not None and _cpu:
                cpu = self.cpu_of(idents.get(s.id))
                if cpu is None:
                    cpu = s.cpu_seen
                if cpu is None:  # out of reach: it counts as waiting
                    s.top[0].waited += max(0.0, end - s.last)
                else:
                    s.look(s.last, end, end, s.top[0], cpu)
            calls = s.counted(end)
            did.append(self.did(s, calls))
            for key, n in calls.items():
                every.setdefault(key, _Sum()).add(n)
        return did, every

    @staticmethod
    def cpu_of(ident):
        """The CPU clock of a thread; None when it is out of reach."""
        if ident == threading.get_ident():
            return _cpu()
        # another thread's only while it runs: an ended thread's id points at freed memory. A thread leaves
        # threading._active before it ends, and needs the GIL (held here) to do so.
        if ident not in threading._active or not hasattr(time, "pthread_getcpuclockid"):
            return None
        try:
            return time.clock_gettime(time.pthread_getcpuclockid(ident))
        except (OSError, ValueError, OverflowError):
            return None

    @staticmethod
    def profile_of(every):
        """The calls of all threads (`_Thread.counted`) as the trace's records: "prof", by function and by caller → callee,
        and "agg", how often each function was called."""
        fns, made, edges = {}, {}, []
        for (by, fid, handed), n in every.items():
            fns.setdefault(fid, _Sum()).add(n, handed)
            made[by] = made.get(by, 0.0) + n.time
            if not handed:
                edges.append([by, fid, n.ended + n.open, _ns(n.time), n.inner, n.written])
        rows, calls = [], []
        for fid, n in fns.items():
            times = n.ended + n.open
            own = max(0.0, n.time - made.get(fid, 0.0))
            rows.append([fid, times, _ns(own), _ns(n.time - n.again_time), times - n.again, n.inner - n.again_inner, _ns(n.longest),
                         n.in_longest, _ns(max(0.0, own - n.waited)) if _cpu else 0, n.written, -1 if n.shortest == _NEVER else _ns(n.shortest)])
            if times:
                calls.append([fid, times])
        return {"k": "prof", "fns": rows, "edges": edges, "cpu": _cpu is not None, "every": 0}, {"k": "agg", "calls": calls}

    # -- calibration ----------------------------------------------------------------
    def calibrate(self):
        """What a traced call costs beyond what the callbacks time of themselves (calling them, the interpreter's part,
        and caches cooled by writing events): an empty function called in a loop through the installed hooks, its
        events not written, then written. Returns per mode the time of the empty calls, that of the loop and that of the
        callbacks (seconds, the best of all goes), or None; `calibrated` finishes it once the hooks are gone.

        The processor may have gone faster or slower while the program ran than it does now, and its caches been colder. The
        callbacks tell: what they time of themselves for an event they only count is measured here, and in the run (`did`)."""
        for fid, code in ((-2, _cal_empty.__code__), (-3, _cal_loop.__code__)):
            self.known[id(code)] = _Code(code, fid, _arguments(code) if self.values else ())
            if self.tool is not None:
                self.watch(code)
        if self.profile is not None:  # set per thread: this may be one of the tracer's own (`stop`)
            sys.setprofile(self.profile)
        had = self.local.__dict__.get("s")
        rounds = ([], [])
        try:
            # the modes take turns (the machine's moods hit both alike)
            for r in range(_CAL_GOES):
                for written in (0, 1):
                    self.trial = self.local.s = s = _Thread(0, _Trial(), _clock())
                    s.extra = written
                    if self.io.native is not None:
                        s.slot = memoryview(bytearray(4)).cast("i")  # not the thread's own: what it does here is no one's
                    _cal_loop(_CAL_N)
                    took = {row.fid: row.time for row in s.rows}
                    if r and -2 in took and -3 in took:
                        rounds[written].append((took[-2], took[-3], s.spent()))
        finally:
            self.trial = None
            self.local.__dict__.clear()
            if had is not None:
                self.local.s = had
        return [[min(times) for times in zip(*goes)] for goes in rounds] if all(rounds) else None

    def calibrated(self, traced):
        """ns per call [inside the callee's own time, in all] for calls not written, then for calls written: the loop's
        own time traced less its time untraced. And what the callbacks time of themselves for an event not written."""
        plain = None
        for r in range(_CAL_GOES):
            a = _now()
            _cal_loop(_CAL_N)
            d = _now() - a
            if r and (plain is None or d < plain):
                plain = d
        out = []
        for inside, whole, _ in traced:
            everything = max(0.0, (whole * 1e9 - plain) / _CAL_N)
            out += [round(min(inside * 1e9 / _CAL_N, everything), 1), round(everything, 1)]
        return [*out, round(traced[0][2] * 1e9 / (2 * _CAL_N + 2), 1)]  # (the loop is a call too)

    def take_off(self):
        """Takes the hooks off, after measuring what they cost each call (None: not measured, or in the process this one
        was forked from: src/core/runtime/processes.ts)."""
        cal = None
        if self.counted() and not self.measured:
            try:
                cal = self.calibrate()
            except Exception:  # noqa: BLE001 - the trace ends without its calibration
                cal = None
        self.done = True
        self.uninstall()
        if cal is not None:
            try:
                cal = self.calibrated(cal)
            except Exception:  # noqa: BLE001 - the trace ends without its calibration
                cal = None
        return cal

    # -- sys.monitoring (3.12+) -------------------------------------------------
    def install_monitoring(self):
        mon = sys.monitoring  # novermin - called on Python 3.12+ alone
        for tool in (mon.PROFILER_ID, 3, 4, 5):
            try:
                mon.use_tool_id(tool, "code-graph")
                break
            except ValueError:
                continue
        else:
            return False
        self.tool = tool
        E = mon.events
        beginning, ending = self.callbacks()
        returns, unwinds = ending(False), ending(True)
        for event, callback in (
            (E.PY_START, beginning(True, mon.DISABLE)),
            (E.PY_RESUME, beginning(False)),
            (E.PY_THROW, beginning(False)),
            (E.PY_RETURN, returns),
            (E.PY_YIELD, returns),
            (E.PY_UNWIND, unwinds),
        ):
            mon.register_callback(tool, event, callback)
        # of every function its first call, which is asked for no more when it is not the program's; exceptions are told for
        # all code or none; the rest for the program's functions alone (`watch`)
        mon.set_events(tool, E.PY_START | E.PY_THROW | E.PY_UNWIND)
        return True

    def watch(self, code):
        """The interpreter tells how the calls of one of the program's functions end, too."""
        E = sys.monitoring.events  # novermin - called on Python 3.12+ alone
        sys.monitoring.set_local_events(self.tool, code, E.PY_RETURN | E.PY_YIELD | E.PY_RESUME)  # novermin - as above

    def uninstall(self):
        """No more is recorded (`done`): the interpreter calls nothing any more, or what it still does records nothing."""
        self.tell()
        if self.tool is not None:
            mon, tool, self.tool = sys.monitoring, self.tool, None  # novermin - on Python 3.12+ alone
            E = mon.events
            try:
                mon.set_events(tool, 0)
                for event in (E.PY_START, E.PY_RESUME, E.PY_THROW, E.PY_RETURN, E.PY_YIELD, E.PY_UNWIND):
                    mon.register_callback(tool, event, None)
                for of in list(self.known.values()):
                    mon.set_local_events(tool, of.code, 0)
                mon.free_tool_id(tool)
            except Exception:  # noqa: BLE001 - monitoring already off
                pass
        if self.profile is not None:  # (every other thread takes its own off, `held`)
            sys.setprofile(None)
            threading.setprofile(None)

    # -- sys.setprofile (3.8 - 3.11) --------------------------------------------
    def install_profile(self):
        beginning, ending = self.callbacks()
        begins, ends, outside = beginning(True), ending(False), self.outside

        def prof(frame, event, arg):
            if event == "call":
                code = frame.f_code
                if id(code) not in outside:
                    begins(code, frame)
            elif event == "return":
                code = frame.f_code
                if id(code) not in outside:
                    ends(code, frame, arg)

        self.profile = prof
        threading.setprofile(prof)
        sys.setprofile(prof)

    # -- threads and exceptions --------------------------------------------------
    def patch_threading(self):
        tracer = self
        orig_start = threading.Thread.start

        def start(thread, *a, **k):
            try:
                thread._cc_parent = tracer.thread().id
                # the workspace function that called start() (through a Thread subclass's own start, too)
                f, by = sys._getframe(1), None
                while f is not None and by is None:
                    by = tracer.fid(f.f_code)
                    f = f.f_back
                thread._cc_by = by
                target = getattr(thread, "_target", None)
                code = getattr(target, "__code__", None)
                tracer.write(["s", _now() - _T0, thread._cc_parent, tracer.fid(code) if code is not None else None, thread.name])
            except Exception:  # noqa: BLE001 - never break the program
                pass
            return orig_start(thread, *a, **k)

        threading.Thread.start = start
        orig_boot = getattr(threading.Thread, "_bootstrap_inner", None)
        if orig_boot is not None:
            def boot(thread):
                show = getattr(thread, "_invoke_excepthook", None)

                def uncaught(me):
                    try:
                        exc = sys.exc_info()[1]
                        if not isinstance(exc, SystemExit):  # sys.exit() ends a thread, and no more
                            tracer.exception(exc, uncaught=True)
                    except Exception:  # noqa: BLE001 - the program's own hook runs next
                        pass
                    show(me)

                # where the thread calls threading.excepthook, which stays the program's to set and to compare
                if show is not None:
                    thread._invoke_excepthook = uncaught
                try:
                    tracer.thread(thread)
                    orig_boot(thread)
                finally:
                    try:
                        s = tracer.thread()
                        tracer.sched_take(s)
                        tracer.write(["e", _now() - _T0, s.id])
                    except Exception:  # noqa: BLE001 - never break the program
                        pass
            threading.Thread._bootstrap_inner = boot

    def sched_take(self, s):
        """The thread's time on a CPU and waiting for one since it was first seen (before its /proc entry goes)."""
        start = s.sched0
        now = _sched(start[0]) if start else None
        if now is not None and now[0] >= start[1] and now[1] >= start[2]:
            s.sched = now[0] - start[1], now[1] - start[2]

    def exception(self, exc, uncaught):
        frames = []
        tb = getattr(exc, "__traceback__", None)
        while tb is not None:
            fid = self.fid(tb.tb_frame.f_code)
            if fid is not None:
                frames.append([fid, tb.tb_lineno])
            tb = tb.tb_next
        rec = {"k": "exc", "t": _now() - _T0, "th": self.thread().id, "type": type(exc).__name__, "msg": _said(exc),
               "frames": frames, "uncaught": uncaught}
        # a module that does not compile has no frame of its own: point at the bad line itself
        if isinstance(exc, SyntaxError) and exc.filename:
            real = os.path.realpath(exc.filename)
            if real.startswith(self.roots):
                rec["file"] = real[len(self.root):].replace(os.sep, "/")
                rec["line"] = exc.lineno or 1
                rec["msg"] = str(exc.msg)
                self.keep = True  # a workspace file that does not compile: worth a trace file
        self.write(rec)

    def uncaught(self, exc):
        """No one caught `exc`, and the program ends by it: a crash. (Python ends that way on SIGINT too, by a
        KeyboardInterrupt: a stop.)"""
        if isinstance(exc, KeyboardInterrupt):
            self.exit_code, self.stopped = 130, "SIGINT"
        else:
            self.exit_code, self.crash = 1, type(exc).__name__
            self.exception(exc, uncaught=True)

    def finish(self, exit_code, stopped=None):
        """The trace's last records, once. The lock is kept to the end: one thread ends the trace, and the program's
        others wait at the next event they write (each from now on, see `write`), out of the way of the calibration."""
        with self.lock:
            if self.done:
                return
            if self.within:  # it was in the middle of code under a root when it was made
                self.keep = True
            if not self.begun():
                self.withdraw()
            self.ending = True
            if self.ctl is not None:
                self.ctl.end()
            self.tell()
            if len(self.states) > 1:
                _sleep(0.001)  # one that is in the middle of a callback comes to its end
            ended, wall = _now(), time.time_ns()  # the run ends here: calibrating is not part of it
            did, every = self.wind_up(ended / 1e9)
            cal = self.take_off()
            prof, agg = self.profile_of(every)
            if cal is not None:
                prof["cal"] = cal
            try:
                io = self.io.record()
            except Exception:  # noqa: BLE001 - the trace ends without the files and sockets
                io = None
            n = sum(calls.ended if handed else 2 * calls.ended + calls.open for (_, _, handed), calls in every.items())
            events = min(n, self.max_events)
            end = {"k": "end", "t": ended - _T0, "wall": wall, "exit": exit_code, "events": events, "dropped": n - events}
            if exit_code is None:  # the process goes on, as another program
                del end["exit"]
            if stopped:
                end["stopped"] = stopped
            elif self.crash:
                end["crash"] = self.crash
            if self.ctl is not None and self.ctl.held_n:
                end["held"] = [self.ctl.held_n, self.ctl.held_ns]  # stopped by hooks: not in any call's time
            self.flush()  # the last of the events: one that a thread was in the middle of is not written after the end
            if self.out is not None:
                try:
                    self.picture(end=True)
                    self.close_picture()
                except Exception:  # noqa: BLE001 - the trace ends without it
                    pass
                for rec in [prof, io] + did + [agg, end]:
                    if rec is not None:
                        self.out.write(json.dumps(rec, separators=(",", ":"), ensure_ascii=False) + "\n")
                self.io.keep(_TRACE, -1)
                self.out.close()

    # -- stops ------------------------------------------------------------------
    def stop(self, signum):
        """The process is asked to end (a signal, the viewer's file): its trace ends as a stop, then the process as a
        shell reports one that this signal ended. A thread of the tracer's own does it: the one asked may be anywhere, in
        the middle of the tracer too, where it may hold a lock that ending the trace needs, and where the interpreter
        calls no hook to calibrate with (none is called from inside another)."""
        import signal

        if self.stopping:
            return  # asked again
        self.stopping = True
        s = self.threads.get(threading.get_ident())
        if s is not None and _cpu:
            s.cpu_seen = _cpu()  # out of another thread's reach on some systems

        def end():
            try:
                self.finish(128 + signum, stopped=signal.Signals(signum).name)
            finally:
                _exit(128 + signum)

        try:
            _own_thread(end)
        except RuntimeError:  # no thread to be had (the interpreter is ending, or the system's limit): as well as it goes
            end()

    def on_stop_signal(self, signum, _frame):
        """The main thread, where the interpreter runs signal handlers, stands still from here on while `stop` ends the
        process. Not when it holds one of the tracer's locks (it goes on to the next event it writes), and not for good:
        whatever else it may hold that ending the trace needs (an import's lock), it lets go of in time."""
        self.stop(signum)
        if not (self.lock._is_owned() or self.io.lock._is_owned()):
            _sleep(1)

    def stop_from_outside(self, signum):
        """A stop that came with no signal: the main thread stands still for it as for one, where the program left the
        signal to the tracer."""
        import signal

        self.stop(signum)
        for sig in (signum, signal.SIGINT):
            if signal.getsignal(sig) == self.on_stop_signal:
                if sys.version_info >= (3, 10):
                    _thread.interrupt_main(sig)
                elif sig == signal.SIGINT:  # the only one it can be asked for
                    _thread.interrupt_main()
                return


def _finish_on_hard_exit(tracer):
    """Programs (and forked children: multiprocessing, fork + _exit) that end with os._exit still finish their trace."""
    def hard_exit(_, status):
        try:
            tracer.finish(status)
        except Exception:  # noqa: BLE001 - the program exits whatever the trace does
            pass
        _exit(status)

    _stand_in(os, "_exit", hard_exit)


def _finish_on_exec(tracer):
    """os.execv and os.execve, which all of os.exec… call: the process becomes another program, and the trace of the one
    it was ends. Not where there is no such program: one looked for along the PATH is asked for in every folder of it."""
    def found(path):
        import stat

        mode = os.stat(path).st_mode
        return stat.S_ISREG(mode) and (bool(mode & 0o111) if isinstance(path, int) else os.access(path, os.X_OK))

    def becomes(name):
        orig = getattr(os, name)

        def execs(_, path, *a, **k):
            try:
                if found(path):
                    if tracer.begun():
                        tracer.finish(None)
                    else:
                        tracer.withdraw()
            except Exception:  # noqa: BLE001 - what is wrong with the path, exec says
                pass
            return orig(path, *a, **k)

        _stand_in(os, name, execs)

    for name in ("execv", "execve"):
        if hasattr(os, name):
            becomes(name)


def main():
    argv = sys.argv[1:]
    opts = {"root": os.getcwd(), "out": "trace.jsonl", "max": 200000, "values": 1}
    module = None
    while argv:
        a = argv[0]
        if a == "--root":
            opts["root"] = argv[1]
            argv = argv[2:]
        elif a == "--out":
            opts["out"] = argv[1]
            argv = argv[2:]
        elif a == "--max-events":
            opts["max"] = int(argv[1])
            argv = argv[2:]
        elif a == "--values":
            opts["values"] = argv[1] not in ("0", "false", "off")
            argv = argv[2:]
        elif a in ("--module", "-m"):
            module = argv[1]
            argv = argv[2:]
            break
        elif a == "--":
            argv = argv[1:]
            break
        else:
            break
    if module is None and not argv:
        sys.stderr.write(__doc__)
        return 2
    target = argv[0] if module is None else module
    sys.argv = ([target] if module is None else [module]) + argv[(1 if module is None else 0):]
    if module is None:
        sys.path[0] = os.path.dirname(os.path.abspath(target))
    else:
        sys.path[0] = os.getcwd()

    tracer = Tracer(opts["root"], opts["out"], opts["max"], opts["values"])
    tracer.patch_threading()
    tracer.io.start()
    _finish_on_hard_exit(tracer)
    _finish_on_exec(tracer)
    # last of what the interpreter does at the end: after the program's other threads and its own atexit functions
    atexit.register(lambda: tracer.finish(tracer.exit_code, tracer.stopped))
    tracer.start_live()
    tracer.start_control()

    _stop_on_signals(tracer, only_default=False)
    _stop_on_request(tracer)

    if not (sys.version_info >= (3, 12) and tracer.install_monitoring()):
        tracer.install_profile()
    # `program`: its globals (or what ended it, with them) live until the interpreter ends, as they do alone
    try:
        if module is None:
            tracer.program = runpy.run_path(target, run_name="__main__")
        else:
            tracer.program = runpy.run_module(module, run_name="__main__", alter_sys=True)
    except SystemExit as e:
        tracer.program, tracer.exit_code = e, _status(e.code)
        raise  # the interpreter ends the program, and says what sys.exit was given to say
    except BaseException as e:
        tracer.program = e
        tracer.uncaught(e)
        _show_as_alone(e)
        raise
    return 0


def _show_as_alone(exc):
    """The interpreter shows `exc`, or hands it to the program's own sys.excepthook, as if it had run the program itself:
    without the frames of the tracer and of runpy."""
    tb = exc.__traceback__
    while tb is not None and (tb.tb_frame.f_globals is globals() or tb.tb_frame.f_globals.get("__name__") == "runpy"):
        tb = tb.tb_next
    hook = sys.excepthook

    def show(kind, value, _tb):
        value.__traceback__ = tb
        hook(kind, value, tb)

    sys.excepthook = show


def _sched(native_id):
    """(time on a CPU, time waiting for one) of a thread, ns, from Linux's schedstat; None elsewhere."""
    if native_id is None or not sys.platform.startswith("linux"):
        return None
    try:
        with _open("/proc/self/task/%d/schedstat" % native_id) as f:
            run, wait = f.read().split()[:2]
        return int(run), int(wait)
    except (OSError, ValueError):
        return None


STOP_SIGNALS = ("SIGTERM", "SIGINT", "SIGHUP")
"""Signals that ask a program to end (src/core/runtime/ending.ts; the C/C++ runtime handles the same ones)."""


def _stop_signal_names():
    """STOP_SIGNALS and CODE_GRAPH_STOP_SIGNAL (a Compose service's stop_signal: `SIGQUIT`, `QUIT` or `3`)."""
    import signal

    names = list(STOP_SIGNALS)
    extra = (os.environ.get("CODE_GRAPH_STOP_SIGNAL") or "").strip().upper()
    if extra.isdigit():
        try:
            extra = signal.Signals(int(extra)).name
        except ValueError:
            extra = ""
    elif extra and not extra.startswith("SIG"):
        extra = "SIG" + extra
    if extra and extra not in names and extra not in ("SIGKILL", "SIGSTOP"):
        names.append(extra)
    return names


def _stop_on_signals(tracer, only_default):
    """A stop signal ends the trace as a stop (the signal's name on the end record) and the process as the signal
    would (exit code 128 + its number). `only_default`: leave the signals the program handles itself alone."""
    import signal

    for name in _stop_signal_names():
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            current = signal.getsignal(sig)
            # SIGINT's default in Python raises KeyboardInterrupt: the program's own `except KeyboardInterrupt` runs
            if only_default and current not in (signal.SIG_DFL, None):
                continue
            signal.signal(sig, tracer.on_stop_signal)
        except (ValueError, OSError, AttributeError):
            pass


def _stop_on_request(tracer):
    """CODE_GRAPH_STOP_FILE: where the viewer cannot send a stop signal (Windows, where a kill ends a process at once
    and its trace unfinished), it asks by creating this file. The run ends as SIGTERM would end it (core/runtime/program.ts
    runProgram; the C/C++ runtime watches the same file)."""
    path = os.environ.get("CODE_GRAPH_STOP_FILE")
    if not path:
        return

    def watch():
        while not os.path.exists(path):
            _sleep(0.05)
        tracer.stop_from_outside(15)  # SIGTERM, on every system

    _own_thread(watch)


def start_auto():
    """Traces this whole process (however it was started) with the settings from the environment."""
    env = os.environ
    out, roots = env.get("CODE_GRAPH_TRACE"), env.get("CODE_GRAPH_PY_ROOTS")
    # by the shim, through main() above: said once, what the process may become later is traced here
    shimmed = env.pop("CODE_GRAPH_PY_SHIM_PID", None) == str(os.getpid())
    if not out or not roots or shimmed:
        return None
    try:
        max_events = int(env.get("CODE_GRAPH_MAX_EVENTS") or 200000)
    except ValueError:
        max_events = 200000
    values = env.get("CODE_GRAPH_VALUES", "1") not in ("0", "false", "off")
    tracer = Tracer([r for r in roots.split(":") if r], out, max_events, values, lazy=True)
    tracer.patch_threading()
    tracer.io.start()
    _finish_on_hard_exit(tracer)
    _finish_on_exec(tracer)
    orig_exit = sys.exit

    def exit(_, status=None):
        tracer.exit_code = _status(status)
        orig_exit(status)

    _stand_in(sys, "exit", exit)

    def end():
        # the exception the interpreter showed as it ended the program, whatever shows them: one that left the outermost
        # frame (others leave theirs here too, a test runner a failed test's)
        exc = getattr(sys, "last_exc", None)  # from Python 3.12 on
        if exc is None:
            exc = getattr(sys, "last_value", None)
        tb = getattr(exc, "__traceback__", None)
        if exc is not None and (tb is None or tb.tb_frame.f_back is None):
            tracer.uncaught(exc)
        tracer.finish(tracer.exit_code, tracer.stopped)

    # last of what the interpreter does at the end: after the program's other threads and its own atexit functions
    atexit.register(end)
    # the program's own handlers stay: only signals left at their default action
    _stop_on_signals(tracer, only_default=True)
    _stop_on_request(tracer)
    if not (sys.version_info >= (3, 12) and tracer.install_monitoring()):
        tracer.install_profile()
    tracer.start_live()
    tracer.start_control()
    return tracer


if __name__ == "__main__":
    sys.exit(main())
