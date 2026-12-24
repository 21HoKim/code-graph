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
 *   CODE_GRAPH_LIVE        1 = a viewer can follow the program while it runs: a file beside the trace (its name
 *                          and ".live") says what runs right now (each thread's call stack, call counts,
 *                          caller → callee counts), written over every 200 ms (cgt_picture)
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
 * counts its calls for itself, past the detailed events too (cg_count.c); that is
 * written when it ends, and what it used serves the next one. The header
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
#define CGT_SHOWN 48  /* bytes of a text that are written */
#define CGT_VALUE 360 /* what a value takes at most as it is written: every such byte escaped, and an address */
#define CGT_NO_CLOCK UINT64_MAX

#include "cg_count.c" // NOLINT(bugprone-suspicious-include): one translation unit, as cg_hook.c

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

/* a call that is open */
typedef struct {
  cgt_counts *row; /* where it is counted */
  uint64_t t0;     /* when its own time began (after its probes) */
  uint64_t kids;   /* its callees' own time */
  uint64_t ov;     /* the time probes took inside it */
  uint64_t pin;    /* the time its own probes took */
  uint64_t inner;  /* the traced calls made inside it */
  int logged;      /* its call line was written: so may its return value be */
} __attribute__((aligned(64))) cgt_frame;

typedef struct cgt_ts {
  struct cgt_ts *next, *spare; /* the state made after this one (cgt_after); the next of those no thread has (g_spare) */
  int id;
  int depth;
  unsigned stack[CGT_DEPTH]; /* the functions of its open calls */
  cgt_table made;            /* what it counted of its calls, until it ends */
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
  long long dropped;  /* its events past the last that is written (cgt_take_event) */
  uint64_t tov_other; /* of the time its probes took (tov), all that was not for these */
  cgt_frame frame[CGT_DEPTH]; /* its open calls */
  /* the value a call returns, from its `return` to its return line: slot depth % 4 holds depth + 1 (0: none) and
     the value, so the calls a `return` still makes (a conversion, the destructors of locals) keep their own */
  int rv_d[4], rv_n[4]; /* rv_n: its length */
  char rv[4][CGT_VALUE];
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
static cgt_file g_pic;    /* the live picture (cgt_picture; under g_mu, as the trace), */
static uint32_t g_pic_is; /* and the checksum of what it holds (0: nothing yet) */
#ifdef CGT_IO
static void cgt_io_record(cgt_file *out);
#endif
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static volatile int g_on;
static int g_values = 1;
static char g_path[1024]; /* CODE_GRAPH_TRACE: "" until it was read, and when the program is not traced */
static long long g_max = 200000;
static long long g_events;  /* written, or about to be: of all threads, and a few too many (cgt_take_event) */
static long long g_dropped; /* those of the threads that have ended */
static uint64_t g_t0;
/* The state of every thread. That of one that has ended (`done`) is there for a thread to come: a program may start any
   number of them, one after another. */
static cgt_ts *g_threads, *g_newest, *g_spare;
static int g_nthreads; /* the threads there have been */
static cgt_ts *cgt_after(const cgt_ts *ts) { return __atomic_load_n(ts ? &ts->next : &g_threads, __ATOMIC_ACQUIRE); } /* 0: the first */
static int g_cpu_sampling;
/* calibration, ns: what tracing adds to a call inside the callee and in all, not written, then written; and what the probes
   time of themselves for an event that is not written */
static double g_cal[5];
static int g_cal_ok;
static uint64_t g_ended, g_ended_wall; /* when the run ended, and the time of day then (cgt_is_over) */
static char g_exc[256];
static int g_live;
/* The process this trace is of, and the one it was forked from while that was traced (0: none, it was started as this
   program). g_pending: a forked child has not come to a probe yet, its trace is a first line alone (cg_proc.c). */
static int g_pid, g_ppid;
static volatile int g_pending;
static int g_alone; /* the trace is begun without the heap and threads of the runtime's own (no hooks, no live picture) */
static int g_exit = -1; /* the status the process ends with (-1: not known) */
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
/* What an event took of a probe's time. It takes far less than CGT_LONG: in one that took more, the thread waited or the
   whole process stood still, which tells nothing of what events cost. */
#define CGT_LONG 10000 /* ns */
static void cgt_event_took(cgt_ts *ts, uint64_t t) {
  ts->tov += t;
  if (__builtin_expect(t > CGT_LONG, 0)) ts->tov_other += t;
}
/* and what all else did: values, hooks */
static void cgt_other_took(cgt_ts *ts, uint64_t t) {
  ts->tov += t;
  ts->tov_other += t;
}
/* set by the trampoline before a new thread runs: the id of the thread that started it and the function
   that thread was in (0 / UINT_MAX: not known) */
static __thread int t_parent;
static __thread unsigned t_by = 0xFFFFFFFFu;

/* hooks (cg_hook.c): the process is stopped (threads stop at their next probe), its clock stands still at
   g_frz_at, the functions a hook watches: by the end of their numbers, so it may be another that has the same (which hook a
   call is to stop at is looked up then, cgt_hook_match) */
static volatile int g_stop;
static int g_frz;
static uint64_t g_frz_at;
#define CGT_MARKS 4096
static volatile unsigned char g_hooked[CGT_MARKS];
static int cgt_hooked(unsigned fid) { return g_hooked[fid % CGT_MARKS]; }

/* the system's clock (ns), which never stands still (macOS: CLOCK_MONOTONIC counts whole microseconds there, longer than many
   a call; this one is the clock of the Python tracer, too, and as on Linux it leaves out the time a machine sleeps) */
static uint64_t cgt_raw_now(void) {
#ifdef __APPLE__
  return clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
#else
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
#endif
}

/* the trace's: from its time 0, less the time the process was stopped by a hook */
static uint64_t cgt_now(void) {
  if (__builtin_expect(__atomic_load_n(&g_frz, __ATOMIC_ACQUIRE), 0)) return g_frz_at;
  return cgt_raw_now() - __atomic_load_n(&g_t0, __ATOMIC_RELAXED);
}

/* the time of day (ns since 1970), which a system sets right as it runs: no two of its clocks go alike for long */
static uint64_t cgt_wall(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

/* The run ends at `now`: what comes after it (cgt_calibrate) is not part of it. */
static void cgt_is_over(uint64_t now) {
  g_ended = now;
  g_ended_wall = cgt_wall();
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

/* The pause of a thread of the runtime's own until its next round, which comes the later the longer one takes (`spent`): a
   program with thousands of threads or functions gives it a twentieth of a processor at most. */
static void cgt_rest(uint64_t spent, uint64_t least) {
  uint64_t rest = 20 * spent > least ? 20 * spent : least;
  struct timespec pause = {(time_t)(rest / (1000 * CGT_MS)), (long)(rest % (1000 * CGT_MS))};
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

/* a file of the runtime's: not passed on to a program that this one starts, and written as it is (Windows) */
#ifdef _WIN32
#define CGT_OUR_FILE (O_WRONLY | O_CREAT | O_NOINHERIT | O_BINARY)
#else
#define CGT_OUR_FILE (O_WRONLY | O_CREAT | O_CLOEXEC)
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

/* where the thread writes on: the end of its buffer, with room for n bytes (fewer than CGT_BUF). They are part of the
   buffer once cgt_wrote says where they end. */
static char *cgt_write_at(cgt_ts *ts, size_t n) {
  if (ts->len + n >= CGT_BUF) cgt_flush_lines(ts);
  if (ts->len + n >= CGT_BUF) cgt_flush(ts);
  return ts->buf + ts->len;
}
static void cgt_wrote(cgt_ts *ts, const char *end) { __atomic_store_n(&ts->len, (size_t)(end - ts->buf), __ATOMIC_RELEASE); }

static void cgt_put(cgt_ts *ts, const char *s, size_t n) {
  if (n >= CGT_BUF) return;
  char *to = cgt_write_at(ts, n);
  memcpy(to, s, n);
  cgt_wrote(ts, to + n);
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
    /* not in the middle of a character (UTF-8): the bytes of it that are there already go */
    size_t back = 0;
    while (back < 3 && back < i && ((unsigned char)s[i - back] & 0xC0) == 0x80) back++;
    if (((unsigned char)s[i - back] & 0xC0) == 0xC0) o -= back;
    memcpy(tmp + o, "\xe2\x80\xa6", 3); /* … */
    o += 3;
  }
  tmp[o++] = '"';
  tmp[o] = 0;
  return o;
}

/*
 * What every written call says, its lines and values, is put together without printf, which would take most of a probe's
 * time. Each of these writes at `to` and gives the end of what it wrote.
 */
static inline char *cgt_say(char *to, const char *s) {
  size_t n = strlen(s);
  memcpy(to, s, n); // NOLINT(bugprone-not-null-terminated-result): what is written next goes on there
  return to + n;
}
static char *cgt_say_u(char *to, uint64_t v) {
  char digits[20];
  int n = 0;
  do digits[n++] = (char)('0' + v % 10);
  while (v /= 10);
  while (n > 0) *to++ = digits[--n];
  return to;
}
static char *cgt_say_i(char *to, long long v) {
  if (v < 0) *to++ = '-';
  return cgt_say_u(to, v < 0 ? 0 - (uint64_t)v : (uint64_t)v);
}
/* an address, as CGT_PTR writes it, in quotes */
static char *cgt_say_p(char *to, const void *p) {
  uint64_t v = CGT_P(p);
  int bits = 60;
  while (bits > 0 && !(v >> bits)) bits -= 4;
  to = cgt_say(to, "\"0x");
  for (; bits >= 0; bits -= 4) *to++ = "0123456789abcdef"[v >> bits & 15];
  *to++ = '"';
  return to;
}
/* [kind, when, the thread, the function: what the line of a call and that of its return begin with */
#define CGT_EVENT 128 /* the room for it, and for the object it was called on */
static char *cgt_say_event(char *to, const char *kind, uint64_t when, const cgt_ts *ts, unsigned fid) {
  to = cgt_say(to, kind);
  to = cgt_say_u(to, when);
  *to++ = ',';
  to = cgt_say_u(to, (uint64_t)ts->id);
  *to++ = ',';
  return cgt_say_u(to, fid);
}

/* A value: its kind and what is shown of it, then its address and size where it has them, and the end of its list. At most
   CGT_VALUE bytes. */
static char *cgt_say_int(char *to, long long v) { return cgt_say(cgt_say_i(cgt_say(to, "\"i\",\""), v), "\"]"); }
static char *cgt_say_uint(char *to, unsigned long long v) { return cgt_say(cgt_say_u(cgt_say(to, "\"i\",\""), v), "\"]"); }
static char *cgt_say_double(char *to, double v) { return to + snprintf(to, 40, "\"d\",\"%.6g\"]", v); }
static char *cgt_say_bool(char *to, int v) { return cgt_say(to, v ? "\"b\",\"true\"]" : "\"b\",\"false\"]"); }
static char *cgt_say_null(char *to, const char *as) { return cgt_say(cgt_say(cgt_say(to, "\"n\",\""), as), "\"]"); }
static char *cgt_say_text(char *to, const char *text, const void *p) {
  to = cgt_say(to, "\"s\",");
  to += cgt_str(to, CGT_VALUE - 32, text, CGT_SHOWN);
  *to++ = ',';
  return cgt_say(cgt_say_p(to, p), "]");
}
static char *cgt_say_pointer(char *to, const void *p) {
  to = cgt_say_p(cgt_say(to, "\"o\","), p);
  *to++ = ',';
  return cgt_say(cgt_say_p(to, p), "]");
}
static char *cgt_say_container(char *to, const void *p, unsigned long long size) {
  to = cgt_say(cgt_say_u(cgt_say(to, "\"c\",\"size "), size), "\",");
  to = cgt_say(cgt_say_p(to, p), ",");
  return cgt_say(cgt_say_u(to, size), "]");
}
/* an object passed by value: a copy, with no address worth following and nothing more to say */
static char *cgt_say_object(char *to) { return cgt_say(to, "\"o\",\"{\xe2\x80\xa6}\"]"); }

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

/* What a thread did is written, once it has ended or the trace has: its time (CPU, probes, the scheduler's account), its
   events that are not written and the probes' time for them, and the calls it made. */
static void cgt_put_thread(const cgt_ts *ts) {
  cgt_fprintf(&g_out, "{\"k\":\"agg\",\"threads\":[[%d,%llu,%llu,%llu,%llu,%lld,%llu]],\"edges\":[", ts->id, (unsigned long long)ts->cpu_sum,
              (unsigned long long)ts->tov, (unsigned long long)ts->run, (unsigned long long)ts->wait, ts->dropped,
              (unsigned long long)(ts->dropped ? ts->tov - ts->tov_other : 0));
  const char *sep = "";
  for (const cgt_counts *row = cgt_next_row(&ts->made, 0); row; row = cgt_next_row(&ts->made, row)) {
    if (!row->calls) continue;
    cgt_fprintf(&g_out, "%s[%lld,%lld,%d,%llu]", sep, CGT_CALLER(row->pair), CGT_CALLEE(row->pair), ts->id, (unsigned long long)row->calls);
    sep = ",";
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
  cgt_add_all(&g_counted, &ts->made, 0);
  for (cgt_counts *row = ts->made.first; row; row = row->next) cgt_empty(row);
  g_dropped += ts->dropped;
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

/* the file of its live picture */
static const char *cgt_pic_file(void) {
  static char file[sizeof g_file + 8];
  snprintf(file, sizeof file, "%s.live", g_file);
  return file;
}

/* a new file: path, or path.1, path.2 … when another process already wrote there (-1: none to be had) */
static int cgt_open_new(const char *path) {
  for (int i = 0; i < 1000; i++) {
    int n = (g_nth + i) % 1000;
    if (n == 0) snprintf(g_file, sizeof g_file, "%s", path);
    else snprintf(g_file, sizeof g_file, "%s.%d", path, n);
    int fd = open(g_file, CGT_OUR_FILE | O_EXCL, 0666);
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
  if (g_live) cgt_fopen(&g_pic, open(cgt_pic_file(), CGT_OUR_FILE | O_TRUNC, 0666));
  g_pic_is = 0;
  uint64_t now = cgt_raw_now(), wall = cgt_wall();
  if (!g_ppid) g_t0 = now;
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
  cgt_fprintf(&g_out, "\"mono\":%llu,\"wall\":%llu,\"exe\":\"%s\"}\n", (unsigned long long)g_t0, (unsigned long long)(wall - (now - g_t0)), exe);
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
  return ts ? ts : (cgt_ts *)cgt_room(sizeof *ts);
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
    ts->frame[ts->from - 1].ov += spent;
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

/* one more event: 1 when it is among the first, which are written */
static int cgt_take_event(cgt_ts *ts) {
  if (__atomic_load_n(&g_events, __ATOMIC_RELAXED) < g_max && __atomic_add_fetch(&g_events, 1, __ATOMIC_RELAXED) <= g_max) return 1;
  if (!ts->dropped++) ts->tov_other = ts->tov;
  return 0;
}

/* is the function of frame d called further out on this thread's stack (a recursion: its total time counts once) */
static int cgt_again(const cgt_ts *ts, int d) {
  for (int i = d - 1; i >= 0; i--)
    if (ts->stack[i] == ts->stack[d]) return 1;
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
  int mine = fid < CGT_CAL_FN; /* not one of the calibration's (which do the same work, on a state of their own) */
  int d = ts->depth;
  cgt_counts *row = cgt_row(&ts->made, cgt_pair(d > 0 && d <= CGT_DEPTH ? ts->stack[d - 1] : CGT_NOBODY, fid));
  row->calls++;
  cgt_frame *f = d < CGT_DEPTH ? &ts->frame[d] : 0;
  if (f) {
    ts->stack[d] = fid;
    f->row = row;
    f->kids = f->ov = f->inner = 0;
    f->logged = 0;
  }
  ts->depth++;
  /* a call a hook watches keeps its arguments for the condition (cgt_at), written or not; while the process is
     stopped every call does (a thread stopping there shows them) */
  if (__builtin_expect(cgt_hooked(fid) || g_stop, 0) && mine) {
    ts->cap = ts->depth;
    ts->nav = 0;
  }
  /* written: the program's calls while events are taken; the calibration's while it times written calls (its
     events dropped afterwards, never counted) */
  if (mine || ts->cal == 2) {
    cgt_close(ts);
    if (!mine || cgt_take_event(ts)) {
      char *to = cgt_say_event(cgt_write_at(ts, CGT_EVENT), "[\"c\",", a, ts, fid);
      *to++ = ',';
      to = self ? cgt_say_p(to, self) : cgt_say(to, "null");
      cgt_wrote(ts, cgt_say(to, ",["));
      ts->open = 1;
      row->written++;
      if (f) f->logged = 1;
    }
  }
  if (f && ts->rv_d[d & 3] == d + 1) ts->rv_d[d & 3] = 0;
  /* the call's own time starts now: this probe's time is the caller's to lose */
  uint64_t b = cgt_now();
  if (f) {
    f->t0 = b;
    f->pin = b - a;
  }
  cgt_event_took(ts, b - a);
  t_busy = 0;
  cgt_out(ts);
}

/* frame d's call ends at `end` (or is still open when the trace ends): its time goes to the profile. Its own
   time runs from the end of its probes to `end`, less the probes of its callees; its self time is less its
   callees' own time too. */
static uint64_t cgt_account(cgt_ts *ts, int d, uint64_t end) {
  const cgt_frame *f = &ts->frame[d];
  cgt_counts *row = f->row;
  uint64_t span = end > f->t0 ? end - f->t0 : 0;
  uint64_t own = span > f->ov ? span - f->ov : 0;
  int again = cgt_again(ts, d);
  row->self += own > f->kids ? own - f->kids : 0;
  if (d < ts->from) { /* a call its process was forked in: its time here counts, the call is the parent's */
    ts->from = d;
    if (!again) {
      row->time += own;
      row->in += f->inner;
    }
    return own;
  }
  row->ended++;
  row->time += own;
  row->in += f->inner;
  if (again) {
    row->again++;
    row->again_time += own;
    row->again_in += f->inner;
  }
  if (own > row->tmax) {
    row->tmax = own;
    row->maxin = f->inner;
  }
  if (!row->tmin || own + 1 < row->tmin) row->tmin = own + 1;
  return own;
}

/* frame d (d > 0) is done: its caller gets its own time as callees' time, its probes as probe time */
static void cgt_pass_up(cgt_ts *ts, int d, uint64_t own, uint64_t probe) {
  const cgt_frame *f = &ts->frame[d];
  cgt_frame *by = &ts->frame[d - 1];
  by->kids += own;
  by->ov += f->ov + f->pin + probe;
  by->inner += 1 + f->inner;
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
  if (fid < CGT_CAL_FN || ts->cal == 2) {
    cgt_close(ts);
    int rv = d < CGT_DEPTH && ts->rv_d[d & 3] == d + 1;
    if (fid >= CGT_CAL_FN || cgt_take_event(ts)) {
      char *to = cgt_say_event(cgt_write_at(ts, CGT_EVENT + CGT_VALUE), "[\"r\",", a, ts, fid);
      if (rv) {
        *to++ = ',';
        memcpy(to, ts->rv[d & 3], (size_t)ts->rv_n[d & 3]);
        to += ts->rv_n[d & 3];
      }
      cgt_wrote(ts, cgt_say(to, "]\n"));
    }
    if (rv) ts->rv_d[d & 3] = 0;
  }
  uint64_t own = d < CGT_DEPTH && ts->stack[d] == fid ? cgt_account(ts, d, a) : 0;
  uint64_t b = cgt_now();
  cgt_event_took(ts, b - a);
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
    cgt_put(ts, "[\"", 2);
    cgt_put(ts, name, strlen(name));
    cgt_put(ts, "\",", 2);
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
    cgt_frame *f = &ts->frame[d];
    uint64_t b = cgt_now(), spent = b > f->t0 ? b - f->t0 : 0;
    f->pin += spent;
    cgt_other_took(ts, spent);
    f->t0 = b;
  }
  cgt_out(ts);
}

void cgt_arg_i(const char *name, long long v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_wrote(ts, cgt_say_int(cgt_write_at(ts, CGT_VALUE), v));
  cgt_av *a = cgt_keep(ts, name, 'i');
  if (a) a->i = v;
  cgt_arg_end(ts);
}
void cgt_arg_u(const char *name, unsigned long long v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_wrote(ts, cgt_say_uint(cgt_write_at(ts, CGT_VALUE), v));
  cgt_av *a = cgt_keep(ts, name, 'u');
  if (a) a->u = v;
  cgt_arg_end(ts);
}
void cgt_arg_d(const char *name, double v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_wrote(ts, cgt_say_double(cgt_write_at(ts, CGT_VALUE), v));
  cgt_av *a = cgt_keep(ts, name, 'd');
  if (a) a->d = v;
  cgt_arg_end(ts);
}
void cgt_arg_b(const char *name, int v) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_wrote(ts, cgt_say_bool(cgt_write_at(ts, CGT_VALUE), v));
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
    char *to = cgt_write_at(ts, CGT_VALUE);
    if (null)
      to = cgt_say_null(to, "NULL");
    else
      to = is_text ? cgt_say_text(to, text, s) : cgt_say_pointer(to, s);
    cgt_wrote(ts, to);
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
    char *to = cgt_write_at(ts, CGT_VALUE);
    cgt_wrote(ts, p ? cgt_say_pointer(to, p) : cgt_say_null(to, "null"));
  }
  cgt_av *a = cgt_keep(ts, name, p ? 'p' : 'n');
  if (a) a->p = p;
  cgt_arg_end(ts);
}
void cgt_arg_c(const char *name, const void *p, unsigned long long size) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_wrote(ts, cgt_say_container(cgt_write_at(ts, CGT_VALUE), p, size));
  cgt_av *a = cgt_keep(ts, name, 'c');
  if (a) a->p = p, a->size = size;
  cgt_arg_end(ts);
}
void cgt_arg_o(const char *name) {
  int w;
  cgt_ts *ts = cgt_arg_begin(name, &w);
  if (!ts) return;
  if (w) cgt_wrote(ts, cgt_say_object(cgt_write_at(ts, CGT_VALUE)));
  cgt_keep(ts, name, 'o');
  cgt_arg_end(ts);
}

/* The value the current call returns: the instrumenter makes `return e;` record it first. Kept for the call's
   return line (cgt_leave); writing it is the tracer's time, not the function's. */
static cgt_ts *cgt_ret_begin(uint64_t *a) {
  cgt_ts *ts = cgt_here();
  if (!ts || !g_values || ts->done || t_busy) return 0;
  int d = ts->depth - 1;
  if (d < 0 || d >= CGT_DEPTH || !ts->frame[d].logged) return 0;
  *a = cgt_now();
  cgt_in(ts);
  return ts;
}

/* where the value is kept (it takes CGT_VALUE bytes at most, the first of them opens its list) */
static char *cgt_ret_at(cgt_ts *ts) { return cgt_say(ts->rv[(ts->depth - 1) & 3], "["); }

static void cgt_ret_end(cgt_ts *ts, uint64_t a, const char *end) {
  int d = ts->depth - 1;
  ts->rv_n[d & 3] = (int)(end - ts->rv[d & 3]);
  ts->rv_d[d & 3] = d + 1;
  uint64_t b = cgt_now();
  ts->frame[d].ov += b - a;
  cgt_other_took(ts, b - a);
  cgt_out(ts);
}

int cgt_rets(void) {
  const cgt_ts *ts = cgt_here();
  int d = ts ? ts->depth - 1 : -1;
  return g_values && d >= 0 && d < CGT_DEPTH && !ts->done && ts->frame[d].logged;
}

void cgt_ret_i(long long v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, cgt_say_int(cgt_ret_at(ts), v));
}
void cgt_ret_u(unsigned long long v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, cgt_say_uint(cgt_ret_at(ts), v));
}
void cgt_ret_d(double v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, cgt_say_double(cgt_ret_at(ts), v));
}
void cgt_ret_b(int v) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, cgt_say_bool(cgt_ret_at(ts), v));
}
void cgt_ret_s(const char *s) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (!ts) return;
  char *to = cgt_ret_at(ts), text[CGT_SHOWN + 2];
  if ((uintptr_t)s < 4096)
    to = cgt_say_null(to, "NULL");
  else
    to = cgt_text(text, sizeof text, s) ? cgt_say_text(to, text, s) : cgt_say_pointer(to, s);
  cgt_ret_end(ts, a, to);
}
void cgt_ret_p(const void *p) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, p ? cgt_say_pointer(cgt_ret_at(ts), p) : cgt_say_null(cgt_ret_at(ts), "null"));
}
void cgt_ret_o(void) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, cgt_say_object(cgt_ret_at(ts)));
}
void cgt_ret_c(const void *p, unsigned long long size) {
  uint64_t a;
  cgt_ts *ts = cgt_ret_begin(&a);
  if (ts) cgt_ret_end(ts, a, cgt_say_container(cgt_ret_at(ts), p, size));
}

