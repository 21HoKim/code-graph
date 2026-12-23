/*
 * CodeGraph runtime: the processes a C/C++ program runs as, included by cg_trace.c (it shares that file's state).
 *
 * Every process has a trace of its own.
 *
 * A forked child (POSIX) has a copy of its parent's memory, and in it of all the parent recorded, which stays the
 * parent's to write (cgt_new_process). The child's trace starts at the moment it was made, its file with the first line
 * then too: it may sleep for long before it comes to a probe, and whoever follows the run has to know of it. Its one
 * thread is in the calls it was made in ("in", on the thread's record). A child that becomes another program before it
 * ran any traced code (fork, then exec) has nothing to tell, and takes its file away again. What a traced call costs it
 * does not measure: the viewer takes its parent's figures ("ppid", on the header).
 *
 * A trace ends with its process, whichever way the program ends that. exit() calls what was registered for it
 * (cgt_finish), but these do not:
 *
 *   _exit, _Exit         the process is gone at once: how most forked children end
 *   quick_exit           calls the functions of a list of its own
 *   execve, execvp …     the process goes on as another program
 *   daemon               the process ends inside the C library, and its child goes on
 *
 * so on Linux and macOS the program's calls of them come here first, which ends the trace, and go on to the C library
 * (CGT_STAND_IN: a function of the program's own with such a name wins; on Linux the libraries it loads call them too,
 * see PROCESS_FUNCTIONS in src/core/runtime/shims.ts). On Windows the loader says that the process
 * ends, whichever way it does (cgt_on_detach).
 *
 * A child that shares its parent's memory (vfork) is no process of its own here: what it runs until it ends or becomes
 * another program is recorded as its parent's, whose trace goes on (cgt_own).
 *
 * Not seen: processes made by a system call of the program's own (syscall), and in a static program (built with
 * CGT_NO_INTERPOSE) quick_exit's status, the exec functions, clone and daemon.
 */
#ifndef _WIN32
#include <sys/stat.h>
#endif
#ifdef __linux__
#include <sched.h>
#endif

/* the trace in this memory is this process's, not that of a parent it shares the memory with */
static int cgt_own(void) { return g_pid != 0 && g_pid == (int)getpid(); }

/* A child made by vfork, until it becomes another program: the descriptors it closes and moves are its own, the memory
   that says what they are is its parent's, who goes on with them. */
__attribute__((unused)) static int cgt_guest(void) { return g_pid != 0 && g_pid != (int)getpid(); }

/* A forked child about to end, or to be ended, before it came to a probe: its trace begins after all, with the calls it
   was made in. Without the heap and threads of its own (see cgt_init): it may be in the middle of anything. */
static void cgt_at_last(void) {
  if (!t_heir || t_busy || t_heir->depth <= 0) return;
  int alone = g_alone;
  g_alone = 1;
  cgt_thread();
  g_alone = alone;
}

/* A forked child that ends outside of any traced call, or becomes another program, before it came to a probe: there is
   nothing to tell of it, and the file it began with goes. */
static void cgt_withdraw(void) {
  if (!g_pending || !g_out.open) return;
  g_out.open = 0; /* first: cgt_own_fd */
  close(g_out.fd);
  unlink(g_file);
}

/* The program ends its process here (`status`: as what, -1 unknown), or makes another program of it: the trace ends
   first, as it does by a signal (cgt_end_by), without the heap: _exit is what a signal handler may call. 0: there was
   none to end. */
static int cgt_end_now(int status) {
  if (!cgt_own()) return 0;
  cgt_at_last();
  cgt_withdraw();
  if (!cgt_end_begin(2)) return 0;
  int locked = cgt_lock_soon();
  g_ended = cgt_now();
  if (status >= 0) g_exit = status & 0xFF;
  cgt_flush_all();
  cgt_clock_go();
  cgt_calibrate();
  cgt_finish_impl();
  if (locked) cgt_unlock();
  return 1;
}

