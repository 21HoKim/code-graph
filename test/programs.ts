/**
 * Programs made up in every language, as large as asked for and the same every time: folders of modules, a class (in C
 * a struct) of six functions in each, every function calling others. What the analysis does with them is counted
 * (host-work.ts) and timed (host-perf.mjs).
 */
import { familyTraits, type Lang } from '../src/shared/langs';

export interface SourceFile {
  rel: string;
  text: string;
}

const METHODS = 6;
const PER_FOLDER = 10;

/** A module, and what its functions call: function `call` of module `to`. */
interface Module {
  i: number;
  folder: string;
  functions: { to: Module; call: number }[][];
}

const folderOf = (i: number) => `part${Math.floor(i / PER_FOLDER)}`;

function modulesOf(count: number): Module[] {
  const modules = Array.from({ length: count }, (_, i): Module => ({ i, folder: folderOf(i), functions: [] }));
  // most calls stay near, a few go anywhere, as in real programs
  for (const m of modules)
    for (let f = 0; f < METHODS; f++) {
      const near = modules[(m.i + 1 + f) % count];
      const far = modules[(m.i * 7 + f * 13 + 3) % count];
      m.functions.push([{ to: near, call: (f + 1) % METHODS }, ...(f % 2 ? [{ to: far, call: (f + 2) % METHODS }] : [])]);
    }
  return modules;
}

const lines = (...parts: (string | string[])[]) => parts.flat().join('\n') + '\n';
/** The modules a module calls, each once. */
const needs = (m: Module) => [...new Set(m.functions.flat().map((c) => c.to))].filter((o) => o !== m);

const WRITERS: Readonly<Record<Lang, (m: Module) => SourceFile[]>> = {
  c: (m) => {
    const type = (o: Module) => `struct unit${o.i}`;
    const head = (o: Module, f: number) => `int unit${o.i}_step${f}(${type(o)} *self, int v)`;
    return [
      { rel: `src/${m.folder}/unit${m.i}.h`, text: lines('#pragma once', `${type(m)} {`, '  int total;', '  const char *name;', '};', m.functions.map((_, f) => `${head(m, f)};`)) },
      {
        rel: `src/${m.folder}/unit${m.i}.c`,
        text: lines(
          `#include "unit${m.i}.h"`,
          needs(m).map((o) => `#include "../${o.folder}/unit${o.i}.h"`),
          m.functions.flatMap((calls, f) => [
            `${head(m, f)} {`,
            ...calls.flatMap((c, k) => [`  ${type(c.to)} o${k} = {0, "o${k}"};`, `  v += unit${c.to.i}_step${c.call}(&o${k}, v + ${k});`]),
            `  if (v > ${10 * f}) self->total += v;`,
            '  return v;',
            '}',
          ]),
        ),
      },
    ];
  },
  cpp: (m) => [
    {
      rel: `src/${m.folder}/unit${m.i}.hpp`,
      text: lines('#pragma once', '#include <string>', `namespace ${m.folder} {`, `class Unit${m.i} {`, 'public:', m.functions.map((_, f) => `  int step${f}(int v);`), 'private:', '  int total_ = 0;', '  std::string name_;', '};', '}'),
    },
    {
      rel: `src/${m.folder}/unit${m.i}.cpp`,
      text: lines(
        `#include "unit${m.i}.hpp"`,
        needs(m).map((o) => `#include "../${o.folder}/unit${o.i}.hpp"`),
        `namespace ${m.folder} {`,
        m.functions.flatMap((calls, f) => [
          `int Unit${m.i}::step${f}(int v) {`,
          ...calls.flatMap((c, k) => [`  ${c.to.folder}::Unit${c.to.i} o${k};`, `  v += o${k}.step${c.call}(v + ${k});`]),
          `  if (v > ${10 * f}) total_ += v;`,
          '  return v;',
          '}',
        ]),
        '}',
      ),
    },
  ],
  python: (m) => [
    ...(m.i % PER_FOLDER ? [] : [{ rel: `src/${m.folder}/__init__.py`, text: '' }]),
    {
      rel: `src/${m.folder}/unit${m.i}.py`,
      text: lines(
        needs(m).map((o) => `from ${o.folder}.unit${o.i} import Unit${o.i}`),
        '',
        `class Unit${m.i}:`,
        '    def __init__(self) -> None:',
        '        self.total = 0',
        `        self.name = "unit${m.i}"`,
        m.functions.flatMap((calls, f) => [
          '',
          `    def step${f}(self, v: int) -> int:`,
          ...calls.flatMap((c, k) => [`        o${k} = Unit${c.to.i}()`, `        v += o${k}.step${c.call}(v + ${k})`]),
          `        if v > ${10 * f}:`,
          '            self.total += v',
          '        return v',
        ]),
      ),
    },
  ],
};

