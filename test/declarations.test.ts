/**
 * What is read of a C or C++ declaration, whatever a code base writes into it: macros that annotate, export or name it
 * (src/core/analysis/extract/macros.ts), attributes, names in parentheses, conversions, friends. Each case is a few
 * lines of code and what is read of them: every function (`{}`: with its body) and class with the line it is on.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import { extractFile, loadParsers, type Parsers } from '../src/core/analysis/extract';
import type { FileFacts, Param } from '../src/core/analysis/model';
import { langsOf, type LangOf } from '../src/shared/langs';
import { sourceName } from './toolchain';

const WASM = path.join(path.resolve(__dirname, '..'), 'dist', 'wasm');
let parsers: Parsers;
before(async () => {
  parsers = await loadParsers(WASM);
});

type CLang = LangOf<'cc'>;

interface Case {
  what: string;
  /** The languages that have it; all when not said. */
  langs?: CLang[];
  code: string[];
  reads: string[];
}

const read = (lang: CLang, lines: string[]) => extractFile(parsers, sourceName('a', lang), lines.join('\n') + '\n');

const typed = ({ type, name }: Param) => (type === name ? name : [type, name].filter(Boolean).join(' '));

/** `3 static int area(int w) {}`, `1 struct Box { int w; int h }`. */
const reads = (f: FileFacts): string[] =>
  f.entities.map((e) => {
    const name = [...e.scope, ...(e.qualifier ?? []), e.name].join('::');
    if (e.kind === 'class') return `${e.line} ${e.sub} ${name}${e.bases ? ` : ${e.bases.join(', ')}` : ''} { ${(e.members ?? []).map(typed).join('; ')} }`;
    const flags = e.flags ?? [];
    const head = [...flags.filter((x) => x !== 'const' && x !== 'extern'), e.returns, `${name}(${(e.params ?? []).map(typed).join(', ')})`];
    return [e.line, ...head, flags.includes('const') ? 'const' : '', e.isDefinition ? '{}' : ''].filter(Boolean).join(' ');
  });

function check({ what, langs = [...langsOf('cc')], code, reads: expected }: Case): void {
  for (const lang of langs) {
    it(`${what} (${lang})`, async () => {
      const f = await read(lang, code);
      assert.equal(f.syntaxErrors, undefined, JSON.stringify(f.syntaxErrors));
      assert.deepEqual(reads(f), expected);
    });
  }
}

