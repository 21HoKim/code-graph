/* Where the time goes: one function computes, two wait, one is called very often and costs little. */
#include <pthread.h>
#include <stdio.h>
#include <unistd.h>

static unsigned data[4096];
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t ready = PTHREAD_COND_INITIALIZER;
static int done;
static unsigned result;

/* waits, as reading a slow file or socket would */
static void read_input(void) {
  usleep(200 * 1000);
  for (unsigned i = 0; i < 4096; i++) data[i] = i * 2654435761u;
}

/* computes: the run's bottleneck */
static unsigned checksum(void) {
  unsigned total = 0;
  for (int round = 0; round < 100000; round++)
    for (int i = 0; i < 4096; i++) total = total * 31 + data[i];
  return total;
}

/* cheap and called a million times: stays cool once the tracer's own cost is taken out */
static unsigned normalize(unsigned x) { return x % 251; }

/* waits on a condition for most of the run */
static void *log_writer(void *arg) {
  pthread_mutex_lock(&mu);
  while (!done) pthread_cond_wait(&ready, &mu);
  pthread_mutex_unlock(&mu);
  printf("result %08x\n", result);
  return arg;
}

int main(void) {
  pthread_t writer;
  pthread_create(&writer, NULL, log_writer, NULL);
  read_input();
  unsigned sum = checksum();
  unsigned n = 0;
  for (unsigned i = 0; i < 1000000; i++) n += normalize(i);
  pthread_mutex_lock(&mu);
  result = sum ^ n;
  done = 1;
  pthread_cond_signal(&ready);
  pthread_mutex_unlock(&mu);
  pthread_join(writer, NULL);
  return 0;
}
