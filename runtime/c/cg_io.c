/*
 * CodeGraph runtime: what a program talks to outside itself as it runs (Linux) — the addresses it connects to and
 * serves on, the files it opens, and how much it sends, receives, reads and writes there, per function.
 *
 * Two ways to be built, one source:
 *
 *   in the program   cg_trace.c includes this file. The program defines the socket and file functions below
 *                    (weak, so a definition of the program's own wins) and exports them (cgt.dynlist, see
 *                    src/core/runtime/shims.ts), so its own calls and those of the libraries it loads (libcurl, libpq,
 *                    gRPC …) come here first. The function a call belongs to is the one on top of the calling
 *                    thread's shadow stack.
 *   libcg_io.so      built alone (-DCGT_IO_STANDALONE -shared -fPIC) and preloaded into Python processes, whose
 *                    tracer starts it and says which function runs on each thread (cgio_* at the end): the
 *                    connections of C extensions (database drivers, gRPC) are seen too. Sockets only there; the
 *                    Python tracer records files itself.
 *
 * Every call goes on to the C library unchanged: same arguments, same result, same errno. What it did is counted,
 * not logged: per (function, thread, operation, endpoint) the calls, the bytes, the first and last time and the
 * failures, written once at the end as the trace's "io" record (see src/core/runtime/trace.ts):
 *
 *   {"k":"io","eps":[[kind,role,addr,host,local,peer,mode]…],"rows":[[fid,th,op,ep,n,bytes,first,last,errors]…],
 *    "ips":[…],"lost":n}
 *
 *   kind   tcp · udp · unix · file          role   client · server · file
 *   addr   client: the address it reached ("10.0.0.5:7000", a socket path) · server: where it serves ("*:8080";
 *          a connection it accepted: its own address there, "172.18.0.3:8080") · file: the path
 *   host   the name a client looked up for that address (getaddrinfo)
 *   local  a client's own address (ip) · peer: the address (ip) of a client a server accepted
 *   mode   file: r, w or rw
 *   op     connect · listen · accept · send · recv · open · read · write (a rename: open of both paths)
 *   fid    -1: outside traced functions · th: 0, a thread that ran none · times: ns since the trace began
 *   ips    the machine's own addresses (a container's), for matching the processes of a Compose project
 *
 * and, for the sockets, in which order the bytes of each connection were moved, so that the bytes one function sent can be
 * found again at the function that received them (src/core/runtime/ioflow.ts), whatever the clocks of the two say:
 *
 *   "conns":[[ep,own,other,outAt,inAt,flags,fid,th,t]…],"flow":[[conn,dir,fid,th,n,bytes,first,last]…]
 *
 *   conns  the connections made while the program was watched. own, other: the address of either end, "ip:port" (a unix
 *          socket: "#<pid>" of the client, "" for the server); a datagram socket: a "connection" per address it sent to
 *          or heard from · outAt, inAt: bytes sent and received on it before this process counted (a forked child's
 *          parent did) · fid, th, t: who connected or accepted it (fid -2: not this process)
 *   flags  1: the bytes sent, 2: received are counted decrypted (Python alone does) · 4: what was sent, 8: received
 *          stops being told here (the table was full)
 *   flow   the bytes in the order they went, per connection and direction (0 out, 1 in). Consecutive moves of one
 *          function on one thread are one row, unless there is time between them (CGT_IO_GAP) and room for more rows
 *
 * Calls that would only repeat (EAGAIN, EINTR) are not counted; failures are. Addresses and paths are left out with
 * CODE_GRAPH_VALUES=0; CODE_GRAPH_IO=0 turns all of this off.
 *
 * Bytes belong to the call that hands them over, not to the one that happens to flush them: a buffered stream
 * (stdio here, C++ streams in cg_io_cxx.cpp) is counted where the program writes into it or takes from it, and the
 * flush or refill the C library does later on the same descriptor is not counted again (cgt_io_stream_begin/_end,
 * per-descriptor credit and read-ahead). An event loop's later send or receive on a descriptor that a function
 * found not ready (EAGAIN) is counted for that function. Standard input, output and error are not followed.
 *
 * Not seen: static programs (no dynamic loader to find the real functions), io_uring, raw syscall() and mmap, and
 * the bytes of *_unlocked stdio the compiler inlines.
 */
#ifdef CGT_IO_STANDALONE
/* this file defines read(), open() …: the C library's _FORTIFY_SOURCE inline versions of them must stay out */
#undef _FORTIFY_SOURCE
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif
#ifdef __linux__
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sched.h>
#include <stdarg.h>
#include <stddef.h>
#include <sys/sendfile.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/un.h>

#ifdef CGT_IO_STANDALONE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#define CGT_IO_API __attribute__((visibility("default")))
#define CGT_IO_WRAP __attribute__((visibility("default")))
/* the descriptors of the tracer's two files (cgio_keep; -1: none), which the program did not open: see cg_proc.c */
static int g_io_keep[2] = {-1, -1};
static int cgt_own_fd(int fd) { return fd >= 0 && (fd == g_io_keep[0] || fd == g_io_keep[1]); }
__attribute__((unused)) static unsigned cgt_own_from(unsigned lo) {
  unsigned a = (unsigned)g_io_keep[0], b = (unsigned)g_io_keep[1]; /* (none is ~0U) */
  if (a < lo) a = ~0U;
  if (b < lo) b = ~0U;
  return a < b ? a : b;
}
static void cgt_make_way(int fd) { (void)fd; }
static int g_io_pid;
static int cgt_guest(void) { return g_io_pid != (int)getpid(); }
/* as in cg_trace.c, which this library is built without */
typedef void (*cgt_fn)(void);
static cgt_fn cgt_next(const char *name) {
  void *p = dlsym(RTLD_NEXT, name);
  cgt_fn f;
  memcpy((void *)&f, (const void *)&p, sizeof f);
  return f;
}
static int cgt_readable(const char *p) {
  int e = errno;
  int ok = syscall(SYS_rt_sigprocmask, -1L, (uintptr_t)p & ~(uintptr_t)7, (void *)0, (size_t)8) == -1 && errno != EFAULT;
  errno = e;
  return ok;
}
#else
#define CGT_IO_WRAP __attribute__((weak))
#endif

#define CGT_IO_FDS 65536  /* descriptors followed (higher ones pass straight through) */
#define CGT_IO_EPS 2048   /* endpoints (then rows are counted as lost) */
#define CGT_IO_ROWS 8192  /* (function, thread, operation, endpoint) rows */
#define CGT_IO_NAMES 256  /* addresses → the names looked up for them (the latest ones) */
#define CGT_IO_ADDR 200
#define CGT_IO_HOST 96
#define CGT_IO_IP 48
#define CGT_IO_PORT 56     /* "[ip]:port" */
#define CGT_IO_CONNS 16384 /* connections whose bytes are told in order (those of later ones: in the rows alone) */
#define CGT_IO_FLOWS 65536 /* rows of "flow" of all of them */
#define CGT_IO_GAP 1000000 /* ns after which the same function's next move is a row of its own, in the first half */

/* the glibc headers declare the sockaddr arguments as transparent unions in GNU C */
#ifdef __SOCKADDR_ALLTYPES
#define CGT_CSA __CONST_SOCKADDR_ARG
#define CGT_SA __SOCKADDR_ARG
#define CGT_CSA_P(a) ((const struct sockaddr *)(a).__sockaddr__)
#define CGT_SA_P(a) ((struct sockaddr *)(a).__sockaddr__)
#else
#define CGT_CSA const struct sockaddr *
#define CGT_SA struct sockaddr *
#define CGT_CSA_P(a) (a)
#define CGT_SA_P(a) (a)
#endif

enum { IO_CONNECT, IO_LISTEN, IO_ACCEPT, IO_SEND, IO_RECV, IO_OPEN, IO_READ, IO_WRITE };
static const char *const cgt_io_opname[] = {"connect", "listen", "accept", "send", "recv", "open", "read", "write"};
/* what a descriptor is: not looked at yet, not followed (a pipe, a terminal, the trace file), a file, a socket */
enum { FD_UNSEEN, FD_OTHER, FD_FILE, FD_TCP, FD_UDP, FD_UNIX, FD_UNIXDG };
enum { ROLE_CLIENT, ROLE_SERVER, ROLE_FILE };
static const char *const cgt_io_rolename[] = {"client", "server", "file"};

typedef struct {
  uint32_t hash;
  unsigned char kind, role, mode; /* mode: 1 read, 2 write */
  char addr[CGT_IO_ADDR];
  char host[CGT_IO_HOST];
  char local[CGT_IO_IP];
  char peer[CGT_IO_IP];
} cgt_io_ep;

static cgt_io_ep g_io_ep[CGT_IO_EPS];
static int g_io_neps;
static int g_io_slot[CGT_IO_EPS * 2]; /* endpoint + 1 by hash */
/* per descriptor: (kind << 16) | (endpoint + 1) */
static uint32_t g_io_fd[CGT_IO_FDS];
static uint64_t g_io_key[CGT_IO_ROWS];
static unsigned long long g_io_n[CGT_IO_ROWS], g_io_bytes[CGT_IO_ROWS], g_io_err[CGT_IO_ROWS];
static unsigned long long g_io_first[CGT_IO_ROWS], g_io_last[CGT_IO_ROWS];
static unsigned long long g_io_lost;

enum { CONN_PLAIN = 1, CONN_CUT = 4 }; /* flags of "conns": shifted by the direction (0 out, 1 in) */
typedef struct {
  int ep, fid, th, next; /* next: of the same hash (cgt_io_peer), + 1 */
  volatile int lk;
  unsigned flags;
  int head[2], tail[2];      /* its rows of g_io_flow by direction, + 1 */
  unsigned long long at[2];  /* bytes moved so far */
  unsigned long long from[2]; /* ... when this process began to count */
  unsigned long long t;
  char own[CGT_IO_PORT], other[CGT_IO_PORT];
} cgt_io_conn;
typedef struct {
  int fid, th, next;
  unsigned long long n, bytes, first, last;
} cgt_io_flow;
static cgt_io_conn g_io_conn[CGT_IO_CONNS];
static cgt_io_flow g_io_flow[CGT_IO_FLOWS];
static int g_io_nconns, g_io_nflows;
static int g_io_fdconn[CGT_IO_FDS];          /* per descriptor: its connection + 1 */
static int g_io_peers[CGT_IO_CONNS];         /* datagrams: connections + 1 by hash of both addresses */
static struct {
  char ip[CGT_IO_IP];
  char name[CGT_IO_HOST];
} g_io_names[CGT_IO_NAMES];
static unsigned g_io_nnames;
static char g_io_ips[512]; /* the machine's own addresses, as a JSON list's items */
static volatile int g_io_lk;
static __thread int t_io_lk;
static volatile int g_io_stale; /* a forked child: the tables hold its parent's counts (cgt_io_fresh) */
static void cgt_io_fresh(void);
static __thread int t_io_resolving;

/* -- where a call comes from, the clock, whether to record ------------------------------------------------------- */