#ifndef _WIN32
/* -- a forked child ------------------------------------------------------------------------------------------------- */

static __thread int t_daemon; /* it is in daemon(): the parent ends as soon as it has forked */
static int g_heir;            /* the thread the child was made by had a state (t_heir): thread 1 of the child's */

/* the parent goes on */
static void cgt_forked(void) {
  __atomic_add_fetch(&g_nth, 1, __ATOMIC_RELAXED);
  if (t_daemon) cgt_end_now(0);
}

/* a file of the parent's: what it has not written yet it writes itself */
static void cgt_not_ours(cgt_file *f, int files) {
  int open = f->open;
  f->open = 0;
  if (open && files) close(f->fd);
}

/* The new process, before any of the program runs in it: it has this thread alone, the locks and buffers as the parent's
   threads left them, and the parent's trace, which is not its to write. Its own has its first line at once: it may sleep
   for long before it comes to a probe, and whoever follows the run, or stops it, has to know of it (program.ts). Nothing
   here takes the heap or a lock. `files`: its descriptors are its own (a copy, as fork makes it). */
static void cgt_new_process(int files) {
  static const pthread_mutex_t open = PTHREAD_MUTEX_INITIALIZER;
  static const pthread_once_t fresh = PTHREAD_ONCE_INIT;
  int traced = g_on || g_pending;
  g_mu = open;
  g_holder = 0;
  t_daemon = t_gone = 0;
  cgt_ctl_child();
  cgt_io_child();
  g_on = g_end = g_due = t_ender = 0;
  cgt_not_ours(&g_out, files);
  cgt_not_ours(&g_ev, files);
  g_ppid = g_pid;
  g_pid = (int)getpid();
  g_pending = traced;
  if (!traced) return;
  g_once = fresh;
  g_t0 = cgt_raw_now();
  if (t_ts) {
    t_heir = t_ts;
    t_ts = 0;
    cgt_key_set(0);
  }
  g_heir = t_heir != 0;
  t_parent = 0;
  t_by = 0xFFFFFFFFu;
  if (!files) return;
  int e = errno, busy = t_busy;
  t_busy = 1; /* as in cgt_thread */
  cgt_begin();
  t_busy = busy;
  errno = e;
}

/* fork's child (pthread_atfork): of every way to fork the C library has, forkpty's and daemon's too */
static void cgt_child(void) { cgt_new_process(1); }

/* What is not 0 becomes 0. The rest is not written: a child's memory is its parent's, page by page, until it is. */
static void cgt_zero(void *p, size_t bytes) {
  uint64_t *v = (uint64_t *)p;
  for (size_t i = 0; i < bytes / sizeof *v; i++)
    if (v[i]) v[i] = 0;
}
#endif

/* what a forked child's parent recorded is not the child's */
static void cgt_forget(void) {
#ifndef _WIN32
  cgt_zero(g_calls, sizeof g_calls);
  cgt_zero(g_self, sizeof g_self);
  cgt_zero(g_tot, sizeof g_tot);
  cgt_zero(g_outer, sizeof g_outer);
  cgt_zero(g_oin, sizeof g_oin);
  cgt_zero(g_tmax, sizeof g_tmax);
  cgt_zero(g_maxin, sizeof g_maxin);
  cgt_zero(g_cpu, sizeof g_cpu);
  cgt_zero(g_tmin, sizeof g_tmin);
  cgt_zero(g_written, sizeof g_written);
  for (int e = 0; e < cgt_edges(); e++)
    for (unsigned i = 0; i < CGT_TRIES; i++) {
      uint64_t *place = cgt_place(g_epair[e], i);
      if (*place && *place >> 48 == (uint64_t)e) *place = 0;
    }
  size_t edges = (size_t)cgt_edges() * sizeof(uint64_t);
  cgt_zero(g_ecnt, edges);
  cgt_zero(g_etime, edges);
  cgt_zero(g_ein, edges);
  cgt_zero(g_ewritten, edges);
  for (int p = 0; t_heir && p < CGT_EDGES / CGT_PAGE; p++)
    if (t_heir->made[p]) cgt_zero(t_heir->made[p], CGT_PAGE * sizeof(uint64_t));
  g_nedges = 0;
  g_threads = g_newest = g_spare = 0;
  g_nthreads = g_heir;
  g_events = g_dropped = 0;
  g_cpu_sampling = 0;
  g_ended = 0;
  g_exc[0] = 0;
#endif
}

