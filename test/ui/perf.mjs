// How quick the circuit view is, compared with the base branch: the same scenarios run on a page built from the base
// and on one built from the pull request (same data, same browser, same machine), taking turns, and the work each
// does on the page's main thread is compared. No stored numbers, so a slower or faster machine never causes a
// difference; the view getting slower than its base does.
//
//   node test/ui/perf.mjs <before.html> <after.html> <report-dir> [--allow] [--runs N]
//
// Writes report-dir/view.md and view.json, and exits 1 when a scenario got slower than the base by more than the
// tolerance (unless --allow, which CI passes when the pull request has the `perf-change` label) or passed its limit.
//
// What is measured, on a HiDPI screen (devicePixelRatio 2, where a full-size canvas costs four times as much):
//   busy  share of the wall-clock time the page's main thread was busy (Chrome's TaskDuration), while the view is
//         idle, hovered, panned, zoomed or replaying: what makes every other interaction wait
//   ms     time from an action until the new picture stands still (a level picked, a block opened and closed),
//          transitions included
//   layout of that, the time the view waited for the pictures to be laid out (the status bar's "layout … ms", summed)
//   lag    how late the picture follows the hand while a large view is dragged, zoomed a wheel notch at a time (the
//          picture is drawn again between two notches) or its blocks are clicked: from each event to the frame after the
//          one that shows it (90th percentile)
//
// A scenario with `most` also has a limit of its own, whatever the base does and whatever the label: far above what it
// takes (runners differ), far below what made people wait.
import { chromium } from '@playwright/test';
import path from 'node:path';
import { judge, ROUNDS, settled, report as write } from '../compare.mjs';
import { BROWSER, openDemo, pickSample, relayout, SAMPLE, settle, spotOf } from './demo.mjs';

/** A scenario got slower when its value passed before × RATIO + SLACK (per unit; repeated runs on one machine differ by a few percent). */
const RATIO = { busy: 1.25, ms: 1.15, layout: 1.2, lag: 1.3 };
const SLACK = { busy: 5, ms: 100, layout: 50, lag: 15 };
const UNIT = { busy: '%', ms: ' ms', layout: ' ms', lag: ' ms' };
/** How long an idle or replaying view is watched (ms). */
const WATCH_MS = 2500;

/** Charges on every wire, whatever the page's default (older pages have no `applyFlowMode`). */
const flowAll = (page) =>
  page.evaluate(() => {
    const a = /** @type {any} */ (window).codeGraph;
    a.state.flow = 'all';
    if (a.applyFlowMode) a.applyFlowMode();
    else a.flow.setMode('all');
  });
/** Waits for the new picture, and adds the time its layout took to `window.__perfLayout`. */
async function step(page, action) {
  await relayout(page, action);
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__perfLayout = (w.__perfLayout ?? 0) + (w.codeGraph.layout?.ms ?? 0);
  });
}
const level = (page, l) => step(page, () => page.click(`[data-level="${l}"]`));
const closeTrace = async (page) => {
  await page.click('.tl-head [data-a=close]');
  await settle(page);
};

