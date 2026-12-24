/**
 * The circuit view stays the same picture, quick and readable, whatever it shows: the code alone, a live run, or the
 * replay of a run. Run with the other browser tests (see behavior.spec.ts for how), on every pull request.
 *
 *   - the same circuit in the same place on screen with or without a run, live or replayed
 *   - a block opened or closed, and all others in the order they had
 *   - one range of wire widths, and charges that mean the same in a live run and in its replay
 *   - wires that pass through no block but those holding their ends, do not go far round (past their two blocks), and run
 *     side by side 6 px apart or more (never on one line), at every level of every sample
 *   - no work the view can skip or do later: a picture seen before is not laid out again, what may be asked for next is laid
 *     out ahead, a pan moves what is drawn, and the circuit is laid out and drawn, and its charges, off the page’s thread
 *     (without a worker, on it, and the same)
 *   - a large view that keeps up with the hand: limits on how long drawing it at a new scale takes and holds the page
 *   - zoomed out, the same picture only smaller: nothing left out, nothing enlarged
 */
import { expect, test, type Page } from '@playwright/test';
import { apart, blockOf, circuit, onScreen, pixels, type Pixels } from './circuit';
import { clickOn, openDemo, relayout, SAMPLE, settle } from './demo.mjs';
import type { CodeGraph } from '../../src/core/analysis/model';
import { FunctionTable } from '../../src/core/runtime/functiontable';
import { parseTrace } from '../../src/core/runtime/trace';
import type { Scene } from '../../src/webview/scene/scene';

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  errors = await openDemo(page);
});

test.afterEach(() => {
  expect(errors, 'the view threw or logged an error').toEqual([]);
});

type Box = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };
interface AppLike {
  stage: HTMLElement;
  scene: Scene;
  layout: { boxes: Map<string, Box>; columns: Map<string, number>; lines: { ids: string[]; first: Uint32Array; points: Float64Array }; width: number; height: number };
  proj: { nodes: Map<string, { container: boolean; parent: string | null; t: { entity?: { id: string }; children: string[] } }>; edges: { id: string; kind: string; src: string; dst: string }[] };
  vp: { x: number; y: number; k: number; set(x: number, y: number, k: number): void };
  trace?: { tr: { spans: { t: number[] } } };
  replay: { t: number; playing: boolean };
  flow: { runningWires: ReadonlySet<string> | null; currentMode: string; inWorker: boolean; frames(): Promise<number> };
  state: { flow: string };
  layouts: { asked: number; busy: boolean };
  toggle(id: string): void;
  rate(): number;
}

/** Where every block stands, and where the view looks. */
const picture = (page: Page) =>
  page.evaluate(() => {
    const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
    return { boxes: Object.fromEntries([...g.layout.boxes].map(([id, b]) => [id, b])), vp: { x: g.vp.x, y: g.vp.y, k: g.vp.k } };
  });

/** Picks a level (when the sample has it) and waits for its picture. */
async function level(page: Page, l: string): Promise<boolean> {
  const b = page.locator(`[data-level="${l}"]`);
  if (!(await b.count())) return false;
  if (!(await b.evaluate((x) => x.classList.contains('on')))) await relayout(page, () => b.click());
  return true;
}

test.describe('the same picture with or without a run', () => {
  for (const l of ['file', 'class', 'function']) {
    test(`${l} level: the replay, the code alone and a live run put every block in the same place`, async ({ page }) => {
      expect(await level(page, l)).toBe(true);
      const replay = await picture(page);
      // the run closed: the code alone
      await page.click('.tl-head [data-a=close]');
      await settle(page);
      const code = await picture(page);
      // a run starting: the first live update
      const live = await page.evaluate(() => {
        const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
        const ents = [...g.proj.nodes.values()].map((n) => n.t.entity?.id).filter(Boolean) as string[];
        return { elapsedMs: 250, threads: [{ id: 1, name: 'main' }], stacks: [{ th: 1, fns: ents.slice(0, 2) }], edges: [], hot: [], calls: 1 };
      });
      await page.evaluate((m) => window.postMessage({ type: 'live', update: m }, '*'), live);
      await page.waitForSelector('.live-bar');
      await settle(page);
      const running = await picture(page);
      for (const [name, other] of [
        ['the code alone', code],
        ['a live run', running],
      ] as const) {
        expect(other.vp, `${name}: the view did not move`).toEqual(replay.vp);
        for (const [id, b] of Object.entries(replay.boxes)) {
          const o = other.boxes[id];
          if (!o) continue; // what only the run found (an address it used) is not there without it
          expect([o.x, o.y, o.w, o.h], `${name}: ${id}`).toEqual([b.x, b.y, b.w, b.h]);
        }
      }
    });
  }
});

