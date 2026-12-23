/*
 * CodeGraph runtime tracer for C and C++ programs (Linux, macOS, Windows; gcc or clang).
 *
 * Linked into the instrumented build made by Run & Trace. Inactive unless the
 * environment variable CODE_GRAPH_TRACE names an output file, so the
 * instrumented binary behaves exactly like the original otherwise.
 *
 *   CODE_GRAPH_TRACE       output path (JSON lines, schema code-graph-trace/1); "{pid}" and "{host}"
 *                          in it become the process id and host name, so several processes (and
 *                          containers) can share one setting; an existing file is never overwritten
 *   CODE_GRAPH_MAX_EVENTS  detailed events to record (default 200000); call counts continue after that
 *   CODE_GRAPH_VALUES      0 = do not record argument values (nor addresses and paths)
 *   CODE_GRAPH_IO          0 = do not record files and sockets (Linux)
 *   CODE_GRAPH_LIVE        1 = every 200 ms, append what runs right now (each thread's call stack, call
 *                          counts, caller → callee counts) so a viewer can follow the program while it runs
 *   CODE_GRAPH_CONTROL     a folder shared with the viewer: hooks that stop the program at a function (cg_hook.c)
 *
 * Threads started with pthread_create (std::thread and std::async end there too) are started through
 * a small trampoline, so each thread's record says which thread started it and in which function
 * ("parent", "by"). Not in static programs (built with CGT_NO_INTERPOSE), which keep the viewer's guess.
 *
 * Every call is also timed (the time this tracer spends in its own probes taken out), and every 5 ms
 * each thread's CPU time since the last reading is given to the function it is in (Linux): the "prof"
 * record at the end says, per function, its own and total time, its longest call and its CPU time, and
 * per caller → callee the calls and their time — what the heat view shows. What a traced call costs outside
 * the part the probes can time of themselves is measured once at the end (a function taking an argument and
 * returning it, called in a loop with and without probes, its events not written, then written) and written
 * along, for the viewer to take out of every call.
 *
 * Every thread buffers its own events and appends them to the file under one
 * mutex. A per-thread shadow stack (fids of the active calls) lets a crash be
 * attributed to the function that was running, in every thread. Each thread also
 * counts its calls for itself, past the detailed events too; that is written when
 * it ends, and what it used serves the next one. The header
 * records the monotonic and wall clock at time 0, so traces of processes that
 * ran side by side (e.g. containers of one Compose project) can be lined up.
 *
 * On Linux it also records what the program talks to outside itself: the addresses it connects to and serves on,
 * the files it opens, and the bytes that go through them, per function (cg_io.c, included at the end; the "io"
 * record). Not in static programs either.
 *
 * The trace ends once, with whatever ends the program first: its own exit, a fault, a stop signal (or the viewer's
 * file that stands for one, where there are no signals). One thread does it (cgt_end_begin), once the others are out
 * of their probes; after a fault or a signal it uses nothing of the C library that the program may have been in the
 * middle of, its heap above all (cgt_end_by). The process then ends as it would have untraced.
 *
 * Every process the program runs as has a trace of its own: a forked child's starts with the calls it was made in, and
 * it ends however the process does, by _exit or by becoming another program too (cg_proc.c).
 *
 * What the program does stays the same: a `const char *` that is no text (an address it only compares) is recorded as
 * an address, read only where the system says it can be (cgt_readable).
 */
/* cg_io.c defines read(), open() …: the C library's _FORTIFY_SOURCE inline versions of them must stay out */
#undef _FORTIFY_SOURCE
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>
#if !defined(_WIN32) && !defined(CGT_NO_INTERPOSE)
#define CGT_INTERPOSE 1
#include <dlfcn.h>
#endif
#ifdef __linux__
#include <sys/syscall.h>
#endif
#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <mach/mach.h>
#endif
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <sys/mman.h>
#endif

/* the probes as the instrumented code declares them: every definition below is checked against its declaration */
#define CGT_RUNTIME 1
#include "cg_trace.h"

#ifndef CGT_NFN
#define CGT_NFN 1
#endif

/* A trap: the instruction that a failed check runs (__builtin_trap() on ARM, the heap's checks on macOS on Apple
   silicon, an int3, __debugbreak()) ends the program as a crash. POSIX reports it as SIGTRAP; Windows reports a
   breakpoint exception, recorded under the same name (cgt_fault_signal), with POSIX's number: Windows has no such
   signal, and no handler is set for it there. */
#ifdef SIGTRAP
#define CGT_SIGTRAP SIGTRAP
#else
#define CGT_SIGTRAP 5
#endif

/* an address, as every system's trace writes it: 0x and lowercase hex, 0x0 for NULL (printf's %p is "(nil)" for
   NULL on Linux and "000000000062FE1C" on Windows), so that the viewer tells objects apart the same way everywhere */
#define CGT_PTR "0x%llx"
#define CGT_P(p) ((unsigned long long)(uintptr_t)(const void *)(p))

/* what the program talks to outside itself: cg_io.c (Linux, where the program can stand in for the C library) */
#if defined(CGT_INTERPOSE) && defined(__linux__)
#define CGT_IO 1
static void cgt_io_init(void);
static void cgt_io_untrack(int fd);
static void cgt_io_child(void);
#else
#define cgt_io_init() ((void)0)
#define cgt_io_untrack(fd) ((void)(fd))
#define cgt_io_child() ((void)0)
#endif

/* A function that stands in for the C library's: one of the program's own with that name wins (weak). On macOS it is
   not exported: a weak function that is gives way to a library's of that name when the program is loaded, and no
   library calls it either way (each names the library it takes a function from). */
#ifdef __APPLE__
#define CGT_STAND_IN __attribute__((weak, visibility("hidden")))
#else
#define CGT_STAND_IN __attribute__((weak))
#endif

#define CGT_BUF (64 * 1024)
#define CGT_DEPTH 256
#define CGT_RV 360 /* a return value as written on its return line */
#define CGT_SHOWN 48 /* bytes of a text that are written */
#define CGT_NO_CLOCK UINT64_MAX
#define CGT_EDGES 65536 /* pairs of caller → callee there are numbers for (16 bits, cgt_edge) */
#define CGT_PAGE 512 /* of so many numbers a thread's counts lie together */

/* an argument of a call a hook watches, kept for its condition (cg_hook.c) */
typedef struct {
  const char *name;
  char kind; /* i u d b s p c o n, as the cgt_arg_* that kept it */
  long long i;
  unsigned long long u, size;
  double d;
  const void *p;
  char s[256];
} cgt_av;
#define CGT_ARGS 16

typedef struct cgt_ts {
  struct cgt_ts *next, *spare; /* the state made after this one (cgt_after); the next of those no thread has (g_spare) */
  int id;
  int depth;
  unsigned stack[CGT_DEPTH];
  uint64_t *made[CGT_EDGES / CGT_PAGE]; /* the thread's calls, by number of caller → callee, until they are written (cgt_count) */
  /* its CPU clock and the last reading of it (CGT_NO_CLOCK: not to be read) */
#ifdef __linux__
  clockid_t cpu_clock;
#endif
  uint64_t cpu_last;
  /* from here on, all is anew for the next thread that has this state, and for that of a forked child (cgt_anew) */
  int from; /* its first calls, that many: those its process was forked in */
  int open; /* 0: no open call line · 1: open, no args yet · 2: open with args */
  int leaving; /* times it was asked whether it has ended (cgt_key_end) */
  int done;
  /* per open call: when its own time began (after its probes), its callees' own time, the time probes took
     inside it, the time its own probes took, the traced calls made inside it, its caller → callee (cgt_edge) */
  uint64_t t0[CGT_DEPTH];
  uint64_t kids[CGT_DEPTH];
  uint64_t ov[CGT_DEPTH];
  uint64_t pin[CGT_DEPTH];
  uint64_t inner[CGT_DEPTH];
  int edge[CGT_DEPTH];
  unsigned char logged[CGT_DEPTH]; /* its call line was written: so may its return value be */
  /* the value a call returns, from its `return` to its return line: slot depth % 4 holds depth + 1 (0: none) and
     the value, so the calls a `return` still makes (a conversion, the destructors of locals) keep their own */
  int rv_d[4];
  char rv[4][CGT_RV];
  volatile int busy; /* 1: inside a probe (the CPU sampler leaves the thread to its next round); 2: stopped by a hook */
  volatile int cal;  /* calibrating: its CPU time is nobody's */
  /* the CPU time given out, this tracer's time (all probes) and its value at the last reading of the CPU clock */
  uint64_t cpu_sum, tov, tov_last;
  /* the scheduler's account of the thread (Linux schedstat): time on a CPU and time waiting for one, at its start
     and over its life; how much a busy machine stretched its calls (src/core/runtime/trace.ts readProfile) */
  int tid;
  uint64_t run0, wait0, run, wait;
  char name[64];
  /* hooks: the frame (depth) whose arguments are kept (0: none) and them; a "one step" going on (its generation) */
  int cap, nav;
  cgt_av av[CGT_ARGS];
  unsigned step;
  size_t len;
  char buf[CGT_BUF];
} cgt_ts;

/* a file the runtime writes: a descriptor and a buffer of its own (see "the runtime's files" below) */
typedef struct {
  int open;
  int fd;
  size_t len;
  char buf[32 * 1024];
} cgt_file;

static cgt_file g_out; /* the trace */
#ifdef CGT_IO
static void cgt_io_record(cgt_file *out);
#endif
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static volatile int g_on;
static int g_values = 1;
static char g_path[1024]; /* CODE_GRAPH_TRACE: "" until it was read, and when the program is not traced */
static long long g_max = 200000;
static long long g_events;
static long long g_dropped;
static uint64_t g_t0;
/* The state of every thread. That of one that has ended (`done`) is there for a thread to come: a program may start any
   number of them, one after another. */
static cgt_ts *g_threads, *g_newest, *g_spare;
static int g_nthreads; /* the threads there have been */
static cgt_ts *cgt_after(const cgt_ts *ts) { return __atomic_load_n(ts ? &ts->next : &g_threads, __ATOMIC_ACQUIRE); } /* 0: the first */
/* per function, and for the calibration's two (CGT_NFN, CGT_NFN + 1: the same work on entries of their own) */
#define CGT_NALL (CGT_NFN + 2)
static unsigned long long g_calls[CGT_NALL];
/* profile per function: own time (callees excluded); total time, number and traced calls inside of its
   outermost calls (a recursion counts once); its longest call and the traced calls inside it; CPU time; its
   shortest call + 1 (0: none yet) */
static unsigned long long g_self[CGT_NALL], g_tot[CGT_NALL], g_outer[CGT_NALL], g_oin[CGT_NALL];
static unsigned long long g_tmax[CGT_NALL], g_maxin[CGT_NALL], g_cpu[CGT_NALL], g_tmin[CGT_NALL];
static int g_cpu_sampling;
/* calls whose call line was written, per function and per caller → callee: they cost more (cgt_calibrate) */
static unsigned long long g_written[CGT_NALL];
/* calibration: own time of its function's calls and of the loop calling it (fids CGT_NFN, CGT_NFN + 1);
   the result, ns per call: what tracing adds inside the callee and in all, for calls not written, then written */
static uint64_t g_cal_own[2];
static double g_cal[4];
static int g_cal_ok;
static uint64_t g_ended; /* when the run ended: calibrating afterwards is not part of it (0: now) */
static char g_exc[256];
static int g_live;
/* The process this trace is of, and the one it was forked from while that was traced (0: none, it was started as this
   program). g_pending: a forked child has not come to a probe yet, its trace is a first line alone (cg_proc.c). */
static int g_pid, g_ppid;
static volatile int g_pending;
static int g_alone; /* the trace is begun without the heap and threads of the runtime's own (no hooks, no live picture) */
static int g_exit = -1; /* the status the process ends with (-1: not known) */
/* Caller → callee: each pair has a number from its first call on, so that what is counted of the pairs lies side by side.
   g_efind finds it (open addressing; 0 = empty, else the pair with its number above it, see cgt_edge). At the number: the
   pair, its calls, their time, the traced calls made inside, the calls whose line was written. */
