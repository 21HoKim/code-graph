/*
 * CodeGraph runtime: hooks that stop a C/C++ program at a function or at one caller → callee call, included by
 * cg_trace.c (it shares that file's thread state, clock and output).
 *
 *   CODE_GRAPH_CONTROL   a folder the viewer shares with the program. The viewer writes `control` there (written
 *                        whole and renamed into place); the program reads it every 50 ms and writes what its
 *                        threads do to `ev-<process>.jsonl` beside it. Without it nothing here runs.
 *
 * The control file (src/core/runtime/hooks.ts `controlText` writes it, the Python tracer reads the same):
 *
 *   cgc 1 <seq>                      first line; seq changes with every write
 *   hold 0|1                         1: every thread stops at its next probe (another process is stopped)
 *   run <n>                          resumes so far: a new one ends every "one step" still going
 *   go <process> <pause> 0|1         the pause may go on (1: one step: stop again at the thread's next call)
 *   hook <id> c <callee> <caller> <condition>     C/C++: function ids; caller -1 = any; condition in postfix
 *   hook <id> py …                   Python's (ignored here)
 *
 * Conditions are postfix tokens (src/core/runtime/hooks.ts `parseCondition`): `a:name` an argument, `n:1.5` a
 * number, `s:te%20xt` a string (percent-encoded), `b:1`/`b:0`, `nil`, then `len ! && || == != < <= > >= has`.
 * They are evaluated on the arguments as the trace records them (a string's first 255 bytes, a container's size),
 * with the same rules as hooks.ts `evalCondition` and the Python tracer.
 *
 * A thread stops in `cgt_at`, once its call's arguments are in, at a hooked function whose condition holds (and
 * whose caller is the hook's, for a call), and waits until the viewer lets that pause go. While one is stopped, the
 * process is stopped: every other thread stops at its next probe (a call or a return; one blocked in a system call
 * or busy in untraced code goes on until it reaches one), and the process's clock stands still, so the time spent
 * stopped is in no call's time. "One step" lets one thread go to its next call, the others staying stopped.
 */
#ifdef __linux__
#include <sys/prctl.h>
#endif

#define CGT_HOOKS 256
#define CGT_HOOK_TOKS 48
#define CGT_RELEASES 512
#define CGT_CTL_MAX (256 * 1024)

enum { CGT_WHY_HOOK, CGT_WHY_STEP, CGT_WHY_HOLD };
enum { CGT_AT_CALL, CGT_AT_ENTER, CGT_AT_LEAVE };

typedef struct {
  char id[32];
  unsigned callee;
  long long caller; /* -1: any caller */
  int ntok;
  const char *tok[CGT_HOOK_TOKS];
} cgt_hook;

typedef struct {
  unsigned id;
  int step;
} cgt_release;

typedef struct {
  char *text; /* the control file's text: the hooks' tokens point into it */
  int nhooks;
  cgt_hook hooks[CGT_HOOKS];
  int nrel;
  cgt_release rel[CGT_RELEASES];
} cgt_ctl;

static pthread_mutex_t g_pmu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_pcv = PTHREAD_COND_INITIALIZER;
static char g_ctl_dir[900];
static char g_tok[40];       /* this process, as the control file and the viewer name it */
static volatile int g_ctl;   /* a control file was read: hooks may stop threads */
static cgt_ctl *g_ctlv;      /* the control file in force (under g_pmu) */
static unsigned long long g_ctl_seq = ~0ull;
static int g_hold_ext;       /* the viewer: another process is stopped */
static long long g_runs = -1; /* resumes so far (the control file's "run") */
static unsigned g_pseq;      /* pauses so far */
static int g_npaused, g_nstep; /* threads stopped now; stepping now */
/* The pauses threads wait in now (under g_pmu). Whether the process is stopped is decided from them and the control
   file in force, not from the threads still waiting: a pause the viewer let go stops nothing from that moment on, before
   its thread wakes (or a thread let go with it would stop again at its next probe). */
