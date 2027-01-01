/**
 * Ids of entities (core/analysis/ids.ts): the same from one analysis to the next, a renamed file aside, whose name
 * some of them carry.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { extractFile, loadParsers } from '../src/core/analysis/extract';
import { movedId } from '../src/core/analysis/ids';
import { link } from '../src/core/analysis/link';
import type { Entity } from '../src/core/analysis/model';
import type { Lang } from '../src/shared/langs';

const WASM = path.join(__dirname, '..', 'dist', 'wasm');

async function entities(files: readonly (readonly [string, string[]])[]): Promise<Entity[]> {
  const parsers = await loadParsers(WASM);
  const facts = [];
  for (const [rel, lines] of files) facts.push(await extractFile(parsers, rel, lines.join('\n') + '\n'));
  return link(facts, { root: '/' }).entities;
}

/** Sources whose first file is renamed: names that only it sees, and names that other files have too. */
const RENAMED: Readonly<Record<Lang, { to: string; files: readonly (readonly [string, string[]])[]; carry: string[] }>> = {
  c: {
    to: 'net/link.c',
    files: [
      ['src/link.c', ['struct buf { int n; };', 'static int fill(struct buf *b) { return b->n; }', 'int send(int fd) { return fill(0) + fd; }', 'int open_link(void);', 'int open_link(void) { return send(1); }']],
      // a second program with a name of the first, and a path that ends like the renamed one
      ['lib/src/link.c', ['struct buf { char c; };', 'static int fill(struct buf *b) { return b->c; }', 'int send(int fd) { return fill(0) - fd; }', 'int main(void) { return send(2); }']],
    ],
    carry: ['cc:buf@src/link.c', 'cc:fill@src/link.c', 'cc:send@src/link.c'],
  },
  cpp: {
    to: 'src/links.cpp',
    files: [
      [
        'src/link.cpp',
        [
          'namespace net {',
          'namespace { struct Slot { int n; void clear(); }; void Slot::clear() { n = 0; } int spare() { return 1; } }',
          'static int size(int n) { return n; }',
          'static int size(const Slot& s) { return s.n; }',
          'int total() { Slot s; s.clear(); return size(1) + size(s) + spare(); }',
          '}',
        ],
      ],
      ['src/main.cpp', ['namespace net { int total(); }', 'static int size(int n) { return n; }', 'int main() { return net::total() + size(0); }']],
    ],
    carry: ['cc:net::size@src/link.cpp(int)', 'cc:net::size@src/link.cpp(Slot&)', 'cc:net::(anonymous)::Slot@src/link.cpp', 'cc:net::(anonymous)::spare@src/link.cpp'],
  },
  python: {
    to: 'app/route.py',
    files: [
      ['app/router.py', ['class Router:', '    def start(self):', '        def retry():', '            return 1', '        return retry()', '', 'def make():', '    return Router()']],
      ['app/__init__.py', []],
      ['lib/app/router.py', ['def make():', '    return 0']],
    ],
    carry: ['py:mod:app/router.py', 'py:app/router.py:Router.start', 'py:app/router.py:make'],
  },
};

describe('ids of entities', () => {
  for (const [lang, { to, files, carry }] of Object.entries(RENAMED)) {
    it(`${lang}: after a rename, what the file holds has the ids of an analysis under the new name`, async () => {
      const [[from, text], ...others] = files;
      const inFile = (file: string) => (e: Entity) => e.def?.file === file || e.decl?.file === file;
      const before = await entities(files);
      const after = await entities([[to, text], ...others]);
      const ids = before.filter(inFile(from)).map((e) => e.id);
      for (const id of carry) assert.ok(ids.includes(id), `${id} among ${ids.join(' ')}`);
      assert.deepEqual(ids.map((id) => movedId(id, from, to)), after.filter(inFile(to)).map((e) => e.id));
      // the ids of the other files do not have the path in them
      const rest = before.filter((e) => !inFile(from)(e) && (e.def ?? e.decl)).map((e) => e.id);
      assert.deepEqual(rest.map((id) => movedId(id, from, to)), rest);
    });
  }

  it('the path is replaced only where an id has one', () => {
    assert.equal(movedId('cc:a.c@a.c@a.c#1', 'a.c', 'b.c'), 'cc:b.c@b.c@b.c#1');
    assert.equal(movedId('py:mod:x/a.py', 'a.py', 'b.py'), 'py:mod:x/a.py');
    assert.equal(movedId('py:a.pyi:f', 'a.py', 'b.py'), 'py:a.pyi:f');
    assert.equal(movedId('cc:f', 'a.c', 'b.c'), 'cc:f');
  });
});