const PORT = 7000;

/**
 * What a module that talks to the outside has besides, `next` and `after` being the two such modules after it. `talk`
 * opens a file and gets a connection from `open` of the next one, which returns what `dial` of the one after that
 * returns; it hands both to a module that sends on it, that one to one that receives, and that one to one that writes
 * to the file and closes the connection. `report` is a name they all have a function of.
 */
const TALKERS: Readonly<Record<Lang, (m: Module, next: Module, after: Module) => SourceFile[]>> = {
  c: (m, next, after) => {
    const header = (o: Module) => `${o.folder}/link${o.i}.h`;
    const step = (o: Module, does: string) => `void link${o.i}_${does}(int fd, FILE *log, int left)`;
    return [
      {
        rel: `src/${header(m)}`,
        text: lines('#pragma once', '#include <stdio.h>', `int link${m.i}_dial(const char *host, int port);`, `int link${m.i}_open(void);`, `${step(m, 'send')};`, `${step(m, 'receive')};`, `${step(m, 'finish')};`),
      },
      {
        rel: `src/${m.folder}/link${m.i}.c`,
        text: lines(
          [m, next, after].map((o) => `#include "../${header(o)}"`),
          ['#include <arpa/inet.h>', '#include <sys/socket.h>', '#include <unistd.h>'],
          [`int link${m.i}_dial(const char *host, int port) {`, '  struct sockaddr_in to = {0};', '  int fd = socket(AF_INET, SOCK_STREAM, 0);', '  to.sin_port = htons(port);'],
          ['  inet_pton(AF_INET, host, &to.sin_addr);', '  connect(fd, (struct sockaddr *)&to, sizeof to);', '  return fd;', '}'],
          [`int link${m.i}_open(void) {`, `  return link${next.i}_dial("10.0.0.3", ${PORT + m.i});`, '}'],
          [`${step(m, 'send')} {`, '  send(fd, "x", 1, 0);', `  link${after.i}_receive(fd, log, left - 1);`, '}'],
          [`${step(m, 'receive')} {`, '  char got[16];', '  recv(fd, got, sizeof got, 0);', `  link${after.i}_finish(fd, log, left - 1);`, '}'],
          [`${step(m, 'finish')} {`, '  fprintf(log, "%d", left);', '  close(fd);', '}'],
          ['static void report(FILE *log) {', '  fputs("opened", log);', '}'],
          [`void link${m.i}_talk(void) {`, `  int fd = link${next.i}_open();`, `  FILE *log = fopen("/var/log/link${m.i}.log", "a");`, '  report(log);', `  link${after.i}_send(fd, log, 2);`, '}'],
        ),
      },
    ];
  },
  cpp: (m, next, after) => {
    const header = (o: Module) => `${o.folder}/link${o.i}.hpp`;
    const type = (name: string) => [`class ${name}${m.i} {`, 'public:', `  explicit ${name}${m.i}(int fd) : fd_(fd) {}`, '  void run(std::ofstream &log);', 'private:', '  int fd_;', '};'];
    const handsTo = (name: string) => [`  ${after.folder}::${name}${after.i} next(fd_);`, '  next.run(log);', '}'];
    return [
      {
        rel: `src/${header(m)}`,
        text: lines(
          ['#pragma once', '#include <fstream>', `#include "unit${m.i}.hpp"`, `namespace ${m.folder} {`, `int dial${m.i}(const char *host, int port);`, `int open${m.i}();`],
          [...type('Sender'), ...type('Receiver'), ...type('Closer'), '}'],
          ['namespace app {', `void report(std::ofstream &log, const ${m.folder}::Unit${m.i} &by);`, '}'],
        ),
      },
      {
        rel: `src/${m.folder}/link${m.i}.cpp`,
        text: lines(
          [m, next, after].map((o) => `#include "../${header(o)}"`),
          ['#include <arpa/inet.h>', '#include <sys/socket.h>', '#include <unistd.h>'],
          ['namespace app {', `void report(std::ofstream &log, const ${m.folder}::Unit${m.i} &by) {`, '  log << "opened";', '}', '}'],
          `namespace ${m.folder} {`,
          [`int dial${m.i}(const char *host, int port) {`, '  sockaddr_in to{};', '  int fd = socket(AF_INET, SOCK_STREAM, 0);', '  to.sin_port = htons(port);'],
          ['  inet_pton(AF_INET, host, &to.sin_addr);', '  connect(fd, reinterpret_cast<sockaddr *>(&to), sizeof to);', '  return fd;', '}'],
          [`int open${m.i}() {`, `  return ${next.folder}::dial${next.i}("10.0.0.3", ${PORT + m.i});`, '}'],
          [`void Sender${m.i}::run(std::ofstream &log) {`, '  send(fd_, "x", 1, 0);', ...handsTo('Receiver')],
          [`void Receiver${m.i}::run(std::ofstream &log) {`, '  char got[16];', '  recv(fd_, got, sizeof got, 0);', ...handsTo('Closer')],
          [`void Closer${m.i}::run(std::ofstream &log) {`, '  log << "done";', '  close(fd_);', '}'],
          [`void talk${m.i}() {`, `  int fd = ${next.folder}::open${next.i}();`, `  std::ofstream log("/var/log/link${m.i}.log");`, `  Unit${m.i} by;`, '  app::report(log, by);'],
          [`  ${after.folder}::Sender${after.i} next(fd);`, '  next.run(log);', '}', '}'],
        ),
      },
    ];
  },
  python: (m, next, after) => {
    const type = (name: string, does: string, then: string) => ['', `class ${name}${m.i}:`, '    def __init__(self, sock):', '        self.sock = sock', '', '    def run(self, log):', `        ${does}`, `        ${then}`];
    const handsTo = (name: string) => `${name}${after.i}(self.sock).run(log)`;
    return [
      {
        rel: `src/${m.folder}/link${m.i}.py`,
        text: lines(
          ['import socket', `from ${next.folder}.link${next.i} import dial${next.i}, open${next.i}`, `from ${after.folder}.link${after.i} import Sender${after.i}, Receiver${after.i}, Closer${after.i}`],
          ['', `def dial${m.i}(host, port):`, '    sock = socket.create_connection((host, port))', '    return sock'],
          ['', `def open${m.i}():`, `    return dial${next.i}("10.0.0.3", ${PORT + m.i})`],
          type('Sender', 'self.sock.sendall(b"x")', handsTo('Receiver')),
          type('Receiver', 'self.sock.recv(16)', handsTo('Closer')),
          type('Closer', 'log.write("done")', 'self.sock.close()'),
          ['', 'def report(log):', '    log.write("opened")'],
          ['', `def talk${m.i}():`, `    sock = open${next.i}()`, `    log = open("/var/log/link${m.i}.log", "a")`, '    report(log)', `    Sender${after.i}(sock).run(log)`],
        ),
      },
    ];
  },
};