typedef struct {
  unsigned id;
  int origin; /* a hook's or a step's: the others hold for it */
} cgt_waiting;
#define CGT_WAITING 1024
static cgt_waiting g_wait[CGT_WAITING];
static int g_nwait, g_wait_over; /* in the table; past it (their pauses count as never let go) */
static unsigned g_stepgen = 1; /* a resume ends the steps of an older generation */
static cgt_file g_ev; /* the events file (under g_pmu) */
static unsigned long long g_held_ns; /* time stopped, taken out of the clock */
static unsigned g_held_n;
static uint64_t g_frz_raw;
#ifdef __linux__
static int g_ptracer;
#endif

static int cgt_released(unsigned id);

/* under g_pmu: of the pauses waiting, those not let go, those of them a hook or a step made, and those let go for a step */
static void cgt_waits(int *held, int *origins, int *steps) {
  *held = *origins = g_wait_over;
  *steps = 0;
  for (int i = 0; i < g_nwait; i++) {
    int r = cgt_released(g_wait[i].id);
    if (r == 0) {
      ++*held;
      if (g_wait[i].origin) ++*origins;
    } else if (r == 2)
      ++*steps;
  }
}

/* the clock goes on from where it stood still */
static void cgt_clock_go(void) {
  if (!__atomic_load_n(&g_frz, __ATOMIC_RELAXED)) return;
  uint64_t d = cgt_raw_now() - g_frz_raw;
  __atomic_store_n(&g_t0, __atomic_load_n(&g_t0, __ATOMIC_RELAXED) + d, __ATOMIC_RELAXED);
  __atomic_store_n(&g_frz, 0, __ATOMIC_RELEASE);
  g_held_ns += d;
  g_held_n++;
}

/* under g_pmu: stopped while a thread waits and none is stepping (once the trace ends, no more: cgt_end_begin) */
static void cgt_freeze_update(void) {
  if (g_end) return;
  int held, origins, steps;
  cgt_waits(&held, &origins, &steps);
  int want = held > 0 && g_nstep + steps == 0;
  if (want && !__atomic_load_n(&g_frz, __ATOMIC_RELAXED)) {
    g_frz_raw = cgt_raw_now();
    g_frz_at = g_frz_raw - __atomic_load_n(&g_t0, __ATOMIC_RELAXED);
    __atomic_store_n(&g_frz, 1, __ATOMIC_RELEASE);
  } else if (!want)
    cgt_clock_go();
}

/* under g_pmu: the process is stopped while a hook or a step holds one of its threads, a thread steps (or is let go to
   step), or the viewer says so; the threads holding for it go once it is not */
static void cgt_stop_update(void) {
  if (g_end) return;
  int held, origins, steps;
  cgt_waits(&held, &origins, &steps);
  int was = g_stop;
  g_stop = g_ctl && (g_hold_ext || origins > 0 || g_nstep + steps > 0);
  if (was && !g_stop) pthread_cond_broadcast(&g_pcv);
}

/* -- the events file ------------------------------------------------------------------------------------------- */

static void cgt_ev_str(const char *s, size_t max) {
  char tmp[2400];
  cgt_str(tmp, sizeof tmp, s ? s : "", max);
  cgt_fputs(&g_ev, tmp);
}

static int cgt_ev_open(void) {
  if (g_ev.open) return 1;
  char p[1000];
  snprintf(p, sizeof p, "%s/ev-%s.jsonl", g_ctl_dir, g_tok);
  if (!cgt_fopen(&g_ev, open(p, O_WRONLY | O_CREAT | O_APPEND | CGT_NOT_PASSED_ON, 0666))) return 0;
  char exe[128], path[1024];
  cgt_exe_name(exe, sizeof exe);
  cgt_exe_path(path, sizeof path);
  const char *svc = getenv("CODE_GRAPH_SERVICE");
  cgt_fprintf(&g_ev, "{\"k\":\"hello\",\"tok\":\"%s\",\"pid\":%d,\"lang\":\"%s\",\"exe\":", g_tok, (int)getpid(),
#ifdef CGT_LANG_CPP
          "cpp"
#else
          "c"
#endif
  );
  cgt_ev_str(exe, 120);
  cgt_fputs(&g_ev, ",\"path\":");
  cgt_ev_str(path, sizeof path);
  cgt_fputs(&g_ev, ",\"svc\":");
  cgt_ev_str(svc, 120);
  cgt_fputs(&g_ev, "}\n");
  return 1;
}