/* The state of the thread that made this process, taken over from the parent's copy: the calls it is in go on here, from
   the process's beginning. */
static cgt_ts *cgt_inherit(void) {
  cgt_ts *ts = t_heir;
  t_heir = 0;
  cgt_anew(ts);
  ts->id = 0;
  ts->next = 0;
  ts->from = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
  for (int d = 0; d < ts->from; d++) {
    ts->edge[d] = -1;
    ts->logged[d] = 1; /* what they return is theirs to say here */
  }
  return ts;
}

#ifdef CGT_INTERPOSE
/* -- the C library's own ones ---------------------------------------------------------------------------------------- */

/* all looked up before the program forks or ends: its child, or a signal handler, may not be able to */
typedef int (*cgt_execve_fn)(const char *, char *const[], char *const[]);
typedef int (*cgt_execv_fn)(const char *, char *const[]);
typedef int (*cgt_daemon_fn)(int, int);
typedef void (*cgt_exit_fn)(int);
static cgt_exit_fn g_real_exit, g_real_Exit;
static cgt_execve_fn g_execve;
static cgt_execv_fn g_execv, g_execvp;
static cgt_daemon_fn g_daemon;
#ifdef __linux__
typedef int (*cgt_fexecve_fn)(int, char *const[], char *const[]);
typedef int (*cgt_clone_fn)(int (*)(void *), void *, int, void *, ...);
typedef pid_t (*cgt_fork_fn)(void);
static cgt_exit_fn g_quick_exit;
static cgt_execve_fn g_execvpe;
static cgt_fexecve_fn g_fexecve;
static cgt_clone_fn g_clone;
static cgt_fork_fn g_Fork;
#endif

static void cgt_find_real(void) {
  if (g_execve) return;
  g_real_exit = (cgt_exit_fn)cgt_next("_exit");
  g_real_Exit = (cgt_exit_fn)cgt_next("_Exit");
  g_execv = (cgt_execv_fn)cgt_next("execv");
  g_execvp = (cgt_execv_fn)cgt_next("execvp");
  g_daemon = (cgt_daemon_fn)cgt_next("daemon");
#ifdef __linux__
  g_quick_exit = (cgt_exit_fn)cgt_next("quick_exit");
  g_execvpe = (cgt_execve_fn)cgt_next("execvpe");
  g_fexecve = (cgt_fexecve_fn)cgt_next("fexecve");
  g_clone = (cgt_clone_fn)cgt_next("clone");
  g_Fork = (cgt_fork_fn)cgt_next("_Fork");
#endif
  g_execve = (cgt_execve_fn)cgt_next("execve");
}

/* a call this C library has no function for */
static int cgt_missing(void) {
  errno = ENOSYS;
  return -1;
}
#endif

#if defined(CGT_INTERPOSE) || defined(__linux__)
/* -- the ends that exit() is not ------------------------------------------------------------------------------------ */

#ifdef CGT_INTERPOSE
#define CGT_GONE(real, status)                                                                                         \
  do {                                                                                                                 \
    cgt_find_real();                                                                                                   \
    if (real) real(status);                                                                                            \
  } while (0)
#else
#define CGT_GONE(real, status) ((void)0)
#endif