test('a block opened or closed: the others keep their columns, and their order in them', async ({ page }) => {
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
  await level(page, 'file');
  /** The blocks of every container, column by column and from the top down. */
  const order = async () => {
    const held = await page.evaluate(() => {
      const { layout, proj } = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const place = (id: string) => [layout.columns.get(id)!, layout.boxes.get(id)!.y];
      const [column, y] = [0, 1];
      const into = new Map<string, string[]>();
      for (const id of [...layout.columns.keys()].sort((a, b) => place(a)[column] - place(b)[column] || place(a)[y] - place(b)[y])) {
        const parent = proj.nodes.get(id)!.parent ?? 'the picture';
        into.set(parent, [...(into.get(parent) ?? []), id]);
      }
      return [...into];
    });
    return new Map(held);
  };
  const files = Object.keys((await picture(page)).boxes).filter((id) => id.startsWith('f:'));
  for (const id of [files[3], files[17], files[40], files[17]]) {
    const before = await order();
    await relayout(page, () => page.evaluate((i) => (window as unknown as { codeGraph: AppLike }).codeGraph.toggle(i), id));
    const after = await order();
    for (const [parent, ids] of before) if (after.has(parent)) expect(after.get(parent), `${id} opened or closed: what ${parent} holds`).toEqual(ids);
  }
});

test('a run and the outside: a block keeps its place under the address the run saw, and data flows out and in', async ({ page }) => {
  const fn = (name: string, line: number) => ({ id: `cc:${name}`, kind: 'function' as const, name, qname: name, lang: 'c' as const, parent: undefined, def: { file: 'a.c', line, endLine: line + 5 } });
  const graph: CodeGraph = {
    schema: 1,
    root: '/x',
    generatedAt: '',
    files: [{ id: 'f:a.c', path: 'a.c', lang: 'c', lines: 40, entities: 2 } as unknown as CodeGraph['files'][number]],
    entities: [fn('main', 1), fn('ask', 10)],
    outside: [{ id: 'net:0', label: '?', role: 'client', proto: 'tcp', conf: 'unknown' }],
    relations: [
      { kind: 'call', from: 'cc:main', to: 'cc:ask', conf: 'exact', count: 1 },
      { kind: 'net', from: 'cc:ask', to: 'net:0', conf: 'exact', count: 1 },
      { kind: 'net', from: 'net:0', to: 'cc:ask', conf: 'exact', count: 1 },
    ],
    stats: { files: 1, functions: 2 } as unknown as CodeGraph['stats'],
  };
  const trace = parseTrace(
    [
      '{"k":"h","schema":"code-graph-trace/1","lang":"c","clock":"ns","pid":7,"mono":0}',
      '{"k":"t","id":1,"t":0,"name":"main"}',
      '["c",1000,1,0,null,[]]',
      '["c",2000,1,1,null,[]]',
      '["r",990000000,1,1]',
      '["r",999000000,1,0]',
      '{"k":"io","eps":[["tcp","client","192.0.2.7:7000","","","",""],["tcp","client","192.0.2.8:7000","","","",""]],"rows":[[1,1,"send",0,60,600,3000,980000000,0],[1,1,"recv",0,60,600,4000,981000000,0],[1,1,"send",1,1,5,5000,5000,0]],"lost":0}',
      '{"k":"end","t":1000000000,"events":4,"dropped":0}',
    ].join('\n'),
    graph,
    { functions: new FunctionTable([{ id: 'cc:main', name: 'main' }, { id: 'cc:ask', name: 'ask' }]) },
  );
  const load = (run: unknown) =>
    page.evaluate(
      ([g, r]) => {
        const app = (window as unknown as { codeGraph: AppLike & { loadDemo(g: unknown, s: unknown, t?: unknown): void; settings: unknown } }).codeGraph;
        app.loadDemo(g, app.settings, r ?? undefined);
      },
      [graph, run] as const,
    );
  await load(null);
  await settle(page);
  await level(page, 'function');
  const box = () => page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.layout.boxes.get('net:0'));
  const code = await box();
  const said = async (id: string) => {
    const b = blockOf(await circuit(page), id);
    return b && `${b.title} ${b.sub}`;
  };
  expect(await said('net:0')).toContain('?');
  await load(trace);
  await settle(page);
  await level(page, 'function');
  const ran = await box();
  expect([ran?.w, ran?.h]).toEqual([code?.w, code?.h]);
  expect(await said('net:0')).toContain('192.0.2.7:7000');
  expect(await said('net:run:0'), 'the other address: a block of its own').toContain('192.0.2.8:7000');
  // the replay: what goes out and what comes in, each along its wire
  await page.evaluate(() => {
    const app = (window as unknown as { codeGraph: AppLike & { flow: { pulse(edge: string, ...rest: unknown[]): void } } }).codeGraph;
    const seen = ((window as unknown as { pulsed: string[] }).pulsed = [] as string[]);
    const pulse = app.flow.pulse.bind(app.flow);
    app.flow.pulse = (edge, ...rest) => {
      const e = app.proj.edges.find((x) => x.id === edge);
      if (e?.kind === 'net') seen.push(`${e.src.startsWith('net:') ? 'in' : 'out'}`);
      pulse(edge, ...rest);
    };
  });
  await page.click('.tl-head [data-a=play]');
  await expect.poll(() => page.evaluate(() => [...new Set((window as unknown as { pulsed: string[] }).pulsed)].sort())).toEqual(['in', 'out']);
});