/* an argument as the trace writes it: [name, kind, text, identity?, size?] */
static void cgt_ev_arg(const cgt_av *a) {
  char tmp[600];
  cgt_str(tmp, sizeof tmp, a->name, 60);
  cgt_fprintf(&g_ev, "[%s,", tmp);
  switch (a->kind) {
  case 'i': cgt_fprintf(&g_ev, "\"i\",\"%lld\"]", a->i); break;
  case 'u': cgt_fprintf(&g_ev, "\"i\",\"%llu\"]", a->u); break;
  case 'd': cgt_fprintf(&g_ev, "\"d\",\"%.6g\"]", a->d); break;
  case 'b': cgt_fprintf(&g_ev, "\"b\",\"%s\"]", a->i ? "true" : "false"); break;
  case 's':
    cgt_str(tmp, sizeof tmp, a->s, 120);
    cgt_fprintf(&g_ev, "\"s\",%s,\"" CGT_PTR "\"]", tmp, CGT_P(a->p));
    break;
  case 'p': cgt_fprintf(&g_ev, "\"o\",\"" CGT_PTR "\",\"" CGT_PTR "\"]", CGT_P(a->p), CGT_P(a->p)); break;
  case 'c': cgt_fprintf(&g_ev, "\"c\",\"size %llu\",\"" CGT_PTR "\",%llu]", a->size, CGT_P(a->p), a->size); break;
  case 'n': cgt_fputs(&g_ev, a->i ? "\"n\",\"NULL\"]" : "\"n\",\"null\"]"); break;
  default: cgt_fputs(&g_ev, "\"o\",\"{\xe2\x80\xa6}\"]"); break;
  }
}

static const char *const cgt_why_names[] = {"hook", "step", "hold"};
static const char *const cgt_at_names[] = {"call", "enter", "leave"};

static void cgt_ev_pause(cgt_ts *ts, unsigned id, int why, const char *hook, unsigned fid, int at, int args) {
  if (!cgt_ev_open()) return;
  int d = ts->depth < CGT_DEPTH ? ts->depth : CGT_DEPTH;
  cgt_fprintf(&g_ev, "{\"k\":\"pause\",\"id\":%u,\"t\":%llu,\"th\":%d,\"tid\":%d,\"name\":", id, (unsigned long long)cgt_now(), ts->id, ts->tid);
  cgt_ev_str(ts->name, 60);
  cgt_fprintf(&g_ev, ",\"why\":\"%s\",\"at\":\"%s\",\"fid\":%u", cgt_why_names[why], cgt_at_names[at], fid);
  if (hook) {
    cgt_fputs(&g_ev, ",\"hook\":");
    cgt_ev_str(hook, 30);
  }
  cgt_fputs(&g_ev, ",\"stack\":[");
  for (int j = 0; j < d; j++) cgt_fprintf(&g_ev, "%s%u", j ? "," : "", ts->stack[j]);
  cgt_fputc(&g_ev, ']');
  if (args) {
    cgt_fputs(&g_ev, ",\"args\":[");
    for (int j = 0; j < ts->nav; j++) {
      if (j) cgt_fputc(&g_ev, ',');
      cgt_ev_arg(&ts->av[j]);
    }
    cgt_fputc(&g_ev, ']');
  }
  cgt_fputs(&g_ev, "}\n");
  cgt_fflush(&g_ev);
}

static void cgt_ev_go(unsigned id, int step) {
  if (!g_ev.open) return;
  cgt_fprintf(&g_ev, "{\"k\":\"go\",\"id\":%u,\"t\":%llu%s}\n", id, (unsigned long long)cgt_now(), step ? ",\"step\":true" : "");
  cgt_fflush(&g_ev);
}