const MACROS: Case[] = [
  {
    what: 'before the type',
    code: [
      'API int start(int a);',
      'API foo_t find(int a) { return g(a); }',
      'API struct dev *first(int a) { return g(a); }',
      'WINBASEAPI BOOL WINAPI Close(HANDLE file);',
    ],
    reads: ['1 int start(int a)', '2 foo_t find(int a) {}', '3 struct dev* first(int a) {}', '4 BOOL Close(HANDLE file)'],
  },
  {
    what: 'between the type and the name',
    code: [
      'int CALLCONV start(int a) { return g(a); }',
      'void *CALLCONV find(int a);',
      'static int __init setup(void) { return g(1); }',
      'static __always_inline u32 low(u32 a) { return g(a); }',
    ],
    reads: ['1 int start(int a) {}', '2 void* find(int a)', '3 static int setup() {}', '4 static u32 low(u32 a) {}'],
  },
  {
    what: 'behind the parameters, on lines of their own too',
    code: [
      'static int lock(struct dev *d)',
      '\t__acquires(d->lock)',
      '\t__releases(d->lock)',
      '{',
      '\treturn g(2);',
      '}',
      'extern void *get(unsigned long n) __malloc __alloc_size(1);',
    ],
    reads: ['1 static int lock(struct dev* d) {}', '7 void* get(unsigned long n)'],
  },
  {
    what: 'given arguments, before the type and behind it',
    code: ['__printf(1, 2) int report(const char *fmt, ...);', 'int __printf(1, 2) warn(const char *fmt, ...) { return g(fmt); }'],
    reads: ['1 int report(const char* fmt, ...)', '2 int warn(const char* fmt, ...) {}'],
  },
  {
    what: 'on variables, with values or without',
    code: [
      'static const int table[] __maybe_unused = { 1, 2 };',
      'static int counter __read_mostly;',
      'static struct dev boot_dev __initdata;',
      'static int limit __read_mostly = 3;',
      'int after(void) { return g(1); }',
    ],
    reads: ['5 int after() {}'],
  },
  {
    what: 'on a struct and its members',
    code: [
      'struct EXPORT packet { int a; unsigned long flags ____cacheline_aligned; char b __aligned(4) __nonstring; int n; unsigned char data[] __counted_by(n); } __packed __aligned(8);',
    ],
    reads: ['1 struct packet { int a; unsigned long flags; char b; int n; unsigned char[] data }'],
  },
  {
    what: 'a name like any other, before a keyword of the type',
    code: [
      'local void fill OF((state *s, int flush));',
      'local int refill(state *s) { return g(s); }',
      'static local struct dev *first(int a);',
      'struct config { atomic_word int clients; int n; };',
    ],
    reads: ['1 void fill(state* s, int flush)', '2 int refill(state* s) {}', '3 static struct dev* first(int a)', '4 struct config { int clients; int n }'],
  },
  {
    what: 'on enumerators',
    code: ['enum level { LOW DEPRECATED = 1, HIGH };', 'int after(void) { return g(HIGH); }'],
    reads: ['2 int after() {}'],
  },
  {
    what: 'around the type',
    code: ['PUBLIC_API(const char *) name(void);', 'PUBLIC_API(XML_Bool) pick(int a) { return g(a); }'],
    reads: ['1 const char* name()', '2 XML_Bool pick(int a) {}'],
  },
  {
    what: 'a type that a macro makes of another',
    langs: ['c'],
    code: ['STACK_OF(X509) *chain(int a);', 'int verify(STACK_OF(X509) *chain, int n);'],
    reads: ['1 STACK_OF(X509)* chain(int a)', '2 int verify(STACK_OF(X509)* chain, int n)'],
  },
  {
    what: 'a type that a macro makes of another, which the C++ grammar has no word for',
    langs: ['cpp'],
    code: ['STACK_OF(X509) *chain(int a);', 'int verify(STACK_OF(X509) *chain, int n);'],
    reads: ['1 STACK_OF* chain(int a)', '2 int verify(STACK_OF* chain, int n)'],
  },
  {
    what: 'around the parameters',
    code: ['extern int deflate OF((z_streamp strm, int flush));', 'struct ops { int (*open) PARAMS((struct ops *self, int mode)); int n; };'],
    reads: ['1 int deflate(z_streamp strm, int flush)', '2 struct ops { int (*)(struct ops* self, int mode) open; int n }'],
  },
  {
    what: 'around a name',
    code: [
      'int start(int UNUSED(argc), char *UNUSED(argv)) { return g(1); }',
      'static int NS(scan)(int a) { return NS(next)(a); }',
      'int FNAME(ztrsv, ZTRSV)(int n) { return n; }',
    ],
    reads: ['1 int start(int argc, char* argv) {}', '2 static int scan(int a) {}', '3 int FNAME(ztrsv,ZTRSV)(int n) {}'],
  },
  {
    what: 'a calling convention of a pointer to a function',
    code: [
      'typedef void (CALLBACK *handler)(void *data, int n);',
      'struct ops { int (WINAPI *open)(int a); int n; };',
      'int add(void (CALLBACK *fn)(int), int n) { return g(n); }',
      'int CALLBACK each(void (*)(int), int n);',
    ],
    reads: ['2 struct ops { int (*)(int a) open; int n }', '3 int add(void (*)(int) fn, int n) {}', '4 int each(void (*)(int), int n)'],
  },
  {
    what: 'on parameters; a type in capitals is none',
    code: [
      '_Check_return_ BOOL WINAPI Read(_In_ HANDLE file, _Out_writes_(size) LPVOID to, DWORD size, OUT DWORD *read);',
      'static int same(KEY s1, KEY s2, HANDLE, void *data __unused) __must_check;',
    ],
    reads: ['1 BOOL Read(HANDLE file, LPVOID to, DWORD size, DWORD* read)', '2 static int same(KEY s1, KEY s2, HANDLE, void* data)'],
  },
  {
    what: 'lines of nothing but macros',
    code: [
      'DEFINE_TABLE(rows)',
      'int first(int a) { return g(a); }',
      'MODULE_LICENSE("GPL");',
      'EXPORT_SYMBOL(first);',
      'int second(int a) { return g(a); }',
    ],
    reads: ['2 int first(int a) {}', '5 int second(int a) {}'],
  },
  {
    what: 'a name in parentheses, as Lua declares its functions',
    code: [
      'LUA_API void (lua_pop) (lua_State *L, int n);',
      'LUA_API const char *(lua_name) (lua_State *L);',
      'LUA_API int (lua_top) (lua_State *L);',
      'int (plain)(lua_State *L);',
    ],
    reads: [
      '1 void lua_pop(lua_State* L, int n)',
      '2 const char* lua_name(lua_State* L)',
      '3 int lua_top(lua_State* L)',
      '4 int plain(lua_State* L)',
    ],
  },
  {
    what: 'on a class',
    langs: ['cpp'],
    code: [
      'class EXPORT Plain { public: void run(); int a; };',
      'class EXPORT Derived final : public Plain { void run() override; };',
      'class CAPABILITY("mutex") Mutex { public: void lock() ACQUIRE(); };',
      'namespace inner VISIBLE { struct PACKED Two { int a; }; }',
    ],
    reads: [
      '1 class Plain { int a }',
      '1 void Plain::run()',
      '2 class Derived : Plain {  }',
      '2 override void Derived::run()',
      '3 class Mutex {  }',
      '3 void Mutex::lock()',
      '4 struct inner::Two { int a }',
    ],
  },
  {
    what: 'on the members of a class',
    langs: ['cpp'],
    code: [
      'class Log {',
      ' public:',
      '  void write(int n) REQUIRES(mu_) { g(n); }',
      '  int size() const noexcept REQUIRES(mu_);',
      '  virtual void flush() REQUIRES(mu_) override;',
      '  API Log(int a);',
      '  API ~Log();',
      '  API static Log make();',
      ' private:',
      '  std::map<std::string, int> rows_ GUARDED_BY(mu_);',
      '  int size_ GUARDED_BY(mu_) = 0;',
      '  Log* next_ PT_GUARDED_BY(mu_);',
      '};',
      'Log::Log(int a) NOEXCEPT : size_(a) { g(a); }',
    ],
    reads: [
      '1 class Log { std::map<std::string, int> rows_; int size_; Log* next_ }',
      '3 void Log::write(int n) {}',
      '4 int Log::size() const',
      '5 virtual override void Log::flush()',
      '6 Log::Log(int a)',
      '7 Log::~Log()',
      '8 static Log Log::make()',
      '14 Log::Log(int a) {}',
    ],
  },
  {
    what: 'Qt',
    langs: ['cpp'],
    code: [
      'class Q_CORE_EXPORT Window : public QObject {',
      '  Q_OBJECT',
      '  Q_PROPERTY(int width READ width WRITE setWidth NOTIFY resized)',
      ' public:',
      '  explicit Window(QObject *parent = nullptr);',
      '  Q_INVOKABLE int width() const;',
      ' signals:',
      '  void resized();',
      ' public slots:',
      '  void setWidth(int w);',
      ' private:',
      '  Q_DISABLE_COPY(Window)',
      '  int width_;',
      '};',
    ],
    reads: [
      '1 class Window : QObject { int width_ }',
      '5 explicit Window::Window(QObject* parent)',
      '6 int Window::width() const',
      '8 void Window::resized()',
      '10 void Window::setWidth(int w)',
    ],
  },
  {
    what: 'a macro before an access specifier, where what follows could be the width of a bit field',
    langs: ['cpp'],
    code: ['class Dial : public Widget {', '  Q_OBJECT', ' public:', '  Dial(Widget *parent);', ' private:', '  NO_COPY(Dial)', ' protected:', '  Dial(Dial *next);', '  int angle;', '};'],
    reads: ['1 class Dial : Widget { int angle }', '4 Dial::Dial(Widget* parent)', '8 Dial::Dial(Dial* next)'],
  },
  {
    what: 'COM',
    langs: ['cpp'],
    code: [
      'struct IShape : IUnknown {',
      '  STDMETHOD(Draw)(int n) PURE;',
      '  virtual HRESULT STDMETHODCALLTYPE Move(int a) = 0;',
      '};',
      'STDMETHODIMP Shape::Draw(int n) { return g(n); }',
      'STDMETHODIMP_(ULONG) Shape::AddRef() { return g(1); }',
    ],
    reads: [
      '1 struct IShape : IUnknown {  }',
      '2 STDMETHOD IShape::Draw(int n)',
      '3 virtual abstract HRESULT IShape::Move(int a)',
      '5 STDMETHODIMP Shape::Draw(int n) {}',
      '6 ULONG Shape::AddRef() {}',
    ],
  },
  {
    what: 'known by what the file defines them as',
    code: [
      '#define hot __attribute__((hot))',
      '#define api_call EXPORT',
      '#define handle void *',
      '#ifdef _MSC_VER',
      '#define quick __forceinline',
      '#else',
      '#define quick inline',
      '#endif',
      'static hot int f(int a) { return g(a); }',
      'quick int k(int a) { return g(a); }',
      'static handle open_it(int a) __must_check;',
    ],
    reads: ['9 static int f(int a) {}', '10 int k(int a) {}', '11 static handle open_it(int a)'],
  },
];