#ifdef CGT_IO_STANDALONE
static volatile int g_on;
static int g_values = 1;
static uint64_t g_io_t0;
static __thread int t_th;
static __thread int t_cur = -1; /* written by the Python tracer as functions start and end (cgio_slot) */
static uint64_t cgt_io_now(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  uint64_t t = (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
  return t > g_io_t0 ? t - g_io_t0 : 0;
}
static int cgt_io_on(void) {
  if (__builtin_expect(g_io_stale, 0)) cgt_io_fresh();
  return g_on;
}
static void cgt_io_where(int *fid, int *th) {
  *fid = t_cur;
  *th = t_th;
}
#define CGT_IO_FILES 0
#else
#define cgt_io_now cgt_now
static int g_io_off; /* CODE_GRAPH_IO=0 */
/* (a forked child's count from its beginning, its trace begun or not) */
static int cgt_io_on(void) {
  if (!(g_on || g_pending) || g_io_off || t_busy) return 0;
  if (__builtin_expect(g_io_stale, 0)) cgt_io_fresh();
  return 1;
}
/* the function on top of this thread's shadow stack (never starts the tracer on a thread: no cgt_thread here) */
static void cgt_io_where(int *fid, int *th) {
  const cgt_ts *ts = t_ts ? t_ts : t_heir;
  *fid = -1;
  *th = 0;
  if (!ts) return;
  *th = t_ts ? ts->id : 1; /* what it will be: cgt_thread */
  int d = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
  if (!ts->done && d > 0) *fid = (int)ts->stack[d - 1];
}
#define CGT_IO_FILES 1
#endif

/* -- the C library's own functions ----------------------------------------------------------------------------------- */

/* real_<name>(): the next definition after this one (the C library's), looked up once */
#define CGT_REAL(name, ret, args)                                                                                      \
  typedef ret(*cgt_##name##_t) args; /* NOLINT(bugprone-macro-parentheses): a parameter list */                        \
  __attribute__((unused)) static cgt_##name##_t real_##name(void) {                                                    \
    static cgt_##name##_t f;                                                                                          \
    cgt_##name##_t r = __atomic_load_n(&f, __ATOMIC_ACQUIRE);                                                         \
    if (!r) {                                                                                                          \
      t_io_resolving = 1;                                                                                              \
      r = (cgt_##name##_t)cgt_next(#name);                                                                             \
      t_io_resolving = 0;                                                                                              \
      __atomic_store_n(&f, r, __ATOMIC_RELEASE);                                                                       \
    }                                                                                                                  \
    return r;                                                                                                          \
  }
/* the same for a glibc _FORTIFY_SOURCE entry point, declared too: glibc's headers declare one only for a fortified
   build, which this file is not (see the top), and its stand-in below needs the declaration */
#define CGT_REAL_CHK(name, ret, args)                                                                                  \
  ret name args;                                                                                                       \
  CGT_REAL(name, ret, args)

CGT_REAL(socket, int, (int, int, int))
CGT_REAL(connect, int, (int, const struct sockaddr *, socklen_t))
CGT_REAL(bind, int, (int, const struct sockaddr *, socklen_t))
CGT_REAL(listen, int, (int, int))
CGT_REAL(accept, int, (int, struct sockaddr *, socklen_t *))
CGT_REAL(accept4, int, (int, struct sockaddr *, socklen_t *, int))
CGT_REAL(send, ssize_t, (int, const void *, size_t, int))
CGT_REAL(sendto, ssize_t, (int, const void *, size_t, int, const struct sockaddr *, socklen_t))
CGT_REAL(sendmsg, ssize_t, (int, const struct msghdr *, int))
CGT_REAL(recv, ssize_t, (int, void *, size_t, int))
CGT_REAL(recvfrom, ssize_t, (int, void *, size_t, int, struct sockaddr *, socklen_t *))
CGT_REAL(recvmsg, ssize_t, (int, struct msghdr *, int))
CGT_REAL(read, ssize_t, (int, void *, size_t))
CGT_REAL(write, ssize_t, (int, const void *, size_t))
CGT_REAL(readv, ssize_t, (int, const struct iovec *, int))
CGT_REAL(writev, ssize_t, (int, const struct iovec *, int))
CGT_REAL(pread, ssize_t, (int, void *, size_t, off_t))
CGT_REAL(pwrite, ssize_t, (int, const void *, size_t, off_t))
CGT_REAL(sendfile, ssize_t, (int, int, off_t *, size_t))
CGT_REAL(close, int, (int))
CGT_REAL(dup, int, (int))
CGT_REAL(dup2, int, (int, int))
CGT_REAL(dup3, int, (int, int, int))
#if defined(__GLIBC__) && __GLIBC_PREREQ(2, 34)
#define CGT_IO_CLOSE_RANGE 1
CGT_REAL(close_range, int, (unsigned, unsigned, int))
CGT_REAL(closefrom, void, (int))
#endif
CGT_REAL(getaddrinfo, int, (const char *, const char *, const struct addrinfo *, struct addrinfo **))
CGT_REAL(gethostbyname, struct hostent *, (const char *))
CGT_REAL(open, int, (const char *, int, ...))
CGT_REAL(openat, int, (int, const char *, int, ...))
CGT_REAL(creat, int, (const char *, mode_t))
CGT_REAL(fopen, FILE *, (const char *, const char *))
CGT_REAL(freopen, FILE *, (const char *, const char *, FILE *))
CGT_REAL(fclose, int, (FILE *))
CGT_REAL(rename, int, (const char *, const char *))
CGT_REAL(renameat, int, (int, const char *, int, const char *))
CGT_REAL(fread, size_t, (void *, size_t, size_t, FILE *))
CGT_REAL(fwrite, size_t, (const void *, size_t, size_t, FILE *))
CGT_REAL(fgets, char *, (char *, int, FILE *))
CGT_REAL(fputs, int, (const char *, FILE *))
CGT_REAL(vfprintf, int, (FILE *, const char *, va_list))
CGT_REAL(getdelim, ssize_t, (char **, size_t *, int, FILE *))
CGT_REAL(preadv, ssize_t, (int, const struct iovec *, int, off_t))
CGT_REAL(pwritev, ssize_t, (int, const struct iovec *, int, off_t))
CGT_REAL(sendmmsg, int, (int, struct mmsghdr *, unsigned int, int))
CGT_REAL(recvmmsg, int, (int, struct mmsghdr *, unsigned int, int, struct timespec *))
CGT_REAL(splice, ssize_t, (int, loff_t *, int, loff_t *, size_t, unsigned int))
CGT_REAL(copy_file_range, ssize_t, (int, loff_t *, int, loff_t *, size_t, unsigned int))
CGT_REAL(fputc, int, (int, FILE *))
CGT_REAL(putc, int, (int, FILE *))
CGT_REAL(fgetc, int, (FILE *))
CGT_REAL(getc, int, (FILE *))
CGT_REAL(fputc_unlocked, int, (int, FILE *))
CGT_REAL(putc_unlocked, int, (int, FILE *))
CGT_REAL(fgetc_unlocked, int, (FILE *))
CGT_REAL(getc_unlocked, int, (FILE *))
CGT_REAL(fwrite_unlocked, size_t, (const void *, size_t, size_t, FILE *))
CGT_REAL(fread_unlocked, size_t, (void *, size_t, size_t, FILE *))
CGT_REAL(fputs_unlocked, int, (const char *, FILE *))
CGT_REAL(fgets_unlocked, char *, (char *, int, FILE *))
CGT_REAL(vfscanf, int, (FILE *, const char *, va_list))
CGT_REAL(vdprintf, int, (int, const char *, va_list))
CGT_REAL(vprintf, int, (const char *, va_list))
CGT_REAL(puts, int, (const char *))
CGT_REAL(putchar, int, (int))
CGT_REAL(getchar, int, (void))
CGT_REAL(vscanf, int, (const char *, va_list))
CGT_REAL(tmpfile, FILE *, (void))
CGT_REAL(mkstemp, int, (char *))
CGT_REAL(mkostemp, int, (char *, int))
CGT_REAL(mkstemps, int, (char *, int))
CGT_REAL(mkostemps, int, (char *, int, int))
#ifdef __GLIBC__
/* large-file and _FORTIFY_SOURCE variants: what programs built against glibc call instead */
CGT_REAL(open64, int, (const char *, int, ...))
CGT_REAL(openat64, int, (int, const char *, int, ...))
CGT_REAL(creat64, int, (const char *, mode_t))
CGT_REAL(fopen64, FILE *, (const char *, const char *))
CGT_REAL(freopen64, FILE *, (const char *, const char *, FILE *))
CGT_REAL(pread64, ssize_t, (int, void *, size_t, off_t))
CGT_REAL(pwrite64, ssize_t, (int, const void *, size_t, off_t))
CGT_REAL(sendfile64, ssize_t, (int, int, off_t *, size_t))
CGT_REAL_CHK(__open_2, int, (const char *, int))
CGT_REAL_CHK(__open64_2, int, (const char *, int))
CGT_REAL_CHK(__openat_2, int, (int, const char *, int))
CGT_REAL_CHK(__openat64_2, int, (int, const char *, int))
CGT_REAL_CHK(__read_chk, ssize_t, (int, void *, size_t, size_t))
CGT_REAL_CHK(__pread_chk, ssize_t, (int, void *, size_t, off_t, size_t))
CGT_REAL_CHK(__pread64_chk, ssize_t, (int, void *, size_t, off_t, size_t))
CGT_REAL_CHK(__recv_chk, ssize_t, (int, void *, size_t, size_t, int))
CGT_REAL_CHK(__recvfrom_chk, ssize_t, (int, void *, size_t, size_t, int, struct sockaddr *, socklen_t *))
CGT_REAL(__getdelim, ssize_t, (char **, size_t *, int, FILE *))
CGT_REAL_CHK(__fread_chk, size_t, (void *, size_t, size_t, size_t, FILE *))
CGT_REAL_CHK(__fgets_chk, char *, (char *, size_t, int, FILE *))
CGT_REAL_CHK(__vfprintf_chk, int, (FILE *, int, const char *, va_list))
CGT_REAL(preadv64, ssize_t, (int, const struct iovec *, int, off64_t))
CGT_REAL(pwritev64, ssize_t, (int, const struct iovec *, int, off64_t))
CGT_REAL(preadv2, ssize_t, (int, const struct iovec *, int, off_t, int))
CGT_REAL(pwritev2, ssize_t, (int, const struct iovec *, int, off_t, int))
CGT_REAL(preadv64v2, ssize_t, (int, const struct iovec *, int, off64_t, int))
CGT_REAL(pwritev64v2, ssize_t, (int, const struct iovec *, int, off64_t, int))
CGT_REAL(_IO_putc, int, (int, FILE *))
CGT_REAL(_IO_getc, int, (FILE *))
CGT_REAL(__isoc99_vfscanf, int, (FILE *, const char *, va_list))
CGT_REAL(__isoc99_vscanf, int, (const char *, va_list))
CGT_REAL(__isoc23_vfscanf, int, (FILE *, const char *, va_list))
CGT_REAL(__isoc23_vscanf, int, (const char *, va_list))
CGT_REAL_CHK(__vdprintf_chk, int, (int, int, const char *, va_list))
CGT_REAL_CHK(__vprintf_chk, int, (int, const char *, va_list))
/* and the variadic ones, which call the v-functions above */
int __fprintf_chk(FILE *, int, const char *, ...);
int __printf_chk(int, const char *, ...);
int __dprintf_chk(int, int, const char *, ...);
CGT_REAL(tmpfile64, FILE *, (void))
CGT_REAL(mkstemp64, int, (char *))
CGT_REAL(mkostemp64, int, (char *, int))
CGT_REAL(mkstemps64, int, (char *, int))
CGT_REAL(mkostemps64, int, (char *, int, int))
#endif

/* a call made while the C library's own function is being looked up (an allocator reading /proc as dlsym first
   allocates): straight to the kernel */
static ssize_t cgt_sys_read(int fd, void *buf, size_t n) { return syscall(SYS_read, fd, buf, n); }
static ssize_t cgt_sys_write(int fd, const void *buf, size_t n) { return syscall(SYS_write, fd, buf, n); }

/* -- locking: endpoints and names; never held by a thread that is interrupted into a wrapper again ----------------- */

static int cgt_io_lock(void) {
  if (t_io_lk) return 0; /* a signal handler on a thread that holds it: skip, do not wait for ourselves */
  for (int spins = 0; __atomic_exchange_n(&g_io_lk, 1, __ATOMIC_ACQUIRE); spins++)
    if (spins > 64) sched_yield();
  t_io_lk = 1;
  return 1;
}

static void cgt_io_unlock(void) {
  t_io_lk = 0;
  __atomic_store_n(&g_io_lk, 0, __ATOMIC_RELEASE);
}

/* -- addresses as text -------------------------------------------------------------------------------------------- */

static size_t cgt_io_cat(char *out, size_t o, size_t cap, const char *s) {
  while (*s && o + 1 < cap) out[o++] = *s++;
  out[o] = 0;
  return o;
}

static size_t cgt_io_num(char *out, size_t o, size_t cap, unsigned v) {
  char t[12];
  int n = 0;
  do t[n++] = (char)('0' + v % 10);
  while ((v /= 10) && n < 11);
  while (n && o + 1 < cap) out[o++] = t[--n];
  out[o] = 0;
  return o;
}

/* a socket address as "ip:port" in `addr` ("*:port" for any address; "[v6]:port") and its ip alone in `ip`; a unix
   socket's path ("@name" in the abstract namespace, "" unnamed). 0 when it is none of these. */
static int cgt_io_text(const struct sockaddr *sa, socklen_t len, char *addr, char *ip) {
  addr[0] = ip[0] = 0;
  if (!sa || len < (socklen_t)sizeof(sa_family_t)) return 0;
  unsigned port = 0;
  int any = 0, v6 = 0;
  if (sa->sa_family == AF_INET && len >= (socklen_t)sizeof(struct sockaddr_in)) {
    const struct sockaddr_in *in = (const struct sockaddr_in *)sa;
    inet_ntop(AF_INET, &in->sin_addr, ip, CGT_IO_IP);
    port = ntohs(in->sin_port);
    any = in->sin_addr.s_addr == htonl(INADDR_ANY);
  } else if (sa->sa_family == AF_INET6 && len >= (socklen_t)sizeof(struct sockaddr_in6)) {
    const struct sockaddr_in6 *in = (const struct sockaddr_in6 *)sa;
    port = ntohs(in->sin6_port);
    if (IN6_IS_ADDR_V4MAPPED(&in->sin6_addr)) /* an IPv4 client of a dual-stack server */
      inet_ntop(AF_INET, &in->sin6_addr.s6_addr[12], ip, CGT_IO_IP);
    else {
      inet_ntop(AF_INET6, &in->sin6_addr, ip, CGT_IO_IP);
      v6 = 1;
    }
    any = IN6_IS_ADDR_UNSPECIFIED(&in->sin6_addr);
  } else if (sa->sa_family == AF_UNIX) {
    const struct sockaddr_un *un = (const struct sockaddr_un *)sa;
    size_t n = (size_t)len - offsetof(struct sockaddr_un, sun_path), o = 0;
    if (n > sizeof un->sun_path) n = sizeof un->sun_path;
    for (size_t i = 0; i < n && o + 1 < CGT_IO_ADDR; i++) {
      char c = un->sun_path[i];
      if (!c && un->sun_path[0]) break; /* a path ends at its NUL; an abstract name ("@name") runs to `len` */
      addr[o++] = c ? c : '@';
    }
    while (o > 1 && addr[0] == '@' && addr[o - 1] == '@') o--; /* the zeros after an abstract name */
    addr[o] = 0;
    return 1;
  } else
    return 0;
  size_t o = 0;
  if (any) o = cgt_io_cat(addr, o, CGT_IO_ADDR, "*");
  else {
    if (v6) o = cgt_io_cat(addr, o, CGT_IO_ADDR, "[");
    o = cgt_io_cat(addr, o, CGT_IO_ADDR, ip);
    if (v6) o = cgt_io_cat(addr, o, CGT_IO_ADDR, "]");
  }
  o = cgt_io_cat(addr, o, CGT_IO_ADDR, ":");
  cgt_io_num(addr, o, CGT_IO_ADDR, port);
  if (any) ip[0] = 0;
  return 1;
}

/* the name the program looked up for an ip, if it did (caller holds the lock) */
static const char *cgt_io_name_of(const char *ip) {
  unsigned n = g_io_nnames < CGT_IO_NAMES ? g_io_nnames : CGT_IO_NAMES;
  for (unsigned i = 0; i < n; i++) {
    unsigned k = (g_io_nnames - 1 - i) % CGT_IO_NAMES; /* the latest first */
    if (strcmp(g_io_names[k].ip, ip) == 0) return g_io_names[k].name;
  }
  return "";
}

static void cgt_io_name(const struct sockaddr *sa, socklen_t len, const char *name) {
  char addr[CGT_IO_ADDR], ip[CGT_IO_IP];
  if (!name || !*name || !cgt_io_text(sa, len, addr, ip) || !ip[0] || strcmp(ip, name) == 0) return;
  if (!cgt_io_lock()) return;
  if (strcmp(cgt_io_name_of(ip), name) != 0) {
    unsigned k = g_io_nnames++ % CGT_IO_NAMES;
    snprintf(g_io_names[k].ip, CGT_IO_IP, "%s", ip);
    snprintf(g_io_names[k].name, CGT_IO_HOST, "%s", name);
  }
  cgt_io_unlock();
}

/* -- endpoints ---------------------------------------------------------------------------------------------------- */

static uint32_t cgt_io_hash(uint32_t h, const char *s) {
  for (; *s; s++) h = (h ^ (unsigned char)*s) * 16777619u;
  return (h ^ 0xFF) * 16777619u;
}

/* the endpoint (index) for these facts, added the first time; -1 when the table is full or busy */
static int cgt_io_endpoint(int kind, int role, const char *addr, const char *host, const char *local, const char *peer, int mode) {
  if (!g_values) addr = host = local = peer = "";
  uint32_t h = 2166136261u ^ (uint32_t)(kind * 131 + role * 7 + mode);
  h = cgt_io_hash(cgt_io_hash(cgt_io_hash(cgt_io_hash(h, addr), host), local), peer);
  if (!cgt_io_lock()) return -1;
  int found = -1;
  for (unsigned i = 0; i < CGT_IO_EPS * 2; i++) {
    unsigned s = (h + i) & (CGT_IO_EPS * 2 - 1);
    int e = g_io_slot[s] - 1;
    if (e < 0) {
      if (g_io_neps >= CGT_IO_EPS) break;
      e = g_io_neps;
      cgt_io_ep *p = &g_io_ep[e];
      p->hash = h;
      p->kind = (unsigned char)kind;
      p->role = (unsigned char)role;
      p->mode = (unsigned char)mode;
      snprintf(p->addr, sizeof p->addr, "%s", addr);
      snprintf(p->host, sizeof p->host, "%s", host);
      snprintf(p->local, sizeof p->local, "%s", local);
      snprintf(p->peer, sizeof p->peer, "%s", peer);
      __atomic_store_n(&g_io_neps, e + 1, __ATOMIC_RELEASE);
      g_io_slot[s] = e + 1;
      found = e;
      break;
    }
    const cgt_io_ep *p = &g_io_ep[e];
    if (p->hash == h && p->kind == kind && p->role == role && p->mode == mode && !strncmp(p->addr, addr, CGT_IO_ADDR - 1) &&
        !strncmp(p->host, host, CGT_IO_HOST - 1) && !strncmp(p->local, local, CGT_IO_IP - 1) && !strncmp(p->peer, peer, CGT_IO_IP - 1)) {
      found = e;
      break;
    }
  }
  cgt_io_unlock();
  return found;
}

/* -- connections ----------------------------------------------------------------------------------------------------- */

/* A connection of endpoint `ep` between two addresses, + 1; 0 when there is no room, or addresses are not to be told */
static int cgt_io_connection(int ep, const char *own, const char *other) {
  if (ep < 0 || !g_values || __atomic_load_n(&g_io_nconns, __ATOMIC_RELAXED) >= CGT_IO_CONNS) return 0;
  int c = __atomic_fetch_add(&g_io_nconns, 1, __ATOMIC_ACQ_REL);
  if (c >= CGT_IO_CONNS) return 0;
  cgt_io_conn *p = &g_io_conn[c];
  p->fid = -2;
  p->ep = ep;
  snprintf(p->own, sizeof p->own, "%s", own);
  snprintf(p->other, sizeof p->other, "%s", other);
  return c + 1;
}

/* the connections there are (the counter goes past the end when several threads find the table full at once) */
static int cgt_io_conns(void) {
  int n = __atomic_load_n(&g_io_nconns, __ATOMIC_ACQUIRE);
  return n < CGT_IO_CONNS ? n : CGT_IO_CONNS;
}

static int cgt_io_conn_of(int fd) { return fd >= 0 && fd < CGT_IO_FDS ? __atomic_load_n(&g_io_fdconn[fd], __ATOMIC_RELAXED) : 0; }

static void cgt_io_conn_set(int fd, int conn) {
  if (fd >= 0 && fd < CGT_IO_FDS && __atomic_load_n(&g_io_fdconn[fd], __ATOMIC_RELAXED) != conn)
    __atomic_store_n(&g_io_fdconn[fd], conn, __ATOMIC_RELAXED);
}

/* a row of g_io_flow nobody has yet, + 1; 0: there is none left */
static int cgt_io_new_flow(void) {
  if (__atomic_load_n(&g_io_nflows, __ATOMIC_RELAXED) >= CGT_IO_FLOWS) return 0;
  int i = __atomic_fetch_add(&g_io_nflows, 1, __ATOMIC_RELAXED);
  return i < CGT_IO_FLOWS ? i + 1 : 0;
}

/* `bytes` more on connection `conn` (+ 1) by function fid: a row of its own, or more of the last one */
static void cgt_io_follow(int conn, int in, int fid, int th, unsigned long long now, unsigned long long bytes) {
  cgt_io_conn *p = &g_io_conn[conn - 1];
  unsigned cut = (unsigned)CONN_CUT << in;
  if (__atomic_load_n(&p->flags, __ATOMIC_RELAXED) & cut) return;
  if (t_io_lk) { /* in a signal handler, on a thread that is in here: what comes after has no known place */
    __atomic_fetch_or(&p->flags, cut, __ATOMIC_RELAXED);
    return;
  }
  t_io_lk = 1;
  for (int spins = 0; __atomic_exchange_n(&p->lk, 1, __ATOMIC_ACQUIRE); spins++)
    if (spins > 64) sched_yield();
  cgt_io_flow *f = p->tail[in] ? &g_io_flow[p->tail[in] - 1] : 0;
  int more = f && f->fid == fid && f->th == th &&
             (now < f->last + CGT_IO_GAP || __atomic_load_n(&g_io_nflows, __ATOMIC_RELAXED) >= CGT_IO_FLOWS / 2);
  int row = more ? p->tail[in] : cgt_io_new_flow();
  if (row) {
    cgt_io_flow *r = &g_io_flow[row - 1];
    if (!more) {
      r->fid = fid;
      r->th = th;
      r->next = 0;
      r->n = r->bytes = 0;
      r->first = r->last = now;
      if (f) f->next = row;
      else p->head[in] = row;
      p->tail[in] = row;
    }
    r->n++;
    r->bytes += bytes;
    if (now > r->last) r->last = now;
    p->at[in] += bytes;
  } else
    __atomic_fetch_or(&p->flags, cut, __ATOMIC_RELAXED);
  __atomic_store_n(&p->lk, 0, __ATOMIC_RELEASE);
  t_io_lk = 0;
}

/* the function a count is for instead of the running one (fid + 1; 0: the running one), see cgt_io_waited */
static __thread int t_io_for;

/* one more `op` on endpoint `ep` (over connection `conn`, + 1; 0: none) by the function running on this thread: the row
   is found or added without a lock */
static void cgt_io_count(int op, int ep, int conn, long long bytes, int failed) {
  if (ep < 0) {
    __atomic_add_fetch(&g_io_lost, 1, __ATOMIC_RELAXED);
    return;
  }
  int fid, th;
  cgt_io_where(&fid, &th);
  if (t_io_for) fid = t_io_for - 1;
  unsigned long long now = cgt_io_now() + 1, zero = 0;
  if (conn && (op == IO_CONNECT || op == IO_ACCEPT)) {
    g_io_conn[conn - 1].th = th;
    g_io_conn[conn - 1].t = now;
    __atomic_store_n(&g_io_conn[conn - 1].fid, fid, __ATOMIC_RELEASE);
  } else if (conn && bytes > 0)
    cgt_io_follow(conn, op == IO_RECV, fid, th, now, (unsigned long long)bytes);
  uint64_t f = fid >= 0 && fid < 0xFFFFFF ? (uint64_t)fid + 1 : 0;
  uint64_t key = (f << 37) | ((uint64_t)(th > 0 && th < 0xFFFF ? th : 0) << 21) | ((uint64_t)op << 17) | ((uint64_t)ep << 1) | 1u;
  unsigned h = (unsigned)((key * 0x9E3779B97F4A7C15ull) >> 40) & (CGT_IO_ROWS - 1);
  for (int i = 0; i < 64; i++) {
    unsigned slot = (h + (unsigned)i) & (CGT_IO_ROWS - 1);
    uint64_t k = __atomic_load_n(&g_io_key[slot], __ATOMIC_RELAXED);
    if (k == 0) {
      uint64_t empty = 0;
      if (__atomic_compare_exchange_n(&g_io_key[slot], &empty, key, 0, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) k = key;
      else k = empty;
    }
    if (k != key) continue;
    __atomic_add_fetch(&g_io_n[slot], 1, __ATOMIC_RELAXED);
    if (bytes > 0) __atomic_add_fetch(&g_io_bytes[slot], (unsigned long long)bytes, __ATOMIC_RELAXED);
    if (failed) __atomic_add_fetch(&g_io_err[slot], 1, __ATOMIC_RELAXED);
    __atomic_compare_exchange_n(&g_io_first[slot], &zero, now, 0, __ATOMIC_RELAXED, __ATOMIC_RELAXED);
    __atomic_store_n(&g_io_last[slot], now, __ATOMIC_RELAXED);
    return;
  }
  __atomic_add_fetch(&g_io_lost, 1, __ATOMIC_RELAXED);
}

/* -- descriptors -------------------------------------------------------------------------------------------------- */

static void cgt_io_unbuffer(int fd);

static void cgt_io_note(int fd, int kind, int ep) {
  if (fd < 0 || fd >= CGT_IO_FDS) return;
  cgt_io_conn_set(fd, 0);
  __atomic_store_n(&g_io_fd[fd], ((uint32_t)kind << 16) | (uint32_t)(ep + 1), __ATOMIC_RELAXED);
}

/* descriptor fd is new (opened, connected, accepted): what was known of the one with its number before goes */
static void cgt_io_set(int fd, int kind, int ep) {
  if (cgt_guest()) return;
  cgt_io_note(fd, kind, ep);
  cgt_io_unbuffer(fd);
}

static int cgt_io_sock_kind(int domain, int type) {
  type &= 0xF; /* without SOCK_NONBLOCK, SOCK_CLOEXEC */
  if (domain == AF_INET || domain == AF_INET6) return type == SOCK_STREAM ? FD_TCP : type == SOCK_DGRAM ? FD_UDP : FD_OTHER;
  if (domain == AF_UNIX) return type == SOCK_DGRAM ? FD_UNIXDG : FD_UNIX;
  return FD_OTHER;
}

static const char *cgt_io_kindname(int kind) {
  return kind == FD_TCP ? "tcp" : kind == FD_UDP ? "udp" : kind == FD_UNIX || kind == FD_UNIXDG ? "unix" : "file";
}

/* file mode bits (1 read, 2 write) of open() flags */
static int cgt_io_oflags(int flags) {
  int acc = flags & O_ACCMODE;
  return acc == O_WRONLY ? 2 : acc == O_RDWR ? 3 : 1;
}


/* a socket's own address ("ip:port") and ip ("" when it has none) */
static int cgt_io_own(int fd, char *addr, char *ip) {
  struct sockaddr_storage ss = {0};
  socklen_t len = sizeof ss;
  addr[0] = ip[0] = 0;
  return getsockname(fd, (struct sockaddr *)&ss, &len) == 0 && cgt_io_text((struct sockaddr *)&ss, len, addr, ip);
}

/* bound to port 0: an address the system picks, not one it serves on */
static int cgt_io_port0(const char *addr) {
  size_t n = strlen(addr);
  return n >= 2 && addr[n - 2] == ':' && addr[n - 1] == '0';
}

/* the kind and endpoint of a descriptor not opened through here (before the trace began, by an inherited or
   wrapped descriptor): looked at once, until it is closed */
static uint32_t cgt_io_probe(int fd) {
  struct stat st;
  int kind = FD_OTHER, ep = -1;
  if (fstat(fd, &st) == 0) {
    if (S_ISSOCK(st.st_mode)) {
      int domain = 0, type = 0, listening = 0;
      socklen_t l = sizeof domain;
      getsockopt(fd, SOL_SOCKET, SO_DOMAIN, &domain, &l);
      l = sizeof type;
      getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &l);
      l = sizeof listening;
      getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &listening, &l);
      kind = cgt_io_sock_kind(domain, type);
      if (kind != FD_OTHER) {
        struct sockaddr_storage ss = {0};
        socklen_t len = sizeof ss;
        char addr[CGT_IO_ADDR], ip[CGT_IO_IP], own[CGT_IO_ADDR], ownip[CGT_IO_IP];
        if (!listening && getpeername(fd, (struct sockaddr *)&ss, &len) == 0 && cgt_io_text((struct sockaddr *)&ss, len, addr, ip)) {
          cgt_io_own(fd, own, ownip);
          int locked = cgt_io_lock();
          char host[CGT_IO_HOST];
          snprintf(host, sizeof host, "%s", locked ? cgt_io_name_of(ip) : "");
          if (locked) cgt_io_unlock();
          ep = cgt_io_endpoint(kind, ROLE_CLIENT, addr, host, ownip, "", 0);
        } else if (listening && cgt_io_own(fd, own, ownip) && own[0])
          ep = cgt_io_endpoint(kind, ROLE_SERVER, own, "", "", "", 0);
        /* a datagram socket not connected: an address per call (its own port may be one the system picked) */
      }
    } else if (S_ISREG(st.st_mode) && CGT_IO_FILES) {
      char link[40] = "/proc/self/fd/", path[CGT_IO_ADDR];
      cgt_io_num(link, strlen(link), sizeof link, (unsigned)fd);
      ssize_t n = readlink(link, path, sizeof path - 1);
      if (n > 0) {
        path[n] = 0;
        int fl = fcntl(fd, F_GETFL);
        kind = FD_FILE;
        ep = cgt_io_endpoint(FD_FILE, ROLE_FILE, path, "", "", "", fl < 0 ? 1 : cgt_io_oflags(fl));
      }
    }
  }
  cgt_io_note(fd, kind, ep); /* the same descriptor, looked at for the first time */
  return ((uint32_t)kind << 16) | (uint32_t)(ep + 1);
}

static uint32_t cgt_io_fd(int fd) {
  if (fd < 0 || fd >= CGT_IO_FDS) return 0;
  uint32_t v = __atomic_load_n(&g_io_fd[fd], __ATOMIC_RELAXED);
  return v ? v : cgt_io_probe(fd);
}

/* -- buffered streams: bytes counted where the program hands them over --------------------------------------------
 *
 * A stream with a buffer of its own (a C++ std::ofstream, see cg_io_cxx.cpp) writes to its descriptor when the
 * buffer fills, when it is flushed or closed — often in another function than the one that wrote (a member stream
 * written by log(), flushed by the destructor). Its calls are counted instead, on the function that makes them, with
 * the bytes it handed over (what went into the buffer, and out of it, meanwhile); what the descriptor then moves is
 * not counted again:
 *
 *   credit  bytes counted as written, still in the stream's buffer: a write of the descriptor outside the stream's
 *           calls (the flush of a close) carries them, and counts only what goes beyond
 *   ahead   bytes read into the stream's buffer outside its calls (counted then, by the function that read): a call
 *           that takes them from the buffer does not count them again
 *
 * During a call on a stream, what its own descriptor moves is only summed (t_io_sfd, t_io_smoved). */
#define CGT_IO_SFDS 4096 /* descriptors whose streams are followed (higher ones: counted when the descriptor moves) */
static unsigned long long g_io_credit[CGT_IO_SFDS], g_io_ahead[CGT_IO_SFDS];
static unsigned char g_io_buffered[CGT_IO_SFDS];
/* bit 1: reads, 2: writes of the descriptor counted by the program's own runtime above it (cgio_quiet) */
static unsigned char g_io_quiet[CGT_IO_SFDS];
static __thread int t_io_loud; /* counting what the runtime above says moved (cgio_moved): quiet or not */
static __thread int t_io_sfd = -1;
static __thread long long t_io_smoved;
static __thread int t_io_sfailed;

/* -- descriptors an event loop serves ---------------------------------------------------------------------------
 *
 * A function that asks a non-blocking descriptor for data it does not have yet (EAGAIN: Boost.Asio's async_read
 * tries at once, so do asyncio's sock_recv, libuv's writes) hands the descriptor to an event loop, which reads it
 * when it is ready — in its own function (io_context::run, under main). That read, accept or write counts for the
 * function that asked: per descriptor and direction, the last function that was told "again", until the move it
 * waited for is made. */
static int g_io_wait[CGT_IO_SFDS][2]; /* fid + 1 */

static void cgt_io_wait(int fd, int in) {
  if (fd < 0 || fd >= CGT_IO_SFDS) return;
  int fid, th;
  cgt_io_where(&fid, &th);
  __atomic_store_n(&g_io_wait[fd][in ? 1 : 0], fid >= 0 ? fid + 1 : 0, __ATOMIC_RELAXED);
}

/* the move fd waited for is made: counted for the function that asked for it (returns the previous t_io_for) */
static int cgt_io_waited(int fd, int in) {
  int prev = t_io_for;
  if (fd < 0 || fd >= CGT_IO_SFDS) return prev;
  int w = __atomic_load_n(&g_io_wait[fd][in ? 1 : 0], __ATOMIC_RELAXED);
  if (!w) return prev;
  __atomic_store_n(&g_io_wait[fd][in ? 1 : 0], 0, __ATOMIC_RELAXED);
  int fid, th;
  cgt_io_where(&fid, &th);
  if (fid != w - 1) t_io_for = w;
  return prev;
}

static void cgt_io_unbuffer(int fd) {
  if (fd < 0 || fd >= CGT_IO_SFDS) return;
  if (__atomic_load_n(&g_io_wait[fd][0], __ATOMIC_RELAXED) || __atomic_load_n(&g_io_wait[fd][1], __ATOMIC_RELAXED)) {
    __atomic_store_n(&g_io_wait[fd][0], 0, __ATOMIC_RELAXED);
    __atomic_store_n(&g_io_wait[fd][1], 0, __ATOMIC_RELAXED);
  }
  if (__atomic_load_n(&g_io_quiet[fd], __ATOMIC_RELAXED)) __atomic_store_n(&g_io_quiet[fd], 0, __ATOMIC_RELAXED);
  if (!__atomic_load_n(&g_io_buffered[fd], __ATOMIC_RELAXED)) return;
  __atomic_store_n(&g_io_buffered[fd], 0, __ATOMIC_RELAXED);
  __atomic_store_n(&g_io_credit[fd], 0, __ATOMIC_RELAXED);
  __atomic_store_n(&g_io_ahead[fd], 0, __ATOMIC_RELAXED);
}

/* the bytes of a move that are new: those a stream's calls counted already are taken off (0: all of them were) */
static long long cgt_io_unbuffered(int fd, int in, long long n) {
  if (fd < 0 || fd >= CGT_IO_SFDS || !__atomic_load_n(&g_io_buffered[fd], __ATOMIC_RELAXED) || n <= 0) return n;
  if (in) {
    __atomic_add_fetch(&g_io_ahead[fd], (unsigned long long)n, __ATOMIC_RELAXED);
    return n;
  }
  unsigned long long c = __atomic_load_n(&g_io_credit[fd], __ATOMIC_RELAXED);
  unsigned long long take = c < (unsigned long long)n ? c : (unsigned long long)n;
  __atomic_store_n(&g_io_credit[fd], c - take, __ATOMIC_RELAXED);
  return n - (long long)take;
}

/* `n` bytes moved through descriptor fd (in: read or received); a failure unless it only says "again" */
static void cgt_io_moved(int fd, int in, ssize_t n, int err) {
  if (n < 0 && (err == EAGAIN || err == EWOULDBLOCK)) {
    cgt_io_wait(fd, in);
    return;
  }
  if (n < 0 && err == EINTR) return;
  if (!t_io_loud && fd >= 0 && fd < CGT_IO_SFDS && (__atomic_load_n(&g_io_quiet[fd], __ATOMIC_RELAXED) & (in ? 1 : 2))) return;
  if (fd == t_io_sfd) { /* the stream being called moves its buffer: part of that call */
    if (n > 0) t_io_smoved += n;
    else if (n < 0) t_io_sfailed = 1;
    return;
  }
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16), ep = (int)(v & 0xFFFF) - 1;
  if (kind <= FD_OTHER) return;
  if (ep < 0 && kind != FD_FILE) return; /* a socket not connected nor serving: an address per call (sendto) */
  int op = kind == FD_FILE ? (in ? IO_READ : IO_WRITE) : (in ? IO_RECV : IO_SEND);
  long long fresh = cgt_io_unbuffered(fd, in, n);
  if (n > 0 && fresh == 0) return; /* a flush of what the stream's calls counted */
  /* a datagram socket that serves many: whose this is was not asked */
  int conn = kind == FD_UDP && g_io_ep[ep].role == ROLE_SERVER ? 0 : cgt_io_conn_of(fd);
  int prev = cgt_io_waited(fd, in);
  cgt_io_count(op, ep, conn, fresh, n < 0);
  t_io_for = prev;
}

