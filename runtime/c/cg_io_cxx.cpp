/*
 * CodeGraph runtime: the calls a C++ program makes on its streams (Linux, GCC's standard library) — counted on the
 * function that makes them, with the bytes they hand over. Included by cg_trace_cxx.cpp.
 *
 * A std::ofstream keeps what it is given in a buffer and writes it to its descriptor when the buffer is full, when
 * it is flushed or closed: a stream kept as a class member and written by log() is often written to its file by the
 * destructor, or at the end of the program. cg_io.c counts what descriptors move; here the stream calls themselves
 * (operator<<, write, getline, operator>> …) are stood in for, like cg_io.c stands in for the C library's functions:
 * the program defines them (weak; exported to the libraries it loads, see IO_STREAM_FUNCTIONS in
 * src/core/runtime/shims.ts), each one calls the standard library's own. Around the call, cg_io.c is told which
 * descriptor the stream's buffer belongs to, and what is in the buffer before and after (cgt_io_stream_begin/_end):
 * from that it counts the bytes the call handed over, and leaves out what the descriptor then moves for them.
 *
 * Followed: streams whose buffer is a std::filebuf (std::ofstream, std::ifstream, std::fstream,
 * __gnu_cxx::stdio_filebuf over a socket), char streams. A stream with a buffer of another kind (std::cout synced
 * with stdio: counted by the stdio functions; a string stream: no descriptor) passes straight through, and so do
 * calls not listed here (wide streams, std::complex): what their descriptor moves is still counted, when it moves.
 * Not built into static programs or ones linked with -static-libstdc++ (CGT_NO_INTERPOSE): no loader to find the
 * standard library's functions with.
 */
#if defined(__linux__) && defined(__GLIBCXX__) && !defined(CGT_NO_INTERPOSE)
#include <dlfcn.h>

#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <istream>
#include <ostream>
#include <streambuf>
#include <string>

/* cg_io.c, in the program's C runtime (weak: a program without it passes every call straight through) */
extern "C" int cgt_io_stream_begin(int fd) __attribute__((weak));
extern "C" void cgt_io_stream_end(int fd, int in, long long before, long long after) __attribute__((weak));

namespace cgt_io {

/* a stream buffer's protected parts, read through a class of our own */
struct buf : std::streambuf {
  static long long pending_out(std::streambuf *b) { return (b->*(&buf::pptr))() - (b->*(&buf::pbase))(); }
  static long long pending_in(std::streambuf *b) { return (b->*(&buf::egptr))() - (b->*(&buf::gptr))(); }
};
struct file : std::filebuf {
  static int fd(std::filebuf *f) { return (f->*(&file::_M_file)).fd(); }
};

/* calls on a stream nested in one (operator<< of a number calls _M_insert …): only the outermost one counts */
static __thread int t_depth;

/* one call on a stream: what its buffer and descriptor did meanwhile goes to cg_io.c when it ends */
class call {
 public:
  call(int in, std::basic_ios<char> *s) : sb_(0), fd_(-1), in_(in), before_(0) {
    if (t_depth++ || !s || !&cgt_io_stream_begin) return;
    std::streambuf *b = s->rdbuf();
    std::filebuf *f = b ? dynamic_cast<std::filebuf *>(b) : 0;
    if (!f || !f->is_open()) return;
    int fd = file::fd(f);
    if (fd < 0 || !cgt_io_stream_begin(fd)) return;
    sb_ = b;
    fd_ = fd;
    before_ = level();
  }
  ~call() {
    t_depth--;
    if (sb_) cgt_io_stream_end(fd_, in_, before_, level());
  }

 private:
  long long level() const { return in_ ? buf::pending_in(sb_) : buf::pending_out(sb_); }
  call(const call &);
  call &operator=(const call &);
  std::streambuf *sb_;
  int fd_, in_;
  long long before_;
};

/* the standard library's own definition of `sym`, the one after the program's */
static void *real(void **slot, const char *sym) {
  void *f = __atomic_load_n(slot, __ATOMIC_ACQUIRE);
  if (!f) {
    f = dlsym(RTLD_NEXT, sym);
    if (!f) {
      std::fprintf(stderr, "codegraph: %s not found in the C++ standard library\n", sym);
      std::abort();
    }
    __atomic_store_n(slot, f, __ATOMIC_RELEASE);
  }
  return f;
}

}  // namespace cgt_io

typedef std::basic_ostream<char> cgt_os;
typedef std::basic_istream<char> cgt_is;
typedef std::basic_streambuf<char> cgt_sb;

/*
 * One stand-in: `sym` the standard library's symbol (also the name of our extern "C" definition, so that it links in
 * its place), R what it returns, P its parameters — the stream first, as `s` (`this` of a member, the stream of a free
 * operator) — A the arguments passed on. References are passed as pointers, as the ABI passes them.
 */