describe('macros in declarations', () => {
  for (const c of MACROS) check(c);

  for (const lang of langsOf('cc')) {
    it(`the calls of the functions they stand at (${lang})`, async () => {
      const f = await read(lang, ['API int start(int a) { return first(a); }', 'static int NS(scan)(int a) { return NS(next)(a); }', 'static int __init setup(void) {', '  return last(1);', '}']);
      assert.deepEqual(f.calls.map((c) => `${c.caller.split('(')[0]} ${c.name}@${c.line}`), ['start first@1', 'scan next@2', 'setup last@4']);
    });

    it(`a word that looks like none is not taken out: the error stays, what is around it is read (${lang})`, async () => {
      const f = await read(lang, ['int before(void) { return 1; }', 'int count total;', 'static int EXPORT ok(int a) { return g(a); }', 'int bad(int a) { return g(; }', 'int after(void) { return 2; }']);
      assert.deepEqual(f.syntaxErrors?.map((e) => e.line), [2, 4]);
      assert.deepEqual(reads(f).filter((r) => !r.includes('bad')), ['1 int before() {}', '3 static int ok(int a) {}', '5 int after() {}']);
    });

    it(`a declaration without its semicolon stays an error (${lang})`, async () => {
      for (const line of ['count_t total', 'int total', 'typedef struct { int a; } point_t', 'extern struct dev boot_dev']) {
        const f = await read(lang, [line, 'int area(int w);']);
        assert.ok(f.syntaxErrors?.length, line);
      }
    });

    it(`types in capitals stay types beside a place that failed (${lang})`, async () => {
      const f = await read(lang, ['BOOL WINAPI Open(HWND window, UINT message, WPARAM first);', 'static KEY *lookup(HASH_TABLE *table, KEY name) {', '  return find(table, name);', '}', 'DWORD count __read_mostly;']);
      assert.deepEqual(reads(f), ['1 BOOL Open(HWND window, UINT message, WPARAM first)', '2 static KEY* lookup(HASH_TABLE* table, KEY name) {}']);
    });
  }
});