static void __attribute__((noreturn)) cgt_gone(int status) {
#ifdef __linux__
  for (;;) syscall(SYS_exit_group, status);
#else
  (void)status;
  abort();
#endif
}

CGT_STAND_IN __attribute__((noreturn)) void _exit(int status) {
  cgt_end_now(status);
  CGT_GONE(g_real_exit, status);
  cgt_gone(status);
}

CGT_STAND_IN __attribute__((noreturn)) void _Exit(int status) {
  cgt_end_now(status);
  CGT_GONE(g_real_Exit, status);
  cgt_gone(status);
}
#endif

#ifdef __linux__
/* the last of the functions quick_exit calls (at_quick_exit) */
static void cgt_on_quick_exit(void) { cgt_end_now(g_exit); }

#ifdef CGT_INTERPOSE
/* its status, which it tells none of them */
CGT_STAND_IN __attribute__((noreturn)) void quick_exit(int status) {
  if (cgt_own()) g_exit = status & 0xFF;
  CGT_GONE(g_quick_exit, status);
  cgt_gone(status);
}
#endif
#endif

#ifdef CGT_INTERPOSE
/* -- the process becomes another program ---------------------------------------------------------------------------- */

static int cgt_is_program(const char *path) {
  struct stat st;
  return stat(path, &st) == 0 && S_ISREG(st.st_mode) && faccessat(AT_FDCWD, path, X_OK, AT_EACCESS) == 0;
}

/* The trace ends if there is a program at `path` to become: one that looks for it itself, along its PATH, asks for many
   that are not there. (What the system may still refuse then, a file in a format it does not know, is not foreseen: the
   program goes on without its trace.) */
static int cgt_becomes(const char *path) {
  if (!(g_on || g_pending) || !cgt_own()) return 0;
  int e = errno, ended = 0;
  if (cgt_is_program(path)) {
    cgt_withdraw();
    ended = g_on && cgt_end_now(-1);
  }
  errno = e;
  return ended;
}

/* the same for the file execvp finds along the PATH */
static int cgt_becomes_found(const char *file) {
  if (!(g_on || g_pending) || !cgt_own()) return 0;
  if (strchr(file, '/')) return cgt_becomes(file);
  const char *dir = getenv("PATH");
  if (!dir) dir = "/bin:/usr/bin";
  char path[4096];
  for (const char *end = dir; end && *file; dir = end + 1) {
    end = strchr(dir, ':');
    int n = end ? (int)(end - dir) : (int)strlen(dir);
    int len = snprintf(path, sizeof path, "%.*s%s%s", n, dir, n ? "/" : "", file);
    if (len > 0 && (size_t)len < sizeof path && cgt_is_program(path)) return cgt_becomes(path);
  }
  return 0;
}

/* it did not become it: the program's other threads, which stood still for it, go on */
static int cgt_goes_on(int r, int ended) {
  if (ended) {
    t_ender = 0;
    g_end = 0;
  }
  return r;
}

CGT_STAND_IN int execve(const char *path, char *const argv[], char *const envp[]) {
  cgt_find_real();
  int ended = cgt_becomes(path);
  return cgt_goes_on(g_execve ? g_execve(path, argv, envp) : cgt_missing(), ended);
}

CGT_STAND_IN int execv(const char *path, char *const argv[]) {
  cgt_find_real();
  int ended = cgt_becomes(path);
  return cgt_goes_on(g_execv ? g_execv(path, argv) : cgt_missing(), ended);
}

CGT_STAND_IN int execvp(const char *file, char *const argv[]) {
  cgt_find_real();
  int ended = cgt_becomes_found(file);
  return cgt_goes_on(g_execvp ? g_execvp(file, argv) : cgt_missing(), ended);
}

/* The arguments of execl, execlp and execle as the array the others take, which their caller makes on its stack (nothing
   may be taken from the heap in a forked child): how many they are with the null pointer behind the last one, written
   to `argv` when there is one. `ap` is left behind them, at execle's environment. */
