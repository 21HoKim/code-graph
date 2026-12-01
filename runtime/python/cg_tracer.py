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
once code under a root runs. Forked children get a trace of their own.

With CODE_GRAPH_LIVE=1 the trace also gets, every 200 ms, what runs right now
(each thread's call stack, call counts, caller → callee counts), flushed at
once, so a viewer can follow the program while it runs.

Every call is also timed, in wall-clock and in CPU time (the time the tracer
spends in its own callbacks taken out): the "prof" record at the end says, per
function, its own and total time, its longest call and its CPU time — what the
heat view shows. What a traced call costs outside the part the callbacks time
of themselves is measured once at the end (an empty function called in a loop,
traced and not, its events written and not) and written along, for the viewer
to take out of every call.

Output: JSON lines (schema code-graph-trace/1), see src/core/trace.ts.
"""
import _thread
import atexit
import json
import os
import runpy
import sys
import threading
import time

_now = time.perf_counter_ns  # CLOCK_MONOTONIC on Linux, like the C/C++ runtime
_cpu = getattr(time, "thread_time_ns", None)  # this thread's CPU time
_T0 = _now()
_WALL0 = time.time_ns()
_MISSING = object()
_SKIP_DIRS = {"site-packages", "dist-packages", ".venv", "venv", "env", "__pycache__", "node_modules", ".tox", ".git"}
_PRIM = (int, float, str, bool, type(None))
_CAL_N = 2000
_NEVER = 1 << 62  # no call yet: the shortest call so far


# -- calibration: a function doing nothing called in a loop (fids -2 and -3 while it runs); it takes an argument and
#    returns it, as most functions do, so the events written for it are like theirs ----------------------------------
def _cal_empty(x):
    return x


def _cal_loop(n):
    f = _cal_empty
    for i in range(n):
        f(i)



def _hostname():
    try:
        import socket

        return socket.gethostname().split(".")[0] or "host"
    except Exception:  # noqa: BLE001
        return "host"


def _open_new(path):
    """A new file: path, or path.1, path.2 … when another process already wrote there."""
    for i in range(1000):
        p = path if i == 0 else f"{path}.{i}"
        try:
            return open(p, "x", encoding="utf-8")
        except FileExistsError:
            continue
    return open(path, "w", encoding="utf-8")


class Tracer:
    def __init__(self, root, out, max_events, values, lazy=False):
        roots = list(root) if isinstance(root, (list, tuple)) else [root]
        self.roots = [os.path.realpath(r).rstrip(os.sep) + os.sep for r in roots if r]
        # file paths are relative to the one root, or to / when there are several
        self.root = self.roots[0] if len(self.roots) == 1 else os.sep
        self.self_file = os.path.realpath(__file__)
        self.max_events = max_events
        self.values = values
        self.pattern = out
        self.lazy = lazy
        # re-entrant: sys.monitoring also fires for code that the callbacks themselves run (json, os.path …)
        self.lock = threading.RLock()
        self.out = None if lazy else self.open()
        self.reset()
        if hasattr(os, "register_at_fork"):
            os.register_at_fork(before=self.before_fork, after_in_child=self.after_fork)

    def reset(self):
        self.buf = []
        self.n = 0
        self.dropped = 0
        # cleared in place: the installed hooks hold this dict
        if hasattr(self, "code_fid"):
            self.code_fid.clear()
        else:
            self.code_fid = {}
        self.nfn = 0
        self.keep = False
        self.names = {}
        self.threads = {}
        self.stacks = {}
        self.calls = {}
        self.edges = {}
        # profile: per fid [own time, total time / number / traced calls inside of its outermost calls (a recursion
        # counts once), longest call and the traced calls inside it, CPU time, calls with their events written,
        # shortest call];
        # per caller → callee [calls, total time, traced calls inside, calls written]; per thread its open calls'
        # [start, callees' time, tracer's time inside, probe time, caller, traced calls inside, written, CPU clock
        # at the start, callees' CPU time] and its CPU time
        self.prof = {}
        self.pedges = {}
        self.frames = {}
        self.tcpu = {}
        self.tover = {}  # per thread: time its callbacks took (summed when its outermost calls end)
        self.cal_tables = ({}, {}, {}, {})  # the calibration's prof, calls, edges, pedges (see enter)
        self._calw = False  # calibrating calls whose events are written (to a scratch list)
        self._scratch = []
        self.done = False
        head = {"k": "h", "schema": "code-graph-trace/1", "lang": "python", "root": self.root[:-1] or "/", "clock": "ns",
                "pid": os.getpid(), "ppid": os.getppid(), "python": sys.version.split()[0], "argv": sys.argv[1:], "mono": _T0, "wall": _WALL0}
        if len(self.roots) > 1:
            head["roots"] = [r[:-1] for r in self.roots]
        self.write(head)

    def open(self):
        return _open_new(self.pattern.replace("{pid}", str(os.getpid())).replace("{host}", _hostname()))

    # -- fork: the child writes a trace of its own --------------------------------
    def before_fork(self):
        try:
            self.flush()
            if self.out is not None and not self.out.closed:
                self.out.flush()
        except Exception:
            pass

    def after_fork(self):
        self.lock = threading.RLock()
        self.out = None  # the parent's (flushed) file; the child opens its own once it runs workspace code
        self.lazy = True
        self.reset()
        self.start_live()  # threads do not survive a fork

    # -- live: what runs right now, for a viewer following the run -----------------
    def start_live(self):
        if os.environ.get("CODE_GRAPH_LIVE", "0") in ("", "0"):
            return
        # a bare thread: not traced, not in the trace's thread list
        _thread.start_new_thread(self._live_loop, ())

    def _live_loop(self):
        pause = 0.05  # the first one soon: short programs are seen too
        while not self.done:
            time.sleep(pause)
            pause = 0.2
            try:
                self.live_tick()
            except Exception:
                pass

    def live_tick(self):
        with self.lock:
            if self.done:
                return
            alive = {self.threads[i] for i in list(threading._active) if i in self.threads}
            edges = {}
            for (a, b, _t), n in list(self.edges.items()):
                edges[(a, b)] = edges.get((a, b), 0) + n
            self.write({"k": "live", "t": _now() - _T0,
                        "th": [[t, self.names.get(t, "thread-%d" % t), list(st)] for t, st in list(self.stacks.items()) if t in alive],
                        "calls": [[f, n] for f, n in list(self.calls.items())],
                        "edges": [[a, b, n] for (a, b), n in edges.items()]})
            self.flush()
            if self.out is not None and not self.out.closed:
                self.out.flush()

    # -- output ---------------------------------------------------------------
    def write(self, obj):
        line = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
        with self.lock:
            self.buf.append(line)
            full = len(self.buf) >= 4000
        if full:
            self.flush()

    def flush(self):
        with self.lock:
            if not self.buf:
                return
            if self.out is None:
                if not self.nfn and not self.keep:
                    # no workspace code ran yet: no file; keep the header, forget the threads seen so far
                    if len(self.buf) >= 4000:
                        del self.buf[1:]
                        self.threads = {}
                        self.stacks = {}
                    return
                self.out = self.open()
            if not self.out.closed:
                lines, self.buf = self.buf, []
                self.out.write("\n".join(lines) + "\n")

    # -- identities -----------------------------------------------------------
    def fid(self, code):
        f = self.code_fid.get(code, _MISSING)
        if f is not _MISSING:
            return f
        info = None
        name = code.co_filename
        if name and not name.startswith("<"):
            real = os.path.realpath(name)
            if real != self.self_file and any(real.startswith(r) for r in self.roots):
                rel = real[len(self.root):].replace(os.sep, "/")
                if not any(part in _SKIP_DIRS for part in rel.split("/")[:-1]):
                    info = rel
        line = None
        with self.lock:
            f = self.code_fid.get(code, _MISSING)
            if f is not _MISSING:
                return f
            f = None
            if info is not None:
                f = self.nfn
                self.nfn += 1
            self.code_fid[code] = f
        if f is not None:
            line = {"k": "f", "id": f, "file": info, "line": code.co_firstlineno, "name": code.co_name, "q": getattr(code, "co_qualname", code.co_name)}
            self.write(line)
        return f

    def th(self, thread=None):
        ident = threading.get_ident()
        t = self.threads.get(ident)
        if t is None:
            with self.lock:
                t = self.threads.get(ident)
                if t is None:
                    t = len(self.threads) + 1
                    self.threads[ident] = t
                    self.stacks[t] = []
                    new = True
                else:
                    new = False
            if new:
                # threading._active is filled a moment after the thread starts: use the object we were given
                cur = thread or threading._active.get(ident) or threading.current_thread()
                self.names[t] = cur.name
                self.write({"k": "t", "id": t, "name": cur.name, "parent": getattr(cur, "_cc_parent", None),
                            "by": getattr(cur, "_cc_by", None),
                            "t": _now() - _T0, "daemon": bool(getattr(cur, "daemon", False))})
        return t

    # -- values -----------------------------------------------------------------
    def summ(self, v):
        t = type(v)
        if v is None:
            return ["n", "None"]
        if t is bool:
            return ["b", "True" if v else "False"]
        if t is int:
            return ["i", repr(v) if -10 ** 15 < v < 10 ** 15 else "int(%d bits)" % v.bit_length()]
        if t is float:
            return ["d", repr(v)]
        if t is str:
            return ["s", repr(v[:48]) + ("…" if len(v) > 48 else "")]
        if t is bytes or t is bytearray:
            return ["s", repr(bytes(v[:32])) + ("…" if len(v) > 32 else "")]
        if t in (list, tuple, set, frozenset, dict):
            n = len(v)
            preview = None
            try:
                if t is dict:
                    if n <= 4 and all(type(a) in _PRIM and type(b) in _PRIM for a, b in v.items()):
                        preview = repr(v)
                elif n <= 8 and all(type(x) in _PRIM for x in v):
                    preview = repr(v)
            except Exception:
                preview = None
            if preview is not None and len(preview) > 60:
                preview = preview[:59] + "…"
            return ["c", preview or "%s[%d]" % (t.__name__, n), hex(id(v)), n]
        name = getattr(t, "__qualname__", None) or getattr(t, "__name__", "object")
        return ["o", name, hex(id(v))]

    def args(self, frame, code):
        n = code.co_argcount + code.co_kwonlyargcount
        if code.co_flags & 0x04:
            n += 1
        if code.co_flags & 0x08:
            n += 1
        if not n:
            return None
        out = []
        try:
            loc = frame.f_locals
            for name in code.co_varnames[:n]:
                if name in loc:
                    out.append([name] + self.summ(loc[name]))
        except Exception:
            return None
        return out

    # -- events -----------------------------------------------------------------
    def enter(self, code, frame, fid, args=True):
        a = _now()
        t = self.th()
        st = self.stacks[t]
        caller = st[-1] if st else -1
        st.append(fid)
        # the calibration's calls (negative fids) do the same work on tables of their own: same cost, same garbage
        prof, calls, edges = (self.prof, self.calls, self.edges) if fid >= 0 else self.cal_tables[:3]
        if fid not in prof:
            prof[fid] = [0, 0, 0, 0, 0, 0, 0, 0, _NEVER]
        calls[fid] = calls.get(fid, 0) + 1
        k = (caller, fid, t)
        edges[k] = edges.get(k, 0) + 1
        written = 0
        if fid >= 0:
            if self.n < self.max_events:
                self.n += 1
                written = 1
                args_ = self.args(frame, code) if (args and self.values and frame is not None) else None
                self.write(["c", a - _T0, t, fid, args_])
            else:
                self.dropped += 1
        elif self._calw:
            written = 1
            self.scratch(["c", a - _T0, t, fid, self.args(frame, code) if (args and self.values and frame is not None) else None])
        # made before the clocks are read: what allocating costs (the garbage collector) stays in this callback
        fr = [0, 0, 0, 0, caller, 0, written, 0, 0]
        self.frames.setdefault(t, []).append(fr)
        # the call's own time starts now: this callback's time is the caller's to lose
        b = _now()
        fr[0] = b
        fr[3] = b - a
        if _cpu:
            fr[7] = _cpu()

    def leave(self, fid, value=_MISSING, exc=None, line=0):
        a = _now()
        c = _cpu() if _cpu else 0  # read after the wall clock, as at the start: the two spans match
        t = self.th()
        st = self.stacks[t]
        frames = self.frames.get(t)
        f = None
        if st and st[-1] == fid:
            st.pop()
            if frames:
                f = frames.pop()
        if fid >= 0:
            if self.n < self.max_events:
                self.n += 1
                if exc is not None:
                    self.write(["x", a - _T0, t, fid, type(exc).__name__, str(exc)[:200], line])
                else:
                    self.write(["r", a - _T0, t, fid, self.summ(value) if (self.values and value is not _MISSING) else None])
            else:
                self.dropped += 1
        elif self._calw:
            self.scratch(["r", a - _T0, t, fid, self.summ(value) if (self.values and value is not _MISSING) else None])
        if f is not None:
            own, cown = self.account(t, fid, f, a, c, fid not in st)
            if frames:
                up = frames[-1]
                up[1] += own
                up[2] += f[2] + f[3] + (_now() - a)
                up[5] += 1 + f[5]
                up[8] += cown
            else:
                self.tover[t] = self.tover.get(t, 0) + f[2] + f[3] + (_now() - a)

    def account(self, t, fid, f, end, cend, outermost):
        """A call ends at `end` (CPU clock `cend`), or is still open when the trace ends: its time goes to the profile.
        Its own time runs from the end of its enter callback to `end`, less the callbacks of its callees (which run on
        the CPU: taken out of its CPU time too); its self time is less its callees' own time too."""
        start, kids, ov, _pin, caller, inner, written, cstart, ckids = f
        own = end - start - ov
        if own < 0:
            own = 0
        cown = min(own, cend - cstart - ov) if cend else 0
        if cown < 0:
            cown = 0
        prof, pedges = (self.prof, self.pedges) if fid >= 0 else (self.cal_tables[0], self.cal_tables[3])
        p = prof.get(fid)
        if p is None:
            p = prof[fid] = [0, 0, 0, 0, 0, 0, 0, 0, _NEVER]
        if own > kids:
            p[0] += own - kids
        if cown > ckids:
            p[6] += cown - ckids
            if fid >= 0:
                self.tcpu[t] = self.tcpu.get(t, 0) + cown - ckids
        p[7] += written
        if outermost:
            p[1] += own
            p[2] += 1
            p[3] += inner
        if own > p[4]:
            p[4] = own
            p[5] = inner
        if own < p[8]:
            p[8] = own
        e = pedges.get((caller, fid))
        if e is None:
            pedges[(caller, fid)] = [1, own, inner, written]
        else:
            e[0] += 1
            e[1] += own
            e[2] += inner
            e[3] += written
        return own, cown

    def close_frames(self, end):
        """Calls still running when the trace ends (a server stopped, a thread blocked for good) count up to `end`."""
        me = self.threads.get(threading.get_ident())
        idents = {t: ident for ident, t in self.threads.items()}
        # another thread's CPU clock only while it runs: an ended thread's id points at freed memory. A thread leaves
        # threading._active before it ends, and needs the GIL (held here) to do so.
        alive = getattr(threading, "_active", {})
        for t, frames in list(self.frames.items()):
            st = self.stacks.get(t) or []
            cend = 0
            try:
                if t == me and _cpu:
                    cend = _cpu()
                elif hasattr(time, "pthread_getcpuclockid") and t in idents and idents[t] in alive:
                    cend = time.clock_gettime_ns(time.pthread_getcpuclockid(idents[t]))
            except (OSError, ValueError, OverflowError):
                cend = 0
            for i in range(min(len(frames), len(st)) - 1, -1, -1):
                f = frames[i]
                # another thread's CPU time out of reach: its open calls count as waiting
                own, cown = self.account(t, st[i], f, end, cend or f[7], st[i] not in st[:i])
                if i > 0:
                    up = frames[i - 1]
                    up[1] += own
                    up[2] += f[2] + f[3]
                    up[5] += 1 + f[5]
                    up[8] += cown
                else:
                    self.tover[t] = self.tover.get(t, 0) + f[2] + f[3]
            del frames[:]

    def scratch(self, obj):
        """An event of the calibration, encoded and kept like a real one, then forgotten."""
        line = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
        with self.lock:
            self._scratch.append(line)

    def calibrate(self):
        """What a traced call costs beyond what the callbacks time of themselves (calling them, the interpreter's part,
        and caches cooled by writing events): an empty function called in a loop through the installed hooks, its
        events not written, then written. Returns per mode the own time of the empty calls and of the loop (best of
        five after a warm-up, ns), or None; `calibrated` finishes it once the hooks are gone."""
        E, L = _cal_empty.__code__, _cal_loop.__code__
        t = self.th()
        frames = self.frames.setdefault(t, [])
        keep = list(frames[-1]) if frames else None  # the call this runs inside (exit in the middle of one)
        tover = self.tover.get(t)  # nor are its callbacks the program's tracing
        self.code_fid[E] = -2
        self.code_fid[L] = -3
        rounds = ([], [])
        try:
            # the modes take turns (the machine's moods hit both alike); the first turn only warms up
            for r in range(6):
                for written in (0, 1):
                    self._calw = bool(written)
                    self.cal_tables = ({}, {}, {}, {})
                    self._scratch = []
                    _cal_loop(_CAL_N)
                    prof = self.cal_tables[0]
                    if r and -2 in prof and -3 in prof:  # own time of the empty calls and of the loop (its total)
                        rounds[written].append((prof[-2][1], prof[-3][1]))
            modes = [(min(x[0] for x in rs), min(x[1] for x in rs)) if rs else (0, 0) for rs in rounds]
        finally:
            self._calw = False
            self._scratch = []
            if keep is not None and frames:
                frames[-1][:] = keep
            if tover is None:
                self.tover.pop(t, None)
            else:
                self.tover[t] = tover
        return modes if all(m[1] for m in modes) else None

    def calibrated(self, traced):
        """ns per call [inside the callee's own time, in all] for calls not written, then for calls written: the loop's
        own time traced less its time untraced."""
        plain = None
        for r in range(6):
            a = _now()
            _cal_loop(_CAL_N)
            d = _now() - a
            if r and (plain is None or d < plain):
                plain = d
        out = []
        for inside, whole in traced:
            everything = max(0.0, (whole - plain) / _CAL_N)
            out += [round(min(inside / _CAL_N, everything), 1), round(everything, 1)]
        return out

    # -- sys.monitoring (3.12+) -------------------------------------------------
    def install_monitoring(self):
        mon = sys.monitoring
        tool = None
        for cand in (mon.PROFILER_ID, 3, 4, 5):
            try:
                mon.use_tool_id(cand, "code-graph")
                tool = cand
                break
            except ValueError:
                continue
        if tool is None:
            return False
        E = mon.events
        DISABLE = mon.DISABLE
        fids = self.code_fid
        getframe = sys._getframe

        def on_start(code, offset):
            fid = fids.get(code, _MISSING)
            if fid is _MISSING:
                fid = self.fid(code)
            if fid is None:
                return DISABLE
            self.enter(code, getframe(1), fid)

        def on_resume(code, offset):
            fid = fids.get(code, _MISSING)
            if fid is _MISSING:
                fid = self.fid(code)
            if fid is None:
                return DISABLE
            self.enter(code, None, fid, args=False)

        def on_throw(code, offset, exc):
            fid = fids.get(code, _MISSING)
            if fid is _MISSING:
                fid = self.fid(code)
            if fid is not None:
                self.enter(code, None, fid, args=False)

        def on_return(code, offset, retval):
            fid = fids.get(code, _MISSING)
            if fid is _MISSING:
                fid = self.fid(code)
            if fid is None:
                return DISABLE
            self.leave(fid, retval)

        def on_unwind(code, offset, exc):
            fid = fids.get(code)
            if fid is not None:
                try:
                    line = getframe(1).f_lineno
                except Exception:
                    line = 0
                self.leave(fid, exc=exc, line=line or 0)

        mon.register_callback(tool, E.PY_START, on_start)
        mon.register_callback(tool, E.PY_RESUME, on_resume)
        mon.register_callback(tool, E.PY_THROW, on_throw)
        mon.register_callback(tool, E.PY_RETURN, on_return)
        mon.register_callback(tool, E.PY_YIELD, on_return)
        mon.register_callback(tool, E.PY_UNWIND, on_unwind)
        mon.set_events(tool, E.PY_START | E.PY_RESUME | E.PY_THROW | E.PY_RETURN | E.PY_YIELD | E.PY_UNWIND)
        self.tool = tool
        return True

    def uninstall(self):
        if getattr(self, "tool", None) is not None:
            try:
                sys.monitoring.set_events(self.tool, 0)
                sys.monitoring.free_tool_id(self.tool)
            except Exception:
                pass
            self.tool = None
        sys.setprofile(None)
        threading.setprofile(None)

    # -- sys.setprofile (3.8 - 3.11) --------------------------------------------
    def install_profile(self):
        fids = self.code_fid

        def prof(frame, event, arg):
            if event == "call":
                code = frame.f_code
                fid = fids.get(code, _MISSING)
                if fid is _MISSING:
                    fid = self.fid(code)
                if fid is not None:
                    self.enter(code, frame, fid)
            elif event == "return":
                fid = fids.get(frame.f_code)
                if fid is not None:
                    self.leave(fid, arg)

        threading.setprofile(prof)
        sys.setprofile(prof)

    # -- threads and exceptions --------------------------------------------------
    def patch_threading(self):
        tracer = self
        orig_start = threading.Thread.start

        def start(thread, *a, **k):
            try:
                thread._cc_parent = tracer.th()
                # the workspace function that called start() (through a Thread subclass's own start, too)
                f, by = sys._getframe(1), None
                while f is not None and by is None:
                    by = tracer.fid(f.f_code)
                    f = f.f_back
                thread._cc_by = by
                target = getattr(thread, "_target", None)
                code = getattr(target, "__code__", None)
                tracer.write(["s", _now() - _T0, thread._cc_parent, tracer.fid(code) if code is not None else None, thread.name])
            except Exception:
                pass
            return orig_start(thread, *a, **k)

        threading.Thread.start = start
        orig_hook = threading.excepthook

        def hook(args):
            try:
                tracer.exception(args.exc_value, uncaught=True)
            except Exception:
                pass
            orig_hook(args)

        threading.excepthook = hook
        orig_boot = getattr(threading.Thread, "_bootstrap_inner", None)
        if orig_boot is not None:
            def boot(thread):
                try:
                    tracer.th(thread)
                    orig_boot(thread)
                finally:
                    try:
                        tracer.write(["e", _now() - _T0, tracer.th()])
                    except Exception:
                        pass
            threading.Thread._bootstrap_inner = boot

    def exception(self, exc, uncaught):
        frames = []
        tb = getattr(exc, "__traceback__", None)
        while tb is not None:
            fid = self.fid(tb.tb_frame.f_code)
            if fid is not None:
                frames.append([fid, tb.tb_lineno])
            tb = tb.tb_next
        rec = {"k": "exc", "t": _now() - _T0, "th": self.th(), "type": type(exc).__name__, "msg": str(exc)[:300],
               "frames": frames, "uncaught": uncaught}
        # a module that does not compile has no frame of its own: point at the bad line itself
        if isinstance(exc, SyntaxError) and exc.filename:
            real = os.path.realpath(exc.filename)
            if any(real.startswith(r) for r in self.roots):
                rec["file"] = real[len(self.root):].replace(os.sep, "/")
                rec["line"] = exc.lineno or 1
                rec["msg"] = str(exc.msg)
                self.keep = True  # a workspace file that does not compile: worth a trace file
        self.write(rec)

    def finish(self, exit_code, stopped=None):
        if self.done:
            return
        ended = _now()  # the run ends here: calibrating is not part of it
        cal = None
        if self.prof:
            try:
                cal = self.calibrate()
            except Exception:
                cal = None
        self.done = True
        self.uninstall()
        if cal is not None:
            try:
                cal = self.calibrated(cal)
            except Exception:
                cal = None
        self.close_frames(ended)
        prof = {"k": "prof", "fns": [[f, self.calls.get(f, 0)] + p[:8] + [p[8] if p[8] != _NEVER else -1]
                                     for f, p in self.prof.items() if f >= 0],
                "edges": [[a, b] + e for (a, b), e in self.pedges.items() if b >= 0],
                "threads": [[t, self.tcpu.get(t, 0), self.tover.get(t, 0)] for t in self.stacks],
                "cpu": _cpu is not None, "every": 0}
        if cal is not None:
            prof["cal"] = cal
        self.write(prof)
        self.write({"k": "agg", "calls": [[f, n] for f, n in self.calls.items()],
                    "edges": [[a, b, t, n] for (a, b, t), n in self.edges.items()]})
        end = {"k": "end", "t": ended - _T0, "exit": exit_code, "events": self.n, "dropped": self.dropped}
        if stopped:
            end["stopped"] = stopped
        self.write(end)
        self.flush()
        if self.out is not None:
            self.out.close()


def _finish_on_hard_exit(tracer):
    """Programs (and forked children: multiprocessing, fork + _exit) that end with os._exit still finish their trace."""
    orig = os._exit

    def _exit(code):
        try:
            tracer.finish(code)
        except Exception:
            pass
        orig(code)

    os._exit = _exit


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
    _finish_on_hard_exit(tracer)
    tracer.start_live()

    import signal

    def on_term(signum, _frame):
        tracer.finish(128 + signum, stopped=signal.Signals(signum).name)
        os._exit(128 + signum)

    for s in ("SIGTERM", "SIGINT"):
        if hasattr(signal, s):
            try:
                signal.signal(getattr(signal, s), on_term)
            except (ValueError, OSError):
                pass

    if not (sys.version_info >= (3, 12) and tracer.install_monitoring()):
        tracer.install_profile()
    code = 0
    try:
        if module is None:
            runpy.run_path(target, run_name="__main__")
        else:
            runpy.run_module(module, run_name="__main__", alter_sys=True)
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except BaseException as e:  # noqa: BLE001 - report like the interpreter would
        tracer.exception(e, uncaught=True)
        import traceback

        # hide the tracer's and runpy's own frames, like a plain `python script.py` traceback
        tb = e.__traceback__
        while tb is not None and (os.path.realpath(tb.tb_frame.f_code.co_filename) == tracer.self_file or "runpy" in tb.tb_frame.f_code.co_filename):
            tb = tb.tb_next
        traceback.print_exception(type(e), e, tb)
        code = 1
    # the interpreter waits for non-daemon threads before exiting; so do we
    main_thread = threading.main_thread()
    for t in threading.enumerate():
        if t is not main_thread and not t.daemon:
            try:
                t.join()
            except Exception:
                pass
    tracer.finish(code)
    return code


def start_auto():
    """Traces this whole process (however it was started) with the settings from the environment."""
    env = os.environ
    out, roots = env.get("CODE_GRAPH_TRACE"), env.get("CODE_GRAPH_PY_ROOTS")
    if not out or not roots or env.get("CODE_GRAPH_PY_SHIM_PID") == str(os.getpid()):
        return None  # not traced, or started by the shim through main() above
    try:
        max_events = int(env.get("CODE_GRAPH_MAX_EVENTS") or 200000)
    except ValueError:
        max_events = 200000
    values = env.get("CODE_GRAPH_VALUES", "1") not in ("0", "false", "off")
    tracer = Tracer([r for r in roots.split(":") if r], out, max_events, values, lazy=True)
    tracer.patch_threading()
    _finish_on_hard_exit(tracer)
    tracer.exit_code = 0

    orig_exit = sys.exit

    def exit(code=None):
        tracer.exit_code = code if isinstance(code, int) else (0 if code is None else 1)
        orig_exit(code)

    sys.exit = exit
    orig_hook = sys.excepthook

    def hook(t, v, tb):
        tracer.exit_code = 1
        try:
            tracer.exception(v, uncaught=True)
        except Exception:
            pass
        orig_hook(t, v, tb)

    sys.excepthook = hook
    # non-daemon threads are joined before atexit handlers run
    atexit.register(lambda: tracer.finish(tracer.exit_code))
    import signal

    try:
        if signal.getsignal(signal.SIGTERM) == signal.SIG_DFL:
            def on_term(signum, _frame):
                tracer.finish(128 + signum, stopped="SIGTERM")
                os._exit(128 + signum)

            signal.signal(signal.SIGTERM, on_term)
    except (ValueError, OSError, AttributeError):
        pass
    if not (sys.version_info >= (3, 12) and tracer.install_monitoring()):
        tracer.install_profile()
    tracer.start_live()
    return tracer


if __name__ == "__main__":
    sys.exit(main())
