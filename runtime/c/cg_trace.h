/*
 * CodeGraph runtime tracer for C and C++ — force-included (-include) into
 * the instrumented copy that Run & Trace builds. Never part of your sources.
 *
 * The instrumenter inserts one statement at the top of every function body,
 * on the same line as the opening brace (so compiler line numbers stay the same):
 *
 *   C++   ::cgt::scope cgt_s_(17, this); ::cgt::arg("n", n, 0); (void)cgt_at(17u);
 *   C     __attribute__((cleanup(cgt_cleanup_), unused)) unsigned cgt_f_ = (cgt_enter(17, 0), cgt_arg_i("n", (long long)(n)), cgt_at(17u));
 *
 * A constructor with member initializers is entered in the first of them instead, since they run before its body:
 *
 *   C++   : in_((cgt_enter(17u, this), ::cgt::arg("p", p, 1), (void)cgt_at(17u), p)) { ::cgt::scope cgt_s_(17u, this, ::cgt::entered());
 *
 * and makes every `return e;` record the value first, on the same lines:
 *
 *   C++   CGT_RETURN(0, (e));          CGT_RETURN_NAME(0, x);  (for `return x;`)
 *   C     do { int cgt_r_ = (e); cgt_ret_i((long long)(cgt_r_)); return cgt_r_; } while (0);
 *
 * cgt_enter/cgt_leave write per-thread call events; cgt_arg_* attach a short
 * summary of each argument, cgt_ret_* of the value returned. Pointers and
 * references are recorded with their address so one object can be followed
 * across calls and threads. cgt_at marks the moment the arguments are in: where
 * a hook stops the call (runtime/c/cg_trace.c "hooks").
 */
#ifndef CODE_GRAPH_TRACE_H
#define CODE_GRAPH_TRACE_H

#ifdef __cplusplus
extern "C" {
#endif

/* The probes, defined by the runtime linked into the program. A shared library built from the workspace calls
 * the program's (its own copy would be a second tracer): on ELF systems they are weak references, so that a
 * library linked with -z defs / --no-undefined links; on macOS the shim lets the linker look them up at load time
 * (-U, see src/core/runtime/shims.ts PROBE_FUNCTIONS, which lists the same names). */
#if defined(__ELF__)
#define CGT_IMPORT __attribute__((weak))
#else
#define CGT_IMPORT
#endif

CGT_IMPORT void cgt_enter(unsigned fid, const void *self);
CGT_IMPORT unsigned cgt_at(unsigned fid);
CGT_IMPORT void cgt_leave(unsigned fid);
CGT_IMPORT int cgt_values(void);
CGT_IMPORT void cgt_arg_i(const char *name, long long v);
CGT_IMPORT void cgt_arg_u(const char *name, unsigned long long v);
CGT_IMPORT void cgt_arg_d(const char *name, double v);
CGT_IMPORT void cgt_arg_b(const char *name, int v);
CGT_IMPORT void cgt_arg_s(const char *name, const char *v);
CGT_IMPORT void cgt_arg_p(const char *name, const void *p);
CGT_IMPORT void cgt_arg_c(const char *name, const void *p, unsigned long long size);
CGT_IMPORT void cgt_arg_o(const char *name);
CGT_IMPORT int cgt_rets(void);
CGT_IMPORT void cgt_ret_i(long long v);
CGT_IMPORT void cgt_ret_u(unsigned long long v);
CGT_IMPORT void cgt_ret_d(double v);
CGT_IMPORT void cgt_ret_b(int v);
CGT_IMPORT void cgt_ret_s(const char *v);
CGT_IMPORT void cgt_ret_p(const void *p);
CGT_IMPORT void cgt_ret_c(const void *p, unsigned long long size);
CGT_IMPORT void cgt_ret_o(void);
CGT_IMPORT void cgt_note_exception(const char *what);
/* the calibration compiled with the program (src/core/runtime/instrument.ts `calibration`) */
CGT_IMPORT void cgt_cal_set(long long (*plain)(long long), long long (*probed)(long long));

#if defined(__ELF__)
/* A library loaded by a process without the runtime (a C extension in Python, a plugin of an untraced program)
 * finds no probes: its weak references are null, and its calls go on untraced instead of jumping to address 0.
 * A macro does not expand inside its own expansion, so each name still calls the function. */
#define cgt_enter(fid, self) (&cgt_enter ? cgt_enter(fid, self) : (void)0)
#define cgt_at(fid) (&cgt_at ? cgt_at(fid) : (fid))
#define cgt_leave(fid) (&cgt_leave ? cgt_leave(fid) : (void)0)
#define cgt_values() (&cgt_values ? cgt_values() : 0)
#define cgt_arg_i(name, v) (&cgt_arg_i ? cgt_arg_i(name, v) : (void)0)
#define cgt_arg_u(name, v) (&cgt_arg_u ? cgt_arg_u(name, v) : (void)0)
#define cgt_arg_d(name, v) (&cgt_arg_d ? cgt_arg_d(name, v) : (void)0)
#define cgt_arg_b(name, v) (&cgt_arg_b ? cgt_arg_b(name, v) : (void)0)
#define cgt_arg_s(name, v) (&cgt_arg_s ? cgt_arg_s(name, v) : (void)0)
#define cgt_arg_p(name, p) (&cgt_arg_p ? cgt_arg_p(name, p) : (void)0)
#define cgt_arg_c(name, p, size) (&cgt_arg_c ? cgt_arg_c(name, p, size) : (void)0)
#define cgt_arg_o(name) (&cgt_arg_o ? cgt_arg_o(name) : (void)0)
#define cgt_rets() (&cgt_rets ? cgt_rets() : 0)
#define cgt_ret_i(v) (&cgt_ret_i ? cgt_ret_i(v) : (void)0)
#define cgt_ret_u(v) (&cgt_ret_u ? cgt_ret_u(v) : (void)0)
#define cgt_ret_d(v) (&cgt_ret_d ? cgt_ret_d(v) : (void)0)
#define cgt_ret_b(v) (&cgt_ret_b ? cgt_ret_b(v) : (void)0)
#define cgt_ret_s(v) (&cgt_ret_s ? cgt_ret_s(v) : (void)0)
#define cgt_ret_p(p) (&cgt_ret_p ? cgt_ret_p(p) : (void)0)
#define cgt_ret_c(p, size) (&cgt_ret_c ? cgt_ret_c(p, size) : (void)0)
#define cgt_ret_o() (&cgt_ret_o ? cgt_ret_o() : (void)0)
#define cgt_note_exception(what) (&cgt_note_exception ? cgt_note_exception(what) : (void)0)
#define cgt_cal_set(plain, probed) (&cgt_cal_set ? cgt_cal_set(plain, probed) : (void)0)
#endif

static __inline__ void cgt_cleanup_(unsigned *fid) { cgt_leave(*fid); }

#ifdef __cplusplus
} /* extern "C" */