/**
 * What starts a program of such modules. It is made of all of them, as each needs others, but calls one only when it is
 * given an argument: they would never come to an end.
 */
const STARTS: Readonly<Record<Lang, SourceFile>> = {
  c: {
    rel: 'src/main.c',
    text: lines('#include "part0/unit0.h"', 'int main(int argc, char **argv) {', '  struct unit0 o = {0, argv[0]};', '  return argc > 1 ? unit0_step0(&o, argc) : 0;', '}'),
  },
  cpp: {
    rel: 'src/main.cpp',
    text: lines('#include "part0/unit0.hpp"', 'int main(int argc, char **) {', '  part0::Unit0 o;', '  return argc > 1 ? o.step0(argc) : 0;', '}'),
  },
  python: {
    rel: 'src/main.py',
    text: lines(['import sys', '', '', 'def main():', '    if len(sys.argv) > 1:', '        from part0.unit0 import Unit0', '        Unit0().step0(len(sys.argv))'], ['', '', 'if __name__ == "__main__":', '    main()']),
  },
};

/** The same with a start, so that it can be run. */
export const startedIn = (lang: Lang, modules: number): SourceFile[] => [...programIn(lang, modules), STARTS[lang]];

/** The files of a program of `modules` modules in a language; `talking`: every how many of them talk to the outside. */
export function programIn(lang: Lang, modules: number, talking = Infinity): SourceFile[] {
  const all = modulesOf(modules);
  const talkers = all.filter((_, i) => (i + 1) % talking === 0);
  const after = (i: number) => talkers[i % talkers.length];
  return [...all.flatMap(WRITERS[lang]), ...talkers.flatMap((m, i) => TALKERS[lang](m, after(i + 1), after(i + 2)))];
}