#define CGT_PLACES (2 * CGT_EDGES)
static uint64_t g_efind[CGT_PLACES];
static int g_nedges;
static int cgt_edges(void) { return g_nedges < CGT_EDGES ? g_nedges : CGT_EDGES; } /* the numbers in use */
static uint64_t g_epair[CGT_EDGES];
static unsigned long long g_ecnt[CGT_EDGES], g_etime[CGT_EDGES], g_ein[CGT_EDGES], g_ewritten[CGT_EDGES];
#define CGT_CALLER(pair) ((long long)((pair) >> 24) - 1) /* -1: a thread's first call */
#define CGT_CALLEE(pair) ((long long)((pair)&0xFFFFFFu) - 1)
static __thread cgt_ts *t_ts;
static __thread int t_gone; /* this thread has ended (cgt_key_end) */
static __thread cgt_ts *t_heir; /* in a forked child: this thread as its parent left it, in the calls it was made in */
static __thread int t_busy;
/*
 * The end of a trace (cgt_end_begin), for a stop, a fault or the program's own exit. One thread writes it, and the
 * others stand still at their next probe (cgt_meanwhile): what they wrote is whole, and the cost of a call is measured
 * undisturbed. g_end: 0 nobody, 1 until it is written, 2 for good (the process was asked to end: nothing more of the
 * program runs). g_due: a stop signal that landed in the middle of the runtime, taken once that thread is out of it.
 */
static volatile int g_end;
static volatile int g_due;
static __thread int t_ender;
static void cgt_take_due(void);
static void cgt_meanwhile(void);
/* this thread goes into the runtime, and out of it, as a signal that interrupts it and the thread ending the trace see it */
static void cgt_in(cgt_ts *ts) {
  ts->busy = 1;
  __atomic_signal_fence(__ATOMIC_SEQ_CST);
}
static void cgt_out(cgt_ts *ts) {
  __atomic_store_n(&ts->busy, 0, __ATOMIC_RELEASE);
  __atomic_signal_fence(__ATOMIC_SEQ_CST);
  if (__builtin_expect(g_due, 0)) cgt_take_due();
}
/* set by the trampoline before a new thread runs: the id of the thread that started it and the function
   that thread was in (0 / UINT_MAX: not known) */
static __thread int t_parent;
static __thread unsigned t_by = 0xFFFFFFFFu;

/* hooks (cg_hook.c): the process is stopped (threads stop at their next probe), its clock stands still at
   g_frz_at, the functions a hook watches */
static volatile int g_stop;
static int g_frz;
static uint64_t g_frz_at;
static volatile unsigned char g_hooked[CGT_NALL];