/* -- conditions ------------------------------------------------------------------------------------------------- */

typedef struct {
  long double x;
  const char *s;
  char t;        /* n nil · x number · b bool · s string · c container · p pointer · o object */
  char own[256]; /* a string literal, decoded */
} cgt_val;

static int cgt_truthy(const cgt_val *v) {
  switch (v->t) {
  case 'n': return 0;
  case 'x':
  case 'b': return v->x != 0;
  case 's': return v->s[0] != 0;
  case 'c': return v->x > 0;
  default: return 1;
  }
}

static void cgt_val_of(cgt_val *v, const cgt_av *a) {
  v->s = "";
  switch (a ? a->kind : 'n') {
  case 'i': v->t = 'x', v->x = (long double)a->i; break;
  case 'u': v->t = 'x', v->x = (long double)a->u; break;
  case 'd': v->t = 'x', v->x = (long double)a->d; break;
  case 'b': v->t = 'b', v->x = a->i ? 1 : 0; break;
  case 's': v->t = 's', v->s = a->s; break;
  case 'c': v->t = 'c', v->x = (long double)a->size; break;
  case 'p': v->t = 'p', v->x = (long double)(uintptr_t)a->p; break;
  case 'o': v->t = 'o'; break;
  default: v->t = 'n'; break;
  }
}

static int cgt_hex(char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; }

/* a comparison: numbers (and booleans) by value, strings by their bytes, nil equal only to nil; anything else
   is only unequal */
static int cgt_compare(const cgt_val *a, const cgt_val *b, const char *op) {
  int eq = op[0] == '=', ne = op[0] == '!';
  int num = (a->t == 'x' || a->t == 'b') && (b->t == 'x' || b->t == 'b');
  if (num || (a->t == 'p' && b->t == 'p')) {
    if (eq) return a->x == b->x;
    if (ne) return a->x != b->x;
    if (op[0] == '<') return op[1] == '=' ? a->x <= b->x : a->x < b->x;
    return op[1] == '=' ? a->x >= b->x : a->x > b->x;
  }
  if (a->t == 's' && b->t == 's') {
    int c = strcmp(a->s, b->s);
    if (eq) return c == 0;
    if (ne) return c != 0;
    if (op[0] == '<') return op[1] == '=' ? c <= 0 : c < 0;
    return op[1] == '=' ? c >= 0 : c > 0;
  }
  if (a->t == 'n' || b->t == 'n') return eq ? a->t == b->t : ne ? a->t != b->t : 0;
  return ne;
}