#ifndef CGT_IO_STANDALONE
/* called by the C++ part (cg_io_cxx.cpp, which declares them weak: a C runtime without files and sockets lacks them) */
int cgt_io_stream_begin(int fd);
void cgt_io_stream_end(int fd, int in, long long before, long long after);

/* A call on a buffered stream over descriptor fd begins: what fd moves until it ends belongs to the call. 0 when fd
   is not followed (not a file nor a socket, capture off), and nothing is counted for the call. */
int cgt_io_stream_begin(int fd) {
  if (fd < 0 || fd >= CGT_IO_SFDS || !cgt_io_on()) return 0;
  int e = errno;
  uint32_t v = cgt_io_fd(fd);
  errno = e;
  int kind = (int)(v >> 16), ep = (int)(v & 0xFFFF) - 1;
  if (kind <= FD_OTHER || (ep < 0 && kind != FD_FILE)) return 0;
  if (!__atomic_load_n(&g_io_buffered[fd], __ATOMIC_RELAXED)) __atomic_store_n(&g_io_buffered[fd], 1, __ATOMIC_RELAXED);
  t_io_sfd = fd;
  t_io_smoved = 0;
  t_io_sfailed = 0;
  return 1;
}

/* ... and ends. `before`/`after`: the bytes in its buffer then — written and not yet flushed (out), or read in and
   not yet taken (in). What the call handed over: what its buffer gained (out) or gave (in), and what the
   descriptor moved meanwhile. */
