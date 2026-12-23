/**
 * Where the blocks stand (src/webview/layout/place.ts): apart from each other and inside what holds them, in the order
 * the signal flows, in a picture that fits its place, with few wires that cross and most that run straight. On small
 * pictures made by hand (pictures.ts), on many made up ones, and on the examples of every language.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import { HEADER_H } from '../src/webview/layout/labels';
import type { Box, FlowDir, LayoutStyle } from '../src/webview/layout/model';
import { Placing } from '../src/webview/layout/place';
import { AT_END, CONTAINER, sheetOf, type Sheet } from '../src/webview/layout/sheet';
import { GAP } from '../src/webview/layout/ways';
import { ALL_KINDS, buildTree, project } from '../src/webview/projection';
import { atOnce } from '../src/webview/slices';
import { measure } from './made-up';
import { box, made, sheetOfPicture, wire, type Block, type Blocks, type Wire } from './pictures';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
const WAYS = [['circuit', 'RIGHT'], ['circuit', 'DOWN'], ['network', 'RIGHT'], ['network', 'DOWN']] as const;

/** A block of some size, to be placed. */
const block = (more: Partial<Block> = {}): Block => ({ ...box(0, 0, 60, 40), ...more });
const named = (names: string, more: Partial<Block> = {}): Blocks => Object.fromEntries(names.split(' ').map((name) => [name, block(more)]));
/** `a>b b>c`: a wire from a to b and one from b to c. */
const wires = (list: string): Wire[] => list.split(' ').map((w) => wire(w.split('>')[0], w.split('>')[1]));

/** Places the blocks of a sheet. */
function place(s: Sheet): { boxes: Box[]; width: number; height: number } {
  const at = new Float64Array(4 * s.parent.length);
  const size = atOnce(new Placing(s).place(at));
  return { boxes: Array.from(s.parent, (_, i) => box(at[4 * i], at[4 * i + 1], at[4 * i + 2], at[4 * i + 3])), ...size };
}

/** Places the blocks of a picture: where each stands, by name. */
function placed(blocks: Blocks, all: readonly Wire[], dir: FlowDir = 'RIGHT', style: LayoutStyle = 'circuit') {
  const { sheet, names } = sheetOfPicture(blocks, all, style, dir);
  const { boxes, ...size } = place(sheet);
  return { at: Object.fromEntries(names.map((name, i) => [name, boxes[i]])), ...size };
}
const middle = (b: Box) => b.y + b.h / 2;

/** What is wrong with where the blocks of a sheet stand: two nearer than `apart`, one not inside what holds it, clear of its title bar. */
function misplaced(s: Sheet, { boxes, width, height }: ReturnType<typeof place>, apart: number): string[] {
  const wrong: string[] = [];
  const held = new Map<number, number[]>();
  s.parent.forEach((p, i) => (held.get(p) ?? held.set(p, []).get(p)!).push(i));
  for (const [p, list] of held) {
    const room = p < 0 ? box(0, 0, width, height) : { ...boxes[p], y: boxes[p].y + HEADER_H, h: boxes[p].h - HEADER_H };
    for (const i of list) {
      const b = boxes[i];
      if (b.w < s.w[i] || b.h < s.h[i]) wrong.push(`${i} is too small`);
      if (b.x < room.x - 0.01 || b.y < room.y - 0.01 || b.x + b.w > room.x + room.w + 0.01 || b.y + b.h > room.y + room.h + 0.01) wrong.push(`${i} is not inside ${p}`);
      for (const j of list) {
        if (j <= i) continue;
        const o = boxes[j];
        if (Math.max(b.x, o.x) - Math.min(b.x + b.w, o.x + o.w) < apart - 0.01 && Math.max(b.y, o.y) - Math.min(b.y + b.h, o.y + o.h) < apart - 0.01) wrong.push(`${i} and ${j} are too near`);
      }
    }
  }
  return wrong;
}

