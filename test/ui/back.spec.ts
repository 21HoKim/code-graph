/**
 * The way back (src/webview/history.ts): every change of view keeps the view it leaves, and Back brings it back as it
 * was, from the panel's ← , the toolbar's ←, Alt+← or Backspace. Run with the other browser tests (see
 * behavior.spec.ts for how), on every pull request.
 *
 * Each mode that replaces the view is checked: a what-if, the problems panel, heat, the run summary, a focus, a
 * level, the layout style, a jump to another block from a link. A click on another block is not a change of view.
 */
import { expect, test, type Page } from '@playwright/test';
import { block, openDemo, pickSample, relayout, SAMPLE, settle } from './demo.mjs';

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  errors = await openDemo(page);
});

test.afterEach(() => {
  expect(errors, 'the view threw or logged an error').toEqual([]);
});

interface ViewLike {
  state: { level: string; style: string; selected: string | null; focus: unknown; expand: string[]; heat?: boolean };
  details: HTMLElement;
  history: { size: number };
  vp: { x: number; y: number; k: number };
}
const view = (page: Page) =>
  page.evaluate(() => {
    const g = (window as unknown as { codeGraph: ViewLike }).codeGraph;
    const s = g.state;
    return {
      level: s.level,
      style: s.style,
      selected: s.selected,
      focus: s.focus,
      expand: [...s.expand].sort(),
      heat: !!s.heat,
      panel: g.details.hidden ? 'none' : g.details.dataset.panel ?? '',
      kept: g.history.size,
      camera: { x: Math.round(g.vp.x), y: Math.round(g.vp.y), k: Math.round(g.vp.k * 1000) },
    };
  });

/** Points (screen) of blocks nothing covers, a click on each selects that block. */
const clickable = (page: Page, n: number) =>
  page.evaluate((n) => {
    const out: { x: number; y: number }[] = [];
    for (const g of document.querySelectorAll<SVGGElement>('svg .n[data-id]')) {
      const r = g.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const at = document.elementFromPoint(x, y);
      if (r.width < 8 || at?.closest('[data-id]') !== g || at.closest('[data-act]') || g.querySelector('[data-id]')) continue;
      out.push({ x, y });
      if (out.length === n) break;
    }
    return out;
  }, n);

/** The panel's own ← (the demo page's sample picker lies over the panel's head). */
const panelBack = (page: Page) => page.locator('.details h2 .back').dispatchEvent('click');

/** Back, and the view laid out again and still. */
async function back(page: Page, how: () => Promise<unknown>) {
  await how();
  await settle(page);
  // the camera comes back with a short glide
  await page.waitForTimeout(400);
}

async function functionLevel(page: Page) {
  const fn = page.locator('[data-level="function"]');
  if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
}

test('what-if: Back, beside Hide, brings the block’s details back with no impact on the circuit', async ({ page }) => {
  await functionLevel(page);
  await block(page, 'route').click();
  await settle(page);
  const before = await view(page);
  expect(before.panel).toBe('node');
  await page.click('.details [data-act=whatif]');
  await expect(page.locator('svg .n.st-changed')).toHaveCount(1);
  // Back sits in the panel, beside Hide, and at the panel's head
  const row = page.locator('.details [data-act=back]');
  await expect(row).toBeVisible();
  await expect(page.locator('.details [data-act=hide]')).toBeVisible();
  await expect(page.locator('.details h2 .back')).toBeVisible();
  await back(page, () => row.click());
  await expect(page.locator('svg .n.st-changed'), 'the what-if is gone').toHaveCount(0);
  await expect(page.locator('svg.impact')).toHaveCount(0);
  const after = await view(page);
  expect(after.panel).toBe('node');
  expect(after.selected).toBe(before.selected);
  expect(after.camera).toEqual(before.camera);
  await expect(page.locator('.details [data-act=whatif]'), 'the block’s own details, with its what-if button').toBeVisible();
  expect(after.kept, 'nothing left to go back to').toBe(0);
  await expect(page.locator('[data-role=back]')).toBeDisabled();
});

test('Hide is a change of view too: Back brings the what-if back', async ({ page }) => {
  await functionLevel(page);
  await block(page, 'route').click();
  await page.click('.details [data-act=whatif]');
  await page.click('.details [data-act=hide]');
  await expect(page.locator('svg .n.st-changed')).toHaveCount(0);
  await back(page, () => page.click('[data-role=back]'));
  await expect(page.locator('svg .n.st-changed')).toHaveCount(1);
  expect((await view(page)).panel).toBe('changes');
});

