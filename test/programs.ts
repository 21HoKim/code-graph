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

/** The files of a program of `modules` modules in a language. */
export const programIn = (lang: Lang, modules: number): SourceFile[] => modulesOf(modules).flatMap(WRITERS[lang]);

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

export const messagesIn = (lang: Lang, n: number): SourceFile => MESSAGES[lang](n);
export const loopIn = (lang: Lang, calls: number): SourceFile => LOOPS[lang](calls);
/** Whether its programs are built before they run (test/host-perf.mjs asks: a call costs an interpreter more). */
export const isBuilt = (lang: Lang): boolean => familyTraits(lang).built;
export { ALL_LANGS } from '../src/shared/langs';
