/*
 * CodeGraph runtime tracer for C and C++ — force-included (-include) into
 * the instrumented copy that Run & Trace builds. Never part of your sources.
 *
 * The instrumenter inserts one statement at the top of every function body,
 * on the same line as the opening brace (so compiler line numbers stay the same):
 *
 *   C++   ::cgt::scope cgt_s_(17, this); ::cgt::arg("n", n, 0); (void)cgt_at(17u);
 *   C     __attribute__((cleanup(cgt_cleanup_), unused)) unsigned cgt_f_ = (cgt_enter(17, 0), cgt_arg_i("n", (cgt_ll)(n)), cgt_at(17u));
 *
 * A constructor with member initializers is entered in the first of them instead, since they run before its body:
 *
 *   C++   : in_((cgt_enter(17u, this), ::cgt::arg("p", p, 1), (void)cgt_at(17u), p)) { ::cgt::scope cgt_s_(17u, this, ::cgt::entered());
 *
 * and makes every `return e;` record the value first, on the same lines:
 *
 *   C++   CGT_RETURN(0, (e));          CGT_RETURN_NAME(0, x);  (for `return x;`)
 *   C     do { int cgt_r_ = (e); cgt_ret_i((cgt_ll)(cgt_r_)); return cgt_r_; } while (0);
 *
 * cgt_enter/cgt_leave write per-thread call events; cgt_arg_* attach a short
 * summary of each argument, cgt_ret_* of the value returned. Pointers and
 * references are recorded with their address so one object can be followed
 * across calls and threads. cgt_at marks the moment the arguments are in: where
 * a hook stops the call (runtime/c/cg_trace.c "hooks").
 *
 * The program is built with its own flags. A build without warnings stays without them, in every C standard from
 * C89 and every C++ standard from C++98, under the strictest warnings GCC and Clang have: no casts a strict build
 * flags, no `long long` a pedantic C89/C++98 build flags, no macro that names itself (test/runtime-hygiene.test.ts).
 */
#ifndef CODE_GRAPH_TRACE_H
#define CODE_GRAPH_TRACE_H