void cgt_io_stream_end(int fd, int in, long long before, long long after) {
  if (fd != t_io_sfd) return;
  t_io_sfd = -1;
  if (before < 0) before = 0;
  if (after < 0) after = 0;
  long long moved = t_io_smoved, n;
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16), ep = (int)(v & 0xFFFF) - 1;
  if (in) {
    /* taken: from the buffer first, then what was read meanwhile; the part read in before, outside the stream's
       calls, was counted then */
    long long took = before - after + moved;
    unsigned long long ah = __atomic_load_n(&g_io_ahead[fd], __ATOMIC_RELAXED);
    if (ah > (unsigned long long)before) ah = (unsigned long long)before; /* the buffer was dropped (a seek) */
    unsigned long long seen = took > 0 ? (ah < (unsigned long long)took ? ah : (unsigned long long)took) : 0;
    __atomic_store_n(&g_io_ahead[fd], ah - seen, __ATOMIC_RELAXED);
    n = took - (long long)seen;
  } else {
    /* the bytes in the buffer that no call counted (written around the stream's calls) went out first */
    unsigned long long cr = __atomic_load_n(&g_io_credit[fd], __ATOMIC_RELAXED);
    long long uncounted = before - (long long)(cr < (unsigned long long)before ? cr : (unsigned long long)before);
    long long flushed_old = uncounted < moved ? uncounted : moved;
    n = after - before + moved + flushed_old;
    long long left_old = uncounted - flushed_old;
    __atomic_store_n(&g_io_credit[fd], (unsigned long long)(after > left_old ? after - left_old : 0), __ATOMIC_RELAXED);
  }
  if (n < 0) n = 0;
  if (kind <= FD_OTHER) return;
  int op = kind == FD_FILE ? (in ? IO_READ : IO_WRITE) : (in ? IO_RECV : IO_SEND);
  if (n > 0 || t_io_sfailed) cgt_io_count(op, ep, cgt_io_conn_of(fd), n, t_io_sfailed); /* a flush, a manipulator: nothing handed over */
}
#endif

/* -- what the program gave a call ---------------------------------------------------------------------------------
 *
 * The system read (or filled) what a call that worked was given. A call that failed may have been given any address:
 * the program gets an error for it and goes on, so the runtime looks there only where it can. */
static int cgt_io_reads(const void *p, size_t n) {
  const char *c = (const char *)p;
  for (size_t i = 0; i < n; i += 4096 - ((uintptr_t)(c + i) & 4095)) /* once in each page (4096 bytes or more) */
    if (!cgt_readable(c + i)) return 0;
  return 1;
}

/* the address a failed call was to reach, 0 when it cannot be read */
static const struct sockaddr *cgt_io_tried(const struct sockaddr *sa, socklen_t len) {
  return cgt_io_reads(sa, len < sizeof(struct sockaddr_storage) ? len : sizeof(struct sockaddr_storage)) ? sa : 0;
}

/* the "connection" of a datagram socket with the address `other`: the one its last datagram went to or came from, or
   looked up. A client's own address is the one the system gave the socket. */
static int cgt_io_peer(int fd, int ep, const char *other) {
  int last = cgt_io_conn_of(fd);
  if (last && g_io_conn[last - 1].ep == ep && !strcmp(g_io_conn[last - 1].other, other)) return last;
  char own[CGT_IO_ADDR], ip[CGT_IO_IP];
  if (!cgt_io_own(fd, own, ip)) return 0;
  uint32_t h = cgt_io_hash(cgt_io_hash(2166136261u ^ (uint32_t)ep, own), other) & (CGT_IO_CONNS - 1);
  if (!cgt_io_lock()) return 0;
  int c = g_io_peers[h];
  while (c && (g_io_conn[c - 1].ep != ep || strcmp(g_io_conn[c - 1].own, own) != 0 || strcmp(g_io_conn[c - 1].other, other) != 0))
    c = g_io_conn[c - 1].next;
  if (!c) {
    c = cgt_io_connection(ep, own, other);
    if (c) {
      g_io_conn[c - 1].next = g_io_peers[h];
      g_io_peers[h] = c;
    }
  }
  cgt_io_unlock();
  if (c) cgt_io_conn_set(fd, c);
  return c;
}

/* a datagram to or from `sa`: on the socket's endpoint when it serves (a reply to a client) or is connected, else
   on the address it went to or came from */
static void cgt_io_datagram(int fd, int in, const struct sockaddr *sa, socklen_t len, ssize_t n, int err) {
  if (n < 0 && (err == EAGAIN || err == EWOULDBLOCK)) {
    cgt_io_wait(fd, in);
    return;
  }
  if (n < 0 && err == EINTR) return;
  if (n < 0) sa = cgt_io_tried(sa, len);
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16), ep = (int)(v & 0xFFFF) - 1;
  if (kind < FD_TCP) return;
  if (ep >= 0 && (kind == FD_TCP || kind == FD_UNIX)) { /* connected: the address given means nothing */
    cgt_io_moved(fd, in, n, err);
    return;
  }
  int serves = ep >= 0 && g_io_ep[ep].role == ROLE_SERVER;
  char addr[CGT_IO_ADDR] = "", ip[CGT_IO_IP];
  int told = sa && cgt_io_text(sa, len, addr, ip);
  if (ep < 0 || (!in && sa && !serves)) {
    if (!told) return;
    int locked = cgt_io_lock();
    char host[CGT_IO_HOST];
    snprintf(host, sizeof host, "%s", locked ? cgt_io_name_of(ip) : "");
    if (locked) cgt_io_unlock();
    ep = cgt_io_endpoint(kind, ROLE_CLIENT, addr, host, "", "", 0);
  }
  int prev = cgt_io_waited(fd, in);
  cgt_io_count(in ? IO_RECV : IO_SEND, ep, kind == FD_UDP && told && addr[0] && n > 0 ? cgt_io_peer(fd, ep, addr) : 0, n, n < 0);
  t_io_for = prev;
}

/* -- the wrappers ------------------------------------------------------------------------------------------------- */

#define CGT_IO_BEGIN int cgt_e_ = errno
#define CGT_IO_END errno = cgt_e_

CGT_IO_WRAP int socket(int domain, int type, int protocol) {
  int fd = real_socket()(domain, type, protocol);
  if (fd >= 0 && cgt_io_on()) {
    CGT_IO_BEGIN;
    cgt_io_set(fd, cgt_io_sock_kind(domain, type), -1);
    CGT_IO_END;
  }
  return fd;
}

/* the two ends of a unix socket have one path: they are told apart by the process that connected ("#<pid>", as the
   system numbers it for the one who asks; "" when it does not) */
static void cgt_io_pid(char *out, unsigned pid) {
  out[0] = 0;
  if (pid) cgt_io_num(out, cgt_io_cat(out, 0, CGT_IO_PORT, "#"), CGT_IO_PORT, pid);
}

static unsigned cgt_io_peer_pid(int fd) {
  struct ucred c = {0};
  socklen_t len = sizeof c;
  return getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &c, &len) == 0 && c.pid > 0 ? (unsigned)c.pid : 0;
}

