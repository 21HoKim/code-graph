// A large C++ project made up for the browser tests and the speed check (test/ui): many folders, files, classes and
// calls between them, the same every time (a fixed seed). The samples in examples/ are small on purpose; this one is
// big enough for the compact placement and for a view whose every pan has a lot to move.
//
//   node scripts/synthetic-project.mjs <dir> [folders] [files per folder]
import fs from 'node:fs';
import path from 'node:path';

const [dir, folders = '8', files = '10'] = process.argv.slice(2);
if (!dir) {
  console.error('usage: node scripts/synthetic-project.mjs <dir> [folders] [files per folder]');
  process.exit(2);
}
const F = Number(folders);
const N = Number(files);
const METHODS = 6;

// a small deterministic generator (mulberry32)
let seed = 0x5eed;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const mods = [];
for (let f = 0; f < F; f++) for (let i = 0; i < N; i++) mods.push({ folder: `part${f}`, name: `Unit${f}_${i}`, f });

fs.rmSync(dir, { recursive: true, force: true });
for (const m of mods) {
  const folder = path.join(dir, 'src', m.folder);
  fs.mkdirSync(folder, { recursive: true });
  const methods = Array.from({ length: METHODS }, (_, k) => `step${k}`);
  fs.writeFileSync(
    path.join(folder, `${m.name}.hpp`),
    `#pragma once\nnamespace ${m.folder} {\nclass ${m.name} {\npublic:\n${methods.map((x) => `  int ${x}(int v);`).join('\n')}\n};\n}\n`,
  );
  // calls: mostly to the same or the next folder, some anywhere — as real code is mostly local
  const calls = [];
  const includes = new Set();
  for (const x of methods) {
    const body = [];
    const n = 1 + Math.floor(rand() * 3);
    for (let c = 0; c < n; c++) {
      const r = rand();
      const f = r < 0.5 ? m.f : r < 0.85 ? (m.f + 1) % F : Math.floor(rand() * F);
      const pool = mods.filter((o) => o.f === f && o !== m);
      const o = pool[Math.floor(rand() * pool.length)];
      includes.add(`#include "../${o.folder}/${o.name}.hpp"`);
      body.push(`  ${o.folder}::${o.name} o${c};\n  v += o${c}.step${Math.floor(rand() * METHODS)}(v);`);
    }
    calls.push(`int ${m.name}::${x}(int v) {\n${body.join('\n')}\n  return v;\n}`);
  }
  fs.writeFileSync(
    path.join(folder, `${m.name}.cpp`),
    `#include "${m.name}.hpp"\n${[...includes].join('\n')}\nnamespace ${m.folder} {\n${calls.join('\n')}\n}\n`,
  );
}
fs.writeFileSync(path.join(dir, 'src', 'main.cpp'), `#include "part0/Unit0_0.hpp"\nint main() {\n  part0::Unit0_0 u;\n  return u.step0(1) > 0 ? 0 : 1;\n}\n`);
console.log(`wrote ${mods.length * 2 + 1} files to ${dir}`);
