// Shared by the browser tests (*.spec.ts), the screenshot comparison (visual.mjs) and the speed check (perf.mjs): open the demo page
// (out/demo.html, built by `npm run demo` at the repository root), pick a sample, wait until the view is still.
// No imports from packages: build-page.mjs, which uses the samples listed here, runs before they are installed.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEMO = process.env.CODE_GRAPH_DEMO ? path.resolve(process.env.CODE_GRAPH_DEMO) : path.join(ROOT, 'out', 'demo.html');

/** How the browser is started: CHROMIUM names one of the machine instead of Playwright's own. */
export const BROWSER = process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {};

/** The samples in the order `npm run demo` puts them in the page's sample picker. */
export const SAMPLE = { cpp: 0, python: 1, c: 2, brokenCpp: 3, brokenPython: 4, outside: 5, large: 6 };

/** The data `npm run demo` writes to out/ (graph, label, run), in the same order: build-page.mjs feeds it to any build. */
export const DATASETS = [
  { graph: 'out/cpp.json', label: 'C++ router (run trace)', run: 'out/run-cpp.json' },
  { graph: 'out/py.json', label: 'Python pipeline (run trace)', run: 'out/run-py.json' },
  { graph: 'out/c.json', label: 'C ring buffer (run trace)', run: 'out/run-c.json' },
  { graph: 'out/bcpp.json', label: 'Broken C++ (compile check)' },
  { graph: 'out/bpy.json', label: 'Broken Python (compile check)' },
  { graph: 'out/outside.json', label: 'Python client and server (outside)' },
  // many folders, files and calls (scripts/synthetic-project.mjs): a view with a lot to lay out and to move
  { graph: 'out/large.json', label: 'Large project (made up)' },
];

/**
 * Opens the demo page (and a sample other than the first). Page errors and console errors are collected on
 * `errors`, so a test can check the view never threw.
 * @param {import('@playwright/test').Page} page
 * @param {{ file?: string, sample?: number, errors?: string[] }} [options]
 * @returns {Promise<string[]>} `errors`, which keeps filling while the page is open
 */
export async function openDemo(page, { file = DEMO, sample = 0, errors = [] } = {}) {
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(pathToFileURL(file).href);
  await page.waitForFunction(() => !!(/** @type {any} */ (window).codeGraph));
  await settle(page);
  if (sample) await pickSample(page, sample);
  return errors;
}

/** @param {import('@playwright/test').Page} page */
export async function pickSample(page, sample) {
  await relayout(page, () => page.selectOption('#demo-sample', String(sample)));
}

/**
 * Runs `action` and waits for the view to lay itself out again and come to rest. Uses the app's current layout
 * object (`window.codeGraph.layout`) as the sign that a new layout was painted.
 * @param {import('@playwright/test').Page} page
 * @param {() => Promise<unknown>} action
 */
export async function relayout(page, action) {
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__cgPrevLayout = w.codeGraph?.layout;
  });
  await action();
  await page.waitForFunction(() => {
    const w = /** @type {any} */ (window);
    return w.codeGraph?.layout && w.codeGraph.layout !== w.__cgPrevLayout;
  }, null, { timeout: 30_000 });
  await settle(page);
}

/**
 * Waits until the view is still: layout done, the circuit drawn, no open/close transition running, nothing changed in
 * the picture for a moment. What loops (glows) doesn't count.
 * @param {import('@playwright/test').Page} page
 */
export async function settle(page, quietMs = 200) {
  await page.waitForFunction(
    (quiet) => {
      const w = /** @type {any} */ (window);
      const { scene, vp } = w.codeGraph;
      const busy = document.querySelector('.busy');
      // (a base branch that draws the circuit as SVG has no `scene`)
      const drawn = scene ? !!scene.pic : document.querySelectorAll('svg .n, svg .z').length > 0;
      const moving = document.getAnimations().some((a) => a.playState === 'running' && a.constructor.name === 'Animation');
      if ((!drawn && !document.querySelector('.empty:not([hidden])')) || (busy && !busy.hidden) || moving) {
        w.__cgSig = undefined; // start counting the quiet time again once it is still
        return false;
      }
      // the same picture for `quiet` ms
      const sig = scene ? [scene.pic, scene.state, vp.x, vp.y, vp.k] : [document.querySelectorAll('svg *').length, document.querySelectorAll('.ghost').length];
      const now = performance.now();
      if (!w.__cgSig || sig.some((v, i) => v !== w.__cgSig[i])) {
        w.__cgSig = sig;
        w.__cgStill = now;
        return false;
      }
      return now - w.__cgStill >= quiet;
    },
    quietMs,
    { timeout: 30_000, polling: 50 },
  );
  // and all of it is on the screen, drawn off the page's thread
  await page.evaluate(() => /** @type {any} */ (window).codeGraph.scene?.settled());
}

/**
 * Makes the page look the same on every run for screenshots: no flowing particles, no timing in the status bar,
 * no caret, no notices, the pointer out of the way.
 * @param {import('@playwright/test').Page} page
 */