/** A small program in a folder of its own, its files and all that is in them named as in every other one. */
const ALIKE: Readonly<Record<Lang, (i: number) => SourceFile[]>> = {
  c: (i) => [
    { rel: `exercise${i}/lib/item.h`, text: lines('#pragma once', 'struct item {', '  int value;', '};', 'typedef struct item item_t;', 'int print(const item_t *a);') },
    { rel: `exercise${i}/lib/item.c`, text: lines('#include "lib/item.h"', '#include <stdio.h>', 'int print(const item_t *a) {', '  return printf("%d", a->value);', '}') },
    {
      rel: `exercise${i}/main.c`,
      text: lines('#include "lib/item.h"', ['static int solve(int v) {', `  return v + ${i};`, '}'], ['int main(void) {', '  item_t a = {solve(1)};', '  return print(&a);', '}']),
    },
  ],
  cpp: (i) => [
    { rel: `exercise${i}/lib/item.hpp`, text: lines('#pragma once', 'class Item {', 'public:', '  explicit Item(int v) : value_(v) {}', '  void print() const;', 'private:', '  int value_;', '};') },
    { rel: `exercise${i}/lib/item.cpp`, text: lines('#include "lib/item.hpp"', '#include <iostream>', 'void Item::print() const {', '  std::cout << value_;', '}') },
    {
      rel: `exercise${i}/main.cpp`,
      text: lines('#include "lib/item.hpp"', ['static int solve(int v) {', `  return v + ${i};`, '}'], ['int main() {', '  Item a(solve(1));', '  a.print();', '}']),
    },
  ],
  python: (i) => [
    { rel: `exercise${i}/item.py`, text: lines('class Item:', '    def __init__(self, v):', '        self.v = v', '', '    def show(self):', '        print(self.v)') },
    { rel: `exercise${i}/main.py`, text: lines('from item import Item', '', 'def solve(v):', `    return v + ${i}`, '', 'def main():', '    a = Item(solve(1))', '    a.show()', '', 'main()') },
  ],
};

/** Small programs side by side that have nothing to do with each other but every name, as exercises are. */
export const programsAlikeIn = (lang: Lang, count: number): SourceFile[] => Array.from({ length: count }, (_, i) => ALIKE[lang](i)).flat();

/** A program with a call that can only be guessed, and what it calls, as a language server would say. */
export interface Guessed {
  /** The lines of each file. */
  files: Record<string, string[]>;
  call: { file: string; line: number };
  to: { file: string; line: number; qname: string };
}

