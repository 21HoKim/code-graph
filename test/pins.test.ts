/**
 * Pins: function blocks opened like blueprint nodes (webview/pins.ts) and the wires leaving from their rows
 * (webview/layout.ts).
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { before, describe, it } from 'node:test';
import ELK from 'elkjs/lib/elk.bundled.js';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import type { CodeGraph, Entity } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';
import { langsOf } from '../src/shared/langs';
import { runLayout, type Measure } from '../src/webview/layout';
import { MAX_PIN_ROWS, bindArgs, blockPins, pinGeometry, rowText, typeClass, type PinLookup } from '../src/webview/pins';
import { ALL_KINDS, buildTree, project, type Projection } from '../src/webview/projection';

const ROOT = path.resolve(__dirname, '..');
const WASM = path.join(ROOT, 'dist', 'wasm');
/** A monospace measure: what the tests check does not depend on a font. */
const measure: Measure = (s) => s.length * 6.5;

async function analyze(dir: string): Promise<CodeGraph> {
  return new AnalysisSession(dir, new ParsePool(WASM, undefined, 0)).analyze(walk(dir).files);
}

function functionLevel(g: CodeGraph): Projection {
  return project(buildTree(g, 'files'), g, { level: 'function', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
}

function lookup(g: CodeGraph): PinLookup {
  const byId = new Map(g.entities.map((e) => [e.id, e]));
  return {
    entity: (id) => byId.get(id),
    ctor: (cls: Entity, argc: number) => {
      const list = g.entities.filter((e) => e.parent === cls.id && e.sub === 'ctor');
      return list.find((c) => (c.params?.length ?? 0) === argc) ?? list[0];
    },
  };
}

function nodeOf(p: Projection, qname: string) {
  const n = [...p.nodes.values()].find((x) => x.t.entity?.qname === qname);
  assert.ok(n, qname);
  return n;
}

describe('pins: arguments bound to parameters', () => {
  const params = [{ name: 'a', type: 'int' }, { name: 'b', type: 'int' }];

  it('by position (every language), extra arguments shown as written', () => {
    assert.deepEqual(bindArgs(['x + 1', 'cfg.port', 'z'], params, 'cpp'), [{ param: 'a', text: 'x + 1' }, { param: 'b', text: 'cfg.port' }, { text: 'z' }]);
    assert.deepEqual(bindArgs(['1'], params, 'c'), [{ param: 'a', text: '1' }]);
  });

  it('Python: keywords by name, nothing after an unpacked argument, a variadic parameter takes the rest', () => {
    assert.deepEqual(bindArgs(['1', 'b=2'], params, 'python'), [{ param: 'a', text: '1' }, { param: 'b', text: '2' }]);
    assert.deepEqual(bindArgs(['*xs', '3'], params, 'python'), [{ text: '*xs' }, { text: '3' }]);
    assert.deepEqual(bindArgs(['x == y'], params, 'python'), [{ param: 'a', text: 'x == y' }], 'a comparison is not a keyword');
    assert.deepEqual(bindArgs(['1', '2', '3'], [{ name: 'a' }, { name: '*rest' }], 'python'), [{ param: 'a', text: '1' }, { text: '2' }, { text: '3' }]);
  });

  it('neither means anything in C and C++: an assignment, a value read through a pointer', () => {
    for (const lang of langsOf('cc')) assert.deepEqual(bindArgs(['b=2', '*p'], params, lang), [{ param: 'a', text: 'b=2' }, { param: 'b', text: '*p' }], lang);
  });

  it('arguments cut off by the extractor end the list', () => {
    assert.deepEqual(bindArgs(['1', '…'], params, 'cpp'), [{ param: 'a', text: '1' }, { text: '…' }]);
  });
});

describe('pins: a call row', () => {
  const row = { edge: 'e', kind: 'call' as const, name: 'lookup', args: [{ param: 'dst', text: 'pkt.dst' }, { param: 'mask', text: '0xff' }], returns: 'int', into: 'port' };

  it('reads like the call: arguments to parameters, what comes back, where it goes', () => {
    assert.equal(rowText(row), 'lookup(dst = pkt.dst, mask = 0xff) → int → port');
    assert.equal(rowText({ ...row, into: 'return' }), 'lookup(dst = pkt.dst, mask = 0xff) → int → return');
  });

  it('too long: arguments go first, then the end', () => {
    assert.equal(rowText(row, 37), 'lookup(dst = pkt.dst, …) → int → port');
    assert.equal(rowText(row, 24), 'lookup(…) → int → port');
    assert.equal(rowText(row, 12).length, 12);
  });

  it('a call only a run showed: arguments unknown, how often', () => {
    assert.equal(rowText({ edge: 'e', kind: 'call', name: 'send', args: [], returns: 'bool', seen: 74 }), 'send(…) → bool ⟲ ×74');
  });

  it('pins take the colour of the family of their type', () => {
    for (const [t, c] of [
      ['bool', 'bool'],
      ['const char*', 'str'],
      ['const std::string&', 'str'],
      ['str', 'str'],
      ['std::vector<int>&', 'list'],
      ['list[int]', 'list'],
      ['uint32_t', 'num'],
      ['unsigned long', 'num'],
      ['float', 'num'],
      ['const Packet&', 'obj'],
      ['Router*', 'obj'],
      [undefined, 'none'],
    ] as const)
      assert.equal(typeClass(t), c, String(t));
  });
});

describe('pins: a function block', () => {
  let cpp: CodeGraph;
  let py: CodeGraph;
  before(async () => {
    [cpp, py] = await Promise.all([analyze(path.join(ROOT, 'examples', 'cpp', 'router')), analyze(path.join(ROOT, 'examples', 'python', 'pipeline'))]);
  });

  it('C++: the object and the parameters in, the return value out, a row per call in the order they are made', () => {
    const p = functionLevel(cpp);
    const pins = blockPins(nodeOf(p, 'net::Router::route'), p, lookup(cpp))!;
    assert.deepEqual(pins.inputs, [{ name: 'this', type: 'Router*', self: true }, { name: 'pkt', type: 'const Packet&' }]);
    assert.equal(pins.output, 'bool');
    assert.deepEqual(pins.rows.map((r) => rowText(r)), ['lookup(dst = pkt.dst) → int → port', 'send(pkt = pkt) → bool → return']);
    assert.equal(pins.more, 0);
  });

  it('Python: what each call gives back and the variable it goes to', () => {
    const p = functionLevel(py);
    const pins = blockPins(nodeOf(p, 'pipeline.runner.process_frame'), p, lookup(py))!;
    assert.deepEqual(pins.inputs, [{ name: 'frame', type: 'Frame' }]);
    assert.equal(pins.output, 'list[int]');
    assert.deepEqual(
      pins.rows.map((r) => rowText(r)),
      ['decode(frame = frame) → list[int] → samples', 'denoise(samples = samples) → list[float] → smooth', 'detect_spikes(values = smooth) → list[int] → return'],
    );
  });

  it('calls only a run showed (which override a virtual call reached) get rows of their own, last', () => {
    const route = cpp.entities.find((e) => e.qname === 'net::Router::route')!;
    const eth = cpp.entities.find((e) => e.qname === 'net::EthInterface::send')!;
    const g: CodeGraph = { ...cpp, relations: [...cpp.relations, { id: 'rt:0', kind: 'call', from: route.id, to: eth.id, conf: 'exact', count: 74, via: 'runtime' }] };
    const p = functionLevel(g);
    const rows = blockPins(nodeOf(p, 'net::Router::route'), p, lookup(g))!.rows;
    assert.equal(rowText(rows[rows.length - 1]), 'send(…) → bool ⟲ ×74');
  });

  it('only function blocks have pins', () => {
    const p = project(buildTree(cpp, 'files'), cpp, { level: 'class', expand: new Set(), collapse: new Set(), kinds: new Set(ALL_KINDS), minConf: 'guess' });
    const cls = [...p.nodes.values()].find((n) => n.t.entity?.qname === 'net::Router')!;
    assert.equal(blockPins(cls, p, lookup(cpp)), undefined);
  });

  it('many calls: the first rows, the rest counted; a wire with no row shown leaves from the last line', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-pins-'));
    const n = MAX_PIN_ROWS + 3;
    const fns = Array.from({ length: n }, (_, i) => `static int f${i}(int v) { return v + ${i}; }`);
    const body = Array.from({ length: n }, (_, i) => `  s += f${i}(${i});`);
    fs.writeFileSync(path.join(dir, 'm.c'), [...fns, 'int main(void) {', '  int s = 0;', ...body, '  return s;', '}'].join('\n'));
    const g = await analyze(dir);
    const p = functionLevel(g);
    const pins = blockPins(nodeOf(p, 'main'), p, lookup(g))!;
    assert.equal(pins.rows.length, MAX_PIN_ROWS);
    assert.equal(pins.more, 3);
    assert.equal(pins.hidden.length, 3);
    assert.deepEqual(rowText(pins.rows[0]), 'f0(v = 0) → int → s');
    const geo = pinGeometry(pins, nodeOf(p, 'main'), measure);
    for (const e of pins.hidden) assert.equal(geo.ports.get(e), geo.moreY, 'a wire with no row leaves from the last line');
    pins.rows.forEach((r, i) => assert.equal(geo.ports.get(r.edge), geo.rowY[i]));
    assert.ok(geo.h >= (MAX_PIN_ROWS + 2) * 17, 'every row has room');
  });
});

describe('pins: wires leave from their rows', () => {
  let g: CodeGraph;
  before(async () => {
    g = await analyze(path.join(ROOT, 'examples', 'python', 'pipeline'));
  });

  for (const placement of ['whole', 'compact'] as const) {
    it(`${placement} placement: out at the row of the call, in at the title`, async () => {
      const p = functionLevel(g);
      const n = nodeOf(p, 'pipeline.runner.process_frame');
      const pins = blockPins(n, p, lookup(g))!;
      const geo = pinGeometry(pins, n, measure);
      const l = await runLayout(new ELK(), p, 'circuit', 'RIGHT', measure, () => '', placement, new Map([[n.id, geo]]));
      const b = l.boxes.get(n.id)!;
      assert.equal(b.w, geo.w);
      assert.equal(b.h, geo.h);
      for (const [edge, y] of geo.ports) {
        const pts = l.routes.get(edge)!;
        assert.ok(Math.abs(pts[0].x - (b.x + b.w)) <= 1.5 && Math.abs(pts[0].y - (b.y + y)) <= 1.5, `${edge} leaves at its row: ${JSON.stringify(pts[0])}`);
      }
      const incoming = p.edges.filter((e) => e.dst === n.id);
      assert.ok(incoming.length, 'process_frame is called');
      for (const e of incoming) {
        const q = l.routes.get(e.id)!.at(-1)!;
        assert.ok(Math.abs(q.x - b.x) <= 1.5 && Math.abs(q.y - (b.y + geo.entryY)) <= 1.5, `${e.id} comes in at the title: ${JSON.stringify(q)}`);
      }
    });
  }
});

describe('layout: the same picture asked again (a save that changes nothing on screen)', () => {
  it('is not laid out again; each result is its own, equal to a fresh layout', async () => {
    const g = await analyze(path.join(ROOT, 'examples', 'python', 'pipeline'));
    const p = functionLevel(g);
    const real = new ELK();
    let calls = 0;
    const elk = { layout: (x: Parameters<typeof real.layout>[0]) => (calls++, real.layout(x)) } as unknown as InstanceType<typeof ELK>;
    const first = await runLayout(elk, p, 'circuit', 'RIGHT', measure, () => '', 'whole');
    // what is done with one result (a route reversed, a box moved) does not reach the next
    for (const r of first.routes.values()) r.reverse();
    for (const b of first.boxes.values()) b.x += 1000;
    const again = await runLayout(elk, p, 'circuit', 'RIGHT', measure, () => '', 'whole');
    assert.equal(calls, 1, 'laid out once');
    const fresh = await runLayout(new ELK(), p, 'circuit', 'RIGHT', measure, () => '', 'whole');
    assert.deepEqual([...again.boxes], [...fresh.boxes]);
    assert.deepEqual([...again.routes], [...fresh.routes]);
    // another picture: laid out
    await runLayout(elk, p, 'circuit', 'DOWN', measure, () => '', 'whole');
    assert.equal(calls, 2);
  });
});