describe('which blocks come before which', () => {
  it('each after those its wires come from, those that wait for the same in one column', () => {
    const { at } = placed(named('a b c d'), wires('a>b a>c b>d c>d a>d'));
    assert.ok(at.a.x + at.a.w < at.b.x && at.b.x + at.b.w < at.d.x, JSON.stringify(at));
    assert.equal(at.b.x, at.c.x);
    // and from the top down where the picture flows down
    const down = placed(named('a b c d'), wires('a>b a>c b>d c>d a>d'), 'DOWN').at;
    assert.ok(down.a.y + down.a.h < down.b.y && down.b.y + down.b.h < down.d.y && down.b.y === down.c.y, JSON.stringify(down));
  });

  it('where they go round in circles as few wires as can be come back', () => {
    const back = (names: string, list: string) => {
      const { at } = placed(named(names), wires(list));
      return wires(list).filter((w) => at[w.from].x >= at[w.to].x).map((w) => `${w.from}>${w.to}`);
    };
    assert.deepEqual(back('a b c d', 'a>b b>c c>d d>a a>c'), ['d>a']);
    assert.equal(back('a b c d e f', 'a>b b>c c>a c>d d>e e>f f>d').length, 2, 'one of each circle');
  });

  it('what the wires stand for counts, not how many there are: a block that is opened does not turn the picture round', () => {
    const closed = placed(named('b a'), [wire('a', 'b', { weight: 5 }), wire('b', 'a', { weight: 3 })]).at;
    const open = placed(
      { b: block({ holds: named('b0 b1 b2') }), a: block({ holds: named('a0 a1 a2') }) },
      [wire('a0', 'b0', { weight: 5 }), wire('b0', 'a0'), wire('b1', 'a1'), wire('b2', 'a2')],
    ).at;
    assert.ok(closed.a.x < closed.b.x && open.a.x < open.b.x, JSON.stringify({ closed, open }));
  });
});

describe('the picture fits its place', () => {
  const many = Array.from({ length: 80 }, (_, k) => `x${k}`);
  /** Many blocks one wires go to, many in a chain, and many in no order. */
  const any = made(7);
  const PICTURES = {
    'one block and many it is wired to': many.slice(1).map((b) => wire(many[0], b)),
    'a chain': many.slice(1).map((b, k) => wire(many[k], b)),
    'any wires': many.map((a) => wire(a, many[any(0, many.length - 1)])).filter((w) => w.from !== w.to),
  };
  for (const [what, list] of Object.entries(PICTURES))
    it(`${what}: neither a strip across nor one down`, () => {
      for (const [dir, wide, tall] of [['RIGHT', 1.3, 1], ['DOWN', 0.7, 1]] as const) {
        const { width, height } = placed(named(many.join(' ')), list, dir);
        const by = width / height / (wide / tall);
        assert.ok(by > 1 / 2.5 && by < 2.5, `${dir}: ${Math.round(width)} by ${Math.round(height)}`);
      }
    });
});

describe('the rows', () => {
  it('no wires cross that need not', () => {
    const { at } = placed(named('a0 a1 a2 a3 b0 b1 b2 b3'), wires('a0>b3 a1>b2 a2>b1 a3>b0'));
    const order = (list: string[]) => list.sort((p, q) => at[p].y - at[q].y).map((name) => name.slice(1));
    assert.deepEqual(order(['a0', 'a1', 'a2', 'a3']), order(['b3', 'b2', 'b1', 'b0']).map((k) => String(3 - Number(k))));
  });

  it('nor between blocks in containers: what each holds stands as the other has it', () => {
    const { at } = placed({ a: block({ holds: named('a0 a1') }), b: block({ holds: named('b0 b1') }) }, wires('a0>b1 a1>b0'));
    assert.equal(at.a0.y < at.a1.y, at.b1.y < at.b0.y, JSON.stringify(at));
  });

  it('a wire on its own runs straight, however tall the blocks are', () => {
    const { at } = placed({ a: block(), b: block({ h: 90 }), c: block({ h: 30 }), d: block({ holds: { e: block({ h: 70 }) } }) }, wires('a>b b>c c>e'));
    assert.deepEqual(new Set(['a', 'b', 'c', 'e'].map((name) => Math.round(middle(at[name]) * 10))).size, 1, JSON.stringify(at));
  });

  it('a row is kept free beside a block for the wires that pass it', () => {
    // b between the other two: the wire past it and the ones to it each have their own way
    const { at } = placed(named('a b c d e'), wires('a>b a>c b>c d>c e>d'));
    const beside = Object.entries(at).filter(([name, b]) => name !== 'b' && b.x === at.b.x);
    for (const [name, b] of beside) assert.ok(Math.max(b.y, at.b.y) - Math.min(b.y + b.h, at.b.y + at.b.h) >= 2 * GAP, `${name} beside b`);
  });
});