test('wires keep one range of widths with or without a run', async ({ page }) => {
  const widths = async () => (await circuit(page)).wires.map((w) => Math.round(w.width * 1000) / 1000);
  for (const l of ['file', 'function']) {
    await level(page, l);
    const run = await widths();
    await page.click('.tl-head [data-a=close]');
    await settle(page);
    const code = await widths();
    for (const w of [...run, ...code]) {
      expect(w).toBeGreaterThanOrEqual(1.2);
      expect(w, 'no wire thicker with a run’s thousands of calls than the code’s few call sites').toBeLessThanOrEqual(2.6);
    }
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
  }
});

test.describe('wiring at every level of every sample', () => {
  /**
   * Wires through a block that holds neither end (the inside of a block, not along its edge), wires much longer than
   * the way between their blocks, and stretches of two wires side by side nearer than 6 px.
   */
  const check = (page: Page) =>
    page.evaluate(() => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const { boxes, lines } = g.layout;
      const corners = (i: number) => Array.from(lines.points.subarray(2 * lines.first[i], 2 * lines.first[i + 1]));
      const routes = new Map<string, Pt[]>(lines.ids.map((id, i) => [id, corners(i).flatMap((x, k, all) => (k % 2 ? [] : [{ x, y: all[k + 1] }]))]));
      const through: string[] = [];
      const holding = (id: string, into: Set<string>) => {
        for (let c: string | null = id; c; c = g.proj.nodes.get(c)?.parent ?? null) into.add(c);
        return into;
      };
      for (const e of g.proj.edges) {
        const pts = routes.get(e.id);
        if (!pts) continue;
        const own = holding(e.dst, holding(e.src, new Set()));
        for (const [id, b] of boxes) {
          if (own.has(id) || !g.proj.nodes.has(id)) continue;
          const hit = pts.some((p, k) => {
            if (!k) return false;
            const q = pts[k - 1];
            const x0 = Math.min(p.x, q.x);
            const x1 = Math.max(p.x, q.x);
            const y0 = Math.min(p.y, q.y);
            const y1 = Math.max(p.y, q.y);
            return x1 > b.x + 1 && x0 < b.x + b.w - 1 && y1 > b.y + 1 && y0 < b.y + b.h - 1;
          });
          if (hit) through.push(`${e.src} → ${e.dst} through ${id}`);
        }
      }
      const detours: string[] = [];
      const segs: Record<'h' | 'v', { id: string; start: string; end: string; pos: number; lo: number; hi: number }[]> = { h: [], v: [] };
      for (const e of g.proj.edges) {
        const pts = routes.get(e.id);
        const s = boxes.get(e.src);
        const d = boxes.get(e.dst);
        if (!pts || pts.length < 2 || !s || !d) continue;
        let len = 0;
        for (let k = 1; k < pts.length; k++) len += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
        // between the facing sides of the two blocks, and across their height
        const gapX = Math.max(0, Math.max(s.x, d.x) - Math.min(s.x + s.w, d.x + d.w));
        const way = gapX + Math.abs(s.y + s.h / 2 - (d.y + d.h / 2)) + s.w + d.w;
        if (len > 3 * way + 600) detours.push(`${e.src} → ${e.dst}: ${Math.round(len)} for ${Math.round(way)}`);
        const start = `${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
        const end = `${pts[pts.length - 1].x.toFixed(1)},${pts[pts.length - 1].y.toFixed(1)}`;
        for (let k = 1; k < pts.length; k++) {
          const p = pts[k - 1];
          const r = pts[k];
          const flat = Math.abs(p.y - r.y) < 0.01 && p.x !== r.x;
          if (!flat && (Math.abs(p.x - r.x) >= 0.01 || p.y === r.y)) continue;
          (flat ? segs.h : segs.v).push({ id: e.id, start, end, pos: flat ? p.y : p.x, lo: flat ? Math.min(p.x, r.x) : Math.min(p.y, r.y), hi: flat ? Math.max(p.x, r.x) : Math.max(p.y, r.y) });
        }
      }
      // stretches of two wires running side by side (more than 12 px of them) nearer than the room between wires
      // (layout/lanes.ts WIRE_GAP, 6 px), or on one line; wires leaving one block together, or coming into one together,
      // are one cable there
      const close: string[] = [];
      for (const [dir, list] of Object.entries(segs)) {
        list.sort((a, b) => a.pos - b.pos);
        for (let i = 0; i < list.length; i++)
          for (let j = i + 1; j < list.length && list[j].pos - list[i].pos < 5.5; j++) {
            const x = list[i];
            const y = list[j];
            if (x.id === y.id || x.start === y.start || x.end === y.end) continue;
            if (Math.min(x.hi, y.hi) - Math.max(x.lo, y.lo) > 12) close.push(`${dir === 'h' ? 'y' : 'x'} ${x.pos.toFixed(1)} / ${y.pos.toFixed(1)}: ${x.id} and ${y.id}`);
          }
      }
      // how far wires go past the box their two blocks span, for every pixel they are long: a wire that runs down a
      // column of blocks and back up adds hundreds or thousands of pixels (a wire to a block behind starts and ends on
      // the far sides of the two, so the few pixels it takes to turn there count too)
      let [past, long] = [0, 0];
      for (const e of g.proj.edges) {
        const [pts, s, d] = [routes.get(e.id), boxes.get(e.src), boxes.get(e.dst)];
        if (!pts || !s || !d) continue;
        const [x0, y0] = [Math.min(s.x, d.x), Math.min(s.y, d.y)];
        const [x1, y1] = [Math.max(s.x + s.w, d.x + d.w), Math.max(s.y + s.h, d.y + d.h)];
        past += Math.max(0, ...pts.map((q) => Math.max(x0 - q.x, q.x - x1, y0 - q.y, q.y - y1)));
        for (let k = 1; k < pts.length; k++) long += Math.abs(pts[k].x - pts[k - 1].x) + Math.abs(pts[k].y - pts[k - 1].y);
      }
      return { through, detours, past: past / Math.max(1, long), close, wires: g.proj.edges.length };
    });

  for (const [name, i] of Object.entries(SAMPLE))
    test(`${name}: no wire through a block or round the picture, wires side by side 6 px apart`, async ({ page }) => {
      if (i) await relayout(page, () => page.selectOption('#demo-sample', String(i)));
      for (const l of ['dir', 'file', 'namespace', 'class', 'function']) {
        if (!(await level(page, l))) continue;
        const r = await check(page);
        expect(r.through, `${name}, ${l} level: wires through blocks`).toEqual([]);
        expect(r.detours, `${name}, ${l} level: wires around the picture`).toEqual([]);
        expect(r.past, `${name}, ${l} level: how far wires go past their two blocks, for every pixel they are long`).toBeLessThan(0.05);
        expect(r.close, `${name}, ${l} level: wires side by side nearer than 6 px`).toEqual([]);
      }
    });
});

test.describe('charges of a run', () => {
  test('the code alone stays still: charges flow only while a run is replayed or followed live', async ({ page }) => {
    const mode = () => page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.flow.currentMode);
    expect(await page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.state.flow)).toBe('run');
    expect(await mode(), 'a replay').toBe('all');
    await page.click('.tl-head [data-a=close]');
    await settle(page);
    expect(await mode(), 'the code alone').toBe('off');
    // nothing is drawn while nothing changes
    const frames = () => page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.flow.frames());
    const before = await frames();
    await page.waitForTimeout(600);
    expect((await frames()) - before, 'frames drawn in 0.6 s of the code alone').toBe(0);
    await page.evaluate(() => window.postMessage({ type: 'live', update: { elapsedMs: 100, threads: [{ id: 1, name: 'main' }], stacks: [], edges: [], hot: [], calls: 0 } }, '*'));
    await page.waitForSelector('.live-bar');
    expect(await mode(), 'a live run').toBe('all');
    await page.evaluate(() => window.postMessage({ type: 'live', state: 'end' }, '*'));
    await page.waitForSelector('.live-bar', { state: 'detached' });
    expect(await mode(), 'the run over, no trace').toBe('off');
    // the Flow button still turns them on for the code alone
    await page.click('[data-role=flow]');
    expect(await mode(), 'Flow: all').toBe('all');
  });

  test('a replay under way and a live run carry charges along the call stacks only, whatever the Flow button says', async ({ page }) => {
    await level(page, 'function');
    expect(await page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.flow.runningWires), 'before the replay starts: every wire of the run').toBeNull();
    await page.click('.tl-head [data-a=play]');
    await page.waitForFunction(() => (window as unknown as { codeGraph: AppLike }).codeGraph.flow.runningWires !== null);
    const edges = new Set(await page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.proj.edges.map((e) => e.id)));
    // the Flow button through all its states, while it plays
    for (let k = 0; k < 3; k++) {
      await page.click('[data-role=flow]');
      const running = await page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.flow.runningWires);
      expect(running, 'still only the wires of the call stacks').not.toBeNull();
    }
    const wires = await page.evaluate(() => [...((window as unknown as { codeGraph: AppLike }).codeGraph.flow.runningWires ?? [])]);
    for (const w of wires) expect(edges.has(w)).toBe(true);
    await page.click('.tl-head [data-a=play]');
    // a live run: the wires of the stacks it sends
    const c = await page.evaluate(() => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const e = g.proj.edges.find((x) => x.kind === 'call' && g.proj.nodes.get(x.src)?.t.entity && g.proj.nodes.get(x.dst)?.t.entity)!;
      return { id: e.id, a: g.proj.nodes.get(e.src)!.t.entity!.id, b: g.proj.nodes.get(e.dst)!.t.entity!.id };
    });
    await page.evaluate(
      (m) => window.postMessage({ type: 'live', update: m }, '*'),
      { elapsedMs: 250, threads: [{ id: 1, name: 'main' }], stacks: [{ th: 1, fns: [c.a, c.b] }], edges: [], hot: [], calls: 1 },
    );
    await page.waitForSelector('.live-bar');
    await expect.poll(() => page.evaluate(() => [...((window as unknown as { codeGraph: AppLike }).codeGraph.flow.runningWires ?? [])])).toEqual([c.id]);
  });

  test('a replay started before the first call begins just before it', async ({ page }) => {
    await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.python)));
    const first = await page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.trace!.tr.spans.t[0]);
    expect(first, 'the sample’s first call comes well after the start').toBeGreaterThan(0);
    await page.click('.tl-head [data-a=play]');
    const at = await page.evaluate(() => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      return { t: g.replay.t, lead: 1000 * g.rate() };
    });
    expect(at.t, 'the replay starts less than a second of screen time before the first call').toBeGreaterThanOrEqual(first - at.lead);
    await page.click('.tl-head [data-a=play]');
  });

  test('values passed show beside their blocks while a replay goes slowly', async ({ page }) => {
    await level(page, 'file');
    // a frame with more than a few calls shows no values (replay.ts `fire`). The sample calls in bursts: this slow, its
    // calls come a few a frame; faster, whether any frame shows a value hangs on where the frames fall between bursts
    // (where they go: test/picture.test.ts)
    await page.selectOption('.tl-head select[data-a=speed]', '0.001');
    await page.click('.tl-head [data-a=play]');
    const shown = () => page.evaluate(async () => (await (window as unknown as { codeGraph: AppLike }).codeGraph.scene.stats())!.values);
    await expect.poll(shown, 'values are shown').toBeGreaterThan(0);
    await page.click('.tl-head [data-a=play]');
    // a jump to another moment takes them away
    const lanes = (await page.locator('.tl-over').boundingBox())!;
    await page.mouse.click(lanes.x + lanes.width * 0.9, lanes.y + lanes.height - 6);
    await expect.poll(shown).toBe(0);
  });
});

test.describe('no work the view can skip', () => {
  /** Opens or closes `block`, or picks `level`: whether the next picture was at hand, without a turn to wait for it. */
  const atOnce = (page: Page, what: { block?: string; level?: string }) =>
    page.evaluate(async ({ block, level: l }) => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const before = g.layout;
      if (block) g.toggle(block);
      else document.querySelector<HTMLElement>(`[data-level="${l}"]`)!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      return g.layout !== before;
    }, what);
  /** Pictures laid out so far, `NaN` while one is on its way. */
  const laidOut = (page: Page) =>
    page.evaluate(() => {
      const { layouts } = (window as unknown as { codeGraph: AppLike }).codeGraph;
      return layouts.busy ? NaN : layouts.asked;
    });
  /** A closed block with something inside it, and where it is on the page. */
  const closedBlock = (page: Page) =>
    page.evaluate(() => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const [id] = [...g.proj.nodes].find(([, n]) => !n.container && n.t.children.length > 1)!;
      const b = g.layout.boxes.get(id)!;
      const r = g.stage.getBoundingClientRect();
      return { id, x: r.x + (b.x + b.w / 2) * g.vp.k + g.vp.x, y: r.y + (b.y + b.h / 2) * g.vp.k + g.vp.y };
    });

  test('a block opened, closed and opened again: the pictures seen before are there at once', async ({ page }) => {
    await level(page, 'file');
    const { id } = await closedBlock(page);
    await relayout(page, () => page.evaluate((i) => (window as unknown as { codeGraph: AppLike }).codeGraph.toggle(i), id));
    for (const what of ['closed', 'opened again', 'closed again']) {
      expect(await atOnce(page, { block: id }), what).toBe(true);
      await settle(page);
    }
  });

  test('the block under the pointer and the other levels are laid out ahead, and there at once when asked for', async ({ page }) => {
    await level(page, 'file');
    // the picture is still: the other levels
    const others = await page.locator('[data-level]:not(.on)').count();
    await expect.poll(() => laidOut(page)).toBeGreaterThan(others);
    // the pointer rests on a closed block: that one opened
    const before = await laidOut(page);
    const { id, x, y } = await closedBlock(page);
    await page.mouse.move(x, y);
    await expect.poll(() => laidOut(page)).toBeGreaterThan(before);
    expect(await atOnce(page, { block: id }), 'the block opened').toBe(true);
    await settle(page);
    expect(await atOnce(page, { level: 'function' }), 'another level').toBe(true);
  });

  test('another picture asked for while one is laid out: the last one is shown, and nothing says it is still busy', async ({ page }) => {
    await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
    await level(page, 'file');
    const blocks = Object.keys((await picture(page)).boxes);
    // a level that takes a while, and back at once to the one that is at hand
    await page.evaluate(() => {
      for (const l of ['function', 'file']) document.querySelector<HTMLElement>(`[data-level="${l}"]`)!.click();
    });
    await page.waitForTimeout(400);
    await expect.poll(() => laidOut(page), { timeout: 20_000 }).toBeGreaterThan(1);
    await expect(page.locator('.busy')).toBeHidden();
    expect(Object.keys((await picture(page)).boxes)).toEqual(blocks);
  });

  test('without a worker the page lays out the same picture', async ({ page }) => {
    await level(page, 'function');
    const { boxes } = await picture(page);
    await page.addInitScript(() => ((window as unknown as { CODE_GRAPH_LAY_OUT_ON_PAGE: boolean }).CODE_GRAPH_LAY_OUT_ON_PAGE = true));
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
    await level(page, 'function');
    expect((await picture(page)).boxes).toEqual(boxes);
  });

  test('a pan moves the picture drawn, and draws only what comes into view, however the hand pauses', async ({ page }) => {
    await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
    await level(page, 'file');
    const painted = () =>
      page.evaluate(async () => {
        const { scene } = (window as unknown as { codeGraph: AppLike }).codeGraph;
        await scene.settled();
        return (await scene.stats())!.painted;
      });
    const box = (await page.locator('.stage').boundingBox())!;
    const before = await painted();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 0; i < 30; i++) {
      await page.mouse.move(box.x + box.width / 2 + i * 6, box.y + box.height / 2 + i * 3);
      // longer than a zoom waits before it draws again
      await page.waitForTimeout(i % 6 === 5 ? 250 : 10);
    }
    await page.mouse.up();
    const panned = (await painted()) - before;
    const all = box.width * box.height;
    expect(panned / all, 'of the screen drawn for a pan of 174 by 87 pixels').toBeLessThan(0.6);
    // a zoom is drawn again at its scale
    await page.mouse.wheel(0, -200);
    expect(((await painted()) - before - panned) / all, 'of the screen drawn after a zoom').toBeGreaterThan(1);
  });

  test('the screen shows what was drawn, on whole pixels, and a pan moves it in the next frame', async ({ browser }) => {
    const page = await browser.newPage({ deviceScaleFactor: 1.25 });
    await openDemo(page);
    await page.mouse.move(1, 1);
    await page.addStyleTag({ content: '.stage > :not(canvas.scene) { visibility: hidden !important; }' });
    const stage = (await page.locator('.stage').boundingBox())!;
    // whole pixels of the screen at this scale, clear of the stage's edges
    const clip = { x: 160, y: Math.ceil((stage.y + 60) / 4) * 4, width: 800, height: 280 };
    const seen = () => onScreen(page, clip);
    /** The largest difference of two pictures, the second one moved by `dx`, `dy` (a pixel more or less: where the stage begins may be between two). */
    const off = (a: Pixels, b: Pixels, dx = 0, dy = 0) => {
      let best = 255;
      for (const u of [dx - 1, dx, dx + 1])
        for (const v of [dy - 1, dy, dy + 1]) {
          let most = 0;
          for (let y = 60; y < a.height - 60; y++)
            for (let x = 60; x < a.width - 60; x++)
              for (let c = 0; c < 3; c++) most = Math.max(most, Math.abs(a.data[(y * a.width + x) * 4 + c] - b.data[((y + v) * a.width + x + u) * 4 + c]));
          best = Math.min(best, most);
        }
      return best;
    };
    const drawn = () => pixels(page, { x: clip.x, y: clip.y, w: clip.width, h: clip.height });
    const before = await drawn();
    expect(off(before, before, 40, 0), 'a part of the picture with something in it').toBeGreaterThan(100);
    expect(off(before, await seen()), 'at rest').toBeLessThanOrEqual(2);
    // by a part of a pixel too: not waited for, whatever the engine does meanwhile
    await page.evaluate(() => {
      const { vp } = (window as unknown as { codeGraph: AppLike }).codeGraph;
      vp.set(vp.x + 33.3, vp.y + 17.1, vp.k);
    });
    expect(off(before, await seen(), 42, 21), 'panned').toBeLessThanOrEqual(2);
    // far enough for the other canvas, and at another scale
    for (const [name, x, y, k] of [
      ['panned on', -210.4, 90.7, 1],
      ['zoomed', 40, 20, 1.37],
      ['zoomed out', 200, 60, 0.61],
    ] as const) {
      await page.evaluate(
        ([dx, dy, by]) => {
          const { vp } = (window as unknown as { codeGraph: AppLike }).codeGraph;
          vp.set(vp.x + dx, vp.y + dy, vp.k * by);
        },
        [x, y, k],
      );
      expect(off(await drawn(), await seen()), name).toBeLessThanOrEqual(2);
    }
    await page.close();
  });

  test('charges are drawn in a worker, and keep flowing while the view is panned or zoomed', async ({ page }) => {
    const flow = () => page.evaluate(async () => {
      const f = (window as unknown as { codeGraph: AppLike }).codeGraph.flow;
      return { inWorker: f.inWorker, frames: await f.frames() };
    });
    expect((await flow()).inWorker, 'drawn off the page’s thread').toBe(true);
    const canvas = page.locator('.stage > canvas:not(.scene)');
    const box = (await page.locator('.stage').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    const before = (await flow()).frames;
    for (let k = 0; k < 8; k++) {
      await page.mouse.wheel(0, k < 4 ? -60 : 60);
      await page.waitForTimeout(30);
    }
    expect((await flow()).frames - before, 'frames drawn during the zoom').toBeGreaterThan(3);
    expect(await canvas.evaluate((c) => (c as HTMLElement).style.transform), 'drawn in place, not moved').toBe('');
  });

  test('without a worker: the same picture, drawn on the page', async ({ page }) => {
    await page.mouse.move(1, 1);
    const inWorker = () =>
      page.evaluate(() => {
        const { scene, flow } = (window as unknown as { codeGraph: AppLike }).codeGraph;
        return [scene.inWorker, flow.inWorker];
      });
    expect(await inWorker()).toEqual([true, true]);
    const drawn = await pixels(page);
    await page.addInitScript(() => ((window as unknown as { CODE_GRAPH_DRAW_ON_PAGE: boolean }).CODE_GRAPH_DRAW_ON_PAGE = true));
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
    expect(await inWorker()).toEqual([false, false]);
    expect(apart(drawn, await pixels(page)).most).toBeLessThanOrEqual(2);
    // a pan or zoom moves the charges drawn last, and draws them again once it pauses
    const canvas = page.locator('.stage > canvas:not(.scene)');
    const box = (await page.locator('.stage').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    await page.mouse.wheel(0, -200);
    await expect(canvas, 'moved with the circuit while the zoom goes on').toHaveAttribute('style', /transform: translate/);
    await page.waitForTimeout(400);
    expect(await canvas.evaluate((c) => (c as HTMLElement).style.transform), 'drawn again at the new place').toBe('');
  });
});

/** Puts the middle of the picture in the middle of the view at scale `k`, and waits until it is drawn. */
const drawAt = (page: Page, k: number) =>
  page.evaluate(async (scale) => {
    const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
    const r = g.stage.getBoundingClientRect();
    g.vp.set(Math.round(r.width / 2 - (g.layout.width / 2) * scale), Math.round(r.height / 2 - (g.layout.height / 2) * scale), scale);
    await g.scene.settled();
  }, k);

test('a large view keeps up with the hand: drawn at a new scale at once, the page free meanwhile', async ({ page }) => {
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
  await level(page, 'file');
  const drawn: number[] = [];
  const held: number[] = [];
  for (const k of [0.3, 0.6, 0.9, 0.5, 0.8]) {
    const seen = await page.evaluate(async (scale) => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const before = (await g.scene.stats())!;
      let last = performance.now();
      let longest = 0;
      let over = false;
      const frame = (now: number) => {
        longest = Math.max(longest, now - last);
        last = now;
        if (!over) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      const r = g.stage.getBoundingClientRect();
      g.vp.set(r.width / 2 - (g.layout.width / 2) * scale, r.height / 2 - (g.layout.height / 2) * scale, scale);
      await g.scene.settled();
      over = true;
      const now = (await g.scene.stats())!;
      return { ms: now.sheetMs - before.sheetMs, longest };
    }, k);
    drawn.push(seen.ms);
    held.push(seen.longest);
  }
  const middle = (list: number[]) => [...list].sort((a, b) => a - b)[2];
  // about 60 ms without a graphics card, half of its wires dashed; it was 0.1 to 5 s when each was an element of the page
  expect(middle(drawn), `ms to draw it at five scales: ${drawn.map(Math.round).join(', ')}`).toBeLessThan(200);
  expect(middle(held), `ms the page was held: ${held.map(Math.round).join(', ')}`).toBeLessThan(100);
});

test('zoomed out, the picture is the same one, only smaller: nothing left out, nothing enlarged', async ({ page }) => {
  // a run with its badges and threads, a function with its pins
  await level(page, 'function');
  await clickOn(page, 'route');
  await relayout(page, () => page.keyboard.press('p'));
  await page.keyboard.press('Escape');
  await page.mouse.move(1, 1);
  /** The middle 400 by 400 of the picture as it is drawn at scale `k`, and how much is drawn there. */
  const middle = async (k: number) => {
    await drawAt(page, k);
    const r = (await page.locator('.stage').boundingBox())!;
    return pixels(page, { x: r.x + Math.round(r.width / 2) - 200 * k, y: r.y + Math.round(r.height / 2) - 200 * k, w: 400 * k, h: 400 * k });
  };
  const near = await middle(1);
  const ground = near.data.slice(0, 3);
  const ink = (data: ArrayLike<number>) => Array.from(data).reduce((n, v, i) => (i % 4 === 3 ? n : n + Math.abs(v - ground[i % 4])), 0) / data.length;
  for (const n of [2, 4, 10, 20]) {
    const far = await middle(1 / n);
    // the picture drawn at its own size, seen from `n` times as far: each pixel the mean of n by n
    const seen: number[] = [];
    for (let y = 0; y < far.height; y++)
      for (let x = 0; x < far.width; x++)
        for (let c = 0; c < 4; c++) {
          let sum = 0;
          for (let v = 0; v < n; v++) for (let u = 0; u < n; u++) sum += near.data[((y * n + v) * near.width + x * n + u) * 4 + c];
          seen.push(sum / (n * n));
        }
    const { mean } = apart(far, { data: seen });
    expect(mean, `1/${n} of its size: the mean difference of a pixel`).toBeLessThan(6);
    expect(ink(far.data) / ink(seen), `1/${n} of its size: as much drawn`).toBeGreaterThan(0.8);
    expect(ink(far.data) / ink(seen), `1/${n} of its size: no more drawn`).toBeLessThan(1.25);
  }
});

test('the whole picture comes into view however large it is, by Fit and by the wheel', async ({ page }) => {
  // (at the smallest scale a small picture goes to, this one is wider than the window)
  await page.setViewportSize({ width: 420, height: 320 });
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
  await level(page, 'function');
  /** The scale, and the room beside the picture on its four sides. */
  const shown = () =>
    page.evaluate(() => {
      const { vp, stage, layout } = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const r = stage.getBoundingClientRect();
      return { k: vp.k, room: [vp.x, vp.y, r.width - vp.x - layout.width * vp.k, r.height - vp.y - layout.height * vp.k] };
    });
  await drawAt(page, 0.2);
  await page.keyboard.press('f');
  await expect.poll(async () => Math.min(...(await shown()).room), { message: 'room beside the picture with Fit' }).toBeGreaterThan(0);
  const { k } = await shown();
  expect(k, 'smaller than a small picture gets').toBeLessThan(0.05);
  await drawAt(page, 0.2);
  await page.mouse.move(210, 200);
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 120);
  expect((await shown()).k, 'the scale the wheel goes to').toBeCloseTo(k, 6);
});