/* the system's clock (ns), which never stands still */
static uint64_t cgt_raw_now(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

/* the trace's: from its time 0, less the time the process was stopped by a hook */
static uint64_t cgt_now(void) {
  if (__builtin_expect(__atomic_load_n(&g_frz, __ATOMIC_ACQUIRE), 0)) return g_frz_at;
  return cgt_raw_now() - __atomic_load_n(&g_t0, __ATOMIC_RELAXED);
}

/* A moment for another thread to get on: a tenth of a millisecond, or the shortest pause there is (nanosleep on Windows
   counts whole milliseconds: anything less is no pause at all). So a wait is measured by the clock (cgt_raw_now), never by
   how many such pauses it took. */
#define CGT_MS 1000000ull
static void cgt_moment(void) {
#ifdef _WIN32
  struct timespec pause = {0, 1000 * 1000};
#else
  struct timespec pause = {0, 100 * 1000};
#endif
  nanosleep(&pause, 0);
}

/* This thread goes in to record something: 0 when the trace has ended, or another thread is ending it (this one then
   stands still, cgt_meanwhile). In first, and only then the look at g_on; the thread that ends the trace turns g_on off
   first, and only then looks who is in (cgt_end_begin): one of the two sees the other. */
static int cgt_in_on(cgt_ts *ts) {
  cgt_in(ts);
  if (__builtin_expect(g_on || ts->cal, 1)) return 1;
  cgt_out(ts);
  if (g_end) cgt_meanwhile();
  return 0;
}

/* a thread's CPU time (ns) read from any thread; 0 when it cannot be read (the thread has ended) */
static uint64_t cgt_thread_cpu(const struct cgt_ts *ts);

/* g_mu, the trace file's lock, and the thread that holds it (0: none), which a fault may land on in the middle of a write */
#ifdef _WIN32
#define CGT_ME ((uintptr_t)GetCurrentThreadId())
#else
#define CGT_ME ((uintptr_t)pthread_self())
#endif
static volatile uintptr_t g_holder;
static void cgt_lock(void) {
  pthread_mutex_lock(&g_mu);
  g_holder = CGT_ME;
}
static void cgt_unlock(void) {
  g_holder = 0;
  pthread_mutex_unlock(&g_mu);
}

/* -- the runtime's files --------------------------------------------------------------------------------------------- */

/*
 * The trace and the events of hooks (cg_hook.c) are written without the C library's streams: a trace is ended wherever
 * the program stopped (a fault, a stop signal), and begun in a forked child, where a stream's lock, or the heap its
 * buffer is on, may be held by a thread that stands still or that is not there. The caller holds the file's lock.
 *
 * Their descriptors are not the program's: they are numbered out of its way (it gets the numbers it would get untraced),
 * are closed when the process becomes another program, and are not there for it to close or to replace (cg_proc.c
 * cgt_own_fd: a daemon closes every descriptor there may be).
 */
static void cgt_write_out(const cgt_file *f, const char *s, size_t n) {
  while (n > 0) {
#ifdef __linux__
    ssize_t w = syscall(SYS_write, f->fd, s, n); /* not through cg_io.c's write() */
#else
    ssize_t w = write(f->fd, s, (unsigned)n);
#endif
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return; /* a full disk: the program goes on, its trace has a gap */
    s += w;
    n -= (size_t)w;
  }
}

static void cgt_fflush(cgt_file *f) {
  if (f->open) cgt_write_out(f, f->buf, f->len);
  f->len = 0;
}

static void cgt_fwrite(cgt_file *f, const char *s, size_t n) {
  if (!f->open) return;
  if (f->len + n > sizeof f->buf) cgt_fflush(f);
  if (n > sizeof f->buf) {
    cgt_write_out(f, s, n);
    return;
  }
  memcpy(f->buf + f->len, s, n);
  f->len += n;
}

static void cgt_fputs(cgt_file *f, const char *s) { cgt_fwrite(f, s, strlen(s)); }
static void cgt_fputc(cgt_file *f, char c) { cgt_fwrite(f, &c, 1); }

static void cgt_fprintf(cgt_file *f, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void cgt_fprintf(cgt_file *f, const char *fmt, ...) {
  for (int tries = 0; tries < 2 && f->open; tries++) {
    size_t room = sizeof f->buf - f->len;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(f->buf + f->len, room, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if ((size_t)n < room) {
      f->len += (size_t)n;
      return;
    }
    cgt_fflush(f);
  }
}

/* a JSON string */
static void cgt_fput_str(cgt_file *f, const char *s) {
  cgt_fputc(f, '"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') cgt_fputc(f, '\\');
    if (c >= 0x20) cgt_fputc(f, (char)c);
  }
  cgt_fputc(f, '"');
}

#ifdef _WIN32
#define CGT_NOT_PASSED_ON O_NOINHERIT
#else
#define CGT_NOT_PASSED_ON O_CLOEXEC
#endif

/* `f` writes to descriptor fd from now on (-1: it could not be opened) */
static int cgt_fopen(cgt_file *f, int fd) {
  if (fd < 0) return 0;
#ifndef _WIN32
  long max = sysconf(_SC_OPEN_MAX);
  int aside = fcntl(fd, F_DUPFD_CLOEXEC, max >= 64 && max < 1024 ? (int)max - 24 : 1000);
  if (aside >= 0) {
    close(fd);
    fd = aside;
  }
#endif
  cgt_io_untrack(fd);
  f->fd = fd;
  f->len = 0;
  f->open = 1;
  return 1;
}

static void cgt_fclose(cgt_file *f) {
  if (!f->open) return;
  cgt_fflush(f);
  f->open = 0; /* first: until then its descriptor is not to be closed (cg_proc.c cgt_own_fd) */
  close(f->fd);
}

static void cgt_write_locked(const char *s, size_t n) { cgt_fwrite(&g_out, s, n); }

/* the first n bytes of this thread's buffer go to the file and out of the buffer, all of it under the lock: the thread
   that ends the trace, holding it, finds each line in the one or in the other (cgt_flush_all) */
static void cgt_hand_over(cgt_ts *ts, size_t n) {
  cgt_write_locked(ts->buf, n);
  memmove(ts->buf, ts->buf + n, ts->len - n);
  ts->len -= n;
}

static void cgt_flush(cgt_ts *ts) {
  if (!ts->len) return;
  cgt_lock();
  cgt_hand_over(ts, ts->len);
  cgt_unlock();
}

/* how much of a thread's buffer is whole lines (asked by another thread too, while its own appends to it: cgt_put) */
static size_t cgt_whole(const cgt_ts *ts) {
  size_t n = __atomic_load_n(&ts->len, __ATOMIC_ACQUIRE);
  while (n > 0 && ts->buf[n - 1] != '\n') n--;
  return n;
}

/* a full buffer: write its complete lines and keep the line being written, so that lines of two threads never
   interleave in the file (a call line stays open until its arguments are in) */
static void cgt_flush_lines(cgt_ts *ts) {
  cgt_lock();
  size_t n = cgt_whole(ts);
  cgt_hand_over(ts, n ? n : ts->len); /* one line as long as the buffer: cannot happen with the current records */
  cgt_unlock();
}

static void cgt_put(cgt_ts *ts, const char *s, size_t n) {
  if (ts->len + n >= CGT_BUF) cgt_flush_lines(ts);
  if (ts->len + n >= CGT_BUF) cgt_flush(ts);
  if (n >= CGT_BUF) return;
  memcpy(ts->buf + ts->len, s, n);
  __atomic_store_n(&ts->len, ts->len + n, __ATOMIC_RELEASE);
}

static void cgt_putf(cgt_ts *ts, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void cgt_putf(cgt_ts *ts, const char *fmt, ...) {
  char tmp[512];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(tmp, sizeof tmp, fmt, ap);
  va_end(ap);
  if (n > 0) cgt_put(ts, tmp, (size_t)(n < (int)sizeof tmp ? n : (int)sizeof tmp - 1));
}

/* JSON string into tmp (cap >= 16): quotes, backslashes and control characters escaped, at most `max` bytes of
   s; returns its length */
static size_t cgt_str(char *tmp, size_t cap, const char *s, size_t max) {
  size_t o = 0, i = 0;
  tmp[o++] = '"';
  for (; s[i] && i < max && o < cap - 12; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') {
      tmp[o++] = '\\';
      tmp[o++] = (char)c;
    } else if (c < 0x20) {
      o += (size_t)snprintf(tmp + o, cap - o, "\\u%04x", c);
    } else
      tmp[o++] = (char)c;
  }
  if (s[i]) {
    memcpy(tmp + o, "\xe2\x80\xa6", 3); /* … */
    o += 3;
  }
  tmp[o++] = '"';
  tmp[o] = 0;
  return o;
}

/* Can the program read the byte at p (and the rest of its page)? Asked of the system: trying it could end the program. */
static int cgt_readable(const char *p) {
#if defined(__linux__)
  /* the kernel reads these 8 bytes, or fails with EFAULT, before it finds that there is no such request */
  int e = errno;
  int ok = syscall(SYS_rt_sigprocmask, -1L, (uintptr_t)p & ~(uintptr_t)7, (void *)0, (size_t)8) == -1 && errno != EFAULT;
  errno = e;
  return ok;
#elif defined(__APPLE__)
  char b;
  vm_size_t got = 0;
  return vm_read_overwrite(mach_task_self(), (vm_address_t)p, 1, (vm_address_t)&b, &got) == KERN_SUCCESS;
#elif defined(_WIN32)
  char b;
  SIZE_T got = 0;
  return ReadProcessMemory(GetCurrentProcess(), p, &b, 1, &got) && got == 1;
#else
  (void)p;
  return 1;
#endif
}

/* The program's text at `s`, copied: at most cap - 1 bytes of it. 0 when there is none to read: a pointer that is passed
   on and never followed may point anywhere, and reading it here must not be what ends the program. Byte by byte: a text
   without its 0 ends where the memory does, and a checked strnlen (-fsanitize=address) would report it. */
static int cgt_text(char *out, size_t cap, const char *s) {
  size_t n = 0;
  for (; n + 1 < cap; n++) {
    if ((n == 0 || ((uintptr_t)(s + n) & 4095) == 0) && !cgt_readable(s + n)) break; /* a page is 4096 bytes or more */
    if (!s[n]) {
      out[n] = 0;
      return 1;
    }
    out[n] = s[n];
  }
  out[n] = 0;
  return n > 0;
}

static void cgt_put_str(cgt_ts *ts, const char *s, size_t max) {
  char tmp[400];
  cgt_put(ts, tmp, cgt_str(tmp, sizeof tmp, s, max));
}

static void cgt_close(cgt_ts *ts) {
  if (ts->open) {
    cgt_put(ts, "]]\n", 3);
    ts->open = 0;
  }
}

static void cgt_sample_thread(cgt_ts *ts);
static void cgt_close_frames(cgt_ts *ts, uint64_t end);

/* Time a thread has been on a CPU and waiting for one, ns, from /proc/self/task/<tid>/schedstat; 0 when unknown. */
static int cgt_sched(int tid, uint64_t *run, uint64_t *wait) {
#ifdef __linux__
  char path[64], b[96];
  snprintf(path, sizeof path, "/proc/self/task/%d/schedstat", tid);
  int busy = t_busy;
  t_busy = 1; /* not a file of the program's (cg_io.c) */
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  ssize_t n = fd < 0 ? -1 : read(fd, b, sizeof b - 1);
  if (fd >= 0) close(fd);
  t_busy = busy;
  if (n <= 0) return 0;
  b[n] = 0;
  char *e1, *e2;
  unsigned long long r = strtoull(b, &e1, 10), w = strtoull(e1, &e2, 10);
  if (e1 == b || e2 == e1) return 0; /* not two numbers */
  *run = r;
  *wait = w;
  return 1;
#else
  (void)tid;
  (void)run;
  (void)wait;
  return 0;
#endif
}

/* The thread's time on a CPU and waiting for one since it started being traced. */
static void cgt_sched_take(cgt_ts *ts) {
  uint64_t r, w;
  if (ts->tid && cgt_sched(ts->tid, &r, &w) && r >= ts->run0 && w >= ts->wait0) {
    ts->run = r - ts->run0;
    ts->wait = w - ts->wait0;
  }
}

/* Room for a thread's counts, all 0: from the system, not from the heap (the program's own malloc may be what is traced).
   0: there is none to be had. */
static uint64_t *cgt_page(void) {
  size_t size = CGT_PAGE * sizeof(uint64_t);
#ifdef _WIN32
  return (uint64_t *)VirtualAlloc(0, size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
#else
  void *p = mmap(0, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
  return p == MAP_FAILED ? 0 : (uint64_t *)p;
#endif
}

/* one more call of this thread's, at the number of its caller → callee: counted for the thread alone, where only it writes */
static void cgt_count(cgt_ts *ts, int e) {
  uint64_t **page = &ts->made[e / CGT_PAGE];
  if (__builtin_expect(!*page, 0)) *page = cgt_page();
  if (*page) (*page)[e % CGT_PAGE]++;
}

/* What a thread did is written, once it has ended or the trace has: its time (CPU, probes, the scheduler's account) and the
   calls it made. Its counts are 0 again then. */
static void cgt_put_thread(cgt_ts *ts) {
  cgt_fprintf(&g_out, "{\"k\":\"agg\",\"threads\":[[%d,%llu,%llu,%llu,%llu]],\"edges\":[", ts->id, (unsigned long long)ts->cpu_sum,
              (unsigned long long)ts->tov, (unsigned long long)ts->run, (unsigned long long)ts->wait);
  __atomic_thread_fence(__ATOMIC_ACQUIRE); /* the pairs of the numbers the thread has seen (cgt_new_edge) */
  int one = 1;
  for (int p = 0; p < CGT_EDGES / CGT_PAGE; p++) {
    for (int i = 0; ts->made[p] && i < CGT_PAGE; i++) {
      uint64_t made = ts->made[p][i], pair = g_epair[p * CGT_PAGE + i];
      if (!made) continue;
      ts->made[p][i] = 0;
      cgt_fprintf(&g_out, "%s[%lld,%lld,%d,%llu]", one ? "" : ",", CGT_CALLER(pair), CGT_CALLEE(pair), ts->id, (unsigned long long)made);
      one = 0;
    }
  }
  cgt_fputs(&g_out, "]}\n");
}

/* a state as a thread finds it at its beginning, but for its number and the calls it is in */
static void cgt_anew(cgt_ts *ts) { memset((char *)ts + offsetof(cgt_ts, from), 0, offsetof(cgt_ts, buf) - offsetof(cgt_ts, from)); }

static void cgt_hook_thread_exit(cgt_ts *ts);

/* The thread ends, and nothing of the program runs in it any more: what it did is written, its state is there for the next
   one. (Not a thread variable is touched here: on Windows they are gone, and would be made anew and stay.) */
static void cgt_thread_exit(cgt_ts *ts) {
  cgt_sample_thread(ts); /* its last CPU time, before the clock goes with the thread (and while it is in no probe) */
  cgt_in(ts);
  cgt_hook_thread_exit(ts);
  cgt_sched_take(ts); /* its scheduler account, before its /proc entry goes */
  if (!g_on) { /* another thread ends the trace, with what this one has written and the calls it was in */
    cgt_out(ts);
    return;
  }
  cgt_close_frames(ts, cgt_now()); /* a thread ended in the middle of calls (pthread_exit) */
  ts->depth = 0;
  cgt_close(ts);
  cgt_putf(ts, "[\"e\",%llu,%d]\n", (unsigned long long)cgt_now(), ts->id);
  cgt_lock();
  cgt_hand_over(ts, ts->len);
  cgt_put_thread(ts);
  __atomic_store_n(&ts->cpu_last, CGT_NO_CLOCK, __ATOMIC_RELEASE);
  cgt_anew(ts);
  ts->done = 1;
  ts->spare = g_spare;
  g_spare = ts;
  cgt_unlock();
}

/*
 * Where a thread's state is kept until then: its variables (t_ts) may end before it. The last that it runs of the program
 * is what cleans up its own data, and those are its calls yet.
 */
#ifdef _WIN32
/* A place of the system's, read as the loader tells that the thread ends (cgt_on_detach): after the destructors of its
   keys (pthread_key_create) and of its variables (C++ thread_local). */
static DWORD g_key = TLS_OUT_OF_INDEXES;
static void cgt_key_make(void) { g_key = TlsAlloc(); }
static int cgt_key_set(cgt_ts *ts) { return TlsSetValue(g_key, ts) != 0; }
static cgt_ts *cgt_key_get(void) {
  DWORD e = GetLastError(); /* the program's, which reading it sets */
  cgt_ts *ts = (cgt_ts *)TlsGetValue(g_key);
  SetLastError(e);
  return ts;
}
#else
/* A key among the program's own, whose destructors run in rounds, those of data that they made anew a round later: its
   own asks to be called again until the round after that (POSIX has four at least). */
static pthread_key_t g_key;
static void cgt_key_end(void *p) {
  cgt_ts *ts = (cgt_ts *)p;
  if (ts->leaving++ < 2 && pthread_setspecific(g_key, ts) == 0) return;
  t_busy = 1; /* a stop signal waits until the state is no more this thread's */
  t_ts = 0;
  t_gone = 1;
  cgt_thread_exit(ts);
  t_busy = 0;
  if (g_due) cgt_take_due();
}
static void cgt_key_make(void) { pthread_key_create(&g_key, cgt_key_end); }
static int cgt_key_set(cgt_ts *ts) { return pthread_setspecific(g_key, ts) == 0; }
static cgt_ts *cgt_key_get(void) { return (cgt_ts *)pthread_getspecific(g_key); }
#endif

static void cgt_finish_impl(void);
static void cgt_on_signal(int sig);
/* the processes the program runs as: cg_proc.c */
static cgt_ts *cgt_inherit(void);
static void cgt_forget(void);
static int cgt_own(void);
static void cgt_at_last(void);
static void cgt_withdraw(void);
#ifdef __GLIBC__
static void cgt_on_exit(int status, void *arg);
#else
static void cgt_finish(void);
#endif
#ifdef __linux__
static void cgt_on_quick_exit(void);
#endif
#ifndef _WIN32
static void cgt_forked(void);
static void cgt_child(void);
#endif
#ifdef CGT_INTERPOSE
static void cgt_find_real(void);
#endif
#ifdef _WIN32
static LPTOP_LEVEL_EXCEPTION_FILTER g_prev_filter;
static LONG WINAPI cgt_on_fault(EXCEPTION_POINTERS *e);
#endif
static int cgt_is_stop(int sig);
static int cgt_signum(const char *s);
/* a stop signal besides SIGTERM, SIGINT and SIGHUP: CODE_GRAPH_STOP_SIGNAL (a Compose service's stop_signal) */
static int g_stop_sig;
static char g_main_name[64];
static void *cgt_live_loop(void *arg);
/* CODE_GRAPH_STOP_FILE: where the viewer cannot send a stop signal (Windows, where a kill ends a process at once and
   its trace unfinished), it asks by creating this file; the run ends as SIGTERM would end it (runner.ts runProgram) */
static char g_stop_file[1024];
static volatile int g_stop_asked;
static void *cgt_stop_loop(void *arg);
#ifdef __linux__
/* reads the threads' CPU clocks every 5 ms: where a thread's clock can be read by another (pthread_getcpuclockid) */
static void *cgt_cpu_loop(void *arg);
#endif

/* CODE_GRAPH_TRACE with "{pid}" and "{host}" (the container's name, by default) replaced */
static void cgt_trace_path(const char *in, char *out, size_t cap) {
  size_t n = 0;
  char host[128] = "host";
#ifdef _WIN32
  const char *h = getenv("COMPUTERNAME");
  if (h && *h) snprintf(host, sizeof host, "%s", h);
#else
  if (gethostname(host, sizeof host - 1) != 0) strcpy(host, "host");
  host[sizeof host - 1] = 0;
#endif
  char *dot = strchr(host, '.');
  if (dot) *dot = 0;
  for (const char *p = in; *p && n + 1 < cap;) {
    if (strncmp(p, "{pid}", 5) == 0) {
      n += (size_t)snprintf(out + n, cap - n, "%d", (int)getpid());
      p += 5;
    } else if (strncmp(p, "{host}", 6) == 0) {
      n += (size_t)snprintf(out + n, cap - n, "%s", host);
      p += 6;
    } else
      out[n++] = *p++;
    if (n >= cap) n = cap - 1;
  }
  out[n] = 0;
}

static char g_file[1100]; /* the trace file of this process */
static int g_nth;         /* the number to begin with: a process knows how many it has forked (cgt_forked) */

/* a new file: path, or path.1, path.2 … when another process already wrote there (-1: none to be had) */
static int cgt_open_new(const char *path) {
  for (int i = 0; i < 1000; i++) {
    int n = (g_nth + i) % 1000;
    if (n == 0) snprintf(g_file, sizeof g_file, "%s", path);
    else snprintf(g_file, sizeof g_file, "%s.%d", path, n);
    int fd = open(g_file, O_WRONLY | O_CREAT | O_EXCL | CGT_NOT_PASSED_ON, 0666);
    if (fd >= 0 || errno != EEXIST) return fd;
  }
  return -1;
}

/* the program's file, its full path ("" when unknown): what a debugger attaching to the process is given */
static void cgt_exe_path(char *out, size_t cap) {
  out[0] = 0;
#if defined(__linux__)
  ssize_t n = readlink("/proc/self/exe", out, cap - 1);
  out[n > 0 ? n : 0] = 0;
#elif defined(_WIN32)
  DWORD n = GetModuleFileNameA(0, out, (DWORD)cap); /* (the C library's _pgmptr is not there in every one) */
  if (n == 0 || n >= cap) out[0] = 0;
#elif defined(__APPLE__)
  char raw[4096];
  uint32_t size = sizeof raw;
  if (_NSGetExecutablePath(raw, &size) != 0) return;
  char full[4096];
  const char *p = realpath(raw, full) ? full : raw;
  if (strlen(p) < cap) strcpy(out, p);
#endif
}

/* program file name, for telling processes apart ("" when unknown) */
static void cgt_exe_name(char *out, size_t cap) {
  char buf[1024];
  cgt_exe_path(buf, sizeof buf);
  const char *base = buf;
  for (const char *p = buf; *p; p++)
    if (*p == '/' || *p == '\\') base = p + 1;
  size_t k = 0;
  for (; *base && k + 1 < cap; base++)
    if ((*base >= 'a' && *base <= 'z') || (*base >= 'A' && *base <= 'Z') || (*base >= '0' && *base <= '9') || strchr("._+-", *base)) out[k++] = *base;
  out[k] = 0;
}

static cgt_ts *cgt_thread(void);

#ifdef CGT_INTERPOSE
/* The definition of `name` that comes after this one (the C library's, for the functions this runtime stands in for),
   as a function to cast to its own type. POSIX makes what dlsym finds callable; ISO C has no cast from an object
   pointer to a function pointer, so its bits are copied: the one place for that, a pedantic build stays quiet. */
typedef void (*cgt_fn)(void);
static cgt_fn cgt_next(const char *name) {
  void *p = dlsym(RTLD_NEXT, name);
  cgt_fn f;
  memcpy((void *)&f, (const void *)&p, sizeof f);
  return f;
}

/*
 * pthread_create, defined in the program so that its own calls and those of the libraries it loads
 * (libstdc++'s std::thread) come here first. The thread runs the same function with the same argument;
 * the trampoline only notes who started it. Without CODE_GRAPH_TRACE it passes straight through.
 */
typedef int (*cgt_create_fn)(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
typedef struct {
  void *(*fn)(void *);
  void *arg;
  int parent;
  unsigned by;
} cgt_start;

static cgt_create_fn cgt_real_create(void) {
  static cgt_create_fn real;
  cgt_create_fn r = __atomic_load_n(&real, __ATOMIC_ACQUIRE);
  if (!r) {
    r = (cgt_create_fn)cgt_next("pthread_create");
    __atomic_store_n(&real, r, __ATOMIC_RELEASE);
  }
  return r;
}

static void *cgt_trampoline(void *p) {
  cgt_start s = *(cgt_start *)p;
  free(p);
  t_parent = s.parent;
  t_by = s.by;
  return s.fn(s.arg);
}

CGT_STAND_IN int pthread_create(pthread_t *th, const pthread_attr_t *attr, void *(*fn)(void *), void *arg) {
  cgt_create_fn real = cgt_real_create();
  if (!real) return EAGAIN;
  cgt_ts *ts = t_busy ? t_ts : cgt_thread();
  cgt_start *s = ts && g_on ? (cgt_start *)malloc(sizeof *s) : 0;
  if (!s) return real(th, attr, fn, arg);
  s->fn = fn;
  s->arg = arg;
  s->parent = ts->id;
  s->by = ts->depth > 0 && ts->depth <= CGT_DEPTH ? ts->stack[ts->depth - 1] : 0xFFFFFFFFu;
  int rc = real(th, attr, cgt_trampoline, s);
  if (rc != 0) free(s);
  return rc;
}
#ifdef __GLIBC__
/* C11 thrd_create: glibc starts the thread without going through pthread_create, so it gets its own trampoline.
   Declared here with glibc's types (thrd_t is an unsigned long; thrd_success is 0, thrd_nomem 3). */
typedef int (*cgt_thrd_fn)(void *);
typedef int (*cgt_thrd_create_fn)(unsigned long *, cgt_thrd_fn, void *);
int thrd_create(unsigned long *th, cgt_thrd_fn fn, void *arg);
typedef struct {
  cgt_thrd_fn fn;
  void *arg;
  int parent;
  unsigned by;
} cgt_thrd_start;

static int cgt_thrd_trampoline(void *p) {
  cgt_thrd_start s = *(cgt_thrd_start *)p;
  free(p);
  t_parent = s.parent;
  t_by = s.by;
  return s.fn(s.arg);
}

CGT_STAND_IN int thrd_create(unsigned long *th, cgt_thrd_fn fn, void *arg) {
  static cgt_thrd_create_fn real;
  if (!real) real = (cgt_thrd_create_fn)cgt_next("thrd_create");
  if (!real) return 3;
  cgt_ts *ts = t_busy ? t_ts : cgt_thread();
  cgt_thrd_start *s = ts && g_on ? (cgt_thrd_start *)malloc(sizeof *s) : 0;
  if (!s) return real(th, fn, arg);
  s->fn = fn;
  s->arg = arg;
  s->parent = ts->id;
  s->by = ts->depth > 0 && ts->depth <= CGT_DEPTH ? ts->stack[ts->depth - 1] : 0xFFFFFFFFu;
  int rc = real(th, cgt_thrd_trampoline, s);
  if (rc != 0) free(s);
  return rc;
}
#endif
#define cgt_create_thread(th, fn) (cgt_real_create() ? cgt_real_create()((th), 0, (fn), 0) : EAGAIN)
#else
#define cgt_create_thread(th, fn) pthread_create((th), 0, (fn), 0)
#endif

/* Starts a thread of the runtime's own: not through the trampoline (it is not in the trace), and taking none of the
   program's signals: they go to the threads that get them untraced (one that waits for them with sigwait, say). */
static int cgt_own_thread(void *(*fn)(void *)) {
  pthread_t th;
#ifndef _WIN32
  sigset_t most, was;
  sigfillset(&most);
  int own[] = {SIGSEGV, SIGBUS, SIGFPE, SIGILL}; /* faults of the thread itself */
  for (size_t i = 0; i < sizeof own / sizeof own[0]; i++) sigdelset(&most, own[i]);
  pthread_sigmask(SIG_SETMASK, &most, &was);
#endif
  int ok = cgt_create_thread(&th, fn) == 0;
#ifndef _WIN32
  pthread_sigmask(SIG_SETMASK, &was, 0);
#endif
  if (ok) pthread_detach(th);
  return ok;
}

#include "cg_hook.c" // NOLINT(bugprone-suspicious-include): one translation unit, the hooks share the tracer's own state

/* What the program is traced with, from its environment (read once: a forked child goes by the same). 0: it is not. */
static int cgt_settings(void) {
  const char *path = getenv("CODE_GRAPH_TRACE");
  if (!path || !*path || strlen(path) >= sizeof g_path) return 0;
  const char *m = getenv("CODE_GRAPH_MAX_EVENTS");
  if (m && *m) {
    char *end;
    long long max = strtoll(m, &end, 10);
    if (!*end && max > 0) g_max = max; /* anything else keeps the default */
  }
  const char *v = getenv("CODE_GRAPH_VALUES");
  if (v && (*v == '0' || *v == 'f' || *v == 'o')) g_values = 0;
  const char *live = getenv("CODE_GRAPH_LIVE");
  g_live = live && *live && *live != '0';
  const char *stop = getenv("CODE_GRAPH_STOP_FILE");
  if (stop && strlen(stop) < sizeof g_stop_file) snprintf(g_stop_file, sizeof g_stop_file, "%s", stop);
  g_stop_sig = cgt_signum(getenv("CODE_GRAPH_STOP_SIGNAL"));
#ifdef SIGKILL
  if (g_stop_sig == SIGKILL || g_stop_sig == SIGSTOP) g_stop_sig = 0; /* not caught */
#endif
  snprintf(g_path, sizeof g_path, "%s", path);
  return 1;
}

/* What happens to the program from now on that ends its trace, or makes a process of it: heard of once, for the forked
   children too. */
static void cgt_watch(void) {
  cgt_key_make();
#ifdef __GLIBC__
  on_exit(cgt_on_exit, 0);
#else
  atexit(cgt_finish);
#endif
#ifdef __linux__
  at_quick_exit(cgt_on_quick_exit);
#endif
#ifndef _WIN32
  pthread_atfork(0, cgt_forked, cgt_child);
#endif
#ifdef CGT_INTERPOSE
  cgt_find_real();
#endif
  /* faults are crashes; SIGTERM, SIGINT, SIGHUP and CODE_GRAPH_STOP_SIGNAL are stops (src/core/runtime/ending.ts, the same
     list as the Python tracer) */
  int sigs[] = {
#ifdef _WIN32
      /* faults come to cgt_on_fault, from every thread */
#else
      SIGSEGV, SIGFPE, SIGILL, SIGTRAP,
#endif
      SIGABRT, SIGTERM, SIGINT,
#ifdef SIGHUP
      SIGHUP,
#endif
#ifdef SIGBUS
      SIGBUS,
#endif
  };
  for (size_t i = 0; i < sizeof sigs / sizeof sigs[0]; i++) signal(sigs[i], cgt_on_signal);
#ifdef _WIN32
  g_prev_filter = SetUnhandledExceptionFilter(cgt_on_fault);
#endif
  if (g_stop_sig > 0) signal(g_stop_sig, cgt_on_signal);
}

/* The trace of this process begins: its file, its time 0 (for a forked child the moment it was made, cgt_child), its first
   line. */
static int cgt_begin(void) {
  char file[sizeof g_path];
  cgt_trace_path(g_path, file, sizeof file);
  if (!cgt_fopen(&g_out, cgt_open_new(file))) return 0;
  struct timespec wall;
  uint64_t now = cgt_raw_now();
  if (!g_ppid) g_t0 = now;
  clock_gettime(CLOCK_REALTIME, &wall);
  g_pid = (int)getpid();
  char exe[128];
  cgt_exe_name(exe, sizeof exe);
  cgt_fprintf(&g_out, "{\"k\":\"h\",\"schema\":\"code-graph-trace/1\",\"lang\":\"%s\",\"clock\":\"ns\",\"pid\":%d,",
#ifdef CGT_LANG_CPP
              "cpp",
#else
              "c",
#endif
              g_pid);
#ifndef _WIN32
  cgt_fprintf(&g_out, "\"ppid\":%d,", g_ppid ? g_ppid : (int)getppid());
#endif
  cgt_fprintf(&g_out, "\"fns\":%d,\"mono\":%llu,\"wall\":%llu,\"exe\":\"%s\"}\n", CGT_NFN, (unsigned long long)g_t0,
              (unsigned long long)wall.tv_sec * 1000000000ull + (unsigned long long)wall.tv_nsec - (now - g_t0), exe);
  cgt_fflush(&g_out); /* the viewer knows of the process from now on */
  return 1;
}

/* once in every process, before its first record (g_once) */
static void cgt_init(void) {
  int first = !g_path[0];
  if (first && !cgt_settings()) return;
  if (!first) cgt_forget();
  g_pending = 0;
  if (!g_out.open && !cgt_begin()) return;
  if (first) {
    cgt_io_init();
    cgt_watch();
  }
  g_on = 1;
  if (g_alone) return;
  cgt_ctl_start();
  if (g_stop_file[0]) cgt_own_thread(cgt_stop_loop);
  if (g_live) cgt_own_thread(cgt_live_loop);
#ifdef __linux__
  if (cgt_own_thread(cgt_cpu_loop)) g_cpu_sampling = 1;
#endif
}

/* the state for a thread that begins: that of one that has ended, or a new one */
static cgt_ts *cgt_state(void) {
  cgt_lock();
  cgt_ts *ts = g_spare;
  if (ts) g_spare = ts->spare;
  cgt_unlock();
  return ts ? ts : (cgt_ts *)calloc(1, sizeof *ts); /* (not under the lock: the program's own heap may be traced) */
}

/* This thread's state, made at its first probe (cgt_thread). */
static cgt_ts *cgt_new_thread(void) {
  if (t_gone) return 0;
  int heir = t_heir != 0;
  uint64_t from = heir ? cgt_now() : 0;
  pthread_once(&g_once, cgt_init);
  if (!g_on) return 0;
  cgt_ts *ts = heir ? 0 : cgt_key_get();
  if (ts) return t_ts = ts; /* it has one: its variables have ended before it */
  ts = heir ? cgt_inherit() : cgt_state();
  if (!ts) return 0;
  ts->cpu_last = CGT_NO_CLOCK;
  cgt_in(ts);
  t_ts = ts;
  cgt_lock();
  if (!ts->id) { /* the first thread to have it */
    __atomic_store_n(g_newest ? &g_newest->next : &g_threads, ts, __ATOMIC_RELEASE);
    g_newest = ts;
  }
  ts->id = heir ? 1 : ++g_nthreads; /* (kept for it: cgt_forget) */
  ts->done = 0;
  cgt_unlock();
  cgt_key_set(ts);
  char name[64] = "";
#if defined(__linux__) || defined(__APPLE__)
  pthread_getname_np(pthread_self(), name, sizeof name);
#endif
  if (ts->id == 1) {
    /* threads inherit the process name until they set their own */
    memcpy(g_main_name, name, sizeof g_main_name);
    snprintf(name, sizeof name, "main");
  } else if (!name[0] || strcmp(name, g_main_name) == 0)
    snprintf(name, sizeof name, "thread-%d", ts->id);
  memcpy(ts->name, name, sizeof ts->name);
#ifdef __linux__
  if (pthread_getcpuclockid(pthread_self(), &ts->cpu_clock) == 0) /* (a forked child's clock started with it) */
    __atomic_store_n(&ts->cpu_last, heir ? 0 : cgt_thread_cpu(ts), __ATOMIC_RELEASE);
  ts->tid = (int)syscall(SYS_gettid);
  if (!cgt_sched(ts->tid, &ts->run0, &ts->wait0)) ts->tid = 0;
  if (heir) ts->run0 = ts->wait0 = 0; /* its account too */
#endif
  cgt_putf(ts, "{\"k\":\"t\",\"id\":%d,\"t\":%llu,", ts->id, heir ? 0ull : (unsigned long long)cgt_now());
  if (heir) {
    cgt_put(ts, "\"in\":[", 6);
    int d = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
    for (int i = 0; i < d; i++) cgt_putf(ts, "%s%u", i ? "," : "", ts->stack[i]);
    cgt_put(ts, "],", 2);
  }
  if (t_parent > 0) cgt_putf(ts, "\"parent\":%d,", t_parent);
  if (t_parent > 0 && t_by != 0xFFFFFFFFu) cgt_putf(ts, "\"by\":%u,", t_by);
  cgt_put(ts, "\"name\":", 7);
  cgt_put_str(ts, name, 60);
  cgt_put(ts, "}\n", 2);
  if (heir && ts->from > 0) { /* in the middle of a call: beginning took none of that call's time */
    uint64_t spent = cgt_now() - from;
    ts->ov[ts->from - 1] += spent;
    ts->tov += spent;
  }
  ts->busy = 0;
  return ts;
}

/* This thread's state; the first probe of any thread begins the process's trace. 0 when there is none to write. */
static cgt_ts *cgt_thread(void) {
  cgt_ts *ts = t_ts;
  if (ts) return ts;
  /* the runtime's doing, not the program's: its files are not counted (cg_io.c), a stop waits until it is done */
  int e = errno, busy = t_busy;
  t_busy = 1;
  ts = cgt_new_thread();
  t_busy = busy;
  errno = e;
  if (__builtin_expect(g_due, 0)) cgt_take_due();
  return ts;
}

/* This thread's state at a probe other than a call's start: a forked child's trace may begin with any (it returns from the
   function it was made in, say). */
static cgt_ts *cgt_here(void) {
  cgt_ts *ts = t_ts;
  return __builtin_expect(!ts && t_heir && !t_busy, 0) ? cgt_thread() : ts;
}

static int cgt_take_event(void) {
  long long n = __atomic_add_fetch(&g_events, 1, __ATOMIC_RELAXED);
  if (n <= g_max) return 1;
  __atomic_add_fetch(&g_dropped, 1, __ATOMIC_RELAXED);
  return 0;
}

/* where g_efind may have a pair of caller → callee: the i-th place to look at, of CGT_TRIES */
#define CGT_TRIES 64
static uint64_t *cgt_place(uint64_t pair, unsigned i) { return &g_efind[(((pair * 0x9E3779B97F4A7C15ull) >> 47) + i) & (CGT_PLACES - 1)]; }

/* The next number, for a pair of caller → callee, at an empty place of g_efind: what that place holds then (another
   thread's pair, if it was first), or 0 when there is no number left. A number that came too late stays without calls. */
static uint64_t cgt_new_edge(uint64_t *place, uint64_t pair) {
  int e = cgt_edges() < CGT_EDGES ? __atomic_fetch_add(&g_nedges, 1, __ATOMIC_RELAXED) : CGT_EDGES;
  if (e >= CGT_EDGES) return 0;
  g_epair[e] = pair;
  uint64_t was = 0, is = pair | (uint64_t)e << 48;
  return __atomic_compare_exchange_n(place, &was, is, 0, __ATOMIC_RELEASE, __ATOMIC_ACQUIRE) ? is : was;
}

/* one more call from `caller` (UINT_MAX = a thread's first) to `callee`: the pair's number (-1: there is none left). A
   pair is both functions, 24 bits each, 0 for no caller. */
static int cgt_edge(unsigned caller, unsigned callee) {
  uint64_t pair = ((uint64_t)(caller + 1u) << 24) | (uint64_t)(callee + 1u);
  for (unsigned i = 0; i < CGT_TRIES; i++) {
    uint64_t *place = cgt_place(pair, i);
    uint64_t is = __atomic_load_n(place, __ATOMIC_ACQUIRE);
    if (!is) is = cgt_new_edge(place, pair);
    if (!is) return -1;
    if ((is & 0xFFFFFFFFFFFFull) == pair) {
      int e = (int)(is >> 48);
      __atomic_add_fetch(&g_ecnt[e], 1, __ATOMIC_RELEASE); /* who sees the call sees its pair (cgt_live_loop) */
      return e;
    }
  }
  return -1;
}

/* is `fid` called further out on this thread's stack (a recursion: its total time counts once) */
static int cgt_on_stack(const cgt_ts *ts, int below, unsigned fid) {
  for (int i = below - 1; i >= 0; i--)
    if (ts->stack[i] == fid) return 1;
  return 0;
}

void cgt_enter(unsigned fid, const void *self) {
  if (t_busy) return;
  cgt_ts *ts = cgt_thread(); /* the first call starts the tracer: the clock's zero is set there */
  if (!ts || (!g_on && !ts->cal) || ts->done) {
    if (g_end) cgt_meanwhile();
    return;
  }
  if (__builtin_expect(g_stop, 0)) cgt_hold(ts, fid, CGT_AT_ENTER); /* the process is stopped: before anything */
  uint64_t a = cgt_now();
  if (!cgt_in_on(ts)) return;
  t_busy = 1;
  int mine = fid < CGT_NFN; /* not one of the calibration's (which do the same work, on entries of their own) */
  __atomic_add_fetch(&g_calls[fid], 1, __ATOMIC_RELAXED);
  int d = ts->depth;
  int e = cgt_edge(d > 0 && d <= CGT_DEPTH ? ts->stack[d - 1] : 0xFFFFFFFFu, fid);
  if (e >= 0) cgt_count(ts, e);
  if (d < CGT_DEPTH) {
    ts->stack[d] = fid;
    ts->kids[d] = 0;
    ts->ov[d] = 0;
    ts->inner[d] = 0;
    ts->edge[d] = e;
  }
  ts->depth++;
  /* a call a hook watches keeps its arguments for the condition (cgt_at), written or not; while the process is
     stopped every call does (a thread stopping there shows them) */
  if (__builtin_expect(g_hooked[fid] || g_stop, 0) && mine) {
    ts->cap = ts->depth;
    ts->nav = 0;
  }
  /* written: the program's calls while events are taken; the calibration's while it times written calls (its
     events dropped afterwards, never counted) */
  if (mine || ts->cal == 2) {
    cgt_close(ts);
    int logged = mine ? cgt_take_event() : 1;
    if (logged) {
      if (self)
        cgt_putf(ts, "[\"c\",%llu,%d,%u,\"" CGT_PTR "\",[", (unsigned long long)a, ts->id, fid, CGT_P(self));
      else
        cgt_putf(ts, "[\"c\",%llu,%d,%u,null,[", (unsigned long long)a, ts->id, fid);
      ts->open = 1;
      __atomic_add_fetch(&g_written[fid], 1, __ATOMIC_RELAXED);
      if (e >= 0) __atomic_add_fetch(&g_ewritten[e], 1, __ATOMIC_RELAXED);
    }
    if (d < CGT_DEPTH) ts->logged[d] = (unsigned char)logged;
  } else if (d < CGT_DEPTH)
    ts->logged[d] = 0;
  if (d < CGT_DEPTH && ts->rv_d[d & 3] == d + 1) ts->rv_d[d & 3] = 0;
  /* the call's own time starts now: this probe's time is the caller's to lose */
  uint64_t b = cgt_now();
  if (d < CGT_DEPTH) {
    ts->t0[d] = b;
    ts->pin[d] = b - a;
  }
  ts->tov += b - a;
  t_busy = 0;
  cgt_out(ts);
}

/* frame d's call ends at `end` (or is still open when the trace ends): its time goes to the profile. Its own
   time runs from the end of its probes to `end`, less the probes of its callees; its self time is less its
   callees' own time too. */
static uint64_t cgt_account(cgt_ts *ts, int d, uint64_t end) {
  unsigned fid = ts->stack[d];
  uint64_t span = end > ts->t0[d] ? end - ts->t0[d] : 0;
  uint64_t own = span > ts->ov[d] ? span - ts->ov[d] : 0;
  uint64_t in = ts->inner[d];
  if (fid < CGT_NALL) {
    int made_in = d < ts->from; /* a call its process was forked in: its time here counts, the call is the parent's */
    __atomic_add_fetch(&g_self[fid], own > ts->kids[d] ? own - ts->kids[d] : 0, __ATOMIC_RELAXED);
    if (!cgt_on_stack(ts, d, fid)) {
      __atomic_add_fetch(&g_tot[fid], own, __ATOMIC_RELAXED);
      if (!made_in) __atomic_add_fetch(&g_outer[fid], 1, __ATOMIC_RELAXED);
      __atomic_add_fetch(&g_oin[fid], in, __ATOMIC_RELAXED);
    }
    if (made_in) {
      ts->from = d;
      return own;
    }
    unsigned long long m = __atomic_load_n(&g_tmax[fid], __ATOMIC_RELAXED);
    while (own > m) {
      if (__atomic_compare_exchange_n(&g_tmax[fid], &m, own, 1, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) {
        __atomic_store_n(&g_maxin[fid], in, __ATOMIC_RELAXED);
        break;
      }
    }
    unsigned long long lo = __atomic_load_n(&g_tmin[fid], __ATOMIC_RELAXED);
    while (!lo || own + 1 < lo)
      if (__atomic_compare_exchange_n(&g_tmin[fid], &lo, own + 1, 1, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) break;
    if (ts->edge[d] >= 0) {
      __atomic_add_fetch(&g_etime[ts->edge[d]], own, __ATOMIC_RELAXED);
      __atomic_add_fetch(&g_ein[ts->edge[d]], in, __ATOMIC_RELAXED);
    }
    if (fid >= CGT_NFN) g_cal_own[fid - CGT_NFN] += own;
  }
  return own;
}

/* frame d (d > 0) is done: its caller gets its own time as callees' time, its probes as probe time */
static void cgt_pass_up(cgt_ts *ts, int d, uint64_t own, uint64_t probe) {
  ts->kids[d - 1] += own;
  ts->ov[d - 1] += ts->ov[d] + ts->pin[d] + probe;
  ts->inner[d - 1] += 1 + ts->inner[d];
}

/* every call still open on a thread ends at `end` (a thread or the trace ending in the middle of them) */
static void cgt_close_frames(cgt_ts *ts, uint64_t end) {
  for (int d = (ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH) - 1; d >= 0; d--) {
    uint64_t own = cgt_account(ts, d, end);
    if (d > 0) cgt_pass_up(ts, d, own, 0);
  }
}

void cgt_leave(unsigned fid) {
  if (t_busy) return;
  cgt_ts *ts = cgt_here();
  if (!ts || (!g_on && !ts->cal) || ts->done) {
    if (g_end) cgt_meanwhile();
    return;
  }
  /* calls above this one that never left (a constructor entered in its member initializers, one of which threw before
     its body began; a longjmp over C functions): they end here first, so that this leave ends its own call */
  int top = ts->depth;
  if (top > 1 && top <= CGT_DEPTH && ts->stack[top - 1] != fid) {
    for (int k = top - 2; k >= 0 && k >= top - 16; k--)
      if (ts->stack[k] == fid) {
        while (ts->depth > k + 1 && ts->depth <= CGT_DEPTH) cgt_leave(ts->stack[ts->depth - 1]);
        break;
      }
  }
  if (__builtin_expect(g_stop, 0)) cgt_hold(ts, fid, CGT_AT_LEAVE);
  uint64_t a = cgt_now();
  if (!cgt_in_on(ts)) return;
  t_busy = 1;
  if (ts->depth > 0) ts->depth--;
  if (ts->cap > ts->depth) ts->cap = 0; /* left before its arguments were all in (an exception) */
  int d = ts->depth;
  if (fid < CGT_NFN || ts->cal == 2) {
    cgt_close(ts);
    int rv = d < CGT_DEPTH && ts->rv_d[d & 3] == d + 1;
    if (fid >= CGT_NFN || cgt_take_event()) {
      if (rv)
        cgt_putf(ts, "[\"r\",%llu,%d,%u,%s]\n", (unsigned long long)a, ts->id, fid, ts->rv[d & 3]);
      else
        cgt_putf(ts, "[\"r\",%llu,%d,%u]\n", (unsigned long long)a, ts->id, fid);
    }
    if (rv) ts->rv_d[d & 3] = 0;
  }
  uint64_t own = d < CGT_DEPTH && ts->stack[d] == fid ? cgt_account(ts, d, a) : 0;
  uint64_t b = cgt_now();
  ts->tov += b - a;
  if (d > 0 && d < CGT_DEPTH && ts->stack[d] == fid) cgt_pass_up(ts, d, own, b - a);
  t_busy = 0;
  cgt_out(ts);
}

/* arguments are wanted: the call's line is being written, or a hook watches the call (its condition is decided on
   them even when values are not recorded) */
static int cgt_keeping(const cgt_ts *ts) { return ts->cap && ts->cap == ts->depth; }

int cgt_values(void) { return t_ts && ((g_values && t_ts->open) || cgt_keeping(t_ts)); }

/* an argument: written when the call's line is open (*w), kept when a hook watches the call */
static cgt_ts *cgt_arg_begin(const char *name, int *w) {
  cgt_ts *ts = t_ts;
  if (!ts || (!(g_values && ts->open) && !cgt_keeping(ts)) || !cgt_in_on(ts)) return 0;
  *w = g_values && ts->open;
  if (*w) {
    if (ts->open == 2) cgt_put(ts, ",", 1);
    ts->open = 2;
    cgt_putf(ts, "[\"%s\",", name);
  }
  return ts;
}

static cgt_av *cgt_keep(cgt_ts *ts, const char *name, char kind) {
  if (!cgt_keeping(ts) || ts->nav >= CGT_ARGS) return 0;
  cgt_av *a = &ts->av[ts->nav++];
  a->name = name;
  a->kind = kind;
  a->i = 0;
  a->u = a->size = 0;
  a->d = 0;
  a->p = 0;
  a->s[0] = 0;
  return a;
}

/* an argument written: the time since the call's probes ended (evaluating the argument, writing it) is the
   tracer's, not the function's */
static void cgt_arg_end(cgt_ts *ts) {
  int d = ts->depth - 1;
  if (d >= 0 && d < CGT_DEPTH) {
    uint64_t b = cgt_now(), spent = b > ts->t0[d] ? b - ts->t0[d] : 0;
    ts->pin[d] += spent;
    ts->tov += spent;
    ts->t0[d] = b;
  }
  cgt_out(ts);
}

void cgt_arg_i(const char *name, long long v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_putf(ts, "\"i\",\"%lld\"]", v);
  cgt_av *a = cgt_keep(ts, name, 'i');
  if (a) a->i = v;
  cgt_arg_end(ts);
}
void cgt_arg_u(const char *name, unsigned long long v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_putf(ts, "\"i\",\"%llu\"]", v);
  cgt_av *a = cgt_keep(ts, name, 'u');
  if (a) a->u = v;
  cgt_arg_end(ts);
}
void cgt_arg_d(const char *name, double v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_putf(ts, "\"d\",\"%.6g\"]", v);
  cgt_av *a = cgt_keep(ts, name, 'd');
  if (a) a->d = v;
  cgt_arg_end(ts);
}
void cgt_arg_b(const char *name, int v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_putf(ts, "\"b\",\"%s\"]", v ? "true" : "false");
  cgt_av *a = cgt_keep(ts, name, 'b');
  if (a) a->i = v != 0;
  cgt_arg_end(ts);
}
void cgt_arg_s(const char *name, const char *s) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  int null = (uintptr_t)s < 4096;
  char text[sizeof ts->av[0].s];
  int is_text = !null && cgt_text(text, cgt_keeping(ts) ? sizeof text : CGT_SHOWN + 2, s);
  if (w) {
    if (null) {
      cgt_put(ts, "\"n\",\"NULL\"]", 11);
    } else if (is_text) {
      cgt_put(ts, "\"s\",", 4);
      cgt_put_str(ts, text, CGT_SHOWN);
      cgt_putf(ts, ",\"" CGT_PTR "\"]", CGT_P((const void *)s));
    } else
      cgt_putf(ts, "\"o\",\"" CGT_PTR "\",\"" CGT_PTR "\"]", CGT_P((const void *)s), CGT_P((const void *)s));
  }
  char kind = 'p';
  if (null)
    kind = 'n';
  else if (is_text)
    kind = 's';
  cgt_av *a = cgt_keep(ts, name, kind);
  if (a && null) a->i = 1; /* written NULL, as on the call's line */
  if (a && !null) a->p = s;
  if (a && is_text) memcpy(a->s, text, strlen(text) + 1);
  cgt_arg_end(ts);
}
void cgt_arg_p(const char *name, const void *p) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) {
    if (!p)
      cgt_put(ts, "\"n\",\"null\"]", 11);
    else
      cgt_putf(ts, "\"o\",\"" CGT_PTR "\",\"" CGT_PTR "\"]", CGT_P(p), CGT_P(p));
  }
  cgt_av *a = cgt_keep(ts, name, p ? 'p' : 'n');
  if (a) a->p = p;
  cgt_arg_end(ts);
}
void cgt_arg_c(const char *name, const void *p, unsigned long long size) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_putf(ts, "\"c\",\"size %llu\",\"" CGT_PTR "\",%llu]", size, CGT_P(p), size);
  cgt_av *a = cgt_keep(ts, name, 'c');
  if (a) a->p = p, a->size = size;
  cgt_arg_end(ts);
}
/* an object passed by value: a copy, with no address worth following and nothing more to say */
void cgt_arg_o(const char *name) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) {
    const char *t = "\"o\",\"{\xe2\x80\xa6}\"]";
    cgt_put(ts, t, strlen(t));
  }
  cgt_keep(ts, name, 'o');
  cgt_arg_end(ts);
}

/* The value the current call returns: the instrumenter makes `return e;` record it first. Kept for the call's
   return line (cgt_leave); writing it is the tracer's time, not the function's. */
static cgt_ts *cgt_ret_begin(uint64_t *a) {
  cgt_ts *ts = cgt_here();
  if (!ts || !g_values || ts->done || t_busy) return 0;
  int d = ts->depth - 1;
  if (d < 0 || d >= CGT_DEPTH || !ts->logged[d]) return 0;
  *a = cgt_now();
  cgt_in(ts);
  return ts;
}

static void cgt_ret_end(cgt_ts *ts, uint64_t a, const char *v, int n) {
  int d = ts->depth - 1;
  if (n > 0 && n < CGT_RV) {
    memcpy(ts->rv[d & 3], v, (size_t)n + 1);
    ts->rv_d[d & 3] = d + 1;
  }
  uint64_t b = cgt_now();
  ts->ov[d] += b - a;
  ts->tov += b - a;
  cgt_out(ts);
}

int cgt_rets(void) {
  const cgt_ts *ts = cgt_here();
  int d = ts ? ts->depth - 1 : -1;
  return g_values && d >= 0 && d < CGT_DEPTH && !ts->done && ts->logged[d];
}

void cgt_ret_i(long long v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  char t[64];
  cgt_ret_end(ts, a, t, snprintf(t, sizeof t, "[\"i\",\"%lld\"]", v));
}
void cgt_ret_u(unsigned long long v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  char t[64];
  cgt_ret_end(ts, a, t, snprintf(t, sizeof t, "[\"i\",\"%llu\"]", v));
}
void cgt_ret_d(double v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  char t[64];
  cgt_ret_end(ts, a, t, snprintf(t, sizeof t, "[\"d\",\"%.6g\"]", v));
}
void cgt_ret_b(int v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  const char *t = v ? "[\"b\",\"true\"]" : "[\"b\",\"false\"]";
  cgt_ret_end(ts, a, t, (int)strlen(t));
}
void cgt_ret_s(const char *s) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  if ((uintptr_t)s < 4096) {
    cgt_ret_end(ts, a, "[\"n\",\"NULL\"]", (int)strlen("[\"n\",\"NULL\"]"));
    return;
  }
  char t[CGT_RV], text[CGT_SHOWN + 2];
  if (!cgt_text(text, sizeof text, s)) {
    int n = snprintf(t, sizeof t, "[\"o\",\"" CGT_PTR "\",\"" CGT_PTR "\"]", CGT_P((const void *)s), CGT_P((const void *)s));
    cgt_ret_end(ts, a, t, n);
    return;
  }
  size_t o = 5;
  memcpy(t, "[\"s\",", 5); // NOLINT(bugprone-not-null-terminated-result): t goes out with its length, never as a C string
  o += cgt_str(t + o, sizeof t - o - 32, text, CGT_SHOWN);
  o += (size_t)snprintf(t + o, sizeof t - o, ",\"" CGT_PTR "\"]", CGT_P((const void *)s));
  cgt_ret_end(ts, a, t, (int)o);
}
void cgt_ret_p(const void *p) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  char t[80];
  if (!p)
    cgt_ret_end(ts, a, "[\"n\",\"null\"]", (int)strlen("[\"n\",\"null\"]"));
  else
    cgt_ret_end(ts, a, t, snprintf(t, sizeof t, "[\"o\",\"" CGT_PTR "\",\"" CGT_PTR "\"]", CGT_P(p), CGT_P(p)));
}
void cgt_ret_o(void) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  const char *t = "[\"o\",\"{\xe2\x80\xa6}\"]";
  cgt_ret_end(ts, a, t, (int)strlen(t));
}
void cgt_ret_c(const void *p, unsigned long long size) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  char t[96];
  cgt_ret_end(ts, a, t, snprintf(t, sizeof t, "[\"c\",\"size %llu\",\"" CGT_PTR "\",%llu]", size, CGT_P(p), size));
}