describe('what stands apart from the circuit', () => {
  const circuit = named('a b c');
  const list = wires('a>b b>c');

  it('blocks no wire goes to: in rows below it, no wider than it has to be', () => {
    const loose = Array.from({ length: 12 }, (_, k) => `x${k}`);
    const { at, width } = placed({ ...circuit, ...named(loose.join(' ')) }, list);
    const low = Math.max(...['a', 'b', 'c'].map((name) => at[name].y + at[name].h));
    for (const name of loose) assert.ok(at[name].y >= low + 2 * GAP, `${name} is below`);
    assert.ok(new Set(loose.map((name) => at[name].y)).size > 1, 'several rows');
    assert.ok(width < 600, `${width} wide`);
  });

  it('what is outside the program: last, whatever goes to it and comes from it', () => {
    const { at } = placed({ out: block({ outside: true }), ...circuit }, [...list, wire('a', 'out'), wire('out', 'b')]);
    for (const name of ['a', 'b', 'c']) assert.ok(at[name].x + at[name].w < at.out.x, `${name} before what is outside`);
  });

  it('what only a run found: after all the others, one after the other, which stand as they do without it', () => {
    for (const dir of ['RIGHT', 'DOWN'] as const) {
      const without = placed(circuit, list, dir);
      const { at } = placed({ ...circuit, found: block({ aside: true }), more: block({ aside: true, holds: { inner: block({ aside: true }) } }) }, [...list, wire('a', 'found', { run: true })], dir);
      for (const name of ['a', 'b', 'c']) assert.deepEqual(at[name], without.at[name], `${dir}: ${name}`);
      if (dir === 'RIGHT') assert.ok(at.found.x > without.width && at.more.x > at.found.x + at.found.w);
      else assert.ok(at.found.y > without.height && at.more.y > at.found.y + at.found.h);
    }
  });
});

/** Containers in containers with blocks in them, and wires between any two blocks. */
function anyPicture(seed: number): { blocks: Blocks; all: Wire[] } {
  const any = made(seed);
  const leaves: string[] = [];
  const some = (depth: number, name: string): Blocks =>
    Object.fromEntries(
      Array.from({ length: any(1, 5) }, (_, k) => {
        const own = `${name}.${k}`;
        if (depth < 3 && any(0, 2) === 0) return [own, block({ w: 80, h: 64, holds: some(depth + 1, own) })];
        leaves.push(own);
        return [own, block({ w: 10 * any(4, 20), h: 10 * any(3, 9) })];
      }),
    );
  const blocks = { ...some(0, 'a'), ...some(0, 'b') };
  const pick = () => leaves[any(0, leaves.length - 1)];
  const all = Array.from({ length: any(0, 2 * leaves.length) }, () => wire(pick(), pick(), { weight: any(1, 9) })).filter((w) => w.from !== w.to);
  return { blocks, all };
}

describe('blocks stand apart, inside what holds them', () => {
  it('in any picture (made up ones), and the same every time', () => {
    for (let seed = 1; seed <= 80; seed++) {
      const { blocks, all } = anyPicture(seed);
      for (const [style, dir] of WAYS) {
        const { sheet } = sheetOfPicture(blocks, all, style, dir);
        const at = place(sheet);
        assert.deepEqual(misplaced(sheet, at, 2 * GAP), [], `picture ${seed}, ${style} ${dir}`);
        assert.deepEqual(place(sheet), at, `picture ${seed}, ${style} ${dir}: again`);
      }
    }
  });

  for (const example of ['c/features', 'cpp/features', 'python/features'])
    it(`${example}: at every level, what is outside the program last`, async () => {
      const dir = path.join(ROOT, 'examples', example);
      const g = await new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
      for (const level of ['file', 'class', 'function'] as const) {
        const p = project(buildTree(g, 'files'), g, { level, expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
        for (const [style, dir] of WAYS) {
          const { sheet, blocks } = sheetOf(p, { style, dir, measure, counts: () => '2 fn' });
          const at = place(sheet);
          assert.deepEqual(misplaced(sheet, at, 2 * GAP), [], `${level}, ${style} ${dir}`);
          const begins = (i: number) => (dir === 'RIGHT' ? at.boxes[i].x : at.boxes[i].y);
          const last = blocks.findIndex((_, i) => sheet.kind[i] & AT_END);
          const wired = new Set([...sheet.src, ...sheet.dst].map((i) => (sheet.parent[i] < 0 ? i : -1)));
          if (last >= 0) for (const i of wired) assert.ok(i < 0 || begins(i) <= begins(last), `${level}, ${style} ${dir}: ${blocks[i]} before what is outside`);
        }
      }
    });
});

describe('placing a large picture', () => {
  it('gives way after every container', () => {
    const { blocks, all } = anyPicture(3);
    const { sheet } = sheetOfPicture(blocks, all);
    const slices = new Placing(sheet).place(new Float64Array(4 * sheet.parent.length));
    let times = 0;
    while (!slices.next().done) times++;
    assert.ok(times >= sheet.kind.filter((k) => k & CONTAINER).length, `${times} times`);
  });
});