void cgt_note_exception(const char *what) {
  if (!what) return;
  strncpy(g_exc, what, sizeof g_exc - 1);
  g_exc[sizeof g_exc - 1] = 0;
}

/* What all threads have counted so far, by caller → callee and by function (cgt_of_function). Under g_mu: no thread leaves
   what it counted to g_counted meanwhile. */
static void cgt_sum(cgt_table *sum) {
  for (cgt_counts *row = sum->first; row; row = row->next) cgt_empty(row);
  cgt_add_all(sum, &g_counted, 1);
  for (const cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) cgt_add_all(sum, &ts->made, 1);
}

/* CRC-32, as zlib has it */
static uint32_t cgt_crc(const char *s, size_t n) {
  static const uint32_t half[16] = {0x00000000, 0x1DB71064, 0x3B6E20C8, 0x26D930AC, 0x76DC4190, 0x6B6B51F4, 0x4DB26158, 0x5005713C,
                                    0xEDB88320, 0xF00F9344, 0xD6D6A3E8, 0xCB61B38C, 0x9B64C2B0, 0x86D3D2D4, 0xA00AE278, 0xBDBDF21C};
  uint32_t crc = ~(uint32_t)0;
  for (; n > 0; n--) {
    crc ^= (unsigned char)*s++;
    crc = crc >> 4 ^ half[crc & 15];
    crc = crc >> 4 ^ half[crc & 15];
  }
  return ~crc;
}

