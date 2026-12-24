/*
 * CodeGraph runtime: what is counted of the calls, included by cg_trace.c.
 *
 * Every thread counts its own calls, in a table with a row per caller → callee. It alone writes there, so a call costs the
 * same however many threads make it: a count that threads share goes from one processor to the next at each of them. What a
 * function did is the sum of its callers' rows, what the process did that of its threads' (cgt_sum): made for the picture of
 * a program that runs, and when the trace ends. A thread that ends leaves what it counted to g_counted, and its table, empty,
 * to the next thread.
 */

/* A caller and its callee are one number, 24 bits for each (the instrumenter's numbers are below CGT_CAL_FN). The caller of a
   thread's first call is CGT_NOBODY. That of the row with all calls of a function (cgt_sum), and with the time of a call that
   its process was forked in (cgt_inherit), is CGT_ANYBODY. */
#define CGT_NOBODY 0xFFFFFFFFu
#define CGT_ANYBODY (CGT_FNS - 2)
#define CGT_CALLER(pair) ((long long)((pair) >> 24) - 1) /* -1: nobody */
#define CGT_CALLEE(pair) ((long long)((pair)&0xFFFFFFu) - 1)
static uint64_t cgt_pair(unsigned caller, unsigned callee) { return (uint64_t)(caller + 1u) << 24 | (callee + 1u); }

/* The calls of one function by another. What every call changes comes first, in one line of the processor's cache. */
typedef struct cgt_counts {
  struct cgt_counts *next; /* the row made after it */
  uint64_t pair;
  uint64_t calls, written;              /* the calls, and those whose line was written, which cost more (cgt_calibrate) */
  uint64_t ended, time, in, self;       /* those that are over: how many, their own time, the traced calls made inside them,
                                           their time without their callees' */
  uint64_t again, again_time, again_in; /* of these, the ones inside a call of the same function: its total time counts once */
  uint64_t tmax, maxin, tmin;           /* the longest, and the traced calls made inside it; the shortest + 1 (0: none is over) */
  uint64_t cpu;                         /* the CPU time (cgt_sample_thread) */
} __attribute__((aligned(64))) cgt_counts;

typedef struct {
  cgt_counts *first, *last; /* the rows, in the order they were made; another thread may go through them (cgt_sum) */
  cgt_counts **find;        /* where a pair has its row: open addressing, half of the places empty at least */
  unsigned places, used;    /* (a power of two) */
  char *room;               /* memory for more, and how much */
  size_t left;
} cgt_table;
static cgt_counts g_lost;   /* counted here, and never read: what there was no memory for */
static cgt_table g_counted; /* what the threads that have ended counted (under g_mu) */
static cgt_table g_now;     /* what all have counted: for the picture of a program that runs (under g_mu), */
static cgt_table g_total;   /* and when its trace ends */

/* Memory, all 0 and in pages of its own: from the system, not from the heap (the program's own malloc may be what is traced,
   or what the program stopped in). 0: there is none to be had. */
static void *cgt_room(size_t size) {
#ifdef _WIN32
  return VirtualAlloc(0, size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
#else
  void *p = mmap(0, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
  return p == MAP_FAILED ? 0 : p;
#endif
}

static void cgt_room_back(void *room, size_t size) {
  if (!room) return;
#ifdef _WIN32
  (void)size;
  VirtualFree(room, 0, MEM_RELEASE);
#else
  munmap(room, size);
#endif
}

/* memory for a table, taken from what is left of the last it had */
#define CGT_ROOM (64 * 1024)
static void *cgt_piece(cgt_table *t, size_t size) {
  if (t->left < size) {
    size_t more = size > CGT_ROOM ? size : CGT_ROOM;
    void *room = cgt_room(more);
    if (!room) return 0;
    t->room = (char *)room;
    t->left = more;
  }
  void *piece = t->room;
  t->room += size;
  t->left -= size;
  return piece;
}

/* the place of a pair's row, or the empty one where it belongs */
static cgt_counts **cgt_place(const cgt_table *t, uint64_t pair) {
  unsigned i = (unsigned)((pair * 0x9E3779B97F4A7C15ull) >> 32);
  while (t->find[i &= t->places - 1] && t->find[i]->pair != pair) i++;
  return &t->find[i];
}

static cgt_counts *cgt_new_row(cgt_table *t, uint64_t pair) {
  if (2 * t->used >= t->places) {
    unsigned places = t->places ? 4 * t->places : 256;
    cgt_counts **find = (cgt_counts **)cgt_piece(t, places * sizeof *find);
    if (find) {
      t->find = find;
      t->places = places;
      for (cgt_counts *row = t->first; row; row = row->next) *cgt_place(t, row->pair) = row;
    }
  }
  cgt_counts *row = t->used + 1 < t->places ? (cgt_counts *)cgt_piece(t, sizeof *row) : 0;
  if (!row) return &g_lost;
  row->pair = pair;
  *cgt_place(t, pair) = row;
  __atomic_store_n(t->last ? &t->last->next : &t->first, row, __ATOMIC_RELEASE); /* whole, for who goes through them */
  t->last = row;
  t->used++;
  return row;
}

/* the row of a pair, made when there is none yet */
static cgt_counts *cgt_row(cgt_table *t, uint64_t pair) {
  cgt_counts *row = __builtin_expect(t->places != 0, 1) ? *cgt_place(t, pair) : 0;
  return __builtin_expect(row != 0, 1) ? row : cgt_new_row(t, pair);
}

/* the row made after this one (0: the first) */
static cgt_counts *cgt_next_row(const cgt_table *t, const cgt_counts *row) { return __atomic_load_n(row ? &row->next : &t->first, __ATOMIC_ACQUIRE); }

/* the row with all calls of a function, whoever made them */
static int cgt_of_function(const cgt_counts *row) { return CGT_CALLER(row->pair) == CGT_ANYBODY; }

static int cgt_is_empty(const cgt_counts *row) { return !row->calls && !row->time && !row->self && !row->cpu; }

/* nothing is counted in it yet */
static void cgt_empty(cgt_counts *row) { memset((char *)row + offsetof(cgt_counts, calls), 0, sizeof *row - offsetof(cgt_counts, calls)); }

static void cgt_add(cgt_counts *to, const cgt_counts *row) {
  to->calls += row->calls;
  to->written += row->written;
  to->ended += row->ended;
  to->time += row->time;
  to->in += row->in;
  to->self += row->self;
  to->again += row->again;
  to->again_time += row->again_time;
  to->again_in += row->again_in;
  if (row->tmax > to->tmax) {
    to->tmax = row->tmax;
    to->maxin = row->maxin;
  }
  if (row->tmin && (!to->tmin || row->tmin < to->tmin)) to->tmin = row->tmin;
  to->cpu += row->cpu;
}

/* what is counted in `from` is counted in `to` as well: by caller → callee, and by callee when `whole` */
static void cgt_add_all(cgt_table *to, const cgt_table *from, int whole) {
  for (const cgt_counts *row = cgt_next_row(from, 0); row; row = cgt_next_row(from, row)) {
    if (cgt_is_empty(row)) continue;
    cgt_add(cgt_row(to, row->pair), row);
    uint64_t callee = cgt_pair(CGT_ANYBODY, (unsigned)CGT_CALLEE(row->pair));
    if (whole && row->pair != callee) cgt_add(cgt_row(to, callee), row);
  }
}
