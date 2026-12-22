/**
 * The circuit view stays the same picture, quick and readable, whatever it shows: the code alone, a live run, or the
 * replay of a run. Run with the other browser tests (see behavior.spec.ts for how), on every pull request.
 *
 *   - the same circuit in the same place on screen with or without a run, live or replayed
 *   - one range of wire widths, and charges that mean the same in a live run and in its replay
 *   - wires that pass through no block but those holding their ends, do not go far round (past their two blocks), and run
 *     side by side 6 px apart or more (never on one line), at every level of every sample, with the full and the
 *     compact placement
 *   - no work the view can skip: a picture seen before is not laid out again, charges drawn off the page’s thread (or, without a worker, not redrawn during a pan or zoom)
 *   - values of a replay that cover no block
 *   - a zoom of a large view that keeps up with the wheel: wires drawn in the forms that cost little, and a limit on
 *     how long drawing the picture again may hold the view back
 *   - zoomed out, the same picture only smaller: nothing left out, nothing enlarged
 */
import { expect, test, type Page } from '@playwright/test';
import { openDemo, relayout, SAMPLE, settle } from './demo.mjs';
import type { CodeGraph } from '../../src/core/analysis/model';
import { parseTrace } from '../../src/core/runtime/trace';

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
  layout: { boxes: Map<string, Box>; routes: Map<string, Pt[]>; width: number; height: number };
  proj: { nodes: Map<string, { container: boolean; parent: string | null; t: { entity?: { id: string }; children: string[] } }>; edges: { id: string; kind: string; src: string; dst: string }[] };
  vp: { x: number; y: number; k: number; set(x: number, y: number, k: number): void };
  trace?: { tr: { spans: { t: number[] } } };
  replay: { t: number; playing: boolean };
  flow: { runningWires: ReadonlySet<string> | null; currentMode: string; inWorker: boolean; frames(): Promise<number> };
  state: { flow: string };
  elk: Promise<{ layout(g: unknown): Promise<unknown> }>;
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
      { id: 'c', kind: 'call', from: 'cc:main', to: 'cc:ask', conf: 'exact', count: 1 },
      { id: 'o', kind: 'net', from: 'cc:ask', to: 'net:0', conf: 'exact', count: 1 },
      { id: 'i', kind: 'net', from: 'net:0', to: 'cc:ask', conf: 'exact', count: 1 },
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
    { fns: [{ id: 'cc:main', name: 'main' }, { id: 'cc:ask', name: 'ask' }] },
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
  await expect(page.locator('svg .n[data-id="net:0"]')).toContainText('?');
  await load(trace);
  await settle(page);
  await level(page, 'function');
  const ran = await box();
  expect([ran?.w, ran?.h]).toEqual([code?.w, code?.h]);
  await expect(page.locator('svg .n[data-id="net:0"]')).toContainText('192.0.2.7:7000');
  await expect(page.locator('svg .n[data-id="net:run:0"]'), 'the other address: a block of its own').toContainText('192.0.2.8:7000');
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
  const widths = () => page.locator('svg.cc-svg .e').evaluateAll((es) => es.map((e) => parseFloat((e as SVGElement).style.strokeWidth)));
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
      const { boxes, routes } = g.layout;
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
      // (tracks.ts WIRE_GAP, 6 px), or on one line; wires leaving one block together, or coming into one together,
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
      // how far wires go past the box their two blocks span, on average: a wire that runs down a column of blocks and
      // back up adds hundreds or thousands of pixels (a wire to a block behind starts and ends on the far sides of the
      // two, so the few pixels it takes to turn there count too)
      let past = 0;
      for (const e of g.proj.edges) {
        const [pts, s, d] = [routes.get(e.id), boxes.get(e.src), boxes.get(e.dst)];
        if (!pts || !s || !d) continue;
        const [x0, y0] = [Math.min(s.x, d.x), Math.min(s.y, d.y)];
        const [x1, y1] = [Math.max(s.x + s.w, d.x + d.w), Math.max(s.y + s.h, d.y + d.h)];
        past += Math.max(0, ...pts.map((q) => Math.max(x0 - q.x, q.x - x1, y0 - q.y, q.y - y1)));
      }
      return { through, detours, past: past / Math.max(1, routes.size), close, wires: g.proj.edges.length };
    });

  for (const placement of ['auto', 'compact'] as const)
    for (const [name, i] of Object.entries(SAMPLE)) {
      test(`${name}, ${placement === 'compact' ? 'compact' : 'usual'} placement: no wire through a block or round the picture, wires side by side 6 px apart`, async ({ page }) => {
        if (placement === 'compact') await page.evaluate(() => ((window as unknown as { CODE_GRAPH_PLACEMENT: string }).CODE_GRAPH_PLACEMENT = 'compact'));
        // a sample picked again is laid out again, with the wiring asked for
        if (i || placement === 'compact') await relayout(page, () => page.selectOption('#demo-sample', String(i ? i : SAMPLE.python)));
        if (!i && placement === 'compact') await relayout(page, () => page.selectOption('#demo-sample', String(i)));
        for (const l of ['dir', 'file', 'namespace', 'class', 'function']) {
          if (!(await level(page, l))) continue;
          const r = await check(page);
          expect(r.through, `${name}, ${l} level: wires through blocks`).toEqual([]);
          expect(r.detours, `${name}, ${l} level: wires around the picture`).toEqual([]);
          expect(r.past, `${name}, ${l} level: pixels wires go past their two blocks, on average`).toBeLessThan(40);
          expect(r.close, `${name}, ${l} level: wires side by side nearer than 6 px`).toEqual([]);
        }
      });
    }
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

  test('values of a replay cover no block and no container title', async ({ page }) => {
    await level(page, 'file');
    // a frame with more than a few calls shows no values (replay.ts `fire`). The sample calls in bursts: this slow, its
    // calls come a few a frame; faster, whether any frame shows a value hangs on where the frames fall between bursts
    await page.selectOption('.tl-head select[data-a=speed]', '0.001');
    await page.click('.tl-head [data-a=play]');
    await expect(page.locator('svg .lv').first(), 'values are shown').toBeAttached();
    for (let k = 0; k < 12; k++) {
      const hit = await page.evaluate(() => {
        const rect = (e: Element) => e.getBoundingClientRect();
        const covers = [...document.querySelectorAll('svg .n .nb, svg .z .zh')].map(rect);
        const labels = [...document.querySelectorAll('svg .lv rect')].map(rect);
        return labels.filter((l) => covers.some((c) => l.left < c.right - 1 && c.left < l.right - 1 && l.top < c.bottom - 1 && c.top < l.bottom - 1)).length;
      });
      expect(hit, 'labels over a block or a container title').toBe(0);
      await page.waitForTimeout(120);
    }
    await page.click('.tl-head [data-a=play]');
  });
});