const FORMS: Case[] = [
  {
    what: 'names in parentheses, functions that return pointers to functions or arrays',
    code: [
      'int (paren)(int a) { return g(a); }',
      'void (*handler(int n))(int) { return g(n); }',
      'int (*rows(int a))[3] { return g(a); }',
      'void (*variable)(int);',
      'int (*fns[3])(int);',
      'int after(void);',
    ],
    reads: ['1 int paren(int a) {}', '2 void (*)(int) handler(int n) {}', '3 int (*)[3] rows(int a) {}', '6 int after()'],
  },
  {
    what: 'types without attributes, comments and default values, with const',
    code: [
      'int f(const char *data __attribute__((unused)), int /* count */ n, volatile int *flags, int rows[4], void (*done)(int));',
      'struct s { const char *name; volatile int flags; int a __attribute__((aligned(8))); int (*open)(const char *path, int mode); int rows [4]; char *const *argv; unsigned bits : 3; };',
    ],
    reads: [
      '1 int f(const char* data, int n, volatile int* flags, int[4] rows, void (*)(int) done)',
      '2 struct s { const char* name; volatile int flags; int a; int (*)(const char* path, int mode) open; int[4] rows; char* const* argv; unsigned bits }',
    ],
  },
  {
    what: 'default values and attributes of C++',
    langs: ['cpp'],
    code: [
      'void f([[maybe_unused]] int n, const std::vector<int> &v = other(), std::function<bool(int)> pred = [](int a) { return a == 3; }, int (S::*mem)(int) = &S::x);',
      'struct s { [[no_unique_address]] int a; alignas(16) char b[4]; const std::string name{"a"}; static constexpr int k = 3; void (S::*pick_)(int); };',
      'constexpr const char *const text(int a) { return g(a); }',
      'int const &ref(int a);',
    ],
    reads: [
      '1 void f(int n, const std::vector<int>& v, std::function<bool(int)> pred, int (S::*)(int) mem)',
      '2 struct s { int a; char[4] b; const std::string name; int k; void (*)(int) pick_ }',
      '3 const char* text(int a) {}',
      '4 const int& ref(int a)',
    ],
  },
  {
    what: 'conversions',
    langs: ['cpp'],
    code: [
      'struct Box {',
      '  explicit operator bool() const { return g(1); }',
      '  operator const char *() const;',
      '  operator std::vector<int>() const { return g(2); }',
      '  template <class T> operator T*() { return g(3); }',
      '  virtual operator long() = 0;',
      '};',
      'Box::operator const char *() const { return g(4); }',
    ],
    reads: [
      '1 struct Box {  }',
      '2 explicit bool Box::operator bool() const {}',
      '3 const char* Box::operator const char*() const',
      '4 std::vector<int> Box::operator std::vector<int>() const {}',
      '5 template T* Box::operator T*() {}',
      '6 virtual abstract long Box::operator long()',
      '8 const char* Box::operator const char*() const {}',
    ],
  },
  {
    what: 'friends',
    langs: ['cpp'],
    code: [
      'namespace geo {',
      'class Box {',
      '  friend bool operator==(const Box &a, const Box &b) { return g(a); }',
      '  friend void swap(Box &a, Box &b);',
      '  friend class Maker;',
      '  struct Part { friend int peek(const Part &p) { return g(p); } int n; };',
      '  int n;',
      '};',
      '}',
    ],
    reads: [
      '2 class geo::Box { int n }',
      '3 friend bool geo::operator==(const Box& a, const Box& b) {}',
      '6 struct geo::Box::Part { int n }',
      '6 friend int geo::peek(const Part& p) {}',
    ],
  },
  {
    what: 'constructors and destructors have no type',
    langs: ['cpp'],
    code: ['struct Box { Box(); API Box(int a); API ~Box(); API static Box make(); };', 'API Box::Box(int a) { g(a); }'],
    reads: ['1 struct Box {  }', '1 Box::Box()', '1 Box::Box(int a)', '1 Box::~Box()', '1 static Box Box::make()', '2 Box::Box(int a) {}'],
  },
];

describe('forms of declarations', () => {
  for (const c of FORMS) check(c);
});