/** Two classes have the method that is called, and nothing says which of them it is; or two programs the function. */
export const GUESSED: Readonly<Record<Lang, Guessed>> = {
  c: {
    files: { 'a.c': ['int send(void);', 'void go(void) { send(); }'], 'one.c': ['int send(void) { return 1; }'], 'two.c': ['int send(void) { return 2; }'] },
    call: { file: 'a.c', line: 2 },
    to: { file: 'two.c', line: 1, qname: 'send' },
  },
  cpp: {
    files: { 'a.cpp': ['struct A { void send() {} };', 'struct B { void send() {} };', 'void go(auto& w) { w.send(); }'] },
    call: { file: 'a.cpp', line: 3 },
    to: { file: 'a.cpp', line: 2, qname: 'B::send' },
  },
  python: {
    files: { 'a.py': ['class A:', '    def send(self): pass', 'class B:', '    def send(self): pass', 'def go(w):', '    w.send()'] },
    call: { file: 'a.py', line: 6 },
    to: { file: 'a.py', line: 4, qname: 'a.B.send' },
  },
};

/**
 * A program that calls a function `calls` times over and says how long that took (`took 123`, in ns), the quickest of
 * ten times: what a call costs it, whatever else the machine did meanwhile.
 */
const LOOPS: Readonly<Record<Lang, (calls: number) => SourceFile>> = {
  c: (calls) => ({
    rel: 'main.c',
    text: lines(
      '#include <stdio.h>',
      '#include <time.h>',
      '',
      'static long add(long a, long b) { return a + b; }',
      '',
      'static long now(void) {',
      '  struct timespec t;',
      '  clock_gettime(CLOCK_MONOTONIC, &t);',
      '  return t.tv_sec * 1000000000 + t.tv_nsec;',
      '}',
      '',
      'int main(void) {',
      '  long n = 0, best = 0;',
      '  for (int round = 0; round < 10; round++) {',
      '    long start = now();',
      `    for (int i = 0; i < ${calls}; i++) n = add(n, i);`,
      '    long took = now() - start;',
      '    if (!round || took < best) best = took;',
      '  }',
      '  printf("took %ld\\n", best);',
      '  return n == 0;',
      '}',
    ),
  }),
  cpp: (calls) => ({
    rel: 'main.cpp',
    text: lines(
      '#include <chrono>',
      '#include <iostream>',
      '',
      'class Sum {',
      ' public:',
      '  long add(long a) { return total_ += a; }',
      '',
      ' private:',
      '  long total_ = 0;',
      '};',
      '',
      'int main() {',
      '  Sum sum;',
      '  auto best = std::chrono::nanoseconds::max();',
      '  for (int round = 0; round < 10; round++) {',
      '    const auto start = std::chrono::steady_clock::now();',
      `    for (int i = 0; i < ${calls}; i++) sum.add(i);`,
      '    const std::chrono::nanoseconds took = std::chrono::steady_clock::now() - start;',
      '    if (took < best) best = took;',
      '  }',
      '  std::cout << "took " << best.count() << std::endl;',
      '}',
    ),
  }),
  python: (calls) => ({
    rel: 'main.py',
    text: lines(
      'import time',
      '',
      '',
      'def add(a, b):',
      '    return a + b',
      '',
      '',
      'def main():',
      '    n = 0',
      '    rounds = []',
      '    for _ in range(10):',
      '        start = time.perf_counter_ns()',
      `        for i in range(${calls}):`,
      '            n = add(n, i)',
      '        rounds.append(time.perf_counter_ns() - start)',
      '    print("took", min(rounds))',
      '',
      '',
      'if __name__ == "__main__":',
      '    main()',
    ),
  }),
};

