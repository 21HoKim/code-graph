/* A user's program for test/runtime-hygiene.test.ts: every kind of argument and return value the C probes
   summarise, written so that it builds without warnings under strict flags in every standard from C89 on. */
#include <stddef.h>
#include <stdio.h>
#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 199901L
#include <stdbool.h>
#endif

enum size { SMALL, LARGE };

struct customer {
  const char *name;
  int visits;
};

typedef struct {
  int x;
  int y;
} point;

static int twice(int n) { return 2 * n; }
#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 199901L
static long long total(long long a, unsigned long long b) { return a + (long long)b; }
static bool busy(double load) { return load > 0.5; }
static const char *label(bool on) { return on ? "on" : "off"; }
#endif
static double ratio(double a, float b) { return a / (double)b; }
static enum size size_of(unsigned char kind) { return kind ? LARGE : SMALL; }
static size_t length(const char *s, size_t cap) {
  size_t n = 0;
  while (n < cap && s[n]) n++;
  return n;
}
static void report(int n) { (void)n; }
static int visits(const struct customer *c, struct customer copy, point at, void (*done)(int), char code, unsigned short id) {
  if (done) done(c->visits);
  return copy.visits + at.x + code + id;
}
static int *first(int *xs, size_t n) { return n ? xs : NULL; }
static point moved(point p, int dx) {
  p.x += dx;
  return p;
}
static unsigned char low(unsigned int v) { return (unsigned char)(v & 0xffu); }

int main(int argc, char **argv) {
  struct customer c = {"Customer", 1};
  point at = {1, 2};
  int xs[3] = {1, 2, 3};
  int *p;
  double r = ratio(1.0, 2.0f);
  enum size big = size_of(1);
  int got = visits(&c, c, at, report, 'a', 7) + twice(argc) + (r > 0.25 ? 1 : 0) + (big == LARGE ? 1 : 0);
  got += moved(at, 1).x + low(300u) + (int)length(c.name, 8);
#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 199901L
  got += total(1, 2u) > 2 ? 1 : 0;
  got += (busy(0.75) ? 1 : 0) + (int)length(label(true), 8);
#endif
  p = first(xs, 3);
  got += p ? *p : 0;
  printf("%s %d\n", argc > 0 ? argv[0] : "", got);
  return 0;
}
