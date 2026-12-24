/**
 * The syntax tree the extractors walk (src/core/source/syntaxtree.ts) says of every node what tree-sitter says of it,
 * in every language, and makes each node once.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import type { Node } from 'web-tree-sitter';
import { walk } from '../src/core/analysis/analyze';
import { loadParsers, type Parsers } from '../src/core/analysis/extract';
import { rootOf, type SyntaxNode } from '../src/core/source/syntaxtree';
import { ALL_LANGS, languageOf, type Lang } from '../src/shared/langs';
import { programIn } from './programs';

const ROOT = path.resolve(__dirname, '..');
let parsers: Parsers;
before(async () => {
  parsers = await loadParsers(path.join(ROOT, 'dist', 'wasm'));
});

/** Both trees of a text, node by node: `check` gets the same node of each. */
async function together(lang: Lang, text: string, check: (mine: SyntaxNode, theirs: Node) => void): Promise<void> {
  const tree = (await parsers.of(lang)).parse(text)!;
  try {
    const visit = (mine: SyntaxNode, theirs: Node) => {
      check(mine, theirs);
      theirs.children.forEach((c, i) => visit(mine.children[i], c!));
    };
    visit(rootOf(tree, text), tree.rootNode);
  } finally {
    tree.delete();
  }
}

const ids = (nodes: readonly ({ id: number } | null)[]) => nodes.map((n) => n?.id);

describe('the syntax tree says what tree-sitter says', () => {
  const examples = walk(path.join(ROOT, 'examples')).files.map((f) => ({ rel: f.rel, text: fs.readFileSync(f.abs, 'utf8') }));
  /** Of each language: its examples, a made-up program, and code that does not parse. */
  const texts = (lang: Lang) => [
    ...examples.filter((f) => languageOf(f.rel, f.text) === lang).map((f) => f.text),
    ...programIn(lang, 2).map((f) => f.text),
    ...programIn(lang, 1).map((f) => f.text.replace(/\)/g, '')),
    'é = "한글" + (1',
    '',
  ];
  for (const lang of ALL_LANGS)
    it(lang, async () => {
      const seen = new Set<string>();
      const fields = (await parsers.of(lang)).language!.fields.filter((f): f is string => !!f);
      for (const text of texts(lang))
        await together(lang, text, (mine, theirs) => {
          seen.add(theirs.type);
          for (const what of ['id', 'type', 'isNamed', 'startIndex', 'endIndex', 'text', 'hasError', 'isError', 'isMissing', 'childCount'] as const) assert.equal(mine[what], theirs[what], `${what} of ${theirs.type} in ${text.slice(0, 80)}`);
          assert.deepEqual([mine.startPosition, mine.endPosition], [theirs.startPosition, theirs.endPosition]);
          assert.deepEqual([ids(mine.children), ids(mine.namedChildren)], [ids(theirs.children), ids(theirs.namedChildren)]);
          assert.deepEqual([mine.child(1)?.id, mine.namedChild(0)?.id], [theirs.child(1)?.id, theirs.namedChild(0)?.id]);
          assert.equal(mine.parent?.id, theirs.parent?.id);
          for (const f of fields) {
            assert.equal(mine.childForFieldName(f)?.id, theirs.childForFieldName(f)?.id, `${f} of ${theirs.type}`);
            assert.deepEqual(ids(mine.childrenForFieldName(f)), ids(theirs.childrenForFieldName(f)), `all ${f} of ${theirs.type}`);
          }
          // (of an empty file tree-sitter does not even list the root)
          if (!text || mine.parent?.parent) return;
          for (const types of ['ERROR', 'identifier', theirs.type, ['comment', 'call', 'call_expression', 'if']]) assert.deepEqual(ids(mine.descendantsOfType(types)), ids(theirs.descendantsOfType(types)), `${String(types)} in ${theirs.type}`);
        });
      assert.ok(seen.has('ERROR') && seen.size > 30, `${seen.size} kinds of nodes compared`);
    });
});

describe('each node is made once', () => {
  it('whichever way it is reached', async () => {
    const text = 'def f(a, b=1):\n    return g(a)\n';
    const tree = (await parsers.of('python')).parse(text)!;
    const root = rootOf(tree, text);
    const [f] = root.descendantsOfType('function_definition');
    assert.equal(f, root.child(0));
    assert.equal(f.childForFieldName('name'), f.namedChildren[0]);
    assert.equal(f.childForFieldName('body')!.parent, f);
    assert.equal(f.childForFieldName('no such field'), null);
    assert.equal(root.parent, null);
    tree.delete();
  });
});