/** The same by several threads at once, each of which makes `calls` calls of one function. */
const CROWDS: Readonly<Record<Lang, (calls: number, threads: number) => SourceFile>> = {
  c: (calls, threads) => ({
    rel: 'main.c',
    text: lines(
      '#define _POSIX_C_SOURCE 199309L',
      '#include <pthread.h>',
      '#include <stdio.h>',
      '#include <time.h>',
      '',
      'static long add(long a, int b) { return a + b; }',
      '',
      'static void *adder(void *sum) {',
      '  long n = 0;',
      `  for (int i = 0; i < ${calls}; i++) n = add(n, i);`,
      '  *(long *)sum = n;',
      '  return 0;',
      '}',
      '',
      'static long now(void) {',
      '  struct timespec t;',
      '  clock_gettime(CLOCK_MONOTONIC, &t);',
      '  return t.tv_sec * 1000000000 + t.tv_nsec;',
      '}',
      '',
      'int main(void) {',
      `  pthread_t threads[${threads}];`,
      `  long sums[${threads}], best = 0;`,
      '  for (int round = 0; round < 10; round++) {',
      '    long start = now();',
      `    for (int i = 0; i < ${threads}; i++) pthread_create(&threads[i], 0, adder, &sums[i]);`,
      `    for (int i = 0; i < ${threads}; i++) pthread_join(threads[i], 0);`,
      '    long took = now() - start;',
      '    if (!round || took < best) best = took;',
      '  }',
      '  printf("took %ld\\n", best);',
      '  return sums[0] == 0;',
      '}',
    ),
  }),
  cpp: (calls, threads) => ({
    rel: 'main.cpp',
    text: lines(
      '#include <chrono>',
      '#include <iostream>',
      '#include <thread>',
      '#include <vector>',
      '',
      'class Sum {',
      ' public:',
      '  long add(long a) { return total_ += a; }',
      '',
      ' private:',
      '  long total_ = 0;',
      '};',
      '',
      'void adder() {',
      '  Sum sum;',
      `  for (int i = 0; i < ${calls}; i++) sum.add(i);`,
      '}',
      '',
      'int main() {',
      '  auto best = std::chrono::nanoseconds::max();',
      '  for (int round = 0; round < 10; round++) {',
      '    std::vector<std::thread> threads;',
      '    const auto start = std::chrono::steady_clock::now();',
      `    for (int i = 0; i < ${threads}; i++) threads.emplace_back(adder);`,
      '    for (auto &thread : threads) thread.join();',
      '    const std::chrono::nanoseconds took = std::chrono::steady_clock::now() - start;',
      '    if (took < best) best = took;',
      '  }',
      '  std::cout << "took " << best.count() << std::endl;',
      '}',
    ),
  }),
  python: (calls, threads) => ({
    rel: 'main.py',
    text: lines(
      'import threading',
      'import time',
      '',
      '',
      'def add(a, b):',
      '    return a + b',
      '',
      '',
      'def adder():',
      '    n = 0',
      `    for i in range(${calls}):`,
      '        n = add(n, i)',
      '',
      '',
      'def main():',
      '    rounds = []',
      '    for _ in range(10):',
      `        threads = [threading.Thread(target=adder) for _ in range(${threads})]`,
      '        start = time.perf_counter_ns()',
      '        for thread in threads:',
      '            thread.start()',
      '        for thread in threads:',
      '            thread.join()',
      '        rounds.append(time.perf_counter_ns() - start)',
      '    print("took", min(rounds))',
      '',
      '',
      'if __name__ == "__main__":',
      '    main()',
    ),
  }),
};

