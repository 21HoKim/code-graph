// A user's program for test/runtime-hygiene.test.ts: every kind of argument and return value the C++ probes
// summarise, written so that it builds without warnings under strict flags in every standard from C++98 on.
#include <cstddef>
#include <string>
#include <vector>
#if __cplusplus >= 201103L
#include <memory>
#include <utility>
#endif

namespace shop {

enum Size { Small, Large };

typedef struct {
  int x;
  int y;
} Point;

struct Customer {
  std::string name;
  int visits;
};

class Server {
 public:
  explicit Server(const std::string &host) : host_(host), port_(80) {}
  Server(int port, const char *host) : host_(host), port_(port) {}
  ~Server() {}
  const std::string &host() const { return host_; }
  int port() const { return port_; }
  int &portRef() { return port_; }
  int *portPtr() { return &port_; }
  bool busy(double load, float limit) const { return load > static_cast<double>(limit); }
  std::size_t count(const std::vector<int> &xs, unsigned long cap) const { return xs.size() < cap ? xs.size() : cap; }
  Size size(unsigned char kind) const { return kind ? Large : Small; }
  const char *name() const { return "server"; }
  int serve(const Customer &c, Customer copy, const Customer *p, Point at, void (*done)(int), char code, unsigned short id) {
    if (done) done(c.visits);
    return copy.visits + p->visits + at.x + code + id;
  }
  static int made() { return 1; }

 private:
  std::string host_;
  int port_;
};

static int twice(int n) { return 2 * n; }
static void report(int) {}
static double ratio(double a, float b) { return a / static_cast<double>(b); }
static std::string greet(const std::string &who) { return "hello " + who; }
static const char *label(bool on) { return on ? "on" : "off"; }
static int &at(std::vector<int> &xs, std::size_t i) { return xs[i]; }
static bool same(const char *a, char *b, const void *c, int *const d) { return a == b || c == d; }
template <class T> static T larger(const T &a, const T &b) { return a < b ? b : a; }

#if __cplusplus >= 201103L
static long long total(long long a, unsigned long long b) { return a + static_cast<long long>(b); }
enum class Mode : unsigned char { Fast, Slow };
static Mode mode(bool fast) { return fast ? Mode::Fast : Mode::Slow; }
static std::unique_ptr<Customer> make(std::string who) {
  std::unique_ptr<Customer> c(new Customer());
  c->name = std::move(who);
  return c;
}
static std::size_t share(const std::shared_ptr<Customer> &c, std::unique_ptr<int> &n, std::vector<Customer> &&all) {
  return c->name.size() + static_cast<std::size_t>(*n) + all.size();
}
static auto later(int n) -> int { return n + 1; }
#endif

}  // namespace shop

int main(int argc, char **argv) {
  shop::Server s(argc > 1 ? argv[1] : "localhost");
  shop::Server t(8080, "example");
  shop::Customer c;
  c.name = "Customer";
  c.visits = 1;
  shop::Point p = {1, 2};
  std::vector<int> xs(3, 1);
  int got = s.serve(c, c, &c, p, shop::report, 'a', 7) + s.port() + s.portRef() + *s.portPtr() + shop::twice(t.port());
  got += s.busy(0.5, 1.0f) ? 1 : 0;
  got += static_cast<int>(s.count(xs, 10ul)) + static_cast<int>(s.size(1));
  got += static_cast<int>(shop::ratio(1.0, 2.0f)) + static_cast<int>(shop::greet(s.host()).size());
  got += static_cast<int>(std::string(shop::label(true)).size()) + static_cast<int>(std::string(s.name()).size());
  got += shop::at(xs, 0) + shop::larger(1, 2) + shop::Server::made() + (shop::same("a", argv[0], &c, &got) ? 1 : 0);
#if __cplusplus >= 201103L
  std::unique_ptr<int> n(new int(2));
  std::shared_ptr<shop::Customer> sp(shop::make("Server"));
  got += (shop::total(1, 2u) > 2 ? 1 : 0) + static_cast<int>(shop::share(sp, n, std::vector<shop::Customer>(1))) + (shop::mode(true) == shop::Mode::Fast ? 1 : 0) + shop::later(1);
#endif
  return got > 0 ? 0 : 1;
}