static int cgt_eval(const cgt_hook *h, const cgt_ts *ts) {
  if (!h->ntok) return 1;
  cgt_val st[16];
  int n = 0;
  for (int i = 0; i < h->ntok; i++) {
    const char *k = h->tok[i];
    if (k[1] == ':' && (k[0] == 'a' || k[0] == 'n' || k[0] == 's' || k[0] == 'b')) {
      if (n >= 16) return 0;
      cgt_val *v = &st[n++];
      v->s = "";
      if (k[0] == 'a') {
        const cgt_av *a = 0;
        for (int j = 0; j < ts->nav; j++)
          if (strcmp(ts->av[j].name, k + 2) == 0) a = &ts->av[j];
        cgt_val_of(v, a);
      } else if (k[0] == 'n') {
        v->t = 'x';
        v->x = strtold(k + 2, 0);
      } else if (k[0] == 'b') {
        v->t = 'b';
        v->x = k[2] == '1';
      } else {
        size_t o = 0;
        for (const char *p = k + 2; *p && o + 1 < sizeof v->own; p++) {
          if (*p == '%' && cgt_hex(p[1]) >= 0 && cgt_hex(p[2]) >= 0) {
            v->own[o++] = (char)(cgt_hex(p[1]) * 16 + cgt_hex(p[2]));
            p += 2;
          } else
            v->own[o++] = *p;
        }
        v->own[o] = 0;
        v->t = 's';
        v->s = v->own;
      }
      continue;
    }
    if (!strcmp(k, "nil")) {
      if (n >= 16) return 0;
      st[n].t = 'n';
      st[n++].s = "";
      continue;
    }
    if (!strcmp(k, "len") || !strcmp(k, "!")) {
      if (n < 1) return 0;
      cgt_val *v = &st[n - 1];
      if (k[0] == '!') {
        int r = !cgt_truthy(v);
        v->t = 'b', v->x = r;
      } else if (v->t == 's') {
        v->x = (long double)strlen(v->s), v->t = 'x';
      } else if (v->t == 'c') {
        v->t = 'x';
      } else
        v->t = 'n';
      continue;
    }
    if (n < 2) return 0;
    cgt_val *a = &st[n - 2], *b = &st[n - 1];
    int r;
    if (!strcmp(k, "&&")) r = cgt_truthy(a) && cgt_truthy(b);
    else if (!strcmp(k, "||")) r = cgt_truthy(a) || cgt_truthy(b);
    else if (!strcmp(k, "has")) r = a->t == 's' && b->t == 's' && strstr(a->s, b->s) != 0;
    else if (!strcmp(k, "==") || !strcmp(k, "!=") || !strcmp(k, "<") || !strcmp(k, "<=") || !strcmp(k, ">") || !strcmp(k, ">="))
      r = cgt_compare(a, b, k);
    else
      return 0; /* a token this runtime does not know: the hook never stops */
    n--;
    a->t = 'b', a->x = r, a->s = "";
  }
  return n == 1 && cgt_truthy(&st[0]);
}

/* -- the control file ------------------------------------------------------------------------------------------- */

/* splits a line in place into words; returns how many */
static int cgt_words(char *line, char **w, int max) {
  int n = 0;
  for (char *p = line; *p && n < max;) {
    while (*p == ' ') *p++ = 0;
    if (!*p) break;
    w[n++] = p;
    while (*p && *p != ' ') p++;
  }
  return n;
}

static cgt_ctl *cgt_ctl_parse(char *text, unsigned long long *seq, int *hold, long long *runs) {
  cgt_ctl *c = (cgt_ctl *)calloc(1, sizeof(cgt_ctl));
  if (!c) return 0;
  c->text = text;
  *hold = 0;
  *runs = 0;
  char *w[CGT_HOOK_TOKS + 8];
  int line = 0;
  for (char *p = text; p && *p; line++) {
    char *nl = strchr(p, '\n');
    if (nl) *nl = 0;
    int n = cgt_words(p, w, CGT_HOOK_TOKS + 8);
    p = nl ? nl + 1 : 0;
    if (line == 0) {
      if (n < 3 || strcmp(w[0], "cgc") != 0 || strcmp(w[1], "1") != 0) {
        free(c);
        return 0;
      }
      *seq = strtoull(w[2], 0, 10);
      continue;
    }
    if (n == 2 && !strcmp(w[0], "hold")) *hold = w[1][0] == '1';
    else if (n == 2 && !strcmp(w[0], "run")) *runs = strtoll(w[1], 0, 10);
    else if (n == 4 && !strcmp(w[0], "go") && !strcmp(w[1], g_tok) && c->nrel < CGT_RELEASES) {
      c->rel[c->nrel].id = (unsigned)strtoul(w[2], 0, 10);
      c->rel[c->nrel++].step = w[3][0] == '1';
    } else if (n >= 5 && !strcmp(w[0], "hook") && !strcmp(w[2], "c") && c->nhooks < CGT_HOOKS) {
      cgt_hook *h = &c->hooks[c->nhooks];
      snprintf(h->id, sizeof h->id, "%s", w[1]);
      h->callee = (unsigned)strtoul(w[3], 0, 10);
      h->caller = strtoll(w[4], 0, 10);
      if (h->callee >= CGT_NFN) continue;
      h->ntok = 0;
      for (int i = 5; i < n && h->ntok < CGT_HOOK_TOKS; i++) h->tok[h->ntok++] = w[i];
      c->nhooks++;
    }
  }
  return c;
}