/* the end of a list, whose every item was written with a comma after it */
static char *cgt_say_over(char *to, const char *next) { return cgt_say(to[-1] == ',' ? to - 1 : to, next); }

/*
 * The live picture (CODE_GRAPH_LIVE=1), for a viewer that follows the run: every thread's open calls right now (read without
 * its help: a momentary mix of two moments at worst), and the calls so far, by function and by caller → callee. Its file, the
 * trace's name and ".live", holds the latest one alone, written over the one before: a program that is followed for days leaves
 * no more of them than one that ran for a second. Who reads it in the middle of that finds a part of each, and knows by the
 * checksum behind the text (src/core/runtime/live.ts).
 */
#define CGT_PIC_THREAD (512 + 11 * CGT_DEPTH) /* what is said of a thread at most, */
#define CGT_PIC_ROW 48                        /* and of a function, or a caller and its callee */
static void cgt_picture(const cgt_table *sum, int end) {
  static char *text;
  static size_t room;
  if (!g_pic.open) return;
  size_t threads = 0;
  for (const cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) threads++;
  size_t most = 128 + threads * CGT_PIC_THREAD + sum->used * CGT_PIC_ROW;
  if (most > room) {
    char *more = (char *)cgt_room(2 * most);
    if (!more) return;
    cgt_room_back(text, room);
    text = more;
    room = 2 * most;
  }
  char *to = cgt_say(text, "{\"th\":[");
  for (const cgt_ts *ts = cgt_after(0); ts && threads > 0; ts = cgt_after(ts), threads--) { /* (not those that came since) */
    if (ts->done) continue;
    *to++ = '[';
    to = cgt_say_u(to, (uint64_t)ts->id);
    *to++ = ',';
    to += cgt_str(to, 480, ts->name, sizeof ts->name);
    to = cgt_say(to, ",[");
    int d = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
    for (int j = 0; j < d; j++) {
      to = cgt_say_u(to, ts->stack[j]);
      *to++ = ',';
    }
    to = cgt_say_over(to, "]],");
  }
  to = cgt_say_over(to, "],\"calls\":[");
  const cgt_counts *row;
  for (row = sum->first; row; row = row->next) {
    if (!cgt_of_function(row) || !row->calls) continue;
    *to++ = '[';
    to = cgt_say_i(to, CGT_CALLEE(row->pair));
    *to++ = ',';
    to = cgt_say(cgt_say_u(to, row->calls), "],");
  }
  to = cgt_say_over(to, "],\"edges\":[");
  for (row = sum->first; row; row = row->next) {
    if (cgt_of_function(row) || !row->calls) continue;
    *to++ = '[';
    to = cgt_say_i(to, CGT_CALLER(row->pair));
    *to++ = ',';
    to = cgt_say_i(to, CGT_CALLEE(row->pair));
    *to++ = ',';
    to = cgt_say(cgt_say_u(to, row->calls), "],");
  }
  to = cgt_say_over(to, end ? "],\"end\":true}" : "]}");
  uint32_t crc = cgt_crc(text, (size_t)(to - text));
  if (crc == g_pic_is) return; /* nothing has happened since */
  g_pic_is = crc;
  to += snprintf(to, 16, "\t%08lx\n", (unsigned long)crc);
  if (lseek(g_pic.fd, 0, SEEK_SET) == 0) cgt_write_out(&g_pic, text, (size_t)(to - text));
}