CGT_IO_WRAP int connect(int fd, CGT_CSA addr_, socklen_t len) {
  const struct sockaddr *sa = CGT_CSA_P(addr_);
  int r = real_connect()(fd, sa, len);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16);
  char addr[CGT_IO_ADDR], ip[CGT_IO_IP], own[CGT_IO_ADDR] = "", ownip[CGT_IO_IP] = "";
  /* a non-blocking connect asked again (EALREADY: still on its way, EISCONN: made) is the same connection */
  int again = r < 0 && (cgt_e_ == EALREADY || cgt_e_ == EISCONN);
  int pending = r < 0 && (cgt_e_ == EINPROGRESS || cgt_e_ == EINTR);
  if (!again && kind >= FD_TCP && cgt_io_text(r == 0 || pending ? sa : cgt_io_tried(sa, len), len, addr, ip)) {
    if (r == 0 || pending) cgt_io_own(fd, own, ownip);
    int locked = cgt_io_lock();
    char host[CGT_IO_HOST];
    snprintf(host, sizeof host, "%s", locked ? cgt_io_name_of(ip) : "");
    if (locked) cgt_io_unlock();
    int ep = cgt_io_endpoint(kind, ROLE_CLIENT, addr, host, ownip, "", 0);
    int conn = 0;
    if (r == 0 || pending) {
      cgt_io_set(fd, kind, ep);
      if (kind == FD_UNIX) {
        cgt_io_pid(own, (unsigned)getpid());
        addr[0] = 0;
      }
      if (kind != FD_UNIXDG && own[0]) conn = cgt_io_connection(ep, own, addr);
      cgt_io_conn_set(fd, conn);
    }
    cgt_io_count(IO_CONNECT, ep, conn, 0, r < 0 && !pending);
  }
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP int bind(int fd, CGT_CSA addr_, socklen_t len) {
  int r = real_bind()(fd, CGT_CSA_P(addr_), len);
  if (r != 0 || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16);
  char own[CGT_IO_ADDR], ip[CGT_IO_IP];
  /* a datagram socket bound to a port of its own serves there; a stream socket once it listens */
  if ((kind == FD_UDP || kind == FD_UNIXDG) && cgt_io_own(fd, own, ip) && own[0] && !cgt_io_port0(own))
    cgt_io_set(fd, kind, cgt_io_endpoint(kind, ROLE_SERVER, own, "", "", "", 0));
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP int listen(int fd, int backlog) {
  int r = real_listen()(fd, backlog);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16);
  char own[CGT_IO_ADDR], ip[CGT_IO_IP];
  if (kind == FD_TCP || kind == FD_UNIX) {
    int ep = cgt_io_own(fd, own, ip) ? cgt_io_endpoint(kind, ROLE_SERVER, own, "", "", "", 0) : -1;
    if (r == 0) cgt_io_set(fd, kind, ep);
    cgt_io_count(IO_LISTEN, ep, 0, 0, r != 0);
  }
  CGT_IO_END;
  return r;
}

/* a connection accepted on listening socket fd: an endpoint of its own (where it came in, from whom) */
static void cgt_io_accepted(int fd, int cfd, int err) {
  if (cfd < 0 && (err == EAGAIN || err == EWOULDBLOCK)) {
    cgt_io_wait(fd, 1);
    return;
  }
  if (cfd < 0 && (err == EINTR || err == ECONNABORTED)) return;
  uint32_t v = cgt_io_fd(fd);
  int kind = (int)(v >> 16), lep = (int)(v & 0xFFFF) - 1;
  if (kind != FD_TCP && kind != FD_UNIX) return;
  if (cfd < 0) {
    cgt_io_count(IO_ACCEPT, lep, 0, 0, 1);
    return;
  }
  char own[CGT_IO_ADDR], ownip[CGT_IO_IP], peer[CGT_IO_ADDR] = "", peerip[CGT_IO_IP] = "";
  struct sockaddr_storage ss = {0};
  socklen_t len = sizeof ss;
  if (getpeername(cfd, (struct sockaddr *)&ss, &len) == 0) cgt_io_text((struct sockaddr *)&ss, len, peer, peerip);
  int ep;
  if (kind == FD_UNIX || !cgt_io_own(cfd, own, ownip)) ep = lep; /* a unix socket: its path says it all */
  else ep = cgt_io_endpoint(kind, ROLE_SERVER, own, "", "", peerip, 0);
  cgt_io_set(cfd, kind, ep);
  if (kind == FD_UNIX) {
    own[0] = 0;
    cgt_io_pid(peer, cgt_io_peer_pid(cfd));
  }
  int conn = peer[0] ? cgt_io_connection(ep, own, peer) : 0;
  cgt_io_conn_set(cfd, conn);
  int prev = cgt_io_waited(fd, 1);
  cgt_io_count(IO_ACCEPT, ep, conn, 0, 0);
  t_io_for = prev;
}