async function hover(page) {
  for (let i = 0; i < 40; i++) {
    await page.mouse.move(200 + i * 30, 250 + (i % 7) * 70);
    await page.waitForTimeout(25);
  }
}
async function pan(page) {
  await page.mouse.move(800, 450);
  await page.mouse.down();
  for (let i = 0; i < 60; i++) {
    await page.mouse.move(800 + i * 4, 450 + i * 2);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.waitForTimeout(200);
}
async function zoom(page) {
  await page.mouse.move(800, 450);
  for (let i = 0; i < 30; i++) {
    await page.mouse.wheel(0, i < 15 ? -60 : 60);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(300);
}

/**
 * Notes how late the picture follows each `event`: up to the frame after the one that shows it. The page moves the
 * picture itself; `drawn`: what the event changes has to be drawn first, off the page (scene.ts `shown`). The returned
 * function gives the 90th percentile (ms).
 */
async function watchLag(page, event, { drawn = false } = {}) {
  await page.evaluate(
    ([name, wait]) => {
      const w = /** @type {any} */ (window);
      w.__lag = [];
      const frame = () => new Promise(requestAnimationFrame);
      const note = async (e) => {
        await frame();
        const at = wait ? (await w.codeGraph.scene.shown()) - performance.timeOrigin : await frame();
        w.__lag.push(at - e.timeStamp);
      };
      addEventListener(name, (e) => void note(e), { passive: true });
    },
    [event, drawn],
  );
  return async () => {
    const lag = await page.evaluate(() => /** @type {any} */ (window).__lag.sort((a, b) => a - b));
    return lag[Math.floor(lag.length * 0.9)];
  };
}

/** A pan of a large view, zoomed in: { lag } in ms (see the head of the file). */
async function drag(page) {
  const lag = await watchLag(page, 'pointermove');
  await page.mouse.move(800, 450);
  await page.mouse.down();
  for (let i = 0; i < 80; i++) {
    await page.mouse.move(800 + (i % 40) * 6, 450 + (i % 40) * 3);
    await page.waitForTimeout(i % 10 === 9 ? 200 : 8); // a hand pausing now and then
  }
  await page.mouse.up();
  return lag();
}

/** A large view zoomed in and out again with a mouse wheel, a notch at a time: { lag } in ms. */
async function notches(page) {
  const lag = await watchLag(page, 'wheel');
  const cdp = await page.context().newCDPSession(page);
  for (let i = 0; i < 24; i++) {
    // not waited for: a hand turns the wheel on whether or not the picture has followed
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: 500, deltaX: 0, deltaY: i < 12 ? -100 : 100 }).catch(() => {});
    await page.waitForTimeout(220); // longer than a zoom waits before it draws again
  }
  await page.waitForFunction(() => /** @type {any} */ (window).__lag.length > 0);
  await page.waitForTimeout(400);
  return lag();
}

/** Blocks of a large view selected one after another, which dims the rest: { lag } in ms. */
async function selections(page) {
  // a base branch that draws the circuit as SVG cannot say when the browser has painted it
  if (!(await page.evaluate(() => !!(/** @type {any} */ (window).codeGraph.scene)))) return undefined;
  const ids = await page.evaluate(() => {
    const { proj, layout } = /** @type {any} */ (window).codeGraph;
    const list = [...layout.boxes.keys()].filter((id) => !proj.nodes.get(id)?.container);
    return Array.from({ length: 12 }, (_, i) => list[Math.floor(((i + 0.5) * list.length) / 12)]);
  });
  const lag = await watchLag(page, 'pointerup', { drawn: true });
  for (const id of ids) {
    const at = await spotOf(page, { id });
    if (at) await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(400);
  }
  return lag();
}

/** Replaces the run with a made-up one of 100 000 calls: six threads, each six functions deep all the time. */
const longRun = (page) =>
  page.evaluate(() => {
    const app = /** @type {any} */ (window).codeGraph;
    const { tr } = app.trace;
    const [threads, depths, rounds, step] = [6, 6, 2800, 20e6];
    const spans = { ...tr.spans, t: [], end: [], th: [], fn: [], depth: [], parent: [] };
    for (let r = 0; r < rounds; r++)
      for (let th = 1; th <= threads; th++)
        for (let d = 0; d < depths; d++) {
          spans.t.push(r * step + d);
          spans.end.push(r * step + step * 0.9 - d);
          spans.th.push(th);
          spans.fn.push((r + d) % tr.fns.length);
          spans.depth.push(d);
          spans.parent.push(d ? spans.t.length - 2 : -1);
        }
    const named = Array.from({ length: threads }, (_, i) => ({ id: i + 1, name: `worker-${i + 1}` }));
    app.setTrace({ ...tr, spans, threads: named, durationNs: rounds * step, args: {}, rets: {}, selfs: {}, exceptions: [], objects: [], procs: undefined }, []);
  });

/** The replay's timeline zoomed in and out again with Ctrl and a mouse wheel: { lag } in ms. */
async function timelineNotches(page) {
  const lag = await watchLag(page, 'wheel');
  const box = await page.locator('.timeline .tl-body').boundingBox();
  const cdp = await page.context().newCDPSession(page);
  for (let i = 0; i < 40; i++) {
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: box.y + 60, deltaX: 0, deltaY: i < 20 ? -40 : 40, modifiers: 2 }).catch(() => {});
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(300);
  return lag();
}