test.describe('no work the view can skip', () => {
  test('a block opened, closed and opened again is laid out once', async ({ page }) => {
    await level(page, 'file');
    await page.evaluate(async () => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const elk = await g.elk;
      const w = window as unknown as { __layouts: number };
      w.__layouts = 0;
      const run = elk.layout.bind(elk);
      elk.layout = (x: unknown) => {
        w.__layouts++;
        return run(x);
      };
    });
    // a block with something inside it
    const id = await page.evaluate(() => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      return [...g.proj.nodes].find(([, n]) => !n.container && n.t.children.length > 1)?.[0];
    });
    expect(id, 'a block to open').toBeTruthy();
    for (let k = 0; k < 3; k++) await relayout(page, () => page.evaluate((i) => (window as unknown as { codeGraph: AppLike }).codeGraph.toggle(i), id!));
    expect(await page.evaluate(() => (window as unknown as { __layouts: number }).__layouts), 'ELK runs: the first opening only').toBe(1);
  });

  test('a pan moves the picture drawn, never draws it again, however the hand pauses', async ({ page }) => {
    await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
    await level(page, 'file');
    await page.evaluate(() => {
      const w = window as unknown as { __redrawn: number };
      w.__redrawn = 0;
      new MutationObserver(() => w.__redrawn++).observe(document.querySelector('svg .world')!, { attributes: true, attributeFilter: ['transform'] });
    });
    const box = (await page.locator('.stage').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 0; i < 30; i++) {
      await page.mouse.move(box.x + box.width / 2 + i * 6, box.y + box.height / 2 + i * 3);
      // longer than a zoom waits before it draws again
      await page.waitForTimeout(i % 6 === 5 ? 250 : 10);
    }
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { __redrawn: number }).__redrawn), 'times the SVG was drawn again during the pan').toBe(0);
    // a zoom is drawn again at its scale once it pauses
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => (window as unknown as { __redrawn: number }).__redrawn), 'drawn again after the zoom').toBeGreaterThan(0);
  });

  test('after a pan the picture stands on whole pixels of the screen, so its text stays sharp', async ({ browser }) => {
    const page = await browser.newPage({ deviceScaleFactor: 1.25 });
    await openDemo(page);
    const off = await page.evaluate(() => {
      const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
      g.vp.set(g.vp.x + 10.3, g.vp.y + 7.7, g.vp.k);
      const m = new DOMMatrix(document.querySelector<HTMLElement>('.cc-pan')!.style.transform);
      return [m.e, m.f].map((v) => Math.abs(v * devicePixelRatio - Math.round(v * devicePixelRatio)));
    });
    for (const d of off) expect(d, 'part of a pixel').toBeLessThan(0.01);
    await page.close();
  });

  test('charges are drawn in a worker, and keep flowing while the view is panned or zoomed', async ({ page }) => {
    const flow = () => page.evaluate(async () => {
      const f = (window as unknown as { codeGraph: AppLike }).codeGraph.flow;
      return { inWorker: f.inWorker, frames: await f.frames() };
    });
    expect((await flow()).inWorker, 'drawn off the page’s thread').toBe(true);
    const canvas = page.locator('.stage > canvas');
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

  test('without a worker: a pan or zoom moves the charges drawn last, and draws them again once it pauses', async ({ page }) => {
    await page.addInitScript(() => ((window as unknown as { CODE_GRAPH_FLOW_ON_PAGE: boolean }).CODE_GRAPH_FLOW_ON_PAGE = true));
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
    expect(await page.evaluate(() => (window as unknown as { codeGraph: AppLike }).codeGraph.flow.inWorker)).toBe(false);
    const canvas = page.locator('.stage > canvas');
    const box = (await page.locator('.stage').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    await page.mouse.wheel(0, -200);
    await expect(canvas, 'moved with the circuit while the zoom goes on').toHaveAttribute('style', /transform: translate/);
    await page.waitForTimeout(400);
    expect(await canvas.evaluate((c) => (c as HTMLElement).style.transform), 'drawn again at the new place').toBe('');
  });
});

/** Puts the middle of the picture in the middle of the view at scale `k`, drawn at that scale. */
const drawAt = async (page: Page, k: number) => {
  await page.evaluate((scale) => {
    const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
    const r = g.stage.getBoundingClientRect();
    g.vp.set(r.width / 2 - (g.layout.width / 2) * scale, r.height / 2 - (g.layout.height / 2) * scale, scale);
  }, k);
  await expect.poll(() => page.locator('svg .world').getAttribute('transform')).toContain(`scale(${k})`);
};

test.describe('a zoom of a large view keeps up with the wheel', () => {
  test('no wire is drawn in a form that is slow to draw again', async ({ page }) => {
    test.setTimeout(120_000);
    let dashed = 0;
    for (const sample of Object.values(SAMPLE)) {
      if (sample) await relayout(page, () => page.selectOption('#demo-sample', String(sample)));
      for (const l of ['file', 'function']) {
        if (sample === SAMPLE.large && l === 'function') continue; // the same kinds of wires as its files, many times over
        if (!(await level(page, l))) continue;
        await drawAt(page, 1);
        const seen = await page.evaluate(() => {
          const slow: string[] = [];
          let dashes = 0;
          for (const el of document.querySelectorAll<SVGPathElement>('svg .edges > *')) {
            const s = getComputedStyle(el);
            const what = `${el.getAttribute('class')} ${el.getAttribute('data-id')}`;
            // drawn into a layer as big as its bounds first: see-through with more than one stroke or fill, or filtered
            if ([s.markerStart, s.markerMid, s.markerEnd].some((m) => m !== 'none')) slow.push(`${what}: marker`);
            if (s.filter !== 'none' || s.mixBlendMode !== 'normal') slow.push(`${what}: filter`);
            if (s.strokeDasharray === 'none') continue;
            // every dash of a path is worked out for each tile it touches, unless it is one straight line
            dashes++;
            const straight = /^M[^A-Z]*L[^A-Z]*$/.test(el.getAttribute('d')!);
            if (!straight && el.getTotalLength() > 210) slow.push(`${what}: a dashed path of ${Math.round(el.getTotalLength())}`);
          }
          return { slow, dashes };
        });
        expect(seen.slow, `sample ${sample}, ${l} level`).toEqual([]);
        dashed += seen.dashes;
      }
    }
    expect(dashed, 'dashed wires looked at').toBeGreaterThan(500);
  });

  test('drawing it again at a new scale holds the view back for a moment only', async ({ page }) => {
    await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.large)));
    await level(page, 'file');
    const held: number[] = [];
    for (const k of [0.3, 0.6, 0.9, 0.5, 0.8]) {
      await drawAt(page, k);
      // moves of the drawn picture wait for it: the longest time between two frames until they run freely again
      held.push(
        await page.evaluate(async () => {
          const g = (window as unknown as { codeGraph: AppLike }).codeGraph;
          let last = performance.now();
          let longest = 0;
          for (let free = 0; free < 10; ) {
            g.vp.set(g.vp.x + (free % 2 ? 1 : -1), g.vp.y, g.vp.k);
            await new Promise(requestAnimationFrame);
            const now = performance.now();
            longest = Math.max(longest, now - last);
            free = now - last < 40 ? free + 1 : 0;
            last = now;
          }
          return longest;
        }),
      );
    }
    held.sort((a, b) => a - b);
    // about 0.1 s without a GPU; 1.4–5 s when each wire took a layer of its own and dashes were worked out whole
    expect(held[2], `ms held back at five scales: ${held.map(Math.round).join(', ')}`).toBeLessThan(600);
  });
});

