/**
 * The circuit as plain data (src/webview/scene/picture.ts): what is in it, what is under a point of it (pick.ts), and
 * where labels and a run's values go on it (labels.ts, values.ts). No browser: the same in Node.
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { atOnce } from '../src/shared/slices';
import { HEADER_H } from '../src/webview/layout/labels';
import type { PEdge } from '../src/webview/projection';
import { hookMarks, wireLabels } from '../src/webview/scene/labels';
import { PLAIN } from '../src/webview/scene/paint';
import { pick } from '../src/webview/scene/pick';
import { coversOf, pctText, pictureOf, type Picture } from '../src/webview/scene/picture';
import type { Prepared } from '../src/webview/scene/prepared';
import { valueOf, Values } from '../src/webview/scene/values';
import { arrowOf, BEND, bendAt, lineOf, pointOn, WIRE_MAX, WIRE_MIN, wireWidth, type Wires } from '../src/webview/scene/wire';
import { drawn, madeUp, measure, routesOf, type Drawn } from './made-up';

let small: Drawn;
let large: Drawn;
before(() => {
  small = drawn(madeUp({ folders: 2, files: 5, methods: 6 }), 'function');
  large = drawn(madeUp({ folders: 6, files: 8, methods: 6 }), 'function', { collapse: ['f:src/part1/Unit1_0.cpp'] });
});

const boxOf = (boxes: Float32Array, i: number) => ({ x: boxes[i * 4], y: boxes[i * 4 + 1], w: boxes[i * 4 + 2], h: boxes[i * 4 + 3] });
const wire = (...points: number[]): Wires => ({ ids: ['w'], look: new Uint16Array(1), width: new Float32Array(1), start: Uint32Array.of(0, points.length / 2), points: Float32Array.from(points) });
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} is ${b}`);

describe('the picture', () => {
  it('holds every block and container where the layout put it, and every wire along its route', () => {
    for (const { pic, proj, layout } of [small, large]) {
      const nodes = [...proj.nodes.values()];
      assert.deepEqual(new Set(pic.zones.map((z) => z.id)), new Set(nodes.filter((n) => n.container).map((n) => n.id)));
      assert.deepEqual(new Set(pic.blocks.map((b) => b.id)), new Set(nodes.filter((n) => !n.container).map((n) => n.id)));
      for (const [list, boxes] of [
        [pic.zones, pic.zoneBoxes],
        [pic.blocks, pic.blockBoxes],
      ] as const)
        list.forEach(({ id }, i) => {
          const { x, y, w, h } = layout.boxes.get(id)!;
          assert.deepEqual(boxOf(boxes, i), { x: Math.fround(x), y: Math.fround(y), w: Math.fround(w), h: Math.fround(h) }, id);
        });
      const routes = routesOf(layout);
      assert.deepEqual(pic.wires.ids, [...routes.keys()]);
      pic.wires.ids.forEach((id, i) => {
        const points = [...pic.wires.points.subarray(pic.wires.start[i] * 2, pic.wires.start[i + 1] * 2)];
        assert.deepEqual(points, routes.get(id)!.flatMap((p) => [Math.fround(p.x), Math.fround(p.y)]), id);
      });
    }
  });

  it('has containers before what they hold, and knows what holds each', () => {
    const { pic, proj } = large;
    const parent = (id: string) => proj.nodes.get(id)!.parent;
    pic.zoneIn.forEach((z, i) => {
      assert.ok(z < i, 'the container outside is drawn first');
      assert.equal(z < 0 ? null : pic.zones[z].id, parent(pic.zones[i].id));
    });
    pic.blockIn.forEach((z, i) => assert.equal(z < 0 ? null : pic.zones[z].id, parent(pic.blocks[i].id)));
  });

  it('goes to a worker as it is: nothing in it but data', () => {
    assert.deepEqual(structuredClone(large.pic), large.pic);
  });

  it('has each look once, whatever the number of blocks', () => {
    for (const looks of [large.pic.blockLooks, large.pic.zoneLooks, large.pic.wireLooks]) {
      assert.equal(new Set(looks.map((l) => JSON.stringify(l))).size, looks.length);
      assert.ok(looks.length < 10, `${looks.length} looks of blocks that are all alike`);
    }
  });

  it('says what a block closed holds, on a badge that opens it', () => {
    const closed = large.pic.blocks.find((b) => b.id === 'f:src/part1/Unit1_0.cpp')!;
    assert.deepEqual(closed.badges.filter((b) => b.act === 'expand').map((b) => b.text), ['+1']);
    assert.equal(large.pic.blockLooks[closed.look].collapsed, true);
  });
});

describe('what is under the pointer', () => {
  const at = (p: Picture, x: number, y: number) => pick(p, PLAIN, x, y);

  it('a block, on the block; what a badge does, on the badge', () => {
    for (const { pic } of [small, large])
      pic.blocks.forEach(({ id, badges }, i) => {
        const b = boxOf(pic.blockBoxes, i);
        assert.deepEqual(at(pic, b.x + b.w / 2, b.y + b.h / 2), { id, edge: false, over: { block: i, act: undefined } }, id);
        for (const badge of badges) {
          const hit = at(pic, b.x + badge.x + badge.w / 2, b.y - 3);
          assert.equal(hit?.id, id);
          assert.equal(hit.act, badge.act, badge.text);
        }
      });
  });

  it('a container’s title bar and its buttons; inside it, the background', () => {
    const { pic } = large;
    pic.zones.forEach(({ id }, i) => {
      const z = boxOf(pic.zoneBoxes, i);
      const bar = at(pic, z.x + 20, z.y + HEADER_H / 2);
      assert.deepEqual([bar?.id, bar?.act, bar?.body], [id, undefined, undefined]);
      assert.equal(at(pic, z.x + z.w - 15, z.y + HEADER_H / 2)?.act, 'collapse');
      const corner = at(pic, z.x + 1, z.y + z.h - 1);
      assert.ok(corner?.edge || (corner?.id === id && corner.body), 'the inside, or a wire that crosses it there');
    });
    assert.equal(at(pic, -500, -500), null);
  });

  it('the wire nearest to it, never one that passes under a block', () => {
    const { pic } = large;
    const { wires } = pic;
    let found = 0;
    for (let i = 0; i < wires.ids.length; i++) {
      const { x, y } = pointOn(wires, i, 0.5);
      const hit = at(pic, x, y);
      assert.ok(hit, 'something is there');
      if (!hit.edge) continue;
      // two wires may meet there
      const other = wires.ids.indexOf(hit.id);
      const line = lineOf(wires, other, 'circuit');
      let off = Infinity;
      for (let q = 2; q < line.length; q += 2) {
        const [ax, ay, bx, by] = [line[q - 2], line[q - 1], line[q], line[q + 1]];
        const cx = Math.max(Math.min(ax, bx), Math.min(Math.max(ax, bx), x));
        const cy = Math.max(Math.min(ay, by), Math.min(Math.max(ay, by), y));
        off = Math.min(off, Math.hypot(cx - x, cy - y));
      }
      assert.ok(off < 0.01, `${hit.id} runs through this point of ${wires.ids[i]}`);
      found++;
    }
    assert.ok(found > wires.ids.length / 2, `${found} of ${wires.ids.length} wires reached`);
  });

  it('marks and labels before what they lie on', () => {
    const { pic, proj } = small;
    const blockAt = new Map(pic.blocks.map((b, i) => [b.id, i]));
    const wireAt = new Map(pic.wires.ids.map((id, i) => [id, i]));
    const [edge] = proj.edges;
    const marks = hookMarks(pic, blockAt, wireAt, { blocks: new Map([[edge.src, true]]), wires: new Map([[edge.id, false]]), stopped: new Map([[edge.dst, { text: 'main', paused: true }]]) }, measure);
    const labels = wireLabels(pic, wireAt, [{ edge, text: 'v' }], measure);
    const state = { ...PLAIN, ...marks, labels };
    assert.deepEqual(marks.hooks.map((h) => h.on), [true, false]);
    for (const h of marks.hooks) assert.equal(pick(pic, state, h.x, h.y)?.id, h.block === undefined ? edge.id : edge.src);
    const [stop] = marks.stops;
    assert.equal(pick(pic, state, stop.x + 3, stop.y + 3)?.id, edge.dst);
    const [label] = labels;
    assert.equal(pick(pic, state, label.x + label.w / 2, label.y + 2)?.id, edge.id);
  });
});

/** Whether a box lies on a block or a title bar. */
const covers = (pic: Picture, r: { x: number; y: number; w: number; h: number }) => {
  const c = coversOf(pic);
  for (let i = 0; i < c.length; i += 4) if (r.x < c[i] + c[i + 2] && c[i] < r.x + r.w && r.y < c[i + 1] + c[i + 3] && c[i + 1] < r.y + r.h) return true;
  return false;
};

