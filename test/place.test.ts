/**
 * Where the blocks stand (src/webview/layout/place.ts): apart from each other and inside what holds them, in the order
 * the signal flows, in a picture that fits its place, with few wires that cross and most that run straight; and in the
 * order of the picture before, where one follows another. On small pictures made by hand (pictures.ts), on many made up
 * ones, and on the examples of every language.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { ParsePool } from '../src/core/analysis/pool';
import { HEADER_H } from '../src/webview/layout/labels';
import type { Box, FlowDir, LayoutStyle } from '../src/webview/layout/model';
import { Placing } from '../src/webview/layout/place';
import { AT_END, CONTAINER, sheetOf, type Sheet, type Standing } from '../src/webview/layout/sheet';
import { GAP } from '../src/webview/layout/ways';
import { ALL_KINDS, project } from '../src/webview/projection';
import { buildTree } from '../src/webview/tree';
import { atOnce } from '../src/shared/slices';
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
function place(s: Sheet, standing?: Standing) {
  const { boxes: at, column, width, height } = atOnce(new Placing(s, standing).place());
  return { boxes: Array.from(s.parent, (_, i) => box(at[4 * i], at[4 * i + 1], at[4 * i + 2], at[4 * i + 3])), column, width, height };
}

/** Where the blocks of a picture stand, and in which column of their containers (-1: in none), by name. */
interface Placed {
  at: Record<string, Box>;
  column: Record<string, number>;
  width: number;
  height: number;
}

/** Places the blocks of a picture; `after`: the one it follows. */
function placed(blocks: Blocks, all: readonly Wire[], dir: FlowDir = 'RIGHT', style: LayoutStyle = 'circuit', after?: Placed): Placed {
  const { sheet, names } = sheetOfPicture(blocks, all, style, dir);
  const was = (name: string) => after?.column[name] ?? -1;
  const standing = after && {
    column: Int32Array.from(names, was),
    across: Float64Array.from(names, (name) => (was(name) < 0 ? NaN : dir === 'RIGHT' ? after.at[name].y : after.at[name].x)),
  };
  const { boxes, column, ...size } = place(sheet, standing);
  return { at: Object.fromEntries(names.map((name, i) => [name, boxes[i]])), column: Object.fromEntries(names.map((name, i) => [name, column[i]])), ...size };
}
const middle = (b: Box) => b.y + b.h / 2;

/** What is wrong with where the blocks of a sheet stand: two nearer than `apart`, one not inside what holds it, clear of its title bar. */
function misplaced(s: Sheet, { boxes, width, height }: Omit<ReturnType<typeof place>, 'column'>, apart: number): string[] {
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
          const { sheet, blocks } = atOnce(sheetOf(p, { style, dir, measure, counts: () => '2 fn' }));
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

describe('a picture that follows another', () => {
  /** The picture with a container closed: it stands for all it held. */
  function closed({ blocks, all }: ReturnType<typeof anyPicture>, name: string): ReturnType<typeof anyPicture> {
    const without = (held: Blocks): Blocks =>
      Object.fromEntries(Object.entries(held).map(([own, b]) => [own, own === name ? block({ w: 90, h: 46 }) : b.holds ? { ...b, holds: without(b.holds) } : b]));
    const shown = (own: string) => (own.startsWith(`${name}.`) ? name : own);
    const lifted = new Map<string, Wire>();
    for (const w of all) {
      const [from, to] = [shown(w.from), shown(w.to)];
      const key = `${from} ${to}`;
      if (from !== to) lifted.set(key, wire(from, to, { weight: (w.weight ?? 1) + (lifted.get(key)?.weight ?? 0) }));
    }
    return { blocks: without(blocks), all: [...lifted.values()] };
  }

  /** The pairs of blocks in a container that have changed their order: which comes first, or which stands above the other in their column. */
  function turned(was: Placed, now: Placed, dir: FlowDir): string[] {
    const across = ({ at }: Placed, name: string) => (dir === 'RIGHT' ? at[name].y : at[name].x);
    const holder = (name: string) => name.slice(0, name.lastIndexOf('.'));
    const both = Object.keys(was.column).filter((name) => was.column[name] >= 0 && (now.column[name] ?? -1) >= 0);
    const order = (p: Placed, a: string, b: string) => Math.sign(p.column[a] - p.column[b]) || Math.sign(across(p, a) - across(p, b)) / 2;
    return both.flatMap((a, i) => both.slice(i + 1).filter((b) => holder(a) === holder(b) && order(was, a, b) !== order(now, a, b)).map((b) => `${a} and ${b}`));
  }

  it('a container closed or opened: all others keep their columns, and their order in them (made up pictures)', () => {
    let changes = 0;
    for (let seed = 1; seed <= 80; seed++) {
      const open = anyPicture(seed);
      const containers = (held: Blocks): string[] => Object.entries(held).flatMap(([name, b]) => (b.holds ? [name, ...containers(b.holds)] : []));
      for (const name of containers(open.blocks).slice(0, 3)) {
        const shut = closed(open, name);
        for (const [style, dir] of WAYS) {
          const [first, second] = [placed(open.blocks, open.all, dir, style), placed(shut.blocks, shut.all, dir, style)];
          assert.deepEqual(turned(first, placed(shut.blocks, shut.all, dir, style, first), dir), [], `picture ${seed}, ${style} ${dir}: ${name} closed`);
          assert.deepEqual(turned(second, placed(open.blocks, open.all, dir, style, second), dir), [], `picture ${seed}, ${style} ${dir}: ${name} opened`);
          changes++;
        }
      }
    }
    assert.ok(changes > 300, `${changes} changes`);
  });

  it('a new block goes between those it is wired to, and so does one that gets its first wire', () => {
    const before = placed(named('a b c d x'), wires('a>b b>c c>d a>d'));
    assert.equal(before.column.x, -1);
    const { column } = placed(named('a b c d x y'), wires('a>b b>c c>d a>d b>x x>c d>y'), 'RIGHT', 'circuit', before);
    assert.deepEqual(column, { a: 0, b: 1, x: 2, c: 3, d: 4, y: 5 });
  });

  it('what is outside the program stays last, whatever is new', () => {
    const before = placed({ ...named('a b'), out: block({ outside: true }) }, wires('a>b b>out'));
    const { column } = placed({ ...named('a b c'), out: block({ outside: true }) }, wires('a>b b>out b>c'), 'RIGHT', 'circuit', before);
    assert.ok(column.c < column.out, JSON.stringify(column));
  });

  it('where keeping the order would make a strip of it, the picture is placed afresh', () => {
    const many = Array.from({ length: 12 }, (_, k) => `b${k}`);
    const list = many.map((b) => wire('a', b));
    const before = placed(named(`a ${many.join(' ')}`), list);
    const large = { ...named('a'), ...named(many.join(' '), { w: 400, h: 900 }) };
    assert.equal(new Set(Object.values(before.column)).size, 2, 'all in one column while they are small');
    const { width, height } = placed(large, list, 'RIGHT', 'circuit', before);
    assert.ok(height < 2 * width, `${Math.round(width)} by ${Math.round(height)}`);
  });
});

describe('placing a large picture', () => {
  it('gives way after every container', () => {
    const { blocks, all } = anyPicture(3);
    const { sheet } = sheetOfPicture(blocks, all);
    const slices = new Placing(sheet).place();
    let times = 0;
    while (!slices.next().done) times++;
    assert.ok(times >= sheet.kind.filter((k) => k & CONTAINER).length, `${times} times`);
  });
});
