/* What runtime/c/.clang-tidy bans (CustomFunctions), used on purpose: `npm run lint` looks that every line marked is
   reported, and no other. Declared here, so that no header is needed. */
struct timespec;
int nanosleep(const struct timespec *wait, struct timespec *left);
int pthread_create(unsigned long *th, const void *attr, void *(*fn)(void *), void *arg);
int sched_yield(void);

int start(unsigned long *th, void *(*fn)(void *), const struct timespec *t) {
  int rc = pthread_create(th, 0, fn, 0); // reported
  rc |= nanosleep(t, 0); // reported
  return rc | sched_yield();
}