#ifdef __cplusplus
extern "C" {
#endif

/* The probes, defined by the runtime linked into the program. A shared library built from the workspace calls
 * the program's (its own copy would be a second tracer): on ELF systems they are weak references, so that a
 * library linked with -z defs / --no-undefined links; on macOS the shim lets the linker look them up at load time
 * (-U, see src/core/runtime/shims.ts PROBE_FUNCTIONS, which lists the same names). The runtime itself (cg_trace.c,
 * with CGT_RUNTIME defined) reads the declarations alone, so that each of its definitions is checked against them. */
#if defined(__ELF__) && !defined(CGT_RUNTIME)
#define CGT_IMPORT __attribute__((weak))
#else
#define CGT_IMPORT
#endif

/* The numbers there are for functions (fid): the program's from 0 on, and near the end the calibration's, that of its function
 * and that of the loop calling it (cg_trace.c cgt_calibrate). 24 bits, as a caller and its callee are one number (cg_count.c). */
#define CGT_FNS (1u << 24)
#define CGT_CAL_FN (CGT_FNS - 4)
#define CGT_CAL_LOOP (CGT_FNS - 3)

/* The integers the probes take, also in the probes the instrumenter writes (src/core/runtime/instrument.ts).
 * `long long` is C99 and C++11: a C89 or C++98 build with -pedantic would warn about the tracer's use of it. */
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wlong-long"
typedef long long cgt_ll;
typedef unsigned long long cgt_ull;
#pragma GCC diagnostic pop

CGT_IMPORT void cgt_enter(unsigned fid, const void *self);
CGT_IMPORT unsigned cgt_at(unsigned fid);
CGT_IMPORT void cgt_leave(unsigned fid);
CGT_IMPORT int cgt_values(void);
CGT_IMPORT void cgt_arg_i(const char *name, cgt_ll v);
CGT_IMPORT void cgt_arg_u(const char *name, cgt_ull v);
CGT_IMPORT void cgt_arg_d(const char *name, double v);
CGT_IMPORT void cgt_arg_b(const char *name, int v);
CGT_IMPORT void cgt_arg_s(const char *name, const char *v);
CGT_IMPORT void cgt_arg_p(const char *name, const void *p);
CGT_IMPORT void cgt_arg_c(const char *name, const void *p, cgt_ull size);
CGT_IMPORT void cgt_arg_o(const char *name);
CGT_IMPORT int cgt_rets(void);
CGT_IMPORT void cgt_ret_i(cgt_ll v);
CGT_IMPORT void cgt_ret_u(cgt_ull v);
CGT_IMPORT void cgt_ret_d(double v);
CGT_IMPORT void cgt_ret_b(int v);
CGT_IMPORT void cgt_ret_s(const char *v);
CGT_IMPORT void cgt_ret_p(const void *p);
CGT_IMPORT void cgt_ret_c(const void *p, cgt_ull size);
CGT_IMPORT void cgt_ret_o(void);
CGT_IMPORT void cgt_note_exception(const char *what);
/* the calibration compiled with the program (src/core/runtime/instrument.ts `calibration`) */
CGT_IMPORT void cgt_cal_set(cgt_ll (*plain)(cgt_ll), cgt_ll (*probed)(cgt_ll));

/* Around the function that hands the calibration over before main runs (a constructor function): Clang 21 and later
 * report one under -Wglobal-constructors, which a program kept free of static initializers may build with -Werror.
 * The tracer's own constructor stays out of that warning; GCC, which has no such warning, sees nothing here. */
#if defined(__clang__)
#define CGT_OWN_CTOR_BEGIN_ _Pragma("clang diagnostic push") _Pragma("clang diagnostic ignored \"-Wglobal-constructors\"")
#define CGT_OWN_CTOR_END_ _Pragma("clang diagnostic pop")
#else
#define CGT_OWN_CTOR_BEGIN_
#define CGT_OWN_CTOR_END_
#endif

#if defined(__ELF__) && !defined(CGT_RUNTIME)
/* A library loaded by a process without the runtime (a C extension in Python, a plugin of an untraced program)
 * finds no probes: its weak references are null, and its calls go on untraced instead of jumping to address 0.
 * Each probe is called through a wrapper that checks first, always inlined (also at -O0, so a probe costs what a
 * direct call costs); the probes keep their names, as macros naming the wrappers, defined after them. */
#define CGT_GUARDED_ static __inline__ __attribute__((always_inline))
CGT_GUARDED_ void cgt_enter_(unsigned fid, const void *self) { if (&cgt_enter) cgt_enter(fid, self); }
CGT_GUARDED_ unsigned cgt_at_(unsigned fid) { return &cgt_at ? cgt_at(fid) : fid; }
CGT_GUARDED_ void cgt_leave_(unsigned fid) { if (&cgt_leave) cgt_leave(fid); }
CGT_GUARDED_ int cgt_values_(void) { return &cgt_values ? cgt_values() : 0; }
CGT_GUARDED_ void cgt_arg_i_(const char *name, cgt_ll v) { if (&cgt_arg_i) cgt_arg_i(name, v); }
CGT_GUARDED_ void cgt_arg_u_(const char *name, cgt_ull v) { if (&cgt_arg_u) cgt_arg_u(name, v); }
CGT_GUARDED_ void cgt_arg_d_(const char *name, double v) { if (&cgt_arg_d) cgt_arg_d(name, v); }
CGT_GUARDED_ void cgt_arg_b_(const char *name, int v) { if (&cgt_arg_b) cgt_arg_b(name, v); }
CGT_GUARDED_ void cgt_arg_s_(const char *name, const char *v) { if (&cgt_arg_s) cgt_arg_s(name, v); }
CGT_GUARDED_ void cgt_arg_p_(const char *name, const void *p) { if (&cgt_arg_p) cgt_arg_p(name, p); }
CGT_GUARDED_ void cgt_arg_c_(const char *name, const void *p, cgt_ull size) { if (&cgt_arg_c) cgt_arg_c(name, p, size); }
CGT_GUARDED_ void cgt_arg_o_(const char *name) { if (&cgt_arg_o) cgt_arg_o(name); }
CGT_GUARDED_ int cgt_rets_(void) { return &cgt_rets ? cgt_rets() : 0; }
CGT_GUARDED_ void cgt_ret_i_(cgt_ll v) { if (&cgt_ret_i) cgt_ret_i(v); }
CGT_GUARDED_ void cgt_ret_u_(cgt_ull v) { if (&cgt_ret_u) cgt_ret_u(v); }
CGT_GUARDED_ void cgt_ret_d_(double v) { if (&cgt_ret_d) cgt_ret_d(v); }
CGT_GUARDED_ void cgt_ret_b_(int v) { if (&cgt_ret_b) cgt_ret_b(v); }
CGT_GUARDED_ void cgt_ret_s_(const char *v) { if (&cgt_ret_s) cgt_ret_s(v); }
CGT_GUARDED_ void cgt_ret_p_(const void *p) { if (&cgt_ret_p) cgt_ret_p(p); }
CGT_GUARDED_ void cgt_ret_c_(const void *p, cgt_ull size) { if (&cgt_ret_c) cgt_ret_c(p, size); }
CGT_GUARDED_ void cgt_ret_o_(void) { if (&cgt_ret_o) cgt_ret_o(); }
CGT_GUARDED_ void cgt_note_exception_(const char *what) { if (&cgt_note_exception) cgt_note_exception(what); }
CGT_GUARDED_ void cgt_cal_set_(cgt_ll (*plain)(cgt_ll), cgt_ll (*probed)(cgt_ll)) { if (&cgt_cal_set) cgt_cal_set(plain, probed); }
#define cgt_enter(fid, self) cgt_enter_(fid, self)
#define cgt_at(fid) cgt_at_(fid)
#define cgt_leave(fid) cgt_leave_(fid)
#define cgt_values() cgt_values_()
#define cgt_arg_i(name, v) cgt_arg_i_(name, v)
#define cgt_arg_u(name, v) cgt_arg_u_(name, v)
#define cgt_arg_d(name, v) cgt_arg_d_(name, v)
#define cgt_arg_b(name, v) cgt_arg_b_(name, v)
#define cgt_arg_s(name, v) cgt_arg_s_(name, v)
#define cgt_arg_p(name, p) cgt_arg_p_(name, p)
#define cgt_arg_c(name, p, size) cgt_arg_c_(name, p, size)
#define cgt_arg_o(name) cgt_arg_o_(name)
#define cgt_rets() cgt_rets_()
#define cgt_ret_i(v) cgt_ret_i_(v)
#define cgt_ret_u(v) cgt_ret_u_(v)
#define cgt_ret_d(v) cgt_ret_d_(v)
#define cgt_ret_b(v) cgt_ret_b_(v)
#define cgt_ret_s(v) cgt_ret_s_(v)
#define cgt_ret_p(p) cgt_ret_p_(p)
#define cgt_ret_c(p, size) cgt_ret_c_(p, size)
#define cgt_ret_o() cgt_ret_o_()
#define cgt_note_exception(what) cgt_note_exception_(what)
#define cgt_cal_set(plain, probed) cgt_cal_set_(plain, probed)
#undef CGT_GUARDED_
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
  /* a function without `this`: free functions, static members (no nullptr before C++11, and 0 would be a
     -Wzero-as-null-pointer-constant warning) */
  explicit scope(unsigned fid) : f(fid) { cgt_enter(fid, __null); }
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

/* an argument the result refers to: what Clang's lifetime checks ask to be marked (-Wlifetime-safety-suggestions, in
   -Weverything from Clang 23). Not on `addr_of`: the same checks cannot follow its cast, and say so */
#if defined(__clang__)
#if __has_attribute(lifetimebound)
#define CGT_BOUND_ __attribute__((lifetimebound))
#endif
#endif
#ifndef CGT_BOUND_
#define CGT_BOUND_
#endif

namespace cgt {

/* a constructor's call, entered by the probe in its first member initializer (instrument.ts `initializerProbe`) */
struct entered {};

struct scope {
  unsigned f;
  /* a function without `this`: free functions, static members */
  explicit scope(unsigned fid) : f(fid) { cgt_enter(fid, nullptr); }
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
  void i(cgt_ll v) const { cgt_arg_i(n, v); }
  void u(cgt_ull v) const { cgt_arg_u(n, v); }
  void d(double v) const { cgt_arg_d(n, v); }
  void b(int v) const { cgt_arg_b(n, v); }
  void s(const char *v) const { cgt_arg_s(n, v); }
  void p(const void *v) const { cgt_arg_p(n, v); }
  void c(const void *v, cgt_ull size) const { cgt_arg_c(n, v, size); }
  void obj() const { cgt_arg_o(n); }
};
struct as_ret {
  void i(cgt_ll v) const { cgt_ret_i(v); }
  void u(cgt_ull v) const { cgt_ret_u(v); }
  void d(double v) const { cgt_ret_d(v); }
  void b(int v) const { cgt_ret_b(v); }
  void s(const char *v) const { cgt_ret_s(v); }
  void p(const void *v) const { cgt_ret_p(v); }
  void c(const void *v, cgt_ull size) const { cgt_ret_c(v, size); }
  void obj() const { cgt_ret_o(); }
};

/* Addresses as the probes take them, written without the casts a user's warnings flag (-Wold-style-cast,
   -Wcast-qual, -Wuseless-cast): any object pointer becomes a const volatile void * by itself, a function pointer
   does not (`ptr` and `cls` leave those out). Calls inside this namespace are qualified, so that
   argument-dependent lookup never picks a function of the user's with the same name. */
inline const void *addr(const volatile void *p CGT_BOUND_) { return const_cast<const void *>(p); }
/* an object's address, also of a class with its own unary & */
template <class T> inline const void *addr_of(const T &v) { return ::cgt::addr(&reinterpret_cast<const volatile char &>(v)); }
/* `e` as CGT_RETURN bound it, a reference staying one (std::forward, without <utility>) */
template <class T> inline T &&fwd(typename std::remove_reference<T>::type &v CGT_BOUND_) { return static_cast<T &&>(v); }

/* class types, best match first: string-like, smart pointer, container, any object */
template <class S, class T>
inline auto cls(const S &o, const T &v, int, rank<4>) -> decltype((void)v.c_str(), void()) {
  o.s(v.c_str());
}
template <class S, class T>
inline auto cls(const S &o, const T &v, int, rank<3>) -> decltype((void)(v.get() == nullptr), (void)::cgt::addr(v.get()), void()) {
  o.p(::cgt::addr(v.get()));
}
template <class S, class T>
inline auto cls(const S &o, const T &v, int, rank<2>) -> decltype((void)v.size(), (void)v.begin(), void()) {
  o.c(::cgt::addr_of(v), static_cast<cgt_ull>(v.size()));
}
/* by reference: the address is the object's identity; by value it is just a copy, with nothing more to say */
template <class S, class T> inline void cls(const S &o, const T &v, int byRef, rank<1>) {
  if (byRef)
    o.p(::cgt::addr_of(v));
  else
    o.obj();
}

template <class S> inline void ptr(const S &o, const char *s) { o.s(s); }
template <class S> inline void ptr(const S &o, char *s) { o.s(s); }
template <class S, class P> inline typename std::enable_if<!std::is_function<P>::value>::type ptr(const S &o, P *p) {
  o.p(::cgt::addr(p));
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
template <class S, class T> inline void put(const S &o, const T &v, int, tag<2>) { o.i(static_cast<cgt_ll>(v)); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<3>) { o.u(static_cast<cgt_ull>(v)); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<4>) { o.d(static_cast<double>(v)); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<5>) { o.i(static_cast<cgt_ll>(v)); }
template <class S, class T> inline void put(const S &o, const T &v, int, tag<6>) { ::cgt::ptr(o, v); }
template <class S, class T> inline void put(const S &o, const T &v, int byRef, tag<7>) { ::cgt::cls(o, v, byRef, rank<4>()); }
template <class S, class T> inline void put(const S &, const T &, int, tag<0>) {}

template <class T> inline void arg(const char *n, const T &v, int byRef) {
  if (cgt_values()) ::cgt::put(as_arg{n}, v, byRef, tag<cat<T>::value>());
}

/* the value a call returns (byRef: the function returns a reference, so the address is the object's identity) */
template <class T> inline void ret(const T &v, int byRef) {
  if (cgt_rets()) ::cgt::put(as_ret{}, v, byRef, tag<cat<T>::value>());
}
/* an array returned decays to a pointer to its first element (`return "text";`) */
template <class T, decltype(sizeof(0)) N> inline void ret(const T (&v)[N], int) {
  const T *first = v;
  if (cgt_rets()) ::cgt::ptr(as_ret{}, first);
}

} /* namespace cgt */
#undef CGT_BOUND_

/* `return e;` in a traced function, written CGT_RETURN(0, (e)): the value recorded, then returned as before (a
   reference stays one) */
#define CGT_RETURN(ref, e)                                                                                     \
  do {                                                                                                         \
    auto &&cgt_r_ = e;                                                                                         \
    ::cgt::ret(cgt_r_, ref);                                                                                   \
    return ::cgt::fwd<decltype(cgt_r_)>(cgt_r_);                                                               \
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