static void *cgt_live_loop(void *arg) {
  (void)arg;
  uint64_t spent = 0, least = 50 * CGT_MS; /* the first one soon: short programs are seen too */
  for (;;) {
    cgt_rest(spent, least);
    least = 200 * CGT_MS;
    if (!g_on) return 0;
    cgt_lock();
    if (g_on) { /* (else its end has the last one) */
      uint64_t t = cgt_raw_now();
      cgt_sum(&g_now);
      cgt_picture(&g_now, 0);
      spent = cgt_raw_now() - t;
    }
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
  cgt_counts *row = depth > 0 && depth <= CGT_DEPTH ? ts->frame[depth - 1].row : 0;
  if (row) __atomic_add_fetch(&row->cpu, d, __ATOMIC_RELAXED);
}

static void cgt_sample_cpu(void) {
  for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) cgt_sample_thread(ts);
}

#ifdef __linux__
static void *cgt_cpu_loop(void *arg) {
  (void)arg;
  for (uint64_t spent = 0; g_on;) {
    cgt_rest(spent, 5 * CGT_MS);
    if (!g_on) break;
    uint64_t t = cgt_raw_now();
    cgt_sample_cpu();
    spent = cgt_raw_now() - t;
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
 * program's first calls are. The two take turns, the first turn only warms up; best of the others. The viewer takes it
 * out of every call, per call written or not. The Python tracer calibrates the same way.
 *
 * The processor may have gone faster or slower while the program ran than it does now, and its caches been colder. The
 * probes tell: what they time of themselves for an event that is not written is measured here too, and in the run.
 */
#define CGT_CAL_N 1000 /* calls in one go: over before the machine interrupts it, most of the time */
#define CGT_CAL_GOES 6
static volatile long long cgt_cal_sink;
static long long __attribute__((noinline)) cgt_cal_plain(long long x) {
  __asm__ __volatile__("" ::: "memory");
  return x;
}
static long long __attribute__((noinline)) cgt_cal_probed(long long x) {
  cgt_enter(CGT_CAL_FN, 0);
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
  cgt_leave(CGT_CAL_FN);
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
  const cgt_counts *in = cgt_row(&ts->made, cgt_pair(CGT_CAL_LOOP, CGT_CAL_FN)), *all = cgt_row(&ts->made, cgt_pair(CGT_NOBODY, CGT_CAL_LOOP));
  uint64_t plain = ~0ull;
  uint64_t best[2][3] = {{~0ull, ~0ull, ~0ull}, {~0ull, ~0ull, ~0ull}}; /* [written][inside the callee, in all, in the probes] */
  for (int r = 0; r < CGT_CAL_GOES; r++)
    for (int w = 0; w < 2; w++) {
      ts->cal = 1 + w;
      uint64_t a = cgt_now();
      cgt_cal_loop(ts, 0);
      uint64_t p = cgt_now() - a;
      uint64_t was_in = in->time, was_all = all->time, was_tov = ts->tov;
      cgt_enter(CGT_CAL_LOOP, 0);
      cgt_cal_loop(ts, 1);
      cgt_leave(CGT_CAL_LOOP);
      ts->open = 0;
      ts->len = 0;
      if (!r) continue; /* the first turn warms up */
      if (p < plain) plain = p;
      if (in->time - was_in < best[w][0]) best[w][0] = in->time - was_in;
      if (all->time - was_all < best[w][1]) best[w][1] = all->time - was_all;
      if (ts->tov - was_tov < best[w][2]) best[w][2] = ts->tov - was_tov;
    }
  t_ts = was;
  t_busy = busy;
  if (was && was->cpu_last != CGT_NO_CLOCK) was->cpu_last = cgt_thread_cpu(was); /* the calibration's goes to nobody */
  for (int w = 0; w < 2; w++) {
    double whole = best[w][1] > plain ? (double)(best[w][1] - plain) / CGT_CAL_N : 0;
    double inside = (double)best[w][0] / CGT_CAL_N;
    g_cal[2 * w] = inside < whole ? inside : whole;
    g_cal[2 * w + 1] = whole;
  }
  g_cal[4] = (double)best[0][2] / (2 * CGT_CAL_N + 2); /* (the loop is a call too) */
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
  cgt_is_over(cgt_now());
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
  uint64_t now = g_ended;
  for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts))
    if (!ts->done) cgt_close_frames(ts, now);
  if (g_out.open) {
    cgt_sample_cpu(); /* the CPU time since the last reading */
    cgt_sum(&g_total);
    cgt_picture(&g_total, 1);
    cgt_fclose(&g_pic);
    cgt_fputs(&g_out, "{\"k\":\"prof\",\"fns\":[");
    const char *sep = "";
    const cgt_counts *row;
#define CGT_N(n) ((unsigned long long)(n))
    for (row = g_total.first; row; row = row->next) {
      if (!cgt_of_function(row) || cgt_is_empty(row)) continue; /* (one that a forked child was made in has time, and no call) */
      /* the same columns as the Python tracer's */
      cgt_fprintf(&g_out, "%s[%lld,%llu,%llu,%llu,%llu,%llu,%llu,%llu,%llu,%llu,%lld]", sep, CGT_CALLEE(row->pair), CGT_N(row->calls),
                  CGT_N(row->self), CGT_N(row->time - row->again_time), CGT_N(row->ended - row->again), CGT_N(row->in - row->again_in),
                  CGT_N(row->tmax), CGT_N(row->maxin), CGT_N(row->cpu), CGT_N(row->written), (long long)row->tmin - 1);
      sep = ",";
    }
    cgt_fputs(&g_out, "],\"edges\":[");
    sep = "";
    for (row = g_total.first; row; row = row->next) {
      if (cgt_of_function(row) || !row->calls) continue;
      cgt_fprintf(&g_out, "%s[%lld,%lld,%llu,%llu,%llu,%llu]", sep, CGT_CALLER(row->pair), CGT_CALLEE(row->pair), CGT_N(row->calls), CGT_N(row->time),
                  CGT_N(row->in), CGT_N(row->written));
      sep = ",";
    }
    cgt_fprintf(&g_out, "],\"cpu\":%s,\"every\":5000000", g_cpu_sampling ? "true" : "false");
    if (g_cal_ok) cgt_fprintf(&g_out, ",\"cal\":[%.1f,%.1f,%.1f,%.1f,%.1f]", g_cal[0], g_cal[1], g_cal[2], g_cal[3], g_cal[4]);
    cgt_fputs(&g_out, "}\n");
#ifdef CGT_IO
    cgt_io_record(&g_out);
#endif
    for (cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) {
      if (ts->done) continue;
      cgt_sched_take(ts);
      cgt_put_thread(ts);
    }
    long long dropped = g_dropped;
    for (const cgt_ts *ts = cgt_after(0); ts; ts = cgt_after(ts)) dropped += ts->dropped;
    cgt_fputs(&g_out, "{\"k\":\"agg\",\"calls\":[");
    sep = "";
    for (row = g_total.first; row; row = row->next) {
      if (!cgt_of_function(row) || !row->calls) continue;
      cgt_fprintf(&g_out, "%s[%lld,%llu]", sep, CGT_CALLEE(row->pair), CGT_N(row->calls));
      sep = ",";
    }
    cgt_fprintf(&g_out, "]}\n{\"k\":\"end\",\"t\":%llu,\"wall\":%llu,\"events\":%lld,\"dropped\":%lld", CGT_N(now), CGT_N(g_ended_wall),
                g_events < g_max ? g_events : g_max, dropped);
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
    cgt_is_over(t);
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
