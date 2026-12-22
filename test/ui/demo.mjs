// Shared by the browser tests (behavior.spec.ts) and the screenshot comparison (visual.mjs): open the demo page
// (out/demo.html, built by `npm run demo` at the repository root), pick a sample, wait until the view is still.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEMO = process.env.CODE_GRAPH_DEMO ? path.resolve(process.env.CODE_GRAPH_DEMO) : path.join(ROOT, 'out', 'demo.html');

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
  // many folders, files and calls (scripts/synthetic-project.mjs): the compact placement, a view with a lot to move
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
 * Waits until the view is still: layout done, blocks drawn, no open/close transition running, nothing changed in the
 * picture for a moment. CSS animations that loop (glows) don't count.
 * @param {import('@playwright/test').Page} page
 */
export async function settle(page, quietMs = 200) {
  await page.waitForFunction(
    (quiet) => {
      const w = /** @type {any} */ (window);
      const busy = document.querySelector('.busy');
      const drawn = document.querySelectorAll('svg .n, svg .z').length > 0 || !!document.querySelector('.empty:not([hidden])');
      const moving = document.getAnimations().some((a) => a.playState === 'running' && a.constructor.name === 'Animation');
      if (!drawn || (busy && !busy.hidden) || moving) {
        w.__cgSig = undefined; // start counting the quiet time again once it is still
        return false;
      }
      // the same picture for `quiet` ms
      const sig = document.querySelectorAll('svg *').length + ':' + document.querySelectorAll('.ghost').length;
      const now = performance.now();
      if (w.__cgSig !== sig) {
        w.__cgSig = sig;
        w.__cgStill = now;
        return false;
      }
      return now - w.__cgStill >= quiet;
    },
    quietMs,
    { timeout: 30_000, polling: 50 },
  );
}

/**
 * Makes the page look the same on every run for screenshots: no flowing particles, no timing in the status bar,
 * no caret, no notices, the pointer out of the way.
 * @param {import('@playwright/test').Page} page
 */
export async function steady(page) {
  await page.addStyleTag({
    content: `.stage > canvas { visibility: hidden !important; }
      .status, .notice, .tooltip { visibility: hidden !important; }
      * { caret-color: transparent !important; }`,
  });
  await page.mouse.move(1, 1);
  await settle(page);
}

/**
 * The block (`.n`) or container (`.z`) whose title is exactly `name`.
 * @param {import('@playwright/test').Page} page
 */
export function block(page, name, kind = '.n') {
  return page.locator(`svg ${kind}[data-id]`).filter({ has: page.locator('text', { hasText: new RegExp(`^${escapeRe(name)}$`) }) }).first();
}

export function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
