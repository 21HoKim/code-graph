// What a program talks to beyond itself: a client whose socket is a member, a server handing each connection to a
// thread, a port from the environment, a log file the server writes, a file main reads the greeting from.
#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cstdlib>
#include <fstream>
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
  void ping(const std::string& msg) { ::send(fd_, msg.data(), msg.size(), 0); }

 private:
  int fd_ = -1;
};

class Server {
 public:
  explicit Server(const std::string& logPath) : log_(logPath, std::ios::app) {}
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
    log_ << "served\n";
    ::close(c);
  }

 private:
  std::ofstream log_;
};

}  // namespace net

int main() {
  std::string greeting = "ping";
  std::ifstream in("greeting.txt");
  std::getline(in, greeting);
  net::Client client;
  client.open("192.168.1.20");
  client.ping(greeting);
  net::Server server("server.log");
  server.run();
}