#define CGT_STREAM(in, R, sym, P, A)                                                                                   \
  extern "C" R sym P __attribute__((weak, visibility("default")));                                                     \
  extern "C" R sym P {                                                                                                 \
    static void *slot;                                                                                                 \
    typedef R(*fn_t) P;                                                                                                \
    fn_t f = reinterpret_cast<fn_t>(cgt_io::real(&slot, #sym));                                                        \
    cgt_io::call cgt_call_(in, s);                                                                                     \
    return f A;                                                                                                        \
  }
#define CGT_OUT(sym, P, A) CGT_STREAM(0, cgt_os *, sym, P, A)
#define CGT_IN(sym, P, A) CGT_STREAM(1, cgt_is *, sym, P, A)
/* operator<< of one value (a member), _M_insert of one value: (stream, value) */
#define CGT_OUT1(sym, T) CGT_OUT(sym, (cgt_os * s, T v), (s, v))
/* operator>> and _M_extract into one place: (stream, where) */
#define CGT_IN1(sym) CGT_IN(sym, (cgt_is * s, void *p), (s, p))

/* -- writing ------------------------------------------------------------------------------------------------------- */

CGT_OUT(_ZSt16__ostream_insertIcSt11char_traitsIcEERSt13basic_ostreamIT_T0_ES6_PKS3_l, (cgt_os * s, const char *p, long n), (s, p, n))
CGT_OUT(_ZNSo5writeEPKcl, (cgt_os * s, const char *p, long n), (s, p, n))
CGT_OUT1(_ZNSo3putEc, char)
CGT_OUT(_ZNSo5flushEv, (cgt_os * s), (s))
/* operator<<(std::endl, std::flush …) */
CGT_OUT1(_ZNSolsEPFRSoS_E, void *)
CGT_OUT1(_ZNSolsEPSt15basic_streambufIcSt11char_traitsIcEE, cgt_sb *)
CGT_OUT1(_ZNSo9_M_insertIlEERSoT_, long)
CGT_OUT1(_ZNSo9_M_insertImEERSoT_, unsigned long)
CGT_OUT1(_ZNSo9_M_insertIbEERSoT_, bool)
CGT_OUT1(_ZNSo9_M_insertIdEERSoT_, double)
CGT_OUT1(_ZNSo9_M_insertIeEERSoT_, long double)
CGT_OUT1(_ZNSo9_M_insertIPKvEERSoT_, const void *)
CGT_OUT1(_ZNSo9_M_insertIxEERSoT_, long long)
CGT_OUT1(_ZNSo9_M_insertIyEERSoT_, unsigned long long)
CGT_OUT1(_ZNSolsEi, int)
CGT_OUT1(_ZNSolsEj, unsigned int)
CGT_OUT1(_ZNSolsEs, short)
CGT_OUT1(_ZNSolsEt, unsigned short)
CGT_OUT1(_ZNSolsEl, long)
CGT_OUT1(_ZNSolsEm, unsigned long)
CGT_OUT1(_ZNSolsEx, long long)
CGT_OUT1(_ZNSolsEy, unsigned long long)
CGT_OUT1(_ZNSolsEb, bool)
CGT_OUT1(_ZNSolsEf, float)
CGT_OUT1(_ZNSolsEd, double)
CGT_OUT1(_ZNSolsEe, long double)
CGT_OUT1(_ZNSolsEPKv, const void *)
CGT_OUT1(_ZNSolsEDn, std::nullptr_t)
/* the free operator<< of a character, a C string, a std::string (both string ABIs) */
CGT_OUT1(_ZStlsISt11char_traitsIcEERSt13basic_ostreamIcT_ES5_c, char)
CGT_OUT1(_ZStlsISt11char_traitsIcEERSt13basic_ostreamIcT_ES5_a, signed char)
CGT_OUT1(_ZStlsISt11char_traitsIcEERSt13basic_ostreamIcT_ES5_h, unsigned char)
CGT_OUT1(_ZStlsISt11char_traitsIcEERSt13basic_ostreamIcT_ES5_PKc, const char *)
CGT_OUT1(_ZStlsISt11char_traitsIcEERSt13basic_ostreamIcT_ES5_PKa, const signed char *)
CGT_OUT1(_ZStlsISt11char_traitsIcEERSt13basic_ostreamIcT_ES5_PKh, const unsigned char *)
CGT_OUT1(_ZStlsIcSt11char_traitsIcESaIcEERSt13basic_ostreamIT_T0_ES7_RKNSt7__cxx1112basic_stringIS4_S5_T1_EE, const void *)
CGT_OUT1(_ZStlsIcSt11char_traitsIcESaIcEERSt13basic_ostreamIT_T0_ES7_RKSbIS4_S5_T1_E, const void *)

/* -- reading ------------------------------------------------------------------------------------------------------- */

CGT_IN(_ZNSi4readEPcl, (cgt_is * s, char *p, long n), (s, p, n))
CGT_STREAM(1, long, _ZNSi8readsomeEPcl, (cgt_is * s, char *p, long n), (s, p, n))
CGT_STREAM(1, int, _ZNSi3getEv, (cgt_is * s), (s))
CGT_IN(_ZNSi3getERc, (cgt_is * s, char *c), (s, c))
CGT_IN(_ZNSi3getEPclc, (cgt_is * s, char *p, long n, char d), (s, p, n, d))
CGT_IN(_ZNSi3getEPcl, (cgt_is * s, char *p, long n), (s, p, n))
CGT_IN(_ZNSi3getERSt15basic_streambufIcSt11char_traitsIcEEc, (cgt_is * s, cgt_sb *b, char d), (s, b, d))
CGT_IN(_ZNSi3getERSt15basic_streambufIcSt11char_traitsIcEE, (cgt_is * s, cgt_sb *b), (s, b))
CGT_IN(_ZNSi7getlineEPclc, (cgt_is * s, char *p, long n, char d), (s, p, n, d))
CGT_IN(_ZNSi7getlineEPcl, (cgt_is * s, char *p, long n), (s, p, n))
CGT_IN(_ZNSi6ignoreEli, (cgt_is * s, long n, int d), (s, n, d))
CGT_IN(_ZNSi6ignoreEl, (cgt_is * s, long n), (s, n))
CGT_IN(_ZNSi6ignoreEv, (cgt_is * s), (s))
CGT_IN1(_ZNSi10_M_extractIlEERSiRT_)
CGT_IN1(_ZNSi10_M_extractImEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIbEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIdEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIeEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIfEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIPvEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIxEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIyEERSiRT_)
CGT_IN1(_ZNSi10_M_extractItEERSiRT_)
CGT_IN1(_ZNSi10_M_extractIjEERSiRT_)
CGT_IN1(_ZNSirsERi)
CGT_IN1(_ZNSirsERj)
CGT_IN1(_ZNSirsERs)
CGT_IN1(_ZNSirsERt)
CGT_IN1(_ZNSirsERl)
CGT_IN1(_ZNSirsERm)
CGT_IN1(_ZNSirsERx)
CGT_IN1(_ZNSirsERy)
CGT_IN1(_ZNSirsERb)
CGT_IN1(_ZNSirsERf)
CGT_IN1(_ZNSirsERd)
CGT_IN1(_ZNSirsERe)
CGT_IN1(_ZNSirsERPv)
/* operator>>(std::ws …), operator>>(streambuf*) */
CGT_IN1(_ZNSirsEPFRSiS_E)
CGT_IN1(_ZNSirsEPSt15basic_streambufIcSt11char_traitsIcEE)
CGT_STREAM(1, void, _ZSt17__istream_extractRSiPcl, (cgt_is * s, char *p, long n), (s, p, n))
/* the free operator>> of a character, a C string, a std::string; std::getline (both string ABIs) */
CGT_IN1(_ZStrsIcSt11char_traitsIcEERSt13basic_istreamIT_T0_ES6_RS3_)
CGT_IN1(_ZStrsISt11char_traitsIcEERSt13basic_istreamIcT_ES5_Ra)
CGT_IN1(_ZStrsISt11char_traitsIcEERSt13basic_istreamIcT_ES5_Rh)
CGT_IN1(_ZStrsIcSt11char_traitsIcEERSt13basic_istreamIT_T0_ES6_PS3_)
CGT_IN1(_ZStrsISt11char_traitsIcEERSt13basic_istreamIcT_ES5_Pa)
CGT_IN1(_ZStrsISt11char_traitsIcEERSt13basic_istreamIcT_ES5_Ph)
CGT_IN1(_ZStrsIcSt11char_traitsIcESaIcEERSt13basic_istreamIT_T0_ES7_RNSt7__cxx1112basic_stringIS4_S5_T1_EE)
CGT_IN1(_ZStrsIcSt11char_traitsIcESaIcEERSt13basic_istreamIT_T0_ES7_RSbIS4_S5_T1_E)
CGT_IN1(_ZSt7getlineIcSt11char_traitsIcESaIcEERSt13basic_istreamIT_T0_ES7_RNSt7__cxx1112basic_stringIS4_S5_T1_EE)
CGT_IN1(_ZSt7getlineIcSt11char_traitsIcESaIcEERSt13basic_istreamIT_T0_ES7_RSbIS4_S5_T1_E)
CGT_IN(_ZSt7getlineIcSt11char_traitsIcESaIcEERSt13basic_istreamIT_T0_ES7_RNSt7__cxx1112basic_stringIS4_S5_T1_EES4_, (cgt_is * s, void *str, char d), (s, str, d))
CGT_IN(_ZSt7getlineIcSt11char_traitsIcESaIcEERSt13basic_istreamIT_T0_ES7_RSbIS4_S5_T1_ES4_, (cgt_is * s, void *str, char d), (s, str, d))

#endif /* __linux__ && __GLIBCXX__ */