static size_t cgt_arguments(char **argv, const char *arg, va_list *ap) {
  size_t n = 0;
  for (const char *a = arg;; a = va_arg(*ap, const char *)) {
    if (argv) memcpy((void *)&argv[n], (const void *)&a, sizeof a); /* (its const goes: the same text) */
    n++;
    if (!a) return n;
  }
}

CGT_STAND_IN int execl(const char *path, const char *arg, ...) {
  va_list ap;
  va_start(ap, arg);
  char **argv = (char **)__builtin_alloca(cgt_arguments(NULL, arg, &ap) * sizeof *argv);
  va_end(ap);
  va_start(ap, arg);
  cgt_arguments(argv, arg, &ap);
  va_end(ap);
  return execv(path, argv);
}

CGT_STAND_IN int execlp(const char *file, const char *arg, ...) {
  va_list ap;
  va_start(ap, arg);
  char **argv = (char **)__builtin_alloca(cgt_arguments(NULL, arg, &ap) * sizeof *argv);
  va_end(ap);
  va_start(ap, arg);
  cgt_arguments(argv, arg, &ap);
  va_end(ap);
  return execvp(file, argv);
}

CGT_STAND_IN int execle(const char *path, const char *arg, ...) {
  va_list ap;
  va_start(ap, arg);
  char **argv = (char **)__builtin_alloca(cgt_arguments(NULL, arg, &ap) * sizeof *argv);
  va_end(ap);
  va_start(ap, arg);
  cgt_arguments(argv, arg, &ap);
  char *const *envp = va_arg(ap, char *const *);
  va_end(ap);
  return execve(path, argv, envp);
}

/* daemon(3) forks, and ends the parent: that is the end of the parent's trace (cgt_forked) */
CGT_STAND_IN int daemon(int nochdir, int noclose) {
  cgt_find_real();
  if (!g_daemon) return cgt_missing();
  t_daemon = cgt_own();
  int r = g_daemon(nochdir, noclose);
  t_daemon = 0;
  return r;
}

#ifdef __linux__
CGT_STAND_IN int execvpe(const char *file, char *const argv[], char *const envp[]) {
  cgt_find_real();
  int ended = cgt_becomes_found(file);
  return cgt_goes_on(g_execvpe ? g_execvpe(file, argv, envp) : cgt_missing(), ended);
}

CGT_STAND_IN int fexecve(int fd, char *const argv[], char *const envp[]) {
  cgt_find_real();
  char path[40];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  int ended = cgt_becomes(path);
  return cgt_goes_on(g_fexecve ? g_fexecve(fd, argv, envp) : cgt_missing(), ended);
}

/* -- processes made without fork(), which would run what pthread_atfork registered ------------------------------------ */

typedef struct {
  int (*fn)(void *);
  void *arg;
  int files;
} cgt_cloned;

/* clone's function in the new process, which ends as it returns */
static int cgt_clone_child(void *p) {
  cgt_cloned c = *(cgt_cloned *)p;
  cgt_new_process(c.files);
  g_alone = 1; /* the heap may be another thread's: nothing made it whole for the child, as fork does */
  int status = c.fn(c.arg);
  cgt_end_now(status);
  return status;
}

CGT_STAND_IN int clone(int (*fn)(void *), void *stack, int flags, void *arg, ...) {
  va_list ap;
  va_start(ap, arg);
  void *ptid = va_arg(ap, void *), *tls = va_arg(ap, void *), *ctid = va_arg(ap, void *);
  va_end(ap);
  cgt_find_real();
  if (!g_clone) return cgt_missing();
  /* a thread, or a child that shares the memory: nothing of the runtime's is copied */
  if ((flags & CLONE_VM) || !(g_on || g_pending)) return g_clone(fn, stack, flags, arg, ptid, tls, ctid);
  cgt_cloned c = {fn, arg, !(flags & CLONE_FILES)};
  return g_clone(cgt_clone_child, stack, flags, &c, ptid, tls, ctid);
}