void cgt_note_exception(const char *what) {
  if (!what) return;
  strncpy(g_exc, what, sizeof g_exc - 1);
  g_exc[sizeof g_exc - 1] = 0;
}

/*
 * Live mode: what runs right now, every 200 ms — each thread's call stack (read without its owner's
 * help: a momentary mix of two moments at worst), the call counts and the caller → callee counts so
 * far. Written under g_mu as one line, then flushed, so a viewer tailing the file sees it at once.
 */
static void *cgt_live_loop(void *arg) {
  (void)arg;
  struct timespec pause = {0, 50 * 1000 * 1000}; /* the first one soon: short programs are seen too */
  for (;;) {
    nanosleep(&pause, 0);
    pause.tv_nsec = 200 * 1000 * 1000;
    if (!g_on) return 0;
    cgt_lock();
    if (!g_out.open || !g_on) {
      cgt_unlock();
      return 0;
    }
    cgt_fprintf(&g_out, "{\"k\":\"live\",\"t\":%llu,\"th\":[", (unsigned long long)cgt_now());
    int first = 1;
    for (const cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) {
      if (ts->done) continue;
      cgt_fprintf(&g_out, "%s[%d,", first ? "" : ",", ts->id);
      cgt_fput_str(&g_out, ts->name);
      cgt_fputs(&g_out, ",[");
      int d = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
      for (int j = 0; j < d; j++) cgt_fprintf(&g_out, "%s%u", j ? "," : "", ts->stack[j]);
      cgt_fputs(&g_out, "]]");
      first = 0;
    }
    cgt_fputs(&g_out, "],\"calls\":[");
    first = 1;
    for (unsigned i = 0; i < CGT_NFN; i++) {
      unsigned long long c = __atomic_load_n(&g_calls[i], __ATOMIC_RELAXED);
      if (!c) continue;
      cgt_fprintf(&g_out, "%s[%u,%llu]", first ? "" : ",", i, c);
      first = 0;
    }
    cgt_fputs(&g_out, "],\"edges\":[");
    first = 1;
    for (int e = 0, all = cgt_edges(); e < all; e++) {
      unsigned long long calls = __atomic_load_n(&g_ecnt[e], __ATOMIC_ACQUIRE);
      if (!calls || CGT_CALLEE(g_epair[e]) >= CGT_NFN) continue; /* (the calibration's) */
      cgt_fprintf(&g_out, "%s[%lld,%lld,%llu]", first ? "" : ",", CGT_CALLER(g_epair[e]), CGT_CALLEE(g_epair[e]), calls);
      first = 0;
    }
    cgt_fputs(&g_out, "]}\n");
    cgt_fflush(&g_out);
    cgt_unlock();
  }
}