static void cgt_ctl_free(cgt_ctl *c) {
  if (!c) return;
  free(c->text);
  free(c);
}

/* no function hooked: a store per flag, as the threads reading them without the lock see them (memset is not for
   volatile memory) */
static void cgt_unhook_all(void) {
  for (size_t i = 0; i < sizeof g_hooked; i++) g_hooked[i] = 0;
}

/* under g_pmu: what this process's threads go by now */
static void cgt_ctl_apply(cgt_ctl *c, int hold, long long runs) {
  cgt_ctl *old = g_ctlv;
  g_ctlv = c;
  cgt_unhook_all();
  if (c)
    for (int i = 0; i < c->nhooks; i++) g_hooked[c->hooks[i].callee] = 1;
  g_hold_ext = hold;
  if (runs > g_runs) {
    if (g_runs >= 0) { /* a resume: every step still going ends */
      g_stepgen++;
      g_nstep = 0;
    }
    g_runs = runs;
  }
  cgt_stop_update();
  cgt_freeze_update();
  pthread_cond_broadcast(&g_pcv);
  cgt_ctl_free(old);
}

/* reads the control file when it changed; 0 when it is gone */
static int cgt_ctl_read(const char *path, int *seen) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return !(*seen && errno == ENOENT); /* gone after it was there: the viewer is done with this run */
  char *text = (char *)malloc(CGT_CTL_MAX + 1);
  size_t len = 0;
  if (text) {
    ssize_t r;
    while (len < CGT_CTL_MAX && (r = read(fd, text + len, CGT_CTL_MAX - len)) > 0) len += (size_t)r;
    text[len] = 0;
  }
  close(fd);
  if (!text) return 1;
  unsigned long long seq = 0;
  int hold;
  long long runs;
  cgt_ctl *c = cgt_ctl_parse(text, &seq, &hold, &runs);
  if (!c) {
    free(text);
    return 1;
  }
  if (*seen && seq == g_ctl_seq) {
    cgt_ctl_free(c);
    return 1;
  }
  *seen = 1;
  pthread_mutex_lock(&g_pmu);
  g_ctl_seq = seq;
  g_ctl = 1;
  cgt_ctl_apply(c, hold, runs);
  pthread_mutex_unlock(&g_pmu);
  return 1;
}

static char g_ctl_path[1000];
static int g_ctl_seen;

static void *cgt_ctl_loop(void *arg) {
  (void)arg;
  t_busy = 1; /* its own reads are not the program's (cg_io.c) */
  struct timespec pause = {0, 50 * 1000 * 1000};
  for (;;) {
    nanosleep(&pause, 0);
    if (!g_on) return 0;
    if (!cgt_ctl_read(g_ctl_path, &g_ctl_seen)) break; /* everyone goes on */
  }
  pthread_mutex_lock(&g_pmu);
  g_ctl = 0;
  cgt_ctl_apply(0, 0, g_runs + 1);
  pthread_mutex_unlock(&g_pmu);
  return 0;
}

#ifndef _WIN32
/* A forked child is a process of its own, without the parent's control thread and the threads it had stopped: no hooks
   there until its own trace begins (cgt_ctl_start). (What the parent had read of the control file is left where it is: the
   heap is not to be touched here.) */
static void cgt_ctl_child(void) {
  static const pthread_mutex_t open = PTHREAD_MUTEX_INITIALIZER;
  static const pthread_cond_t fresh = PTHREAD_COND_INITIALIZER;
  g_pmu = open;
  g_pcv = fresh;
  g_ctl = 0;
  g_stop = 0;
  g_ctlv = 0;
  g_ctl_seen = 0;
  g_ctl_seq = ~0ull;
  g_hold_ext = 0;
  g_runs = -1;
  g_pseq = 0;
  g_npaused = g_nstep = g_nwait = g_wait_over = 0;
  g_held_n = 0;
  g_held_ns = 0;
  cgt_unhook_all();
  __atomic_store_n(&g_frz, 0, __ATOMIC_RELEASE);
}
#endif

