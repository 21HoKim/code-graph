/* A client: where it connects comes from the environment, with a default; the socket lives in a file variable; what
   it says comes from a file. */
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include "net.h"

static int sock;

static void open_link(const char *host, int port) {
  sock = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  inet_pton(AF_INET, host, &a.sin_addr);
  connect(sock, (struct sockaddr *)&a, sizeof a);
}

static void say(const char *msg) { send(sock, msg, strlen(msg), 0); }

static void hear(char *buf, int len) { recv(sock, buf, len, 0); }

int main(void) {
  const char *host = getenv("PEER_HOST") ? getenv("PEER_HOST") : "10.0.0.5";
  char buf[64];
  char msg[64] = "hello";
  FILE *in = fopen("greeting.txt", "r");
  if (in) {
    fgets(msg, sizeof msg, in);
    fclose(in);
  }
  open_link(host, SERVER_PORT);
  say(msg);
  hear(buf, sizeof buf);
  return 0;
}