static uint64_t cgt_thread_cpu(const cgt_ts *ts) {
#ifdef __linux__
  struct timespec c;
  if (clock_gettime(ts->cpu_clock, &c) == 0) return (uint64_t)c.tv_sec * 1000000000ull + (uint64_t)c.tv_nsec;
#else
  (void)ts;
#endif
  return 0;
}

/* every thread's CPU time since the last reading, less this tracer's own time meanwhile, to the function it is
   in now (read without the thread's help, like the live loop: a statistical picture, right over many readings) */
static void cgt_sample_thread(cgt_ts *ts) {
  uint64_t last = __atomic_load_n(&ts->cpu_last, __ATOMIC_ACQUIRE);
  if (ts->busy || ts->cal || last == CGT_NO_CLOCK) return; /* in a probe: a reading now would favour short, often called functions */
  uint64_t c = cgt_thread_cpu(ts);
  if (!c || c < last) return;
  /* the time since then is given out once, should the thread ending the trace read the clock in the same moment, and to
     no other thread, should this one have ended meanwhile */
  if (!__atomic_compare_exchange_n(&ts->cpu_last, &last, c, 0, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) return;
  uint64_t tov = ts->tov, spent = tov - ts->tov_last, d = c - last;
  d = d > spent ? d - spent : 0;
  ts->tov_last = tov;
  ts->cpu_sum += d;
  int depth = ts->depth;
  if (depth > 0 && depth <= CGT_DEPTH) {
    unsigned top = ts->stack[depth - 1];
    if (top < CGT_NFN) __atomic_add_fetch(&g_cpu[top], d, __ATOMIC_RELAXED);
  }
}

static void cgt_sample_cpu(void) {
  for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) cgt_sample_thread(ts);
}