CGT_IO_WRAP int accept(int fd, CGT_SA addr_, socklen_t *len) {
  int r = real_accept()(fd, CGT_SA_P(addr_), len);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_accepted(fd, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP int accept4(int fd, CGT_SA addr_, socklen_t *len, int flags) {
  int r = real_accept4()(fd, CGT_SA_P(addr_), len, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_accepted(fd, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t send(int fd, const void *buf, size_t n, int flags) {
  ssize_t r = real_send()(fd, buf, n, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t sendto(int fd, const void *buf, size_t n, int flags, CGT_CSA addr_, socklen_t len) {
  const struct sockaddr *sa = CGT_CSA_P(addr_);
  ssize_t r = real_sendto()(fd, buf, n, flags, sa, len);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  if (sa) cgt_io_datagram(fd, 0, sa, len, r, cgt_e_);
  else cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t sendmsg(int fd, const struct msghdr *m, int flags) {
  ssize_t r = real_sendmsg()(fd, m, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  if ((r >= 0 || cgt_io_reads(m, sizeof *m)) && m->msg_name)
    cgt_io_datagram(fd, 0, (const struct sockaddr *)m->msg_name, m->msg_namelen, r, cgt_e_);
  else cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

/* a receive that takes nothing of the data: it looks (MSG_PEEK), or asks for what went wrong; "again" is noted all the
   same, for the function that waits */
static int cgt_io_looks(int flags, ssize_t r) { return (flags & (MSG_PEEK | MSG_ERRQUEUE)) && r >= 0; }

CGT_IO_WRAP ssize_t recv(int fd, void *buf, size_t n, int flags) {
  ssize_t r = real_recv()(fd, buf, n, flags);
  if (cgt_io_looks(flags, r) || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

/* Is the address a receive on fd leaves of use: has the socket no endpoint of its own, or serves many (UDP)? Asked before the call, with the
   room the program has for it: afterwards the length says how long the address is, also where it had to be cut. */
static int cgt_io_from(int fd) {
  if (!cgt_io_on()) return 0;
  int e = errno;
  uint32_t v = cgt_io_fd(fd);
  errno = e;
  return (v >> 16) == FD_UDP || ((v >> 16) >= FD_TCP && !(v & 0xFFFF));
}

/* received on a socket: on the address it came from (at `sa`, with room for `room` bytes), or on its own endpoint */
static void cgt_io_received(int fd, const struct sockaddr *sa, socklen_t room, socklen_t len, ssize_t r, int err) {
  if (sa && room) cgt_io_datagram(fd, 1, sa, len < room ? len : room, r, err);
  else cgt_io_moved(fd, 1, r, err);
}

CGT_IO_WRAP ssize_t recvfrom(int fd, void *buf, size_t n, int flags, CGT_SA addr_, socklen_t *len) {
  struct sockaddr *sa = CGT_SA_P(addr_);
  socklen_t room = sa && cgt_io_from(fd) && cgt_io_reads(len, sizeof *len) ? *len : 0;
  ssize_t r = real_recvfrom()(fd, buf, n, flags, sa, len);
  if (cgt_io_looks(flags, r) || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_received(fd, sa, room, room ? *len : 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t recvmsg(int fd, struct msghdr *m, int flags) {
  socklen_t room = cgt_io_from(fd) && cgt_io_reads(m, sizeof *m) ? m->msg_namelen : 0;
  ssize_t r = real_recvmsg()(fd, m, flags);
  if (cgt_io_looks(flags, r) || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_received(fd, room ? (const struct sockaddr *)m->msg_name : 0, room, room ? m->msg_namelen : 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t read(int fd, void *buf, size_t n) {
  if (t_io_resolving) return cgt_sys_read(fd, buf, n);
  ssize_t r = real_read()(fd, buf, n);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t write(int fd, const void *buf, size_t n) {
  if (t_io_resolving) return cgt_sys_write(fd, buf, n);
  ssize_t r = real_write()(fd, buf, n);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t readv(int fd, const struct iovec *v, int n) {
  ssize_t r = real_readv()(fd, v, n);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t writev(int fd, const struct iovec *v, int n) {
  ssize_t r = real_writev()(fd, v, n);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pread(int fd, void *buf, size_t n, off_t off) {
  ssize_t r = real_pread()(fd, buf, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pwrite(int fd, const void *buf, size_t n, off_t off) {
  ssize_t r = real_pwrite()(fd, buf, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

/* a file sent over a socket: read from one, sent on the other */
static void cgt_io_sent_file(int out, int in, ssize_t r, int err) {
  cgt_io_moved(in, 1, r, err);
  cgt_io_moved(out, 0, r, err);
}

CGT_IO_WRAP ssize_t sendfile(int out, int in, off_t *off, size_t n) {
  ssize_t r = real_sendfile()(out, in, off, n);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_sent_file(out, in, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t preadv(int fd, const struct iovec *v, int n, off_t off) {
  ssize_t r = real_preadv()(fd, v, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pwritev(int fd, const struct iovec *v, int n, off_t off) {
  ssize_t r = real_pwritev()(fd, v, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

/* the least room for an address in the messages of one receive (0 when they cannot be read) */
static socklen_t cgt_io_rooms(const struct mmsghdr *m, unsigned int n) {
  if (n > 1024) n = 1024; /* the system takes no more in one call (UIO_MAXIOV) */
  if (!cgt_io_reads(m, n * sizeof *m)) return 0;
  socklen_t room = sizeof(struct sockaddr_storage);
  for (unsigned int i = 0; i < n; i++)
    if (m[i].msg_hdr.msg_name && m[i].msg_hdr.msg_namelen < room) room = m[i].msg_hdr.msg_namelen;
  return room;
}

/* several datagrams (or messages) in one call: each on its endpoint, as sendmsg/recvmsg count one */
static void cgt_io_messages(int fd, int in, const struct mmsghdr *m, socklen_t room, int r, int err) {
  if (r < 0) {
    cgt_io_moved(fd, in, -1, err);
    return;
  }
  for (int i = 0; i < r; i++) {
    const struct msghdr *h = &m[i].msg_hdr;
    const struct sockaddr *sa = (const struct sockaddr *)h->msg_name;
    if (in) cgt_io_received(fd, sa, room, h->msg_namelen, (ssize_t)m[i].msg_len, 0);
    else if (sa) cgt_io_datagram(fd, 0, sa, h->msg_namelen, (ssize_t)m[i].msg_len, 0);
    else cgt_io_moved(fd, 0, (ssize_t)m[i].msg_len, 0);
  }
}

CGT_IO_WRAP int sendmmsg(int fd, struct mmsghdr *m, unsigned int n, int flags) {
  int r = real_sendmmsg()(fd, m, n, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_messages(fd, 0, m, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP int recvmmsg(int fd, struct mmsghdr *m, unsigned int n, int flags, struct timespec *timeout) {
  socklen_t room = cgt_io_from(fd) ? cgt_io_rooms(m, n) : 0;
  int r = real_recvmmsg()(fd, m, n, flags, timeout);
  if (cgt_io_looks(flags, r) || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_messages(fd, 1, m, room, r, cgt_e_);
  CGT_IO_END;
  return r;
}

/* bytes moved from one descriptor to another in the kernel: read from one, written to the other, like sendfile */
CGT_IO_WRAP ssize_t splice(int in, loff_t *inoff, int out, loff_t *outoff, size_t n, unsigned int flags) {
  ssize_t r = real_splice()(in, inoff, out, outoff, n, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_sent_file(out, in, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t copy_file_range(int in, loff_t *inoff, int out, loff_t *outoff, size_t n, unsigned int flags) {
  ssize_t r = real_copy_file_range()(in, inoff, out, outoff, n, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_sent_file(out, in, r, cgt_e_);
  CGT_IO_END;
  return r;
}

/* a descriptor closed: forgotten first (another thread may get its number back at once) */
CGT_IO_WRAP int close(int fd) {
  if (cgt_own_fd(fd)) {
    errno = EBADF;
    return -1;
  }
  cgt_io_set(fd, FD_UNSEEN, -1);
  if (t_io_resolving) return (int)syscall(SYS_close, fd);
  return real_close()(fd);
}

static void cgt_io_dup(int from, int to) {
  if (to < 0 || to >= CGT_IO_FDS || cgt_guest()) return;
  uint32_t v = from >= 0 && from < CGT_IO_FDS ? __atomic_load_n(&g_io_fd[from], __ATOMIC_RELAXED) : 0;
  __atomic_store_n(&g_io_fd[to], v, __ATOMIC_RELAXED);
  cgt_io_conn_set(to, cgt_io_conn_of(from));
  cgt_io_unbuffer(to);
}

CGT_IO_WRAP int dup(int fd) {
  int r = real_dup()(fd);
  if (r >= 0) cgt_io_dup(fd, r);
  return r;
}

CGT_IO_WRAP int dup2(int fd, int to) {
  if (fd != to) cgt_make_way(to);
  int r = real_dup2()(fd, to);
  if (r >= 0 && fd != to) cgt_io_dup(fd, r);
  return r;
}

CGT_IO_WRAP int dup3(int fd, int to, int flags) {
  if (fd != to) cgt_make_way(to);
  int r = real_dup3()(fd, to, flags);
  if (r >= 0) cgt_io_dup(fd, r);
  return r;
}

#ifdef CGT_IO_CLOSE_RANGE
/* the descriptors from lo to hi (~0U: all there are) are closed: forgotten first, as in close() */
static void cgt_io_forget_range(unsigned lo, unsigned hi) {
  if (cgt_guest()) return;
  for (unsigned fd = lo; fd <= hi && fd < CGT_IO_FDS; fd++) {
    if (cgt_own_fd((int)fd)) continue;
    if (g_io_fd[fd]) __atomic_store_n(&g_io_fd[fd], 0, __ATOMIC_RELAXED);
    cgt_io_conn_set((int)fd, 0);
    cgt_io_unbuffer((int)fd);
  }
}

/* (around the runtime's own, which are none of the program's: cgt_own_from) */
CGT_IO_WRAP int close_range(unsigned lo, unsigned hi, int flags) {
  if (lo <= hi && !(flags & 4)) cgt_io_forget_range(lo, hi); /* CLOSE_RANGE_CLOEXEC: they stay open */
  for (unsigned own; lo <= hi && (own = cgt_own_from(lo)) <= hi && own != ~0U; lo = own + 1) {
    if (own > lo && real_close_range()(lo, own - 1, flags) != 0) return -1;
    if (own == hi) return 0;
  }
  return real_close_range()(lo, hi, flags);
}

CGT_IO_WRAP void closefrom(int lo) {
  unsigned from = lo > 0 ? (unsigned)lo : 0;
  cgt_io_forget_range(from, ~0U);
  for (unsigned own; (own = cgt_own_from(from)) != ~0U; from = own + 1)
    if (own > from && real_close_range()(from, own - 1, 0) != 0) /* (a kernel without it) */
      for (unsigned fd = from; fd < own; fd++) real_close()((int)fd);
  real_closefrom()((int)from);
}
#endif

/* the names a program looks up, for the addresses it then connects to */
CGT_IO_WRAP int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
  int r = real_getaddrinfo()(node, service, hints, res);
  if (r == 0 && node && res && cgt_io_on()) {
    CGT_IO_BEGIN;
    int k = 0;
    for (const struct addrinfo *a = *res; a && k < 16; a = a->ai_next, k++) cgt_io_name(a->ai_addr, a->ai_addrlen, node);
    CGT_IO_END;
  }
  return r;
}

CGT_IO_WRAP struct hostent *gethostbyname(const char *name) {
  struct hostent *h = real_gethostbyname()(name);
  if (h && name && h->h_addrtype == AF_INET && cgt_io_on()) {
    CGT_IO_BEGIN;
    for (int k = 0; h->h_addr_list[k] && k < 16; k++) {
      struct sockaddr_in in;
      memset(&in, 0, sizeof in);
      in.sin_family = AF_INET;
      memcpy(&in.sin_addr, h->h_addr_list[k], sizeof in.sin_addr);
      cgt_io_name((struct sockaddr *)&in, sizeof in, name);
    }
    CGT_IO_END;
  }
  return h;
}

#if CGT_IO_FILES
/* -- files -------------------------------------------------------------------------------------------------------- */

/* a path as an absolute one (relative to the current folder, or to a folder opened as dirfd) */
static void cgt_io_abspath(int dirfd, const char *path, char *out, size_t cap) {
  out[0] = 0;
  if (!path) return;
  if (path[0] == '/') {
    snprintf(out, cap, "%s", path);
    return;
  }
  char base[CGT_IO_ADDR] = "";
  if (dirfd == AT_FDCWD) {
    if (!getcwd(base, sizeof base)) base[0] = 0;
  } else {
    char link[40] = "/proc/self/fd/";
    cgt_io_num(link, strlen(link), sizeof link, (unsigned)dirfd);
    ssize_t n = readlink(link, base, sizeof base - 1);
    base[n > 0 ? n : 0] = 0;
  }
  size_t o = cgt_io_cat(out, 0, cap, base);
  if (o) o = cgt_io_cat(out, o, cap, "/");
  cgt_io_cat(out, o, cap, path[0] == '.' && path[1] == '/' ? path + 2 : path);
}

/* ... of an fopen() mode */
static int cgt_io_fmode(const char *m) {
  if (!m) return 1;
  int plus = strchr(m, '+') != 0;
  return m[0] == 'r' ? (plus ? 3 : 1) : (plus ? 3 : 2);
}

/* the path a call was given; a failed one's as a copy of what can be read of it, 0 when nothing can */
static const char *cgt_io_path(const char *path, int failed, char own[CGT_IO_ADDR]) {
  if (!failed) return path;
  return cgt_text(own, CGT_IO_ADDR, path) ? own : 0;
}

/* a file opened by the running function at `path` (descriptor fd, -1 when there is none to follow), or not */
static void cgt_io_opened(int fd, int dirfd, const char *path, int mode, int failed) {
  char own[CGT_IO_ADDR];
  path = cgt_io_path(path, failed, own);
  if (!path) return;
  struct stat st;
  if (fd >= 0 && fstat(fd, &st) == 0 && !S_ISREG(st.st_mode)) { /* a folder, a device, a pipe: not a file's data */
    cgt_io_set(fd, FD_OTHER, -1);
    return;
  }
  char abs[CGT_IO_ADDR];
  cgt_io_abspath(dirfd, path, abs, sizeof abs);
  int ep = cgt_io_endpoint(FD_FILE, ROLE_FILE, abs, "", "", "", mode);
  if (fd >= 0) cgt_io_set(fd, FD_FILE, ep);
  cgt_io_count(IO_OPEN, ep, 0, 0, failed);
}

/* bytes moved by stdio on stream fp, as cgt_io_moved counts them (errno kept: fileno and a first look at the
   descriptor may change it) */
static void cgt_io_moved_file(FILE *fp, int in, ssize_t n, int failed) {
  int e = errno;
  int fd = fp ? fileno(fp) : -1;
  if (fd >= 0) cgt_io_moved(fd, in, failed ? -1 : n, failed ? EIO : 0);
  errno = e;
}

#ifdef O_TMPFILE
#define CGT_O_MODE (O_CREAT | O_TMPFILE)
#else
#define CGT_O_MODE O_CREAT
#endif
/* open()'s third argument, there when it creates */
#define CGT_OPEN_MODE(flags)                                                                                           \
  mode_t mode = 0;                                                                                                     \
  if ((flags) & CGT_O_MODE) {                                                                                          \
    va_list ap;                                                                                                        \
    va_start(ap, flags);                                                                                               \
    mode = (mode_t)va_arg(ap, int);                                                                                    \
    va_end(ap);                                                                                                        \
  }

#ifndef O_PATH
#define O_PATH 0
#endif
/* a file with no name (O_TMPFILE, tmpfile()) in folder `dir`: one endpoint per folder, "<folder>/(temporary)" */
static void cgt_io_opened_temp(int fd, int dirfd, const char *dir, int mode, int failed) {
  char path[CGT_IO_ADDR], own[CGT_IO_ADDR];
  dir = cgt_io_path(dir, failed, own);
  if (!dir) return;
  size_t n = strlen(dir);
  while (n > 1 && dir[n - 1] == '/') n--;
  snprintf(path, sizeof path, "%.*s/(temporary)", (int)n, dir);
  cgt_io_opened(fd, dirfd, path, mode, failed);
}

static int cgt_io_after_open(int fd, int dirfd, const char *path, int flags) {
  if (!cgt_io_on()) return fd;
#ifdef O_TMPFILE
  if ((flags & O_TMPFILE) == O_TMPFILE) { /* O_TMPFILE holds O_DIRECTORY's bit: `path` is the folder */
    CGT_IO_BEGIN;
    cgt_io_opened_temp(fd, dirfd, path, cgt_io_oflags(flags), fd < 0);
    CGT_IO_END;
    return fd;
  }
#endif
  if (flags & (O_DIRECTORY | O_PATH)) return fd; /* a folder, or a path held without its data */
  CGT_IO_BEGIN;
  cgt_io_opened(fd, dirfd, path, cgt_io_oflags(flags), fd < 0);
  CGT_IO_END;
  return fd;
}

CGT_IO_WRAP int open(const char *path, int flags, ...) {
  CGT_OPEN_MODE(flags)
  if (t_io_resolving) return (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode);
  return cgt_io_after_open(real_open()(path, flags, mode), AT_FDCWD, path, flags);
}

CGT_IO_WRAP int openat(int dirfd, const char *path, int flags, ...) {
  CGT_OPEN_MODE(flags)
  if (t_io_resolving) return (int)syscall(SYS_openat, dirfd, path, flags, mode);
  return cgt_io_after_open(real_openat()(dirfd, path, flags, mode), dirfd, path, flags);
}

CGT_IO_WRAP int creat(const char *path, mode_t mode) {
  return cgt_io_after_open(real_creat()(path, mode), AT_FDCWD, path, O_CREAT | O_WRONLY | O_TRUNC);
}

static FILE *cgt_io_after_fopen(FILE *fp, const char *path, const char *mode) {
  if (!cgt_io_on()) return fp;
  CGT_IO_BEGIN;
  cgt_io_opened(fp ? fileno(fp) : -1, AT_FDCWD, path, cgt_io_fmode(mode), !fp);
  CGT_IO_END;
  return fp;
}

CGT_IO_WRAP FILE *fopen(const char *path, const char *mode) { return cgt_io_after_fopen(real_fopen()(path, mode), path, mode); }

static void cgt_io_forget(FILE *fp) {
  int e = errno;
  int fd = fp ? fileno(fp) : -1;
  errno = e;
  if (fd >= 0) cgt_io_note(fd, FD_UNSEEN, -1);
  cgt_io_unbuffer(fd);
}

CGT_IO_WRAP FILE *freopen(const char *path, const char *mode, FILE *fp) {
  cgt_io_forget(fp);
  FILE *r = real_freopen()(path, mode, fp);
  return path ? cgt_io_after_fopen(r, path, mode) : r;
}

CGT_IO_WRAP int fclose(FILE *fp) {
  cgt_io_forget(fp);
  return real_fclose()(fp);
}

/* a file renamed (or moved): read from where it was, written where it is now — the way a copy is shown */
static int cgt_io_after_rename(int r, int fromdir, const char *from, int todir, const char *to) {
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_opened(-1, fromdir, from, 1, r != 0);
  cgt_io_opened(-1, todir, to, 2, r != 0);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP int rename(const char *from, const char *to) { return cgt_io_after_rename(real_rename()(from, to), AT_FDCWD, from, AT_FDCWD, to); }

CGT_IO_WRAP int renameat(int fromdir, const char *from, int todir, const char *to) {
  return cgt_io_after_rename(real_renameat()(fromdir, from, todir, to), fromdir, from, todir, to);
}

/* stdio moves its bytes with the C library's own write and read (not these): counted here */
CGT_IO_WRAP size_t fread(void *p, size_t size, size_t n, FILE *fp) {
  size_t r = real_fread()(p, size, n, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 1, (ssize_t)(r * size), 0);
  return r;
}

CGT_IO_WRAP size_t fwrite(const void *p, size_t size, size_t n, FILE *fp) {
  size_t r = real_fwrite()(p, size, n, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, (ssize_t)(r * size), r < n && size);
  return r;
}

CGT_IO_WRAP char *fgets(char *s, int n, FILE *fp) {
  char *r = real_fgets()(s, n, fp);
  if (r && cgt_io_on()) cgt_io_moved_file(fp, 1, (ssize_t)strlen(r), 0);
  return r;
}

CGT_IO_WRAP int fputs(const char *s, FILE *fp) {
  int r = real_fputs()(s, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, r >= 0 ? (ssize_t)strlen(s) : 0, r < 0);
  return r;
}

CGT_IO_WRAP int vfprintf(FILE *fp, const char *fmt, va_list ap) {
  int r = real_vfprintf()(fp, fmt, ap);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP int fprintf(FILE *fp, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int r = real_vfprintf()(fp, fmt, ap);
  va_end(ap);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP ssize_t getdelim(char **line, size_t *cap, int delim, FILE *fp) {
  ssize_t r = real_getdelim()(line, cap, delim, fp);
  if (r > 0 && cgt_io_on()) cgt_io_moved_file(fp, 1, r, 0);
  return r;
}

/* getline: by its symbol's name, since an optimized build's <stdio.h> defines getline inline (calling __getdelim) */
CGT_IO_WRAP ssize_t cgt_io_getline(char **line, size_t *cap, FILE *fp) __asm__("getline");
ssize_t cgt_io_getline(char **line, size_t *cap, FILE *fp) {
  ssize_t r = real_getdelim()(line, cap, '\n', fp);
  if (r > 0 && cgt_io_on()) cgt_io_moved_file(fp, 1, r, 0);
  return r;
}

/* one character in or out (EOF: none, a failure when writing) */
/* defined by their symbol's name (cgt_io_<name>, like getline above): an optimized build's <stdio.h> defines some
   of them inline or as macros */
#define CGT_IO_PUTC(name)                                                                                              \
  CGT_IO_WRAP int cgt_io_##name(int c, FILE *fp) __asm__(#name);                                                       \
  int cgt_io_##name(int c, FILE *fp) {                                                                                 \
    int r = real_##name()(c, fp);                                                                                      \
    if (cgt_io_on()) cgt_io_moved_file(fp, 0, r == EOF ? 0 : 1, r == EOF);                                             \
    return r;                                                                                                          \
  }
#define CGT_IO_GETC(name)                                                                                              \
  CGT_IO_WRAP int cgt_io_##name(FILE *fp) __asm__(#name);                                                              \
  int cgt_io_##name(FILE *fp) {                                                                                        \
    int r = real_##name()(fp);                                                                                         \
    if (r != EOF && cgt_io_on()) cgt_io_moved_file(fp, 1, 1, 0);                                                       \
    return r;                                                                                                          \
  }
CGT_IO_PUTC(fputc)
CGT_IO_PUTC(putc)
CGT_IO_PUTC(fputc_unlocked)
CGT_IO_PUTC(putc_unlocked)
CGT_IO_GETC(fgetc)
CGT_IO_GETC(getc)
CGT_IO_GETC(fgetc_unlocked)
CGT_IO_GETC(getc_unlocked)

CGT_IO_WRAP size_t cgt_io_fwrite_unlocked(const void *p, size_t size, size_t n, FILE *fp) __asm__("fwrite_unlocked");
size_t cgt_io_fwrite_unlocked(const void *p, size_t size, size_t n, FILE *fp) {
  size_t r = real_fwrite_unlocked()(p, size, n, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, (ssize_t)(r * size), r < n && size);
  return r;
}

CGT_IO_WRAP size_t cgt_io_fread_unlocked(void *p, size_t size, size_t n, FILE *fp) __asm__("fread_unlocked");
size_t cgt_io_fread_unlocked(void *p, size_t size, size_t n, FILE *fp) {
  size_t r = real_fread_unlocked()(p, size, n, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 1, (ssize_t)(r * size), 0);
  return r;
}

CGT_IO_WRAP int fputs_unlocked(const char *s, FILE *fp) {
  int r = real_fputs_unlocked()(s, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, r >= 0 ? (ssize_t)strlen(s) : 0, r < 0);
  return r;
}

CGT_IO_WRAP char *fgets_unlocked(char *s, int n, FILE *fp) {
  char *r = real_fgets_unlocked()(s, n, fp);
  if (r && cgt_io_on()) cgt_io_moved_file(fp, 1, (ssize_t)strlen(r), 0);
  return r;
}

/* formatted reading: the bytes it took, from where the stream stood before and after (a file; 0 for a socket) */
static long long cgt_io_tell(FILE *fp) {
  int e = errno;
  long long t = -1;
  int fd = fp ? fileno(fp) : -1;
  if (fd >= 0 && (cgt_io_fd(fd) >> 16) == FD_FILE) t = (long long)ftello(fp);
  errno = e;
  return t;
}

static int cgt_io_scanned(FILE *fp, long long from, int r) {
  long long to = from >= 0 ? cgt_io_tell(fp) : -1;
  cgt_io_moved_file(fp, 1, from >= 0 && to >= from ? (ssize_t)(to - from) : 0, 0);
  return r;
}

/* by their symbols' names: <stdio.h> sends fscanf to __isoc99_fscanf or __isoc23_fscanf by the C standard asked for */
#define CGT_IO_VSCAN(name, vreal)                                                                                      \
  CGT_IO_WRAP int cgt_io_##name(FILE *fp, const char *fmt, va_list ap) __asm__(#name);                                 \
  int cgt_io_##name(FILE *fp, const char *fmt, va_list ap) {                                                           \
    if (!cgt_io_on()) return vreal()(fp, fmt, ap);                                                                     \
    long long from = cgt_io_tell(fp);                                                                                  \
    return cgt_io_scanned(fp, from, vreal()(fp, fmt, ap));                                                             \
  }
#define CGT_IO_SCAN(name, vreal)                                                                                       \
  CGT_IO_WRAP int cgt_io_##name(FILE *fp, const char *fmt, ...) __asm__(#name);                                        \
  int cgt_io_##name(FILE *fp, const char *fmt, ...) {                                                                  \
    va_list ap;                                                                                                        \
    va_start(ap, fmt);                                                                                                 \
    long long from = cgt_io_on() ? cgt_io_tell(fp) : -1;                                                               \
    int r = vreal()(fp, fmt, ap);                                                                                      \
    va_end(ap);                                                                                                        \
    return cgt_io_on() ? cgt_io_scanned(fp, from, r) : r;                                                              \
  }
/* scanf and vscanf: the same on stdin */
#define CGT_IO_VSCAN_IN(name, vreal)                                                                                   \
  CGT_IO_WRAP int cgt_io_##name(const char *fmt, va_list ap) __asm__(#name);                                           \
  int cgt_io_##name(const char *fmt, va_list ap) {                                                                     \
    if (!cgt_io_on()) return vreal()(fmt, ap);                                                                         \
    long long from = cgt_io_tell(stdin);                                                                               \
    return cgt_io_scanned(stdin, from, vreal()(fmt, ap));                                                              \
  }
#define CGT_IO_SCAN_IN(name, vreal)                                                                                    \
  CGT_IO_WRAP int cgt_io_##name(const char *fmt, ...) __asm__(#name);                                                  \
  int cgt_io_##name(const char *fmt, ...) {                                                                            \
    va_list ap;                                                                                                        \
    va_start(ap, fmt);                                                                                                 \
    long long from = cgt_io_on() ? cgt_io_tell(stdin) : -1;                                                            \
    int r = vreal()(fmt, ap);                                                                                          \
    va_end(ap);                                                                                                        \
    return cgt_io_on() ? cgt_io_scanned(stdin, from, r) : r;                                                           \
  }
CGT_IO_VSCAN(vfscanf, real_vfscanf)
CGT_IO_SCAN(fscanf, real_vfscanf)
CGT_IO_VSCAN_IN(vscanf, real_vscanf)
CGT_IO_SCAN_IN(scanf, real_vscanf)

/* the standard streams: counted when they are a file or a socket (a program writing its report where stdout goes) */
CGT_IO_WRAP int cgt_io_vprintf(const char *fmt, va_list ap) __asm__("vprintf");
int cgt_io_vprintf(const char *fmt, va_list ap) {
  int r = real_vprintf()(fmt, ap);
  if (cgt_io_on()) cgt_io_moved_file(stdout, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP int printf(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int r = real_vprintf()(fmt, ap);
  va_end(ap);
  if (cgt_io_on()) cgt_io_moved_file(stdout, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP int puts(const char *s) {
  int r = real_puts()(s);
  if (cgt_io_on()) cgt_io_moved_file(stdout, 0, r >= 0 ? (ssize_t)strlen(s) + 1 : 0, r < 0);
  return r;
}

CGT_IO_WRAP int cgt_io_putchar(int c) __asm__("putchar");
int cgt_io_putchar(int c) {
  int r = real_putchar()(c);
  if (cgt_io_on()) cgt_io_moved_file(stdout, 0, r == EOF ? 0 : 1, r == EOF);
  return r;
}

CGT_IO_WRAP int cgt_io_getchar(void) __asm__("getchar");
int cgt_io_getchar(void) {
  int r = real_getchar()();
  if (r != EOF && cgt_io_on()) cgt_io_moved_file(stdin, 1, 1, 0);
  return r;
}

/* formatted output straight to a descriptor (the C library writes it with its own write) */
CGT_IO_WRAP int vdprintf(int fd, const char *fmt, va_list ap) {
  int r = real_vdprintf()(fd, fmt, ap);
  if (cgt_io_on()) {
    CGT_IO_BEGIN;
    cgt_io_moved(fd, 0, r, r < 0 ? EIO : 0);
    CGT_IO_END;
  }
  return r;
}

CGT_IO_WRAP int dprintf(int fd, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int r = real_vdprintf()(fd, fmt, ap);
  va_end(ap);
  if (cgt_io_on()) {
    CGT_IO_BEGIN;
    cgt_io_moved(fd, 0, r, r < 0 ? EIO : 0);
    CGT_IO_END;
  }
  return r;
}

/* files the C library opens with its own open: temporary ones */
static FILE *cgt_io_after_tmpfile(FILE *fp) {
  if (!cgt_io_on()) return fp;
  CGT_IO_BEGIN;
  char dir[CGT_IO_ADDR] = "", link[40] = "/proc/self/fd/";
  int fd = fp ? fileno(fp) : -1;
  if (fd >= 0) {
    cgt_io_num(link, strlen(link), sizeof link, (unsigned)fd);
    ssize_t n = readlink(link, dir, sizeof dir - 1);
    dir[n > 0 ? n : 0] = 0;
    char *slash = strrchr(dir, '/'); /* "/tmp/#1234 (deleted)": its folder */
    if (slash) *(slash == dir ? slash + 1 : slash) = 0;
  }
  cgt_io_opened_temp(fd, AT_FDCWD, dir[0] ? dir : P_tmpdir, 3, !fp);
  CGT_IO_END;
  return fp;
}

CGT_IO_WRAP FILE *tmpfile(void) { return cgt_io_after_tmpfile(real_tmpfile()()); }

/* mkstemp and the like: the name they made is in the template */
static int cgt_io_after_mkstemp(int fd, const char *tmpl) {
  if (!cgt_io_on()) return fd;
  CGT_IO_BEGIN;
  cgt_io_opened(fd, AT_FDCWD, tmpl, 3, fd < 0);
  CGT_IO_END;
  return fd;
}

CGT_IO_WRAP int mkstemp(char *tmpl) { return cgt_io_after_mkstemp(real_mkstemp()(tmpl), tmpl); }
CGT_IO_WRAP int mkostemp(char *tmpl, int flags) { return cgt_io_after_mkstemp(real_mkostemp()(tmpl, flags), tmpl); }
CGT_IO_WRAP int mkstemps(char *tmpl, int suffix) { return cgt_io_after_mkstemp(real_mkstemps()(tmpl, suffix), tmpl); }
CGT_IO_WRAP int mkostemps(char *tmpl, int suffix, int flags) { return cgt_io_after_mkstemp(real_mkostemps()(tmpl, suffix, flags), tmpl); }

#ifdef __GLIBC__
CGT_IO_WRAP int open64(const char *path, int flags, ...) {
  CGT_OPEN_MODE(flags)
  if (t_io_resolving) return (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode);
  return cgt_io_after_open(real_open64()(path, flags, mode), AT_FDCWD, path, flags);
}

CGT_IO_WRAP int openat64(int dirfd, const char *path, int flags, ...) {
  CGT_OPEN_MODE(flags)
  if (t_io_resolving) return (int)syscall(SYS_openat, dirfd, path, flags, mode);
  return cgt_io_after_open(real_openat64()(dirfd, path, flags, mode), dirfd, path, flags);
}

CGT_IO_WRAP int creat64(const char *path, mode_t mode) {
  return cgt_io_after_open(real_creat64()(path, mode), AT_FDCWD, path, O_CREAT | O_WRONLY | O_TRUNC);
}

CGT_IO_WRAP int __open_2(const char *path, int flags) { return cgt_io_after_open(real___open_2()(path, flags), AT_FDCWD, path, flags); }
CGT_IO_WRAP int __open64_2(const char *path, int flags) { return cgt_io_after_open(real___open64_2()(path, flags), AT_FDCWD, path, flags); }
CGT_IO_WRAP int __openat_2(int dirfd, const char *path, int flags) { return cgt_io_after_open(real___openat_2()(dirfd, path, flags), dirfd, path, flags); }
CGT_IO_WRAP int __openat64_2(int dirfd, const char *path, int flags) {
  return cgt_io_after_open(real___openat64_2()(dirfd, path, flags), dirfd, path, flags);
}

CGT_IO_WRAP FILE *fopen64(const char *path, const char *mode) { return cgt_io_after_fopen(real_fopen64()(path, mode), path, mode); }

CGT_IO_WRAP FILE *freopen64(const char *path, const char *mode, FILE *fp) {
  cgt_io_forget(fp);
  FILE *r = real_freopen64()(path, mode, fp);
  return path ? cgt_io_after_fopen(r, path, mode) : r;
}

CGT_IO_WRAP ssize_t __getdelim(char **line, size_t *cap, int delim, FILE *fp) {
  ssize_t r = real___getdelim()(line, cap, delim, fp);
  if (r > 0 && cgt_io_on()) cgt_io_moved_file(fp, 1, r, 0);
  return r;
}

CGT_IO_WRAP size_t __fread_chk(void *p, size_t plen, size_t size, size_t n, FILE *fp) {
  size_t r = real___fread_chk()(p, plen, size, n, fp);
  if (cgt_io_on()) cgt_io_moved_file(fp, 1, (ssize_t)(r * size), 0);
  return r;
}

CGT_IO_WRAP char *__fgets_chk(char *s, size_t size, int n, FILE *fp) {
  char *r = real___fgets_chk()(s, size, n, fp);
  if (r && cgt_io_on()) cgt_io_moved_file(fp, 1, (ssize_t)strlen(r), 0);
  return r;
}

CGT_IO_WRAP int __vfprintf_chk(FILE *fp, int flag, const char *fmt, va_list ap) {
  int r = real___vfprintf_chk()(fp, flag, fmt, ap);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP int __fprintf_chk(FILE *fp, int flag, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int r = real___vfprintf_chk()(fp, flag, fmt, ap);
  va_end(ap);
  if (cgt_io_on()) cgt_io_moved_file(fp, 0, r, r < 0);
  return r;
}

CGT_IO_PUTC(_IO_putc)
CGT_IO_GETC(_IO_getc)
CGT_IO_VSCAN(__isoc99_vfscanf, real___isoc99_vfscanf)
CGT_IO_SCAN(__isoc99_fscanf, real___isoc99_vfscanf)
CGT_IO_VSCAN(__isoc23_vfscanf, real___isoc23_vfscanf)
CGT_IO_SCAN(__isoc23_fscanf, real___isoc23_vfscanf)
CGT_IO_VSCAN_IN(__isoc99_vscanf, real___isoc99_vscanf)
CGT_IO_SCAN_IN(__isoc99_scanf, real___isoc99_vscanf)
CGT_IO_VSCAN_IN(__isoc23_vscanf, real___isoc23_vscanf)
CGT_IO_SCAN_IN(__isoc23_scanf, real___isoc23_vscanf)

CGT_IO_WRAP int __vprintf_chk(int flag, const char *fmt, va_list ap) {
  int r = real___vprintf_chk()(flag, fmt, ap);
  if (cgt_io_on()) cgt_io_moved_file(stdout, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP int __printf_chk(int flag, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int r = real___vprintf_chk()(flag, fmt, ap);
  va_end(ap);
  if (cgt_io_on()) cgt_io_moved_file(stdout, 0, r, r < 0);
  return r;
}

CGT_IO_WRAP int __vdprintf_chk(int fd, int flag, const char *fmt, va_list ap) {
  int r = real___vdprintf_chk()(fd, flag, fmt, ap);
  if (cgt_io_on()) {
    CGT_IO_BEGIN;
    cgt_io_moved(fd, 0, r, r < 0 ? EIO : 0);
    CGT_IO_END;
  }
  return r;
}

CGT_IO_WRAP int __dprintf_chk(int fd, int flag, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int r = real___vdprintf_chk()(fd, flag, fmt, ap);
  va_end(ap);
  if (cgt_io_on()) {
    CGT_IO_BEGIN;
    cgt_io_moved(fd, 0, r, r < 0 ? EIO : 0);
    CGT_IO_END;
  }
  return r;
}

CGT_IO_WRAP FILE *tmpfile64(void) { return cgt_io_after_tmpfile(real_tmpfile64()()); }
CGT_IO_WRAP int mkstemp64(char *tmpl) { return cgt_io_after_mkstemp(real_mkstemp64()(tmpl), tmpl); }
CGT_IO_WRAP int mkostemp64(char *tmpl, int flags) { return cgt_io_after_mkstemp(real_mkostemp64()(tmpl, flags), tmpl); }
CGT_IO_WRAP int mkstemps64(char *tmpl, int suffix) { return cgt_io_after_mkstemp(real_mkstemps64()(tmpl, suffix), tmpl); }
CGT_IO_WRAP int mkostemps64(char *tmpl, int suffix, int flags) { return cgt_io_after_mkstemp(real_mkostemps64()(tmpl, suffix, flags), tmpl); }
#endif /* __GLIBC__ */
#endif /* CGT_IO_FILES */

#ifdef __GLIBC__
CGT_IO_WRAP ssize_t pread64(int fd, void *buf, size_t n, off_t off) {
  ssize_t r = real_pread64()(fd, buf, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pwrite64(int fd, const void *buf, size_t n, off_t off) {
  ssize_t r = real_pwrite64()(fd, buf, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t sendfile64(int out, int in, off_t *off, size_t n) {
  ssize_t r = real_sendfile64()(out, in, off, n);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_sent_file(out, in, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t __read_chk(int fd, void *buf, size_t n, size_t buflen) {
  ssize_t r = real___read_chk()(fd, buf, n, buflen);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t __pread_chk(int fd, void *buf, size_t n, off_t off, size_t buflen) {
  ssize_t r = real___pread_chk()(fd, buf, n, off, buflen);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t __pread64_chk(int fd, void *buf, size_t n, off_t off, size_t buflen) {
  ssize_t r = real___pread64_chk()(fd, buf, n, off, buflen);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t __recv_chk(int fd, void *buf, size_t n, size_t buflen, int flags) {
  ssize_t r = real___recv_chk()(fd, buf, n, buflen, flags);
  if (cgt_io_looks(flags, r) || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t __recvfrom_chk(int fd, void *buf, size_t n, size_t buflen, int flags, struct sockaddr *sa, socklen_t *len) {
  socklen_t room = sa && cgt_io_from(fd) && cgt_io_reads(len, sizeof *len) ? *len : 0;
  ssize_t r = real___recvfrom_chk()(fd, buf, n, buflen, flags, sa, len);
  if (cgt_io_looks(flags, r) || !cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_received(fd, sa, room, room ? *len : 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t preadv64(int fd, const struct iovec *v, int n, off64_t off) {
  ssize_t r = real_preadv64()(fd, v, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pwritev64(int fd, const struct iovec *v, int n, off64_t off) {
  ssize_t r = real_pwritev64()(fd, v, n, off);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t preadv2(int fd, const struct iovec *v, int n, off_t off, int flags) {
  ssize_t r = real_preadv2()(fd, v, n, off, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pwritev2(int fd, const struct iovec *v, int n, off_t off, int flags) {
  ssize_t r = real_pwritev2()(fd, v, n, off, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t preadv64v2(int fd, const struct iovec *v, int n, off64_t off, int flags) {
  ssize_t r = real_preadv64v2()(fd, v, n, off, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 1, r, cgt_e_);
  CGT_IO_END;
  return r;
}

CGT_IO_WRAP ssize_t pwritev64v2(int fd, const struct iovec *v, int n, off64_t off, int flags) {
  ssize_t r = real_pwritev64v2()(fd, v, n, off, flags);
  if (!cgt_io_on()) return r;
  CGT_IO_BEGIN;
  cgt_io_moved(fd, 0, r, cgt_e_);
  CGT_IO_END;
  return r;
}
#endif /* __GLIBC__ */

/* the standard streams the program was started with (a terminal, a pipe or socket pair Run & Trace reads its output
   from, a file the shell redirected it to) are where it was told to talk, not files or sockets it uses: not followed,
   until the program opens them again itself (freopen, dup2 of a file it opened) */
static void cgt_io_std(void) {
  for (int fd = 0; fd <= 2; fd++) cgt_io_note(fd, FD_OTHER, -1);
}

/* A forked child: what its parent counted is its parent's, and the lock may be held by a thread it does not have. The
   counts are emptied when it first counts itself: one that goes on as another program never does. */
static void cgt_io_child(void) {
  if (!t_io_lk) __atomic_store_n(&g_io_lk, 0, __ATOMIC_RELEASE);
  g_io_stale = 1;
}

/* What the parent knew of the descriptors stays known, they are the same ones: a connection it accepted is one the child
   serves (which could not be told from the socket), and the names it looked up are what the addresses are called. */
static void cgt_io_fresh(void) {
  if (!cgt_io_lock()) return;
  if (g_io_stale) {
    for (unsigned i = 0; i < CGT_IO_ROWS; i++)
      if (g_io_key[i]) g_io_key[i] = g_io_n[i] = g_io_bytes[i] = g_io_err[i] = g_io_first[i] = g_io_last[i] = 0;
    g_io_lost = 0;
    /* its parent's connections go on where they are */
    for (int c = cgt_io_conns() - 1; c >= 0; c--) {
      cgt_io_conn *p = &g_io_conn[c];
      p->fid = -2;
      p->lk = 0;
      for (int in = 0; in < 2; in++) {
        p->from[in] = p->at[in];
        p->head[in] = p->tail[in] = 0;
      }
    }
    g_io_nflows = 0;
    __atomic_store_n(&g_io_stale, 0, __ATOMIC_RELEASE);
  }
  cgt_io_unlock();
}

/* -- the record --------------------------------------------------------------------------------------------------- */

/* the machine's own addresses (not loopback, not link-local): how other processes of a Compose project reach it */
static void cgt_io_find_ips(void) {
  struct ifaddrs *list = 0;
  size_t o = 0;
  g_io_ips[0] = 0;
  if (getifaddrs(&list) != 0) return;
  for (struct ifaddrs *a = list; a; a = a->ifa_next) {
    if (!a->ifa_addr || (a->ifa_addr->sa_family != AF_INET && a->ifa_addr->sa_family != AF_INET6)) continue;
    char addr[CGT_IO_ADDR], ip[CGT_IO_IP];
    socklen_t len = a->ifa_addr->sa_family == AF_INET ? sizeof(struct sockaddr_in) : sizeof(struct sockaddr_in6);
    if (!cgt_io_text(a->ifa_addr, len, addr, ip) || !ip[0] || !strncmp(ip, "127.", 4) || !strcmp(ip, "::1") || !strncmp(ip, "fe80:", 5)) continue;
    if (o + strlen(ip) + 4 >= sizeof g_io_ips) break;
    o += (size_t)snprintf(g_io_ips + o, sizeof g_io_ips - o, "%s\"%s\"", o ? "," : "", ip);
  }
  freeifaddrs(list);
}

#ifdef CGT_IO_STANDALONE
/* the Python tracer writes the record itself: into memory for it (cgio_dump), with the C library's streams */
typedef FILE cgt_file;
#define cgt_fprintf fprintf
#define cgt_fputs(out, s) fputs((s), (out))
#define cgt_fputc(out, c) fputc((c), (out))
#endif

static void cgt_io_put_str(cgt_file *out, const char *s) {
  cgt_fputc(out, '"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') cgt_fputc(out, '\\');
    if (c >= 0x20) cgt_fputc(out, (char)c);
    else cgt_fprintf(out, "\\u%04x", c);
  }
  cgt_fputc(out, '"');
}

/* a row's endpoint */
static unsigned cgt_io_key_ep(uint64_t k) { return (unsigned)(k >> 1) & 0xFFFF; }

/* the connections this process used and the order of their bytes (`number`: the endpoints' places in "eps", + 1) */
static void cgt_io_write_conns(cgt_file *out, const uint16_t *number, int neps) {
  static uint16_t place[CGT_IO_CONNS]; /* each connection's place in "conns", + 1 */
  int conns = cgt_io_conns(), told = 0;
  cgt_fputs(out, ",\"conns\":[");
  for (int c = 0; c < conns; c++) {
    cgt_io_conn *p = &g_io_conn[c];
    int fid = __atomic_load_n(&p->fid, __ATOMIC_ACQUIRE);
    place[c] = 0;
    if ((fid == -2 && !p->head[0] && !p->head[1]) || p->ep >= neps || !number[p->ep]) continue;
    place[c] = (uint16_t)++told;
    cgt_fprintf(out, "%s[%d,\"%s\",\"%s\",%llu,%llu,%u,%d,%d,%llu]", told > 1 ? "," : "", number[p->ep] - 1, p->own, p->other, p->from[0], p->from[1],
            p->flags, fid, fid == -2 ? 0 : p->th, p->t ? p->t - 1 : 0);
  }
  cgt_fputs(out, "],\"flow\":[");
  int one = 1;
  for (int c = 0; c < conns; c++) {
    if (!place[c]) continue;
    for (int in = 0; in < 2; in++)
      for (int i = g_io_conn[c].head[in]; i; i = g_io_flow[i - 1].next) {
        const cgt_io_flow *f = &g_io_flow[i - 1];
        cgt_fprintf(out, "%s[%d,%d,%d,%d,%llu,%llu,%llu,%llu]", one ? "" : ",", place[c] - 1, in, f->fid, f->th, f->n, f->bytes, f->first - 1, f->last - 1);
        one = 0;
      }
  }
  cgt_fputc(out, ']');
}

/* `begin`, then the endpoints the rows are about and the rows, as JSON members ("eps":[…],"rows":[…],"conns":[…],"flow":[…],
   "ips":[…],"lost":n);
   0, and nothing written, when nothing was seen. (There may be other endpoints: what a forked child has from its parent
   and did not use.) */
static int cgt_io_write(cgt_file *out, const char *begin) {
  static uint16_t number[CGT_IO_EPS]; /* each endpoint's place in "eps", + 1 */
  if (g_io_stale) return 0; /* the parent's */
  int locked = cgt_io_lock();
  int neps = __atomic_load_n(&g_io_neps, __ATOMIC_ACQUIRE), used = 0;
  for (int i = 0; i < neps; i++) number[i] = 0;
  for (unsigned i = 0; i < CGT_IO_ROWS; i++) {
    uint64_t k = __atomic_load_n(&g_io_key[i], __ATOMIC_RELAXED);
    if (k && cgt_io_key_ep(k) < (unsigned)neps) number[cgt_io_key_ep(k)] = 1;
  }
  for (int i = 0; i < neps; i++)
    if (number[i]) number[i] = (uint16_t)++used;
  if (!used && !g_io_lost) {
    if (locked) cgt_io_unlock();
    return 0;
  }
  cgt_fputs(out, begin);
  cgt_fputs(out, "\"eps\":[");
  for (int i = 0; i < neps; i++) {
    if (!number[i]) continue;
    const cgt_io_ep *p = &g_io_ep[i];
    cgt_fprintf(out, "%s[\"%s\",\"%s\",", number[i] > 1 ? "," : "", cgt_io_kindname(p->kind), cgt_io_rolename[p->role]);
    cgt_io_put_str(out, p->addr);
    cgt_fputc(out, ',');
    cgt_io_put_str(out, p->host);
    cgt_fputc(out, ',');
    cgt_io_put_str(out, p->local);
    cgt_fputc(out, ',');
    cgt_io_put_str(out, p->peer);
    cgt_fprintf(out, ",\"%s\"]", p->role != ROLE_FILE ? "" : p->mode == 3 ? "rw" : p->mode == 2 ? "w" : "r");
  }
  if (locked) cgt_io_unlock();
  cgt_fputs(out, "],\"rows\":[");
  int one = 1;
  for (unsigned i = 0; i < CGT_IO_ROWS; i++) {
    uint64_t k = __atomic_load_n(&g_io_key[i], __ATOMIC_RELAXED);
    if (!k) continue;
    long long fid = (long long)(k >> 37) - 1;
    unsigned th = (unsigned)(k >> 21) & 0xFFFF, op = (unsigned)(k >> 17) & 0xF, ep = cgt_io_key_ep(k);
    if (ep >= (unsigned)neps || !number[ep]) continue; /* begun meanwhile, by a thread still running */
    ep = number[ep] - 1u;
    unsigned long long first = g_io_first[i], last = g_io_last[i];
    cgt_fprintf(out, "%s[%lld,%u,\"%s\",%u,%llu,%llu,%llu,%llu,%llu]", one ? "" : ",", fid, th, cgt_io_opname[op], ep, g_io_n[i], g_io_bytes[i],
            first ? first - 1 : 0, last ? last - 1 : 0, g_io_err[i]);
    one = 0;
  }
  cgt_fputc(out, ']');
  cgt_io_write_conns(out, number, neps);
  cgt_fprintf(out, ",\"ips\":[%s],\"lost\":%llu", g_io_ips, g_io_lost);
  return 1;
}

#ifndef CGT_IO_STANDALONE
/* -- in the program: started with the tracer, written with its profile ---------------------------------------------- */

static void cgt_io_init(void) {
  const char *v = getenv("CODE_GRAPH_IO");
  g_io_off = v && (*v == '0' || *v == 'f' || *v == 'o');
  if (g_io_off) return;
  cgt_io_find_ips();
  cgt_io_std();
}

/* the tracer's own file: never counted */
static void cgt_io_untrack(int fd) { cgt_io_set(fd, FD_OTHER, -1); }

static void cgt_io_record(cgt_file *out) {
  if (!g_io_off && cgt_io_write(out, "{\"k\":\"io\",")) cgt_fputs(out, "}\n");
}

#else
/* -- libcg_io.so: started by the Python tracer (runtime/python/cg_tracer.py) ---------------------------------------- */

/* what the tracer calls through ctypes (cg_tracer.py, _Io), the library's whole interface */
CGT_IO_API int cgio_start(long long t0, int values);
CGT_IO_API void cgio_shift(long long ns);
CGT_IO_API int *cgio_slot(int th);
CGT_IO_API char *cgio_dump(void);
CGT_IO_API void cgio_free(char *p);
CGT_IO_API void cgio_quiet(int fd, int dirs);
CGT_IO_API void cgio_moved(int fd, int in, long long n);
CGT_IO_API void cgio_reset(long long t0);
CGT_IO_API void cgio_keep(int file, int fd);

/* capture sockets from now on, on the tracer's clock (CLOCK_MONOTONIC at its time 0); 0 when the program has the
   whole C/C++ runtime already (it counts for itself) or capture is off */
CGT_IO_API int cgio_start(long long t0, int values) {
  if (dlsym(RTLD_DEFAULT, "cgt_enter")) return 0;
  const char *v = getenv("CODE_GRAPH_IO");
  if (v && (*v == '0' || *v == 'f' || *v == 'o')) return 0;
  g_io_pid = (int)getpid();
  g_io_t0 = (uint64_t)t0;
  g_values = values;
  cgt_io_find_ips();
  cgt_io_std();
  g_on = 1;
  return 1;
}

/* the tracer's clock moved on by `ns` while the program was stopped at a hook (see cg_hook.c): later times move back */
CGT_IO_API void cgio_shift(long long ns) {
  if (ns > 0) __atomic_add_fetch(&g_io_t0, (uint64_t)ns, __ATOMIC_RELAXED);
}

/* this thread is the tracer's thread `th`: where it writes the function running now (its fid, -1 none) */
CGT_IO_API int *cgio_slot(int th) {
  t_th = th;
  return &t_cur;
}

/* what was seen, as the io record's JSON members (malloc'd; cgio_free), capture stopped; NULL when nothing */
CGT_IO_API char *cgio_dump(void) {
  g_on = 0;
  char *buf = 0;
  size_t len = 0;
  FILE *m = open_memstream(&buf, &len);
  if (!m) return 0;
  int any = cgt_io_write(m, "");
  fclose(m);
  if (!any) {
    free(buf);
    return 0;
  }
  return buf;
}

CGT_IO_API void cgio_free(char *p) { free(p); }

/* the reads (dirs 1), writes (2) or both (3) of descriptor fd are counted by the tracer where the program meets the
   data (asyncio: see _Io.patch_asyncio in cg_tracer.py), not when the descriptor moves them; 0: by the descriptor again */
CGT_IO_API void cgio_quiet(int fd, int dirs) {
  if (fd >= 0 && fd < CGT_IO_SFDS) __atomic_store_n(&g_io_quiet[fd], (unsigned char)dirs, __ATOMIC_RELAXED);
}

/* ... and here they are: n bytes read (in 1) or written (0) through fd, on its endpoint, for the function running now;
   in + 2: counted decrypted, where the other end of the connection counts what goes over the wire */
CGT_IO_API void cgio_moved(int fd, int in, long long n) {
  if (!g_on || fd < 0) return;
  int e = errno, conn = cgt_io_conn_of(fd);
  if (conn && (in & 2)) __atomic_fetch_or(&g_io_conn[conn - 1].flags, (unsigned)CONN_PLAIN << (in & 1), __ATOMIC_RELAXED);
  in &= 1;
  t_io_loud = 1;
  cgt_io_moved(fd, in, (ssize_t)n, 0);
  t_io_loud = 0;
  errno = e;
}

/* the descriptor of the tracer's own file (-1: none any more): not the program's to close */
CGT_IO_API void cgio_keep(int file, int fd) { g_io_keep[file & 1] = fd; }

/* a forked child counts for itself, from its own time 0 */
CGT_IO_API void cgio_reset(long long t0) {
  g_io_pid = (int)getpid();
  cgt_io_child();
  g_io_t0 = (uint64_t)t0;
}
#endif
#endif /* __linux__ */