#if __cplusplus < 201103L && !defined(_MSVC_LANG)
/* C++98/03: calls are traced, argument and return values are not */
namespace cgt {
/* a constructor's call, entered by the probe in its first member initializer (instrument.ts `initializerProbe`) */
struct entered {};
struct scope {
  unsigned f;
  scope(unsigned fid, const void *self) : f(fid) { cgt_enter(fid, self); }
  scope(unsigned fid, const void *, entered) : f(fid) {}
  ~scope() { cgt_leave(f); }
};
template <class T> inline void arg(const char *, const T &, int) {}
} /* namespace cgt */
#define CGT_RETURN(ref, e) return e
#define CGT_RETURN_NAME(ref, x) return x
#else
#include <type_traits>

namespace cgt {

/* a constructor's call, entered by the probe in its first member initializer (instrument.ts `initializerProbe`) */
struct entered {};

struct scope {
  unsigned f;
  scope(unsigned fid, const void *self) : f(fid) { cgt_enter(fid, self); }
  scope(unsigned fid, const void *, entered) : f(fid) {}
  ~scope() { cgt_leave(f); }
  scope(const scope &) = delete;
  scope &operator=(const scope &) = delete;
};

template <int N> struct rank : rank<N - 1> {};
template <> struct rank<0> {};

/* where a summary goes: an argument, by name, or the value the call returns */
struct as_arg {
  const char *n;
  void i(long long v) const { cgt_arg_i(n, v); }
  void u(unsigned long long v) const { cgt_arg_u(n, v); }
  void d(double v) const { cgt_arg_d(n, v); }
  void b(int v) const { cgt_arg_b(n, v); }
  void s(const char *v) const { cgt_arg_s(n, v); }
  void p(const void *v) const { cgt_arg_p(n, v); }
  void c(const void *v, unsigned long long size) const { cgt_arg_c(n, v, size); }
  void obj() const { cgt_arg_o(n); }
};
struct as_ret {
  void i(long long v) const { cgt_ret_i(v); }
  void u(unsigned long long v) const { cgt_ret_u(v); }
  void d(double v) const { cgt_ret_d(v); }
  void b(int v) const { cgt_ret_b(v); }
  void s(const char *v) const { cgt_ret_s(v); }
  void p(const void *v) const { cgt_ret_p(v); }
  void c(const void *v, unsigned long long size) const { cgt_ret_c(v, size); }
  void obj() const { cgt_ret_o(); }
};

/* class types, best match first: string-like, smart pointer, container, any object */
template <class S, class T>
inline auto cls(const S &o, const T &v, int, rank<4>) -> decltype((void)v.c_str(), void()) {
  o.s(v.c_str());
}
template <class S, class T>
inline auto cls(const S &o, const T &v, int, rank<3>) -> decltype((void)(v.get() == nullptr), void()) {
  o.p((const void *)v.get());
}
template <class S, class T>
inline auto cls(const S &o, const T &v, int, rank<2>) -> decltype((void)v.size(), (void)v.begin(), void()) {
  o.c((const void *)&v, (unsigned long long)v.size());
}
/* by reference: the address is the object's identity; by value it is just a copy, with nothing more to say */
template <class S, class T> inline void cls(const S &o, const T &v, int byRef, rank<1>) {
  if (byRef)
    o.p((const void *)&v);
  else
    o.obj();
}

template <class S> inline void ptr(const S &o, const char *s) { o.s(s); }
template <class S> inline void ptr(const S &o, char *s) { o.s(s); }
template <class S, class P> inline typename std::enable_if<!std::is_function<P>::value>::type ptr(const S &o, P *p) {
  o.p((const void *)p);
}
template <class S, class P> inline typename std::enable_if<std::is_function<P>::value>::type ptr(const S &, P *) {}

template <class T> struct cat {
  static const int value = std::is_same<T, bool>::value ? 1
                           : std::is_integral<T>::value ? (std::is_signed<T>::value ? 2 : 3)
                           : std::is_floating_point<T>::value ? 4
                           : std::is_enum<T>::value ? 5
                           : std::is_pointer<T>::value ? 6
                           : (std::is_class<T>::value || std::is_union<T>::value) ? 7
                                                                                   : 0;
};
template <int C> struct tag {};

template <class S, class T> inline void put(const S &o, const T &v, int, tag<1>) { o.b(v ? 1 : 0); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<2>) { o.i((long long)v); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<3>) { o.u((unsigned long long)v); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<4>) { o.d((double)v); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<5>) { o.i((long long)v); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<6>) { ptr(o, v); }
template <class S, class T> inline void put(const S &o, const T &v, int byRef, tag<7>) { cls(o, v, byRef, rank<4>()); }
template <class S, class T> inline void put(const S &, const T &, int, tag<0>) {}

template <class T> inline void arg(const char *n, const T &v, int byRef) {
  if (cgt_values()) put(as_arg{n}, v, byRef, tag<cat<T>::value>());
}

/* the value a call returns (byRef: the function returns a reference, so the address is the object's identity) */
template <class T> inline void ret(const T &v, int byRef) {
  if (cgt_rets()) put(as_ret{}, v, byRef, tag<cat<T>::value>());
}
/* an array returned decays to a pointer to its first element (`return "text";`) */
template <class T, decltype(sizeof(0)) N> inline void ret(const T (&v)[N], int) {
  if (cgt_rets()) ptr(as_ret{}, (const T *)v);
}

} /* namespace cgt */

/* `return e;` in a traced function, written CGT_RETURN(0, (e)): the value recorded, then returned as before (a
   reference stays one) */
#define CGT_RETURN(ref, e)                                                                                     \
  do {                                                                                                         \
    auto &&cgt_r_ = e;                                                                                         \
    ::cgt::ret(cgt_r_, ref);                                                                                   \
    return static_cast<decltype(cgt_r_) &&>(cgt_r_);                                                           \
  } while (0)
/* `return x;` of a name: x read once more, so that returning it still moves or elides as written */
#define CGT_RETURN_NAME(ref, x)                                                                                \
  do {                                                                                                         \
    ::cgt::ret(x, ref);                                                                                        \
    return x;                                                                                                  \
  } while (0)
#endif /* C++11 */
#endif /* __cplusplus */

#endif /* CODE_GRAPH_TRACE_H */