test('zoomed out, the picture is the same one, only smaller: nothing left out, nothing enlarged', async ({ page }) => {
  /** Every element of the circuit as it is drawn, and how tall each text is on screen. */
  const drawn = () =>
    page.evaluate(() => {
      const looks: string[] = [];
      const heights: number[] = [];
      for (const el of document.querySelectorAll<SVGElement>('svg.cc-svg .world *')) {
        const c = getComputedStyle(el);
        looks.push(`${el.getAttribute('class') ?? el.tagName}: ${c.display} ${c.visibility} ${c.opacity} ${c.fontSize} ${c.strokeWidth} ${c.strokeDasharray}`);
        if (el.tagName === 'text' && c.display !== 'none') heights.push(el.getBoundingClientRect().height);
      }
      return { looks, heights };
    });
  // a run with its badges and threads, a function with its pins
  await level(page, 'function');
  await page.locator('svg .n', { has: page.locator('text', { hasText: /^route$/ }) }).first().click();
  await relayout(page, () => page.keyboard.press('p'));
  await page.keyboard.press('Escape');
  await page.mouse.move(1, 1);
  await drawAt(page, 1);
  const near = await drawn();
  expect(near.heights.length, 'texts').toBeGreaterThan(150);
  for (const k of [0.45, 0.2, 0.05]) {
    await drawAt(page, k);
    const far = await drawn();
    expect(far.looks, `drawn at ${k}`).toEqual(near.looks);
    // the browser rounds a line of text to whole pixels
    const off = far.heights.filter((h, i) => Math.abs(h - near.heights[i] * k) > 1.6);
    expect(off, `texts out of proportion at ${k}`).toEqual([]);
  }
});