/** One connection of a program to itself, `n` messages of 16 bytes sent and received: what one costs, told in ns. */
const messagesInC = (rel: string) => (n: number): SourceFile => ({
  rel,
  text: lines(
    '#include <arpa/inet.h>',
    '#include <stdio.h>',
    '#include <string.h>',
    '#include <sys/socket.h>',
    '#include <time.h>',
    '',
    'static long now(void) {',
    '  struct timespec t;',
    '  clock_gettime(CLOCK_MONOTONIC, &t);',
    '  return t.tv_sec * 1000000000 + t.tv_nsec;',
    '}',
    '',
    'int main(void) {',
    '  struct sockaddr_in a;',
    '  socklen_t size = sizeof a;',
    '  memset(&a, 0, sizeof a);',
    '  a.sin_family = AF_INET;',
    '  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);',
    '  int server = socket(AF_INET, SOCK_STREAM, 0), out = socket(AF_INET, SOCK_STREAM, 0);',
    '  bind(server, (struct sockaddr *)&a, sizeof a);',
    '  listen(server, 1);',
    '  getsockname(server, (struct sockaddr *)&a, &size);',
    '  connect(out, (struct sockaddr *)&a, sizeof a);',
    '  int in = accept(server, 0, 0);',
    '  char b[16] = {0};',
    '  long best = 0;',
    '  for (int round = 0; round < 10; round++) {',
    '    long start = now();',
    `    for (int i = 0; i < ${n}; i++) {`,
    '      send(out, b, sizeof b, 0);',
    '      recv(in, b, sizeof b, MSG_WAITALL);',
    '    }',
    '    long took = now() - start;',
    '    if (!round || took < best) best = took;',
    '  }',
    '  printf("took %ld\\n", best);',
    '  return 0;',
    '}',
  ),
});

/** (C and C++ alike.) */
const addsInC = `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
static void rest(void) { Sleep(5); }
#else
#include <unistd.h>
static void rest(void) { usleep(5000); }
#endif

static int add(int a, int b) { return a + b; }

static int is(int argc, char **argv, const char *how) { return argc > 1 && strcmp(argv[1], how) == 0; }

int main(int argc, char **argv) {
  int endless = is(argc, argv, "endless");
  int sum = 0;
  int i;
  for (i = 0; endless || i < 3; i++) {
    sum = add(sum, i);
    if (endless) rest();
  }
  if (is(argc, argv, "fails")) abort();
  printf("sum %d\\n", sum);
  return 0;
}
`;

const MESSAGES: Readonly<Record<Lang, (n: number) => SourceFile>> = {
  c: messagesInC('main.c'),
  cpp: messagesInC('main.cpp'),
  python: (n) => ({
    rel: 'main.py',
    text: lines(
      'import socket',
      'import time',
      '',
      '',
      'def main():',
      '    server = socket.create_server(("127.0.0.1", 0))',
      '    out = socket.create_connection(server.getsockname())',
      '    inside, _ = server.accept()',
      '    data = bytes(16)',
      '    rounds = []',
      '    for _ in range(10):',
      '        start = time.perf_counter_ns()',
      `        for _ in range(${n}):`,
      '            out.sendall(data)',
      '            inside.recv(16)',
      '        rounds.append(time.perf_counter_ns() - start)',
      '    print("took", min(rounds))',
      '',
      '',
      'if __name__ == "__main__":',
      '    main()',
    ),
  }),
};

/** A program that adds 0, 1 and 2, then fails with the argument `fails`; with `endless` it goes on adding until it is ended. */
export const ADDS: Readonly<Record<Lang, string>> = {
  c: addsInC,
  cpp: addsInC,
  python: `import sys
import time


def add(a, b):
    return a + b


def main():
    endless = sys.argv[1:] == ["endless"]
    total = i = 0
    while endless or i < 3:
        total = add(total, i)
        i += 1
        if endless:
            time.sleep(0.005)
    if sys.argv[1:] == ["fails"]:
        raise ValueError("no more")
    print("sum", total)


if __name__ == "__main__":
    main()
`,
};

export const messagesIn = (lang: Lang, n: number): SourceFile => MESSAGES[lang](n);
export const loopIn = (lang: Lang, calls: number): SourceFile => LOOPS[lang](calls);
export const crowdIn = (lang: Lang, calls: number, threads: number): SourceFile => CROWDS[lang](calls, threads);
/** Whether its programs are built before they run (test/host-perf.mjs asks: a call costs an interpreter more). */
export const isBuilt = (lang: Lang): boolean => familyTraits(lang).built;
export { ALL_LANGS } from '../src/shared/langs';