/** `n` updates of a run followed live, from the `first` on: 24 threads, six functions deep. `every`: ms between two. */
const follow = (page, n, first, every = 0) =>
  page.evaluate(
    async ([count, from, wait]) => {
      const app = /** @type {any} */ (window).codeGraph;
      const fns = app.graph.entities.filter((e) => e.kind === 'function' || e.kind === 'method').map((e) => e.id);
      const threads = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, name: `worker-${i + 1}` }));
      for (let i = from; i < from + count; i++) {
        const stacks = threads.map(({ id }) => ({ th: id, fns: Array.from({ length: 6 }, (_, d) => fns[(i + id * 7 + d * 5) % fns.length]) }));
        app.applyLive({ elapsedMs: i * 250, calls: i * 1000, threads, stacks, edges: [], hot: [] });
        if (wait) await new Promise((done) => setTimeout(done, wait));
      }
    },
    [n, first, every],
  );

/**
 * Each scenario: `setup` brings a fresh page to the state measured (not measured), `busy` is watched for the share
 * of main-thread time, `ms` is timed until the picture stands still.
 */
export const SCENARIOS = [
  { name: 'replay, idle', setup: (p) => level(p, 'function'), busy: (p) => p.waitForTimeout(WATCH_MS) },
  {
    name: 'replay, playing',
    setup: (p) => level(p, 'function'),
    busy: async (p) => {
      await p.click('.tl-head [data-a=play]');
      await p.waitForTimeout(WATCH_MS);
    },
  },
  {
    name: 'code alone, idle',
    setup: async (p) => {
      await level(p, 'function');
      await closeTrace(p);
    },
    busy: (p) => p.waitForTimeout(WATCH_MS),
  },
  ...[
    ['idle', (p) => p.waitForTimeout(WATCH_MS)],
    ['hover', hover],
    ['pan', pan],
    ['zoom', zoom],
  ].map(([what, act]) => ({
    name: `code alone, charges on, ${what}`,
    setup: async (p) => {
      await level(p, 'function');
      await closeTrace(p);
      await flowAll(p);
      await p.waitForTimeout(300);
    },
    busy: act,
  })),
  {
    name: 'large view, zoomed in, dragged',
    setup: async (p) => {
      await pickSample(p, SAMPLE.large);
      await level(p, 'file');
      // zoomed in on the block with the most wires: the most to draw on screen
      await p.evaluate(() => {
        const a = /** @type {any} */ (window).codeGraph;
        const n = new Map();
        for (const e of a.proj.edges) for (const id of [e.src, e.dst]) n.set(id, (n.get(id) ?? 0) + 1);
        const [id] = [...n].sort((x, y) => y[1] - x[1])[0];
        const b = a.layout.boxes.get(id);
        a.vp.centerOn(b.x + b.w / 2, b.y + b.h / 2, 3, false);
      });
      await settle(p, 400);
    },
    lag: drag,
  },
  {
    name: 'large view, zoomed a wheel notch at a time',
    setup: async (p) => {
      await pickSample(p, SAMPLE.large);
      await level(p, 'file');
    },
    lag: notches,
    most: 400,
  },
  {
    name: 'large view, a block selected',
    setup: async (p) => {
      await pickSample(p, SAMPLE.large);
      await level(p, 'file');
    },
    lag: selections,
    most: 1000,
  },
  {
    name: 'timeline of 100 000 calls, zoomed a wheel notch at a time',
    setup: async (p) => {
      await longRun(p);
      await settle(p);
    },
    lag: timelineNotches,
    most: 300,
  },
  {
    name: 'live run of 24 threads, five minutes of it in view',
    setup: async (p) => {
      await closeTrace(p);
      await follow(p, 1, 0);
      // (what is not on the screen is not drawn: five minutes in a moment)
      const lanes = p.locator('.live-lanes');
      await lanes.evaluate((el) => (el.style.display = 'none'));
      await follow(p, 1199, 1);
      await lanes.evaluate((el) => (el.style.display = ''));
      const box = await p.locator('.live-lanes .tl-body').boundingBox();
      await p.mouse.move(800, box.y + 60);
      await p.keyboard.down('Control');
      for (let i = 0; i < 10; i++) await p.mouse.wheel(0, 200);
      await p.keyboard.up('Control');
      await p.waitForTimeout(500);
    },
    busy: (p) => follow(p, 10, 1200, WATCH_MS / 10),
  },
  {
    name: 'every level, first time',
    ms: async (p) => {
      for (const l of ['dir', 'file', 'class', 'function']) if (await p.locator(`[data-level="${l}"]`).count()) await level(p, l);
    },
  },
  {
    name: 'open and close the biggest container, twice',
    setup: (p) => level(p, 'class'),
    ms: async (p) => {
      const id = await p.evaluate(() => {
        const a = /** @type {any} */ (window).codeGraph;
        return [...a.proj.nodes.values()].filter((n) => n.container).sort((x, y) => y.children.length - x.children.length)[0]?.id;
      });
      for (let k = 0; k < 4; k++) await step(p, () => p.evaluate((i) => /** @type {any} */ (window).codeGraph.toggle(i), id));
    },
  },
];