#ifdef __linux__
static void *cgt_cpu_loop(void *arg) {
  (void)arg;
  for (uint64_t rest = 5 * CGT_MS; g_on;) {
    struct timespec pause = {(time_t)(rest / (1000 * CGT_MS)), (long)(rest % (1000 * CGT_MS))};
    nanosleep(&pause, 0);
    if (!g_on) break;
    uint64_t t = cgt_raw_now();
    cgt_sample_cpu();
    rest = 20 * (cgt_raw_now() - t); /* thousands of threads: less often, a twentieth of a processor at most */
    if (rest < 5 * CGT_MS) rest = 5 * CGT_MS;
  }
  return 0;
}
#endif

/*
 * Calibration, once at the end: what a traced call costs beyond the part the probes time of themselves (calling
 * them, reading the clock, caches cooled by writing events). A function that takes an argument and returns it, as
 * most do, probed as the instrumenter probes one, is called in a loop with probes and without: the probed
 * function's own time is what tracing adds inside a callee, the loop's own time less the plain loop's is what it
 * adds in all. Twice: the calls' events not written, then written (to the thread's buffer, dropped after), as the
 * program's first calls are. The two take turns, the first turn only warms up; best of the others. The viewer
 * takes it out of every call, per call written or not. The Python tracer calibrates the same way.
 */