#if defined(__GLIBC__) && __GLIBC_PREREQ(2, 34)
CGT_STAND_IN pid_t _Fork(void) {
  cgt_find_real();
  if (!g_Fork) return cgt_missing();
  pid_t pid = g_Fork();
  if (pid == 0 && g_path[0]) {
    cgt_new_process(1);
    g_alone = 1; /* as clone's */
  }
  return pid;
}
#endif
#endif
#endif

#ifdef CGT_INTERPOSE
/* -- the runtime's descriptors, which the program did not open -------------------------------------------------------- */

/* A daemon closes every descriptor there may be, whether it is open or not. For the program there is none with this
   number: a trace that lost its file would be written into the next one the program opens. */
static int cgt_own_fd(int fd) { return (g_out.open && g_out.fd == fd) || (g_ev.open && g_ev.fd == fd); }

#ifdef CGT_IO
/* the first of them from number `lo` on (~0U: none) */
__attribute__((unused)) static unsigned cgt_own_from(unsigned lo) {
  unsigned a = g_out.open && (unsigned)g_out.fd >= lo ? (unsigned)g_out.fd : ~0U;
  unsigned b = g_ev.open && (unsigned)g_ev.fd >= lo ? (unsigned)g_ev.fd : ~0U;
  return a < b ? a : b;
}
#endif

/* the program takes this very number (dup2): the runtime's file goes on with another one */
static void cgt_make_way(int fd) {
  cgt_file *f = g_out.open && g_out.fd == fd ? &g_out : g_ev.open && g_ev.fd == fd ? &g_ev : 0;
  if (!f || cgt_guest()) return;
  int e = errno, mu = f == &g_out ? cgt_lock_soon() : cgt_take_soon(&g_pmu);
  int other = fcntl(fd, F_DUPFD_CLOEXEC, fd + 1);
  if (other < 0) other = fcntl(fd, F_DUPFD_CLOEXEC, 3);
  cgt_io_untrack(other);
  if (other >= 0) f->fd = other;
  else f->open = 0;
  if (mu && f == &g_out) cgt_unlock();
  else if (mu) pthread_mutex_unlock(&g_pmu);
  errno = e;
}

#ifndef CGT_IO /* (else cg_io.c's, which follow the program's descriptors) */
CGT_STAND_IN int close(int fd) {
  typedef int (*fn)(int);
  static fn real;
  if (!real) real = (fn)cgt_next("close");
  if (cgt_own_fd(fd)) {
    errno = EBADF;
    return -1;
  }
  return real ? real(fd) : cgt_missing();
}

CGT_STAND_IN int dup2(int fd, int to) {
  typedef int (*fn)(int, int);
  static fn real;
  if (!real) real = (fn)cgt_next("dup2");
  if (fd != to) cgt_make_way(to);
  return real ? real(fd, to) : cgt_missing();
}
#endif
#endif

#ifdef _WIN32
/* The loader's word that the process ends, after exit() and ExitProcess, _exit and quick_exit alike (or that the library
   this is in is unloaded). The program's other threads are gone by then, wherever they were. Or that a thread ends, after
   the destructors of its variables: the C library's own callback, which runs them, comes before this one (.CRT$XLB). */
static void NTAPI cgt_on_detach(PVOID module, DWORD reason, PVOID reserved) {
  (void)module;
  (void)reserved;
  if (reason == DLL_PROCESS_DETACH) cgt_end_now(-1);
  cgt_ts *ts = reason == DLL_THREAD_DETACH ? cgt_key_get() : 0;
  if (ts) cgt_thread_exit(ts);
}
__attribute__((section(".CRT$XLD"), used)) static const PIMAGE_TLS_CALLBACK cgt_tls_callback = cgt_on_detach;
#endif