static void cgt_ctl_start(void) {
  const char *dir = getenv("CODE_GRAPH_CONTROL");
  if (!g_ctl_dir[0] && dir && strlen(dir) < sizeof g_ctl_dir) snprintf(g_ctl_dir, sizeof g_ctl_dir, "%s", dir);
  if (!g_ctl_dir[0]) return;
  struct timespec wall;
  clock_gettime(CLOCK_REALTIME, &wall);
  snprintf(g_tok, sizeof g_tok, "%d-%llx", (int)getpid(), (unsigned long long)wall.tv_nsec ^ ((unsigned long long)wall.tv_sec << 20));
  /* the hooks as they are when the program starts: its first calls already stop */
  snprintf(g_ctl_path, sizeof g_ctl_path, "%s/control", g_ctl_dir);
  int busy = t_busy;
  t_busy = 1;
  cgt_ctl_read(g_ctl_path, &g_ctl_seen);
  t_busy = busy;
  cgt_own_thread(cgt_ctl_loop);
}

/* -- stopping ---------------------------------------------------------------------------------------------------- */

static int cgt_released(unsigned id) {
  const cgt_ctl *c = g_ctlv;
  if (!c) return 0;
  for (int i = c->nrel - 1; i >= 0; i--)
    if (c->rel[i].id == id) return c->rel[i].step ? 2 : 1;
  return 0;
}

static int cgt_stepping(const cgt_ts *ts) { return ts->step && ts->step == g_stepgen; }

/* The thread stops here until the viewer lets this pause go (a hold: until the process is no longer stopped), or for good
   once the process is asked to end. */
static void cgt_pause(cgt_ts *ts, int why, const char *hook, unsigned fid, int at) {
  if (!cgt_in_on(ts)) return;
  t_busy = 1;
  /* what it wrote so far goes out first (the call line is complete: its arguments are in) */
  cgt_close(ts);
  cgt_flush(ts);
  pthread_mutex_lock(&g_pmu);
  if (cgt_stepping(ts)) g_nstep--;
  ts->step = 0;
  unsigned id = ++g_pseq;
  g_npaused++;
  if (g_nwait < CGT_WAITING) {
    g_wait[g_nwait].id = id;
    g_wait[g_nwait++].origin = why != CGT_WHY_HOLD;
  } else
    g_wait_over++;
  cgt_stop_update();
  cgt_freeze_update();
  /* the arguments of a call it stopped at, recorded values or not (kept for the stop, see cgt_keep) */
  cgt_ev_pause(ts, id, why, hook, fid, at, why != CGT_WHY_HOLD || at == CGT_AT_CALL);
#ifdef __linux__
  /* a debugger may attach to look further (Yama lets only a parent trace a process otherwise) */
  if (!g_ptracer) g_ptracer = prctl(PR_SET_PTRACER, PR_SET_PTRACER_ANY, 0, 0, 0) == 0 ? 1 : -1;
#endif
  int step = 0;
  ts->busy = 2; /* nothing of it is half done: a thread that ends the trace need not wait for this one */
  for (;;) {
    if (g_due && !g_end) { /* a stop landed on a stopped thread: this one ends the trace */
      pthread_mutex_unlock(&g_pmu);
      t_busy = 0;
      cgt_take_due();
      t_busy = 1;
      pthread_mutex_lock(&g_pmu);
    }
    int r = g_end ? 0 : cgt_released(id);
    if (r) {
      step = r == 2;
      break;
    }
    if (!g_end && (!g_ctl || !g_on || (why == CGT_WHY_HOLD && !g_stop))) break;
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_nsec += 50 * 1000 * 1000;
    if (until.tv_nsec >= 1000000000) {
      until.tv_sec++;
      until.tv_nsec -= 1000000000;
    }
    pthread_cond_timedwait(&g_pcv, &g_pmu, &until);
  }
  cgt_in(ts);
  g_npaused--;
  int listed = 0;
  for (int i = 0; i < g_nwait; i++)
    if (g_wait[i].id == id) {
      g_wait[i] = g_wait[--g_nwait];
      listed = 1;
      break;
    }
  if (!listed) g_wait_over--;
  if (step && g_ctl) {
    ts->step = g_stepgen;
    g_nstep++;
  }
  cgt_stop_update();
  cgt_freeze_update();
  cgt_ev_go(id, step);
  pthread_mutex_unlock(&g_pmu);
  t_busy = 0;
  cgt_out(ts);
}

