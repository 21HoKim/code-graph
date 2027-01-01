// Where the time goes: one function computes, two wait, one is called very often and costs little.
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

class Checker {
 public:
  // waits, as reading a slow file or socket would
  void readInput() {
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    data_.assign(4096, 0);
    for (unsigned i = 0; i < data_.size(); i++) data_[i] = i * 2654435761u;
  }

  // computes: the run's bottleneck
  unsigned checksum() const {
    const unsigned* d = data_.data();
    unsigned total = 0;
    for (int round = 0; round < 100000; round++)
      for (int i = 0; i < 4096; i++) total = total * 31 + d[i];
    return total;
  }

 private:
  std::vector<unsigned> data_;
};

// cheap and called a million times: stays cool once the tracer's own cost is taken out
static unsigned normalize(unsigned x) { return x % 251; }

class LogWriter {
 public:
  // waits on a condition for most of the run
  void run() {
    std::unique_lock<std::mutex> lock(mu_);
    while (!done_) ready_.wait(lock);
    std::printf("result %08x\n", result_);
  }

  void post(unsigned result) {
    {
      std::lock_guard<std::mutex> lock(mu_);
      result_ = result;
      done_ = true;
    }
    ready_.notify_one();
  }

 private:
  std::mutex mu_;
  std::condition_variable ready_;
  bool done_ = false;
  unsigned result_ = 0;
};

int main() {
  LogWriter log;
  std::thread writer(&LogWriter::run, &log);
  Checker checker;
  checker.readInput();
  unsigned sum = checker.checksum();
  unsigned n = 0;
  for (unsigned i = 0; i < 1000000; i++) n += normalize(i);
  log.post(sum ^ n);
  writer.join();
  return 0;
}
