// What a program talks to beyond itself: a client whose socket is a member, a server handing each connection to a
// thread, a port from the environment.
#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cstdlib>
#include <string>
#include <thread>

namespace net {

constexpr int kPort = 7100;

class Client {
 public:
  void open(const std::string& host) {
    fd_ = ::socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in a{};
    a.sin_port = htons(kPort);
    inet_pton(AF_INET, host.c_str(), &a.sin_addr);
    ::connect(fd_, reinterpret_cast<sockaddr*>(&a), sizeof a);
  }
  void ping() { ::send(fd_, "p", 1, 0); }

 private:
  int fd_ = -1;
};

class Server {
 public:
  void run() {
    int l = ::socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in a{};
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    a.sin_port = htons(std::atoi(std::getenv("LISTEN_PORT")));
    ::bind(l, reinterpret_cast<sockaddr*>(&a), sizeof a);
    ::listen(l, 8);
    for (;;) {
      int c = ::accept(l, nullptr, nullptr);
      std::thread(&Server::handle, this, c).detach();
    }
  }
  void handle(int c) {
    char buf[32];
    ::recv(c, buf, sizeof buf, 0);
    ::close(c);
  }
};

}  // namespace net

int main() {
  net::Client client;
  client.open("192.168.1.20");
  client.ping();
  net::Server server;
  server.run();
}