describe('labels on wires', () => {
  it('cover no block, no title bar and no other label; a wire without room for one gets a marker', () => {
    const { pic, proj } = large;
    const at = new Map(pic.wires.ids.map((id, i) => [id, i]));
    const labels = wireLabels(pic, at, proj.edges.map((edge: PEdge) => ({ edge, text: 'dst = pkt.dst, size' })), measure);
    assert.equal(labels.length, 40, 'no more than can be read');
    const full = labels.filter((l) => l.text !== '⋯');
    assert.ok(full.length > 10, `${full.length} labels have room`);
    for (const l of full) assert.ok(!covers(pic, l), `“${l.text}” at ${l.x}, ${l.y}`);
    for (const a of full) for (const b of full) if (a !== b) assert.ok(a.x >= b.x + b.w || b.x >= a.x + a.w || a.y >= b.y + b.h || b.y >= a.y + a.h, 'two labels apart');
  });
});

describe('values of a run', () => {
  const values = (pic: Picture, stay = false) => {
    const c = { covers: coversOf(pic), pic } as Prepared;
    const v = new Values();
    const shown = () => v.places({ k: 1, x: 0, y: 0 });
    const add = (blocks: number[], t0 = 0) => v.add(c, blocks.map((i) => valueOf(i, { text: 'v = 42', color: '#fff' }, measure)), stay ? undefined : t0);
    return { v, shown, add };
  };

  it('stand beside their blocks and cover no block and no title bar', () => {
    const { pic } = large;
    let shown = 0;
    for (let i = 0; i < pic.blocks.length; i++) {
      const { v, add, shown: places } = values(pic);
      add([i]);
      shown += v.size;
      for (const r of places()) assert.ok(!covers(pic, { x: r.x + 2, y: r.y + 2, w: r.w - 4, h: r.h - 4 }), pic.blocks[i].id);
    }
    assert.ok(shown > pic.blocks.length / 2, `${shown} of ${pic.blocks.length} blocks have room for one`);
  });

  it('are few enough to be read: ten at once, two by one block, the newest', () => {
    const { v, add } = values(large.pic);
    add([3, 3, 3]);
    assert.ok(v.size <= 2);
    add(Array.from({ length: 60 }, (_, i) => i));
    assert.equal(v.size, 10);
  });

  it('go after a moment, or stay while a replay is paused', () => {
    const passing = values(large.pic);
    passing.add([0], 1000);
    assert.equal(passing.v.moving, true);
    passing.v.age(2499);
    assert.equal(passing.v.size, 1);
    passing.v.age(2501);
    assert.equal(passing.v.size, 0);
    const paused = values(large.pic, true);
    paused.add([0]);
    paused.v.age(1e9);
    assert.equal(paused.v.size, 1);
    assert.equal(paused.v.moving, false);
    paused.v.clear();
    assert.equal(paused.v.size, 0);
  });
});

