/* A server: it listens on every address, and each connection it accepts is served by another function and noted
   in a file. */
#include <arpa/inet.h>
#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>
#include "net.h"

static void note(FILE *log, const char *what) { fprintf(log, "%s\n", what); }

static void serve_client(int c) {
  char buf[64];
  recv(c, buf, sizeof buf, 0);
  send(c, "ok", 2, 0);
  FILE *log = fopen(LOG_FILE, "a");
  note(log, "served");
  fclose(log);
}

static void report(const char *line) {
  /* a datagram to a log collector on this machine */
  int u = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in to = {0};
  to.sin_port = htons(5140);
  inet_pton(AF_INET, "127.0.0.1", &to.sin_addr);
  sendto(u, line, 4, 0, (struct sockaddr *)&to, sizeof to);
  close(u);
}

int main(void) {
  int l = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = {0};
  a.sin_addr.s_addr = htonl(INADDR_ANY);
  a.sin_port = htons(SERVER_PORT);
  bind(l, (struct sockaddr *)&a, sizeof a);
  listen(l, 4);
  report("up");
  for (;;) {
    int c = accept(l, NULL, NULL);
    serve_client(c);
    close(c);
  }
}