#define CGT_CAL_N 20000
static volatile long long cgt_cal_sink;
static long long __attribute__((noinline)) cgt_cal_plain(long long x) {
  __asm__ __volatile__("" ::: "memory");
  return x;
}
static long long __attribute__((noinline)) cgt_cal_probed(long long x) {
  cgt_enter(CGT_NFN, 0);
#ifdef CGT_LANG_CPP
  /* C++: cgt::arg and cgt::ret ask first whether the call's values are recorded */
  if (cgt_values()) cgt_arg_i("x", x);
#else
  cgt_arg_i("x", x);
#endif
  __asm__ __volatile__("" ::: "memory");
#ifdef CGT_LANG_CPP
  if (cgt_rets()) cgt_ret_i(x);
#else
  cgt_ret_i(x);
#endif
  cgt_leave(CGT_NFN);
  return x;
}

/*
 * The same two functions compiled with the program, by its compiler and with its flags, when the instrumenter added
 * them to its source with main (they register before main runs): a program built without optimization calls the
 * C++ probes' wrappers for real, which the runtime's own, built optimized and in C, would not count.
 */
typedef long long (*cgt_cal_fn)(long long);
static cgt_cal_fn g_cal_plain_fn = 0, g_cal_probed_fn = 0;
void cgt_cal_set(long long (*plain)(long long), long long (*probed)(long long)) {
  if (!plain || !probed) return;
  g_cal_plain_fn = plain;
  g_cal_probed_fn = probed;
}

/* CGT_CAL_N calls, probed or not; what written calls leave in the buffer is dropped before it would fill */
static void cgt_cal_loop(cgt_ts *ts, int probed) {
  cgt_cal_fn f = g_cal_probed_fn ? (probed ? g_cal_probed_fn : g_cal_plain_fn) : (probed ? cgt_cal_probed : cgt_cal_plain);
  long long sum = 0;
  for (int i = 0; i < CGT_CAL_N; i++) {
    sum += f(i);
    if ((i & 127) == 127) ts->len = 0;
  }
  cgt_cal_sink = sum;
}

static void cgt_calibrate(void) {
  if (g_ppid) return; /* a forked child: its parent's figures are its own (src/core/runtime/trace.ts) */
  /* a state of its own, never in the trace: the thread may be in the middle of calls, or run none of the program's code */
  static cgt_ts own;
  cgt_ts *was = t_ts, *ts = &own;
  int busy = t_busy;
  if (was) cgt_sample_thread(was); /* up to here its CPU time is the program's */
  t_ts = ts;
  t_busy = 0;
  uint64_t plain = ~0ull;
  uint64_t best[2][2] = {{~0ull, ~0ull}, {~0ull, ~0ull}}; /* [written][inside the callee, in all] */
  for (int r = 0; r < 6; r++)
    for (int w = 0; w < 2; w++) {
      ts->cal = 1 + w;
      uint64_t a = cgt_now();
      cgt_cal_loop(ts, 0);
      uint64_t p = cgt_now() - a;
      g_cal_own[0] = g_cal_own[1] = 0;
      cgt_enter(CGT_NFN + 1, 0);
      cgt_cal_loop(ts, 1);
      cgt_leave(CGT_NFN + 1);
      ts->open = 0;
      ts->len = 0;
      if (!r) continue; /* the first turn warms up */
      if (p < plain) plain = p;
      if (g_cal_own[0] < best[w][0]) best[w][0] = g_cal_own[0];
      if (g_cal_own[1] < best[w][1]) best[w][1] = g_cal_own[1];
    }
  t_ts = was;
  t_busy = busy;
  if (was && was->cpu_last != CGT_NO_CLOCK) was->cpu_last = cgt_thread_cpu(was); /* the calibration's goes to nobody */
  for (int w = 0; w < 2; w++) {
    double all = best[w][1] > plain ? (double)(best[w][1] - plain) / CGT_CAL_N : 0;
    double in = (double)best[w][0] / CGT_CAL_N;
    g_cal[2 * w] = in < all ? in : all;
    g_cal[2 * w + 1] = all;
  }
  g_cal_ok = 1;
}

/* another thread is in the middle of a probe */
static int cgt_inside(const cgt_ts *ts) { return ts != t_ts && __atomic_load_n(&ts->busy, __ATOMIC_ACQUIRE) == 1; }

/* A thread of the program at a probe while another ends the trace: it stands still, for good when the process was asked to
   end (ten seconds at most, should ending the trace never come to an end). */
static void cgt_meanwhile(void) {
  struct timespec pause = {0, 1000 * 1000};
  for (uint64_t until = cgt_raw_now() + 10000 * CGT_MS; g_end && !t_ender && cgt_raw_now() < until;) nanosleep(&pause, 0);
}

/*
 * This thread ends the trace, as `how` (see g_end): 1 once the program's other threads record nothing any more. Those in
 * the middle of a probe finish it first; one that takes over 100 ms (it has lost its processor, or waits for a lock the
 * thread a fault landed on holds) is not waited for: what it was writing is left out (cgt_flush_all). 0 when there is
 * nothing to end, or once another thread has ended it.
 */
static int cgt_end_begin(int how) {
  int nobody = 0;
  if (!g_on && !g_end) return 0;
  if (!__atomic_compare_exchange_n(&g_end, &nobody, how, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) {
    cgt_meanwhile();
    return 0;
  }
  if (!g_on) { /* it has just been ended */
    g_end = 0;
    return 0;
  }
  t_ender = 1;
  g_on = 0;
  g_stop = 0; /* the threads stopped by a hook stay (cgt_pause) */
  __atomic_thread_fence(__ATOMIC_SEQ_CST);
  int inside;
  uint64_t until = cgt_raw_now() + 100 * CGT_MS;
  do {
    /* first of all: a thread that went in as g_on was turned off (cgt_in_on) is seen to be in by now */
    cgt_moment();
    inside = 0;
    for (const cgt_ts *ts = cgt_after(0); ts && !inside; ts = cgt_after(ts)) inside = cgt_inside(ts);
  } while (inside && cgt_raw_now() < until);
  return 1;
}

/* A lock of the runtime's, which another thread holds for the time of a write at most (on a slow disk, a while). 0: not
   taken — it is held by a thread that stands still, or is no more. */
static int cgt_take_soon(pthread_mutex_t *mu) {
  uint64_t until = cgt_raw_now() + 2000 * CGT_MS;
  while (pthread_mutex_trylock(mu) != 0) {
    if (cgt_raw_now() >= until) return 0;
    cgt_moment();
  }
  return 1;
}

/* the trace file's. 0, too, when it is this thread's own already (a fault in the middle of a write) */
static int cgt_lock_soon(void) {
  if (g_holder == CGT_ME || !cgt_take_soon(&g_mu)) return 0;
  g_holder = CGT_ME;
  return 1;
}

/* What the threads have written so far goes out (the lock is held, where it could be). Of one still in the middle of a
   probe, or that a fault landed on there, the whole lines, its state left as it is: it may yet go on with it. */
static void cgt_flush_all(void) {
  for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) {
    if (ts->done) continue;
    if (__atomic_load_n(&ts->busy, __ATOMIC_ACQUIRE) == 1) {
      cgt_write_locked(ts->buf, cgt_whole(ts));
      continue;
    }
    cgt_write_locked(ts->buf, ts->len);
    if (ts->open) cgt_write_locked("]]\n", 3);
    ts->len = 0;
    ts->open = 0;
  }
}

/* The program's own exit (atexit): its other threads go on once the trace is written. */
static void cgt_finish(void) {
  if (!cgt_own()) return;
  cgt_at_last();
  cgt_withdraw();
  if (!cgt_end_begin(1)) return;
  int locked = cgt_lock_soon();
  g_ended = cgt_now();
  cgt_flush_all();
  cgt_clock_go();
  cgt_calibrate();
  cgt_finish_impl();
  if (locked) cgt_unlock();
  t_ender = 0;
  g_end = 0;
  cgt_take_due(); /* a stop that came meanwhile */
}

#ifdef __GLIBC__
/* the same, told the status the process ends with */
static void cgt_on_exit(int status, void *arg) {
  (void)arg;
  if (cgt_own()) g_exit = status & 0xFF;
  cgt_finish();
}
#endif

/*
 * The trace's last lines, once, whatever ended it. The program may have stopped inside the C library's heap, holding the
 * heap's lock (a crash that malloc or free reports, a stop landing in either): nothing here allocates or frees.
 */