export async function steady(page) {
  await page.addStyleTag({
    content: `.stage > canvas:not(.scene) { visibility: hidden !important; }
      .status, .notice, .tooltip { visibility: hidden !important; }
      * { caret-color: transparent !important; }`,
  });
  await page.mouse.move(1, 1);
  await settle(page);
}

/**
 * What to point at on the circuit: a block or an open container by its title or id, `act`: the button of it that does
 * this (src/webview/scene/picture.ts `Act`); or a wire by its id.
 * @typedef {{ title?: string, id?: string, wire?: string, act?: string }} Target
 */

/**
 * A place on the page where the view finds the target and nothing lies over it: the middle of it where that is free.
 * Undefined when there is none now. The circuit is drawn on a canvas, so there is no element to ask for.
 * @param {import('@playwright/test').Page} page
 * @param {string | Target} target a title, or a target
 * @returns {Promise<{ x: number, y: number } | undefined>}
 */
export function spotOf(page, target) {
  return page.evaluate(
    (want) => {
      const { scene, stage } = /** @type {any} */ (window).codeGraph;
      const free = (x, y) => {
        const el = document.elementFromPoint(x, y);
        return !!el && stage.contains(el) && !el.closest('.ui');
      };
      if (!scene) {
        // a base branch that draws the circuit as SVG
        const is = (g) => (want.id ? g.dataset.id === want.id : [...g.querySelectorAll(':scope > text')].some((t) => t.textContent === want.title));
        const g = [...document.querySelectorAll('svg .n[data-id], svg .z[data-id]')].find(is);
        const r = (want.act ? g?.querySelector(`[data-act="${want.act}"]`) : (g?.querySelector('.nb') ?? g?.querySelector('.zt')))?.getBoundingClientRect();
        return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      const { pic, camera } = scene;
      if (!pic) return undefined;
      const s = stage.getBoundingClientRect();
      const onPage = (x, y) => ({ x: x * camera.k + camera.x + s.left, y: y * camera.k + camera.y + s.top });
      const isAt = (x, y) => {
        if (!free(x, y)) return false;
        const hit = scene.pick(x, y);
        // (`hit.wire`: a call's row of a block opened with its pins, which stands for the call's wire)
        return !!hit && !hit.body && !hit.wire && hit.id === (want.wire ?? id) && hit.act === want.act;
      };
      // not on the very edge of it: a click comes with its place rounded, to one side of the edge or the other
      const finds = ({ x, y }) => isAt(x - 0.1, y - 0.1) && isAt(x + 0.1, y + 0.1);
      let id = want.id;
      if (want.wire !== undefined) {
        const { ids, start, points } = pic.wires;
        const i = ids.indexOf(want.wire);
        if (i < 0) return undefined;
        for (let q = start[i] * 2 + 2; q < start[i + 1] * 2; q += 2)
          for (const u of [0.5, 0.3, 0.7, 0.1, 0.9]) {
            const at = onPage(points[q - 2] + (points[q] - points[q - 2]) * u, points[q - 1] + (points[q + 1] - points[q - 1]) * u);
            if (finds(at)) return at;
          }
        return undefined;
      }
      const is = (n) => (want.id ? n.id === want.id : n.title === want.title);
      const zone = pic.zones.findIndex(is);
      const block = pic.blocks.findIndex(is);
      if (zone < 0 && block < 0) return undefined;
      id = (block < 0 ? pic.zones[zone] : pic.blocks[block]).id;
      const [bx, by, bw, bh] = block < 0 ? pic.zoneBoxes.subarray(zone * 4, zone * 4 + 4) : pic.blockBoxes.subarray(block * 4, block * 4 + 4);
      // of a container its title bar, of a block all of it with the badges on its edge; from the middle outwards
      const [y0, y1] = block < 0 ? [by, by + 28] : [by - 7, by + bh];
      const spots = [];
      for (let i = 0; i <= 40; i++) for (let j = 0; j <= 12; j++) spots.push([(i - 20) / 40, (j - 6) / 12]);
      spots.sort((a, b) => Math.hypot(...a) - Math.hypot(...b));
      const mid = [bx + bw / 2, want.act || block < 0 ? (y0 + y1) / 2 : by + bh / 2];
      for (const [u, v] of spots) {
        const at = onPage(mid[0] + u * bw, mid[1] + v * (y1 - y0));
        if (finds(at)) return at;
      }
      return undefined;
    },
    typeof target === 'string' ? { title: target } : target,
  );
}

/**
 * Clicks on something of the circuit, once it is there.
 * @param {import('@playwright/test').Page} page
 * @param {string | Target} target
 * @param {{ double?: boolean }} [options]
 */
export async function clickOn(page, target, { double = false } = {}) {
  let at;
  for (const end = Date.now() + 10_000; !(at = await spotOf(page, target)); await page.waitForTimeout(100)) {
    if (Date.now() > end) throw new Error(`nothing to click on: ${JSON.stringify(target)} is not in view, or something lies over it`);
  }
  if (double) await page.mouse.dblclick(at.x, at.y);
  else await page.mouse.click(at.x, at.y);
}