describe('the shape of a wire', () => {
  const corner = wire(0, 0, 100, 0, 100, 100);

  it('is as thick as what went along it, between two widths', () => {
    assert.equal(wireWidth(0, 1), WIRE_MIN);
    assert.equal(wireWidth(50_000, 50_000), WIRE_MAX);
    assert.ok(wireWidth(1, 1) < wireWidth(1000, 1000), 'one call is not as thick as the busiest wire of a busy run');
    for (const { pic } of [small, large]) for (const w of pic.wires.width) assert.ok(w >= WIRE_MIN - 1e-6 && w <= WIRE_MAX + 1e-6);
  });

  it('bends as wide as its style asks and the stretches beside the corner allow', () => {
    assert.deepEqual(bendAt(corner.points, 2, 7), { ax: 93, ay: 0, bx: 100, by: 7 });
    assert.deepEqual(bendAt(Float32Array.of(0, 0, 100, 0, 100, 6), 2, 7), { ax: 97, ay: 0, bx: 100, by: 3 });
    assert.equal(bendAt(Float32Array.of(0, 0, 100, 0, 100, 0.5), 2, 7), undefined);
  });

  it('ends in an arrowhead that points along its last stretch', () => {
    const [a, tip, b] = arrowOf(corner, 0, false);
    assert.deepEqual(tip, { x: 100, y: 100 });
    assert.deepEqual([a, b], [{ x: 97.5, y: 94.5 }, { x: 102.5, y: 94.5 }]);
    // the last point twice: the stretch before it counts
    const [, , wide] = arrowOf(wire(0, 0, 0, 100, 0, 100), 0, true);
    near(wide.x, 4.6);
    near(wide.y, 90.8);
  });

  it('is walked by the charges with its bends, where they are wide enough to be seen', () => {
    assert.deepEqual([...lineOf(corner, 0, 'circuit')], [0, 0, 100, 0, 100, 100]);
    const line = lineOf(corner, 0, 'network');
    assert.deepEqual([...line.subarray(0, 4)], [0, 0, 100 - BEND.network, 0]);
    assert.deepEqual([...line.subarray(-4)], [100, BEND.network, 100, 100]);
    for (let q = 4; q < line.length - 4; q += 2) assert.ok(line[q] <= 100 && line[q + 1] >= 0, 'inside its corner');
  });

  it('has a middle, and a direction there', () => {
    assert.deepEqual(pointOn(corner, 0, 0.25), { x: 50, y: 0, angle: 0 });
    assert.deepEqual(pointOn(corner, 0, 0.75), { x: 100, y: 50, angle: Math.PI / 2 });
  });
});

describe('a share of the run', () => {
  it('is written with as many digits as it can be told by', () => {
    assert.deepEqual([1, 0.42, 0.042, 0.004, 0.0004].map(pctText), ['100%', '42%', '4.2%', '0.4%', '0.04%']);
  });

  it('a run and heat on the picture change how blocks look, not where they are', () => {
    const { input, pic } = small;
    const blocks = new Map([[pic.blocks[0].id, { n: 12_000, threads: [1, 2], observed: false }]]);
    const run = atOnce(pictureOf({ ...input, runtime: { blocks, wires: new Map() } as unknown as NonNullable<typeof input.runtime> }));
    assert.deepEqual(run.blockBoxes, pic.blockBoxes);
    assert.deepEqual(run.wires.points, pic.wires.points);
    assert.equal(run.blockLooks[run.blocks[0].look].run, 'ran');
    assert.equal(run.blockLooks[run.blocks[1].look].run, 'cold');
    assert.deepEqual(run.blocks[0].threads, [1, 2]);
    assert.ok(run.blocks[0].badges.some((b) => b.text === '×12k'));
  });
});