/* a hook on this call whose caller and condition hold (under g_pmu) */
static const char *cgt_hook_match(const cgt_ts *ts, unsigned fid, int args) {
  const cgt_ctl *c = g_ctlv;
  if (!c) return 0;
  int d = ts->depth;
  long long caller = d >= 2 && d - 2 < CGT_DEPTH ? (long long)ts->stack[d - 2] : -1;
  for (int i = 0; i < c->nhooks; i++) {
    const cgt_hook *h = &c->hooks[i];
    if (h->callee != fid || (h->caller >= 0 && h->caller != caller)) continue;
    if (h->ntok && !args) continue; /* the condition needs the arguments, which were not recorded */
    if (cgt_eval(h, ts)) return h->id;
  }
  return 0;
}

/* a probe while the process is stopped: the thread stops before it records anything */
static void cgt_hold(cgt_ts *ts, unsigned fid, int at) {
  if (ts->cal || cgt_stepping(ts) || !g_ctl) return;
  cgt_pause(ts, CGT_WHY_HOLD, 0, fid, at);
}

/* the arguments are in (instrumenter: last thing of every probe at a function's start) */
static void cgt_at_slow(unsigned fid) {
  cgt_ts *ts = t_ts;
  if (!ts || t_busy || !g_on || ts->done || ts->cal || !g_ctl || fid >= CGT_NFN) {
    if (ts) ts->cap = 0;
    if (g_end) cgt_meanwhile();
    return;
  }
  int args = ts->cap == ts->depth;
  ts->cap = 0;
  if (!args) ts->nav = 0; /* what it kept is another call's */
  int d = ts->depth - 1;
  uint64_t a = cgt_now();
  if (cgt_stepping(ts)) cgt_pause(ts, CGT_WHY_STEP, 0, fid, CGT_AT_CALL);
  else {
    const char *hook = 0;
    char id[32];
    if (g_hooked[fid]) {
      pthread_mutex_lock(&g_pmu);
      hook = cgt_hook_match(ts, fid, args);
      if (hook) snprintf(id, sizeof id, "%s", hook); /* the table may change once the lock is let go */
      pthread_mutex_unlock(&g_pmu);
    }
    if (hook) cgt_pause(ts, CGT_WHY_HOOK, id, fid, CGT_AT_CALL);
    else if (g_stop) cgt_pause(ts, CGT_WHY_HOLD, 0, fid, CGT_AT_CALL);
  }
  /* deciding and stopping are the tracer's time, not the function's (the clock stood still while it waited) */
  if (d >= 0 && d < CGT_DEPTH) {
    uint64_t b = cgt_now(), spent = b > a ? b - a : 0;
    ts->pin[d] += spent;
    ts->tov += spent;
    ts->t0[d] += spent;
  }
}

unsigned cgt_at(unsigned fid) {
  if (__builtin_expect(!g_hooked[fid < CGT_NALL ? fid : 0] && !g_stop, 1)) {
    cgt_ts *ts = t_ts;
    if (ts) ts->cap = 0;
    return fid;
  }
  cgt_at_slow(fid);
  return fid;
}

/* a thread that ends while stepping: the process is stopped again */
static void cgt_hook_thread_exit(cgt_ts *ts) {
  if (!ts->step) return;
  pthread_mutex_lock(&g_pmu);
  if (cgt_stepping(ts)) g_nstep--;
  ts->step = 0;
  cgt_stop_update();
  cgt_freeze_update();
  pthread_mutex_unlock(&g_pmu);
}