test('every mode that replaces the view has a way back, in order', async ({ page }) => {
  // the run sample (heat, the run summary), from its class level
  await relayout(page, () => page.click('[data-level="class"]'));
  const start = await view(page);
  // a level
  await functionLevel(page);
  const atFunction = await view(page);
  // a block, then a focus on it
  await block(page, 'route').click();
  await settle(page);
  const selected = await view(page);
  await page.locator('.details [data-act=focus]').scrollIntoViewIfNeeded();
  await relayout(page, () => page.locator('.details [data-act=focus]').dispatchEvent('click'));
  expect((await view(page)).focus).not.toBeNull();
  // heat, the run summary
  await page.click('[data-role=heat]');
  expect((await view(page)).panel).toBe('heat');
  await page.click('.trace-chip');
  expect((await view(page)).panel).toBe('run');
  // the layout style
  await relayout(page, () => page.click('[data-style=network]'));
  expect((await view(page)).style).toBe('network');

  // all the way back, one view at a time
  await back(page, () => page.keyboard.press('Alt+ArrowLeft'));
  let v = await view(page);
  expect(v.style).toBe('circuit');
  expect(v.panel).toBe('run');
  await back(page, () => page.keyboard.press('Backspace'));
  expect((await view(page)).panel).toBe('heat');
  await back(page, () => panelBack(page));
  v = await view(page);
  expect(v.heat, 'heat off again').toBe(false);
  expect(v.focus).not.toBeNull();
  await back(page, () => page.click('[data-role=back]'));
  v = await view(page);
  expect(v.focus, 'the focus undone').toBeNull();
  expect(v.selected).toBe(selected.selected);
  expect(v.panel).toBe('node');
  expect(v.camera).toEqual(selected.camera);
  expect(v.level).toBe(atFunction.level);
  // the block was selected by a click, not a view of its own: the level before comes next
  await back(page, () => page.click('[data-role=back]'));
  v = await view(page);
  expect(v.level).toBe(start.level);
  expect(v.expand).toEqual(start.expand);
  expect(v.kept, 'back where it started').toBe(start.kept);
});

test('a click on another block keeps nothing; leaving a panel such as problems does', async ({ page }) => {
  await pickSample(page, SAMPLE.brokenCpp);
  await page.click('[data-role=health]');
  expect((await view(page)).panel).toBe('problems');
  const kept = (await view(page)).kept;
  const [a, b] = await clickable(page, 2);
  // a block clicked on the circuit: the problems panel is left, so it is kept
  await page.mouse.click(a.x, a.y);
  await settle(page);
  expect((await view(page)).panel).toBe('node');
  expect((await view(page)).kept).toBe(kept + 1);
  // another block: only the selection changed
  await page.mouse.click(b.x, b.y);
  await settle(page);
  expect((await view(page)).kept).toBe(kept + 1);
  await back(page, () => page.click('[data-role=back]'));
  expect((await view(page)).panel).toBe('problems');
});

test('a jump to another block from a link comes back to the block it was made from', async ({ page }) => {
  await functionLevel(page);
  await block(page, 'route').click();
  await settle(page);
  const from = await view(page);
  const link = page.locator('.details a[data-entity]').first();
  await link.click();
  await settle(page);
  const to = await view(page);
  expect(to.selected).not.toBe(from.selected);
  await back(page, () => panelBack(page));
  const v = await view(page);
  expect(v.selected).toBe(from.selected);
  expect(v.expand).toEqual(from.expand);
});

test('Backspace in the search box edits the text, it does not go back', async ({ page }) => {
  await functionLevel(page);
  const input = page.locator('.search input');
  await input.fill('route');
  await input.press('Backspace');
  await expect(input).toHaveValue('rout');
  expect((await view(page)).level).toBe('function');
});

test('one folder alone: Back shows the whole workspace again, as it was', async ({ page }) => {
  const before = await view(page);
  await relayout(page, () => page.evaluate(() => (window as unknown as { codeGraph: { setFolder(p: string): void } }).codeGraph.setFolder('src')));
  expect(await page.evaluate(() => (window as unknown as { codeGraph: { state: { folder?: string | null } } }).codeGraph.state.folder)).toBe('src');
  await back(page, () => page.click('[data-role=back]'));
  expect(await page.evaluate(() => (window as unknown as { codeGraph: { state: { folder?: string | null } } }).codeGraph.state.folder ?? null)).toBeNull();
  const v = await view(page);
  expect(v.level).toBe(before.level);
  expect(v.expand).toEqual(before.expand);
});