/** One measurement of a scenario on a fresh page: { busy } in %, { ms, layout } or { lag } in ms. */
async function measure(browser, file, s) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  try {
    await openDemo(page, { file });
    if (s.setup) await s.setup(page);
    if (s.lag) return { lag: await s.lag(page) };
    if (s.ms) {
      await page.evaluate(() => (/** @type {any} */ (window).__perfLayout = 0));
      const t0 = Date.now();
      await s.ms(page);
      return { ms: Date.now() - t0, layout: await page.evaluate(() => /** @type {any} */ (window).__perfLayout) };
    }
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const task = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value;
    const t0 = Date.now();
    const b0 = await task();
    await s.busy(page);
    const b1 = await task();
    return { busy: ((b1 - b0) / ((Date.now() - t0) / 1000)) * 100 };
  } finally {
    await page.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const allow = args.includes('--allow');
  const ri = args.indexOf('--runs');
  const runs = ri >= 0 ? Number(args[ri + 1]) : 3;
  const [before, after, report] = args.filter((a, i) => !a.startsWith('--') && (ri < 0 || i !== ri + 1));
  if (!before || !after || !report) {
    console.error('usage: node test/ui/perf.mjs <before.html> <after.html> <report-dir> [--allow] [--runs N]');
    process.exit(2);
  }
  const browser = await chromium.launch(BROWSER);
  const results = [];
  for (const s of SCENARIOS) {
    const got = { before: [], after: [] };
    // taking turns, so that a busier moment of the machine falls on both
    const round = async () => {
      for (let r = 0; r < runs; r++)
        for (const [side, file] of [
          ['before', before],
          ['after', after],
        ]) {
          try {
            got[side].push(await measure(browser, path.resolve(file), s));
          } catch (err) {
            got[side].push({ error: String(err).split('\n')[0] });
          }
        }
    };
    const judged = () => {
      const errors = [...got.before, ...got.after].map((m) => m.error).filter(Boolean);
      return (s.ms ? ['ms', 'layout'] : s.lag ? ['lag'] : ['busy']).map((unit) => {
        const of = (side) => got[side].map((m) => m[unit]).filter((v) => v !== undefined);
        const name = unit === 'layout' ? `${s.name} (layout)` : s.name;
        return judge({ name, unit: UNIT[unit], before: of('before'), after: of('after'), ratio: RATIO[unit], slack: SLACK[unit], most: s.most, errors });
      });
    };
    results.push(...(await settled(round, judged)));
  }
  await browser.close();
  const slower = Object.keys(RATIO).map((unit) => `× ${RATIO[unit]} + ${SLACK[unit]}${UNIT[unit]} (${unit})`);
  const how = `Main thread busy (share of wall time), time until the picture stands still and what of it the view waited for the layout, how late a dragged view follows the pointer; median of ${runs} runs each, taking turns, and of up to ${ROUNDS} times as many where it looks slower. Slower: past the base ${slower.join(', ')}.`;
  process.exit(write(report, 'view', { title: 'Circuit view speed', how, results, allow }));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