static void cgt_finish_impl(void) {
  /* calls still running (a server stopped, a thread blocked for good) count up to the end */
  uint64_t now = g_ended ? g_ended : cgt_now();
  for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts))
    if (!ts->done) cgt_close_frames(ts, now);
  if (g_out.open) {
    cgt_sample_cpu(); /* the CPU time since the last reading */
    cgt_fputs(&g_out, "{\"k\":\"prof\",\"fns\":[");
    int one = 1;
    for (unsigned i = 0; i < CGT_NFN; i++) {
      /* (a function a forked child was made in has time, and no call) */
      if (!g_calls[i] && !g_tot[i] && !g_self[i]) continue;
      /* the same columns as the Python tracer's */
      cgt_fprintf(&g_out, "%s[%u,%llu,%llu,%llu,%llu,%llu,%llu,%llu,%llu,%llu,%lld]", one ? "" : ",", i, g_calls[i], g_self[i], g_tot[i],
              g_outer[i], g_oin[i], g_tmax[i], g_maxin[i], g_cpu[i], g_written[i], (long long)g_tmin[i] - 1);
      one = 0;
    }
    cgt_fputs(&g_out, "],\"edges\":[");
    one = 1;
    for (int e = 0, all = cgt_edges(); e < all; e++) {
      if (!g_ecnt[e] || CGT_CALLEE(g_epair[e]) >= CGT_NFN) continue; /* (the calibration's) */
      cgt_fprintf(&g_out, "%s[%lld,%lld,%llu,%llu,%llu,%llu]", one ? "" : ",", CGT_CALLER(g_epair[e]), CGT_CALLEE(g_epair[e]), g_ecnt[e], g_etime[e],
              g_ein[e], g_ewritten[e]);
      one = 0;
    }
    cgt_fprintf(&g_out, "],\"cpu\":%s,\"every\":5000000", g_cpu_sampling ? "true" : "false");
    if (g_cal_ok) cgt_fprintf(&g_out, ",\"cal\":[%.1f,%.1f,%.1f,%.1f]", g_cal[0], g_cal[1], g_cal[2], g_cal[3]);
    cgt_fputs(&g_out, "}\n");
#ifdef CGT_IO
    cgt_io_record(&g_out);
#endif
    for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) {
      if (ts->done) continue;
      cgt_sched_take(ts);
      cgt_put_thread(ts);
    }
    cgt_fputs(&g_out, "{\"k\":\"agg\",\"calls\":[");
    int first = 1;
    for (unsigned i = 0; i < CGT_NFN; i++) {
      if (!g_calls[i]) continue;
      cgt_fprintf(&g_out, "%s[%u,%llu]", first ? "" : ",", i, g_calls[i]);
      first = 0;
    }
    cgt_fprintf(&g_out, "]}\n{\"k\":\"end\",\"t\":%llu,\"events\":%lld,\"dropped\":%lld", (unsigned long long)now,
            g_events < g_max ? g_events : g_max, g_dropped);
    if (g_exit >= 0) cgt_fprintf(&g_out, ",\"exit\":%d", g_exit);
    /* stopped by hooks: the time it stood still, not in any call's time (cg_hook.c) */
    if (g_held_n) cgt_fprintf(&g_out, ",\"held\":[%u,%llu]", g_held_n, g_held_ns);
    cgt_fputs(&g_out, "}\n");
    cgt_fclose(&g_out);
  }
}

static const struct {
  const char *name;
  int sig;
} cgt_signals[] = {
    /* the C standard's, on every system */
    {"SIGINT", SIGINT}, {"SIGILL", SIGILL}, {"SIGABRT", SIGABRT}, {"SIGFPE", SIGFPE}, {"SIGSEGV", SIGSEGV}, {"SIGTERM", SIGTERM},
    /* a trap, on every system (Windows: a breakpoint exception) */
    {"SIGTRAP", CGT_SIGTRAP},
#ifdef SIGHUP /* POSIX (not Windows) */
    {"SIGHUP", SIGHUP},   {"SIGQUIT", SIGQUIT}, {"SIGKILL", SIGKILL}, {"SIGUSR1", SIGUSR1},
    {"SIGUSR2", SIGUSR2}, {"SIGPIPE", SIGPIPE}, {"SIGALRM", SIGALRM}, {"SIGSTOP", SIGSTOP},
#endif
#ifdef SIGBUS
    {"SIGBUS", SIGBUS},
#endif
#ifdef SIGPWR
    {"SIGPWR", SIGPWR},
#endif
};

static const char *cgt_signame(int sig) {
  for (size_t i = 0; i < sizeof cgt_signals / sizeof cgt_signals[0]; i++)
    if (cgt_signals[i].sig == sig) return cgt_signals[i].name;
  return "signal";
}

/* A signal as Compose writes it: `SIGQUIT`, `QUIT` or `3`; 0 when unknown. */
static int cgt_signum(const char *s) {
  if (!s || !*s) return 0;
  if (*s >= '0' && *s <= '9') {
    char *end;
    long n = strtol(s, &end, 10);
    return !*end && n < 128 ? (int)n : 0; /* a signal number, which a shell reports as 128 + n */
  }
  for (size_t i = 0; i < sizeof cgt_signals / sizeof cgt_signals[0]; i++) {
    const char *n = cgt_signals[i].name;
    if (!strcasecmp(s, n) || !strcasecmp(s, n + 3)) return cgt_signals[i].sig;
  }
  return 0;
}

/* A request to end (src/core/runtime/ending.ts STOP_SIGNALS, and the service's own stop signal), not a fault. */
static int cgt_is_stop(int sig) {
#ifdef SIGHUP
  if (sig == SIGHUP) return 1;
#endif
  return sig == SIGTERM || sig == SIGINT || (g_stop_sig > 0 && sig == g_stop_sig);
}

static const char *cgt_sigtext(int sig) {
  switch (sig) {
  case SIGSEGV: return "segmentation fault (invalid memory access)";
#ifdef SIGBUS
  case SIGBUS: return "bus error (misaligned or unmapped memory)";
#endif
  case SIGFPE: return "arithmetic error (e.g. integer division by zero)";
  case SIGILL: return "illegal instruction";
  case CGT_SIGTRAP: return "trap (a check in the code stopped the program)";
  case SIGABRT: return "aborted";
  case SIGTERM: return "stopped (time limit)";
  case SIGINT: return "interrupted";
  default: return cgt_is_stop(sig) ? "stopped" : "signal";
  }
}

/*
 * Crash / stop: record which function every thread was in and, on `me` (the thread the signal or fault landed on, or
 * none), the fault itself; then end the trace. This may run in a signal handler, wherever that thread had stopped: it
 * waits for no lock the program may hold (for the trace's own a moment, cgt_lock_soon) and touches no heap
 * (cgt_finish_impl). Its stdio calls, which POSIX does not count as safe there, write the trace file alone: no thread is
 * in the middle of a write to it, unless the fault is in that very write.
 */
static void cgt_end_by(int sig, cgt_ts *me) {
  if (!cgt_own()) return;
  cgt_at_last();
  cgt_withdraw();
  if (!me) me = t_ts;
  if (!cgt_end_begin(cgt_is_stop(sig) ? 2 : 1)) return;
  cgt_lock_soon(); /* kept: the process ends */
  if (g_out.open) {
    uint64_t t = cgt_now();
    cgt_flush_all();
    for (const cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) {
      if (ts->done) continue;
      int d = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
      cgt_fprintf(&g_out, "{\"k\":\"stack\",\"th\":%d,\"t\":%llu,\"fids\":[", ts->id, (unsigned long long)t);
      for (int j = 0; j < d; j++) cgt_fprintf(&g_out, "%s%u", j ? "," : "", ts->stack[j]);
      cgt_fputs(&g_out, "]}\n");
    }
    if (me) {
      int d = me->depth < CGT_DEPTH ? me->depth : CGT_DEPTH;
      unsigned top = d > 0 ? me->stack[d - 1] : 0;
      const char *msg = g_exc[0] && sig == SIGABRT ? g_exc : cgt_sigtext(sig);
      cgt_fprintf(&g_out, "[\"x\",%llu,%d,%u,\"%s\",", (unsigned long long)t, me->id, top, cgt_signame(sig));
      cgt_fput_str(&g_out, msg);
      cgt_fputs(&g_out, ",0]\n");
    }
    cgt_fprintf(&g_out, "{\"k\":\"%s\",\"sig\":\"%s\",\"th\":%d}\n", cgt_is_stop(sig) ? "stopped" : "crash", cgt_signame(sig),
            me ? me->id : 0);
    /* a stop is how a server ends: its profile is worth correcting; after a crash, touch as little as possible */
    g_ended = t;
    if (cgt_is_stop(sig)) {
      cgt_clock_go();
      cgt_calibrate();
    }
    cgt_finish_impl();
  }
}

/* The process was asked to end: its trace ends, then the process, as the signal would have ended it. */
static void cgt_stop(int sig) {
  cgt_end_by(sig, t_ts); /* no thread state: a stop asked by file, or landed on a thread that never ran a probe */
  signal(sig, SIG_DFL);
  /* PID 1 (a container's main process) ignores signals left at their default action, and a stop asked by file came
     with no signal: end the way a shell would report it */
  if (getpid() == 1 || g_stop_asked) _exit(128 + sig);
#ifndef _WIN32
  /* now, not once its handler returns, and on a thread that blocks it too */
  sigset_t one;
  sigemptyset(&one);
  sigaddset(&one, sig);
  pthread_sigmask(SIG_UNBLOCK, &one, 0);
#endif
  raise(sig);
}

/* This thread is out of the runtime again: a stop that landed meanwhile is taken now (by whichever thread is first). */
static void cgt_take_due(void) {
  if (t_ender || t_busy) return;
  int sig = __atomic_exchange_n(&g_due, 0, __ATOMIC_ACQ_REL);
  if (sig) cgt_stop(sig);
}

static void cgt_on_signal(int sig) {
  if (cgt_is_stop(sig)) {
    /* in the middle of the runtime the thread may be writing the trace file and its own state is half done, and ending a
       trace twice helps nobody: taken once it is out of it */
    if (t_busy || t_ender || (t_ts && t_ts->busy)) g_due = sig;
    else cgt_stop(sig);
    return;
  }
  signal(sig, SIG_DFL);
  cgt_end_by(sig, t_ts);
  raise(sig);
}

#ifdef _WIN32
/*
 * Windows reports a fault as an exception. The C library turns it into SIGSEGV, SIGILL or SIGFPE only on a thread that
 * set a handler for it itself (those three are kept per thread there), so a fault on any other thread would go
 * unrecorded: a filter for the whole process sees every unhandled one, after the program's own handlers (the filter
 * installed before, which also runs signal() handlers) declined it. The process then ends with the exception's code,
 * as it would untraced (src/core/runtime/ending.ts reads it).
 */
/* the signal a POSIX system would send for a fault; 0 for an exception that is no fault (a C++ throw). A breakpoint
   reaches this filter only when no debugger is attached (one attached takes it first), and then ends the program. */
static int cgt_fault_signal(DWORD code) {
  switch (code) {
  case EXCEPTION_ACCESS_VIOLATION:
  case EXCEPTION_STACK_OVERFLOW:
  case EXCEPTION_IN_PAGE_ERROR:
  case EXCEPTION_ARRAY_BOUNDS_EXCEEDED:
  case EXCEPTION_DATATYPE_MISALIGNMENT:
  case EXCEPTION_GUARD_PAGE: return SIGSEGV;
  case EXCEPTION_ILLEGAL_INSTRUCTION:
  case EXCEPTION_PRIV_INSTRUCTION: return SIGILL;
  case EXCEPTION_BREAKPOINT: return CGT_SIGTRAP;
  case EXCEPTION_INT_DIVIDE_BY_ZERO:
  case EXCEPTION_INT_OVERFLOW:
  case EXCEPTION_FLT_DIVIDE_BY_ZERO:
  case EXCEPTION_FLT_INVALID_OPERATION:
  case EXCEPTION_FLT_OVERFLOW:
  case EXCEPTION_FLT_UNDERFLOW:
  case EXCEPTION_FLT_INEXACT_RESULT:
  case EXCEPTION_FLT_DENORMAL_OPERAND:
  case EXCEPTION_FLT_STACK_CHECK: return SIGFPE;
  default: return 0;
  }
}

static LONG WINAPI cgt_on_fault(EXCEPTION_POINTERS *e) {
  LONG r = g_prev_filter ? g_prev_filter(e) : EXCEPTION_CONTINUE_SEARCH;
  if (r == EXCEPTION_CONTINUE_EXECUTION) return r; /* handled by the program */
  int sig = cgt_fault_signal(e->ExceptionRecord->ExceptionCode);
  if (sig) cgt_end_by(sig, t_ts);
  return r;
}
#endif

static void *cgt_stop_loop(void *arg) {
  (void)arg;
  struct timespec pause = {0, 50 * 1000 * 1000};
  while (g_on && access(g_stop_file, F_OK) != 0) nanosleep(&pause, 0);
  if (!g_on) return 0;
  g_stop_asked = 1;
  cgt_stop(SIGTERM);
  return 0;
}

#include "cg_proc.c" // NOLINT(bugprone-suspicious-include): one translation unit, as cg_hook.c

#ifdef CGT_IO
#include "cg_io.c" // NOLINT(bugprone-suspicious-include): as cg_hook.c
#endif
