/**
 * How the circuit view behaves in a browser, on the demo page (`npm run demo` → out/demo.html, the same webview the
 * extension shows, fed with the example programs and their runs). Every pull request has to keep these passing:
 * a change that breaks one of them breaks something people use.
 *
 *   npm run demo && cd test/ui && npm ci && npx playwright install chromium && npx playwright test
 */
import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { block, openDemo, relayout, ROOT, SAMPLE, settle } from './demo.mjs';
import type { CodeGraph } from '../../src/core/analysis/model';
import { diffGraph } from '../../src/shared/graphpatch';

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  errors = await openDemo(page);
});

test.afterEach(() => {
  expect(errors, 'the view threw or logged an error').toEqual([]);
});

const blocks = (page: Page) => page.locator('svg .n[data-id]');
const ghosts = (page: Page) => page.locator('svg .ghost');

test('every sample opens and draws its circuit', async ({ page }) => {
  for (const [name, i] of Object.entries(SAMPLE)) {
    if (i) await relayout(page, () => page.selectOption('#demo-sample', String(i)));
    expect(await blocks(page).count(), name).toBeGreaterThan(0);
    await expect(ghosts(page), `${name}: nothing left over from the last picture`).toHaveCount(0);
    await expect(page.locator('.status'), name).toContainText(/\d/);
  }
});

test('each level shows its blocks and nothing is left over', async ({ page }) => {
  for (const level of ['dir', 'file', 'namespace', 'class', 'function']) {
    const button = page.locator(`[data-level="${level}"]`);
    if (!(await button.count())) continue;
    if (!(await button.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => button.click());
    await expect(button, level).toHaveClass(/\bon\b/);
    expect(await blocks(page).count(), level).toBeGreaterThan(0);
    await expect(ghosts(page), level).toHaveCount(0);
  }
});

test('network style and back', async ({ page }) => {
  await relayout(page, () => page.click('[data-style="network"]'));
  await expect(page.locator('[data-style="network"]')).toHaveClass(/\bon\b/);
  expect(await blocks(page).count()).toBeGreaterThan(0);
  await relayout(page, () => page.click('[data-style="circuit"]'));
  await expect(page.locator('[data-style="circuit"]')).toHaveClass(/\bon\b/);
});

test('opening a block keeps it where it was, closing it brings the block back', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="class"]'));
  const router = block(page, 'Router');
  const id = await router.getAttribute('data-id');
  // the box itself: badges stand out over its edge
  const before = (await router.locator('.nb').boundingBox())!;
  await relayout(page, () => router.dblclick());
  const zone = page.locator(`svg .z[data-id="${id}"]`);
  await expect(zone).toHaveCount(1);
  const open = (await zone.locator('.zb').first().boundingBox())!;
  // the clicked block keeps its top-left corner on screen
  expect(Math.abs(open.x - before.x)).toBeLessThan(3);
  expect(Math.abs(open.y - before.y)).toBeLessThan(3);
  expect(open.width).toBeGreaterThan(before.width);
  await expect(ghosts(page)).toHaveCount(0);

  await page.keyboard.press('Escape');
  await relayout(page, () => zone.locator('.zx').first().click());
  await expect(page.locator(`svg .n[data-id="${id}"]`)).toHaveCount(1);
  await expect(page.locator(`svg .z[data-id="${id}"]`)).toHaveCount(0);
  const back = (await page.locator(`svg .n[data-id="${id}"] .nb`).boundingBox())!;
  expect(Math.abs(back.x - open.x)).toBeLessThan(3);
  expect(Math.abs(back.y - open.y)).toBeLessThan(3);
  await expect(ghosts(page)).toHaveCount(0);
});

test('a click opens the details of a block; Escape closes them', async ({ page }) => {
  const fn = block(page, 'main');
  await fn.click();
  const details = page.locator('.details');
  await expect(details).toBeVisible();
  await expect(details).toContainText('main');
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
});

test('folder view: one folder picked in the toolbar is drawn alone, ✕ brings the whole workspace back', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="function"]'));
  await expect(block(page, 'main')).toHaveCount(1);
  const all = await blocks(page).count();
  await page.click('[data-role=folder] .btn');
  const picker = page.locator('.pop.folders');
  await expect(picker).toBeVisible();
  await relayout(page, async () => {
    await picker.locator('input').fill('src/net');
    await picker.locator('input').press('Enter');
  });
  await expect(page.locator('[data-role=folder]')).toContainText('src/net');
  await expect(block(page, 'main'), 'main.cpp is outside src/net').toHaveCount(0);
  await expect(block(page, 'rxLoop')).toHaveCount(1);
  expect(await blocks(page).count()).toBeLessThan(all);
  await expect(ghosts(page)).toHaveCount(0);
  // the search finds only what is drawn
  await page.locator('.search input').fill('main');
  await expect(page.locator('.search .results')).not.toContainText('src/main.cpp');
  await page.locator('.search input').fill('');
  await relayout(page, () => page.click('[data-role=folder] .btn:nth-child(2)'));
  await expect(block(page, 'main')).toHaveCount(1);
  expect(await blocks(page).count()).toBe(all);
});

test('folder view: a folder block\'s details show only that folder', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="dir"]'));
  const dir = page.locator('svg .n[data-id^="d:"]').first();
  const id = (await dir.getAttribute('data-id'))!;
  await dir.click();
  const button = page.locator('.details [data-act=folder]');
  await expect(button).toBeVisible();
  await relayout(page, () => button.click());
  await expect(page.locator('[data-role=folder]')).toContainText(id.slice(2));
  for (const other of await page.locator('svg .n[data-id^="f:"]').evaluateAll((ns) => ns.map((n) => n.getAttribute('data-id')!))) {
    expect(other.startsWith('f:' + id.slice(2) + '/'), other).toBe(true);
  }
});

test('search finds a function and selects it', async ({ page }) => {
  const input = page.locator('.search input');
  await input.fill('rxLoop');
  await expect(page.locator('.search .results')).toBeVisible();
  await input.press('Enter');
  await settle(page);
  await expect(page.locator('.details')).toBeVisible();
  await expect(page.locator('.details')).toContainText('rxLoop');
});

test('class details: where members are read and written lights up those functions', async ({ page }) => {
  const header = block(page, 'Router', '.z');
  await expect(header).toHaveCount(1);
  await header.locator('text', { hasText: /^Router$/ }).first().click();
  const uses = page.locator('.details .mu');
  expect(await uses.count()).toBeGreaterThan(0);
  await uses.first().locator('.mu-h').click();
  await expect(uses.first()).toHaveClass(/\bopen\b/);
  expect(await page.locator('svg .n.hl-r, svg .n.hl-w').count()).toBeGreaterThan(0);
});

test('problems: broken code is marked and counted', async ({ page }) => {
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.brokenCpp)));
  expect(await page.locator('svg .n.st-broken').count()).toBeGreaterThan(0);
  expect(await page.locator('svg .n.st-affected').count()).toBeGreaterThan(0);
  await expect(page.locator('.toolbar .health')).toHaveClass(/\bbad\b/);
});

test('legend folds to its title and unfolds', async ({ page }) => {
  const legend = page.locator('.legend');
  await expect(legend).toBeVisible();
  await legend.locator('.lg-head').click();
  await expect(legend).toHaveClass(/\bfolded\b/);
  await legend.locator('.lg-head').click();
  await expect(legend).not.toHaveClass(/\bfolded\b/);
});

test.describe('replay timeline', () => {
  const thumb = (page: Page) => page.locator('.tl-hbar .tl-thumb');
  const over = (page: Page) => page.locator('.tl-over');

  async function wheelOver(page: Page, dy: number, modifier?: 'Shift' | 'Control') {
    const box = (await over(page).boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
    if (modifier) await page.keyboard.down(modifier);
    await page.mouse.wheel(0, dy);
    if (modifier) await page.keyboard.up(modifier);
    await page.waitForTimeout(150);
  }

  test('is there for a run', async ({ page }) => {
    await expect(page.locator('.timeline')).toBeVisible();
    await expect(page.locator('.tl-time')).toContainText('/');
  });

  test('Ctrl + wheel zooms, plain wheel does not', async ({ page }) => {
    const bar = (await page.locator('.tl-hbar').boundingBox())!;
    await wheelOver(page, 300);
    expect((await thumb(page).boundingBox())?.width ?? 0, 'plain wheel scrolls the lanes, no zoom').toBe(0);
    await wheelOver(page, -400, 'Control');
    const t = (await thumb(page).boundingBox())!;
    expect(t.width).toBeGreaterThan(0);
    expect(t.width).toBeLessThan(bar.width);
  });

  test('Shift + wheel: down moves right (later), up moves left', async ({ page }) => {
    await wheelOver(page, -400, 'Control');
    const start = (await thumb(page).boundingBox())!;
    await wheelOver(page, 200, 'Shift');
    const later = (await thumb(page).boundingBox())!;
    expect(later.x).toBeGreaterThan(start.x);
    await wheelOver(page, -200, 'Shift');
    const back = (await thumb(page).boundingBox())!;
    expect(back.x).toBeLessThan(later.x);
  });

  test('dragging the scrollbar moves the view', async ({ page }) => {
    await wheelOver(page, -400, 'Control');
    const t = (await thumb(page).boundingBox())!;
    await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
    await page.mouse.down();
    await page.mouse.move(t.x + t.width / 2 + 200, t.y + t.height / 2, { steps: 8 });
    await page.mouse.up();
    expect((await thumb(page).boundingBox())!.x).toBeGreaterThan(t.x + 100);
  });

  test('a click in the lanes moves the playhead there', async ({ page }) => {
    const time = page.locator('.tl-time');
    const before = await time.innerText();
    const box = (await over(page).boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.7, box.y + box.height - 6);
    await expect(time).not.toHaveText(before);
  });

  test('1× is real time; a run shorter than ten seconds starts slowed down', async ({ page }) => {
    const app = () => page.evaluate(() => {
      const a = (window as unknown as { codeGraph: { replay: { t: number }; trace: { duration: number } } }).codeGraph;
      return { t: a.replay.t, duration: a.trace.duration, wall: performance.now() };
    });
    const speed = page.locator('.tl-head select[data-a=speed]');
    const first = await app();
    expect(first.duration / 1e6 / Number(await speed.inputValue()), 'the replay lasts ten seconds or more').toBeGreaterThanOrEqual(10_000);
    // 0.1×: a tenth of a millisecond of the run per millisecond, however long the run is
    await speed.selectOption('0.1');
    await page.click('.tl-head [data-a=play]');
    const a = await app();
    await page.waitForTimeout(1000);
    const b = await app();
    await page.click('.tl-head [data-a=play]');
    const rate = (b.t - a.t) / 1e6 / (b.wall - a.wall);
    expect(rate, 'ms of the run per ms of replay').toBeGreaterThan(0.06);
    expect(rate).toBeLessThan(0.13);
  });

  test('the time axis stays on top while the lanes scroll', async ({ page }) => {
    const body = page.locator('.timeline .tl-body');
    await body.evaluate((b) => ((b as HTMLElement).style.maxHeight = '60px'));
    await page.waitForTimeout(100);
    const axisPixels = async () =>
      body.evaluate((b) => {
        const c = b.querySelector('.tl-over') as HTMLCanvasElement;
        const dpr = c.width / c.getBoundingClientRect().width;
        const top = Math.round(b.scrollTop * dpr);
        const d = c.getContext('2d')!.getImageData(0, top, c.width, Math.round(12 * dpr)).data;
        let ink = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i]) ink++;
        return ink;
      });
    const before = await axisPixels();
    await body.evaluate((b) => (b.scrollTop = 40));
    await page.waitForTimeout(100);
    expect(await body.evaluate((b) => b.scrollTop), 'the lanes scrolled').toBeGreaterThan(0);
    expect(await axisPixels(), 'the axis is drawn where the lanes in view begin').toBeGreaterThan(before * 0.8);
  });

  test('the legend says what a run’s blocks show', async ({ page }) => {
    await expect(page.locator('.legend')).toContainText('a thread is in it now');
    await expect(page.locator('.legend')).toContainText('blink: called just now');
  });

  test('the speed list is readable', async ({ page }) => {
    const colors = await page.locator('.tl-head select option').evaluateAll((opts) =>
      opts.map((o) => {
        const s = getComputedStyle(o);
        return [s.color, s.backgroundColor];
      }),
    );
    expect(colors.length).toBeGreaterThan(3);
    for (const [fg, bg] of colors) expect(fg, 'option text and background differ').not.toBe(bg);
  });
});

test.describe('wires pass under blocks', () => {
  /**
   * A wire segment through a block's middle. Wires go around blocks where there is a way
   * (route.ts): where none is found here, one wire is made to run across a block. The block is one
   * that selecting the wire's caller leaves dimmed (not on a wire of the caller, not holding one of its ends).
   */
  async function crossing(page: Page) {
    await page.evaluate(() => ((window as unknown as { CODE_GRAPH_PLACEMENT: string }).CODE_GRAPH_PLACEMENT = 'compact'));
    const fn = page.locator('[data-level="function"]');
    if (await fn.evaluate((b) => b.classList.contains('on'))) await relayout(page, () => page.click('[data-level="class"]'));
    await relayout(page, () => fn.click());
    return page.evaluate(() => {
      type B = { x: number; y: number; w: number; h: number };
      const app = (window as unknown as {
        codeGraph: {
          layout: { boxes: Map<string, B>; routes: Map<string, { x: number; y: number }[]> };
          proj: { nodes: Map<string, { container: boolean }>; edges: { id: string; src: string; dst: string }[] };
          lit: { nodes: Set<string> } | null;
          select(id: string | null): void;
        };
      }).codeGraph;
      const { boxes, routes } = app.layout;
      // what selecting a block lights up, whatever the sample's wires are
      const litBy = (id: string) => {
        app.select(id);
        const lit = new Set(app.lit?.nodes ?? [id]);
        app.select(null);
        return lit;
      };
      for (const e of app.proj.edges) {
        const pts = routes.get(e.id) ?? [];
        const lit = pts.length > 1 ? litBy(e.src) : new Set<string>();
        for (let i = 1; i < pts.length; i++) {
          const [a, b] = [pts[i - 1], pts[i]];
          for (const [id, bx] of boxes) {
            if (app.proj.nodes.get(id)?.container || lit.has(id) || id === e.dst) continue;
            const through =
              a.x === b.x
                ? a.x > bx.x + 12 && a.x < bx.x + bx.w - 12 && Math.min(a.y, b.y) < bx.y && Math.max(a.y, b.y) > bx.y + bx.h
                : a.y === b.y && a.y > bx.y + 8 && a.y < bx.y + bx.h - 8 && Math.min(a.x, b.x) < bx.x && Math.max(a.x, b.x) > bx.x + bx.w;
            if (through) return { edge: e.id, from: e.src, block: id, x: a.x === b.x ? a.x : bx.x + bx.w / 2, y: a.x === b.x ? bx.y + bx.h / 2 : a.y };
          }
        }
      }
      // none: the first wire runs straight across a block its caller leaves dimmed, and the picture is drawn again
      const e = app.proj.edges[0];
      const lit = litBy(e.src);
      const [id, bx] = [...boxes].find(([id]) => !app.proj.nodes.get(id)?.container && !lit.has(id) && id !== e.dst)!;
      const y = bx.y + bx.h / 2;
      routes.set(e.id, [{ x: bx.x - 60, y }, { x: bx.x + bx.w + 60, y }]);
      (app as unknown as { paint(): void }).paint();
      return { edge: e.id, from: e.src, block: id, x: bx.x + bx.w / 2, y };
    });
  }

  test('a wire across a block does not show through it, even dimmed', async ({ page }) => {
    const c = await crossing(page);
    // the wire's caller selected: the wire lit, the block it crosses dimmed (see-through)
    await page.evaluate((id) => (window as unknown as { codeGraph: { select(id: string): void } }).codeGraph.select(id), c!.from);
    await expect(page.locator(`svg .n[data-id="${c!.block}"]`)).not.toHaveClass(/\bhl\b/);
    await page.evaluate((s) => (window as unknown as { codeGraph: { vp: { fit(...a: unknown[]): void } } }).codeGraph.vp.fit(s.x - 60, s.y - 40, 120, 80, 0, 3, false), c!);
    await page.evaluate(() => document.querySelectorAll('canvas').forEach((x) => (x.style.visibility = 'hidden')));
    await page.waitForTimeout(200);
    const at = await page.evaluate((s) => {
      const m = (document.querySelector('svg .world') as SVGGraphicsElement).getScreenCTM()!;
      return { x: Math.round(m.a * s.x + m.e) - 3, y: Math.round(m.d * s.y + m.f) - 3 };
    }, c!);
    const shot = () => page.screenshot({ clip: { ...at, width: 7, height: 7 } });
    const covered = await shot();
    await page.evaluate(() => document.querySelector('svg .edges')!.removeAttribute('clip-path'));
    expect(Buffer.compare(covered, await shot()), 'without the cover the wire would show').not.toBe(0);
    await page.evaluate((id) => {
      document.querySelector('svg .edges')!.setAttribute('clip-path', 'url(#cc-cover)');
      document.querySelectorAll<SVGElement>(`svg .e[data-id="${id}"]`).forEach((e) => (e.style.display = 'none'));
    }, c!.edge);
    expect(Buffer.compare(covered, await shot()), 'covered: as if the wire were not there').toBe(0);
  });

  test('no charge is drawn over a block', async ({ page }) => {
    await crossing(page);
    await page.waitForTimeout(400);
    const r = await page.evaluate(async () => {
      type B = { x: number; y: number; w: number; h: number };
      type Px = { width: number; height: number; data: Uint8ClampedArray };
      const app = (window as unknown as { codeGraph: { layout: { boxes: Map<string, B> }; proj: { nodes: Map<string, { container: boolean }> }; flow: { pixels(): Promise<Px> } } }).codeGraph;
      const canvas = document.querySelector('.stage > canvas')!;
      // what the charges' canvas holds (drawn in a worker: asked from it)
      const { data, width, height } = await app.flow.pixels();
      const m = (document.querySelector('svg .world') as SVGGraphicsElement).getScreenCTM()!;
      const cr = canvas.getBoundingClientRect();
      const sx = width / cr.width;
      let drawn = 0;
      let over = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]) drawn++;
      for (const [id, b] of app.layout.boxes) {
        if (app.proj.nodes.get(id)?.container) continue;
        const x0 = Math.ceil((m.a * b.x + m.e - cr.left) * sx) + 2;
        const y0 = Math.ceil((m.d * b.y + m.f - cr.top) * sx) + 2;
        const x1 = Math.floor((m.a * (b.x + b.w) + m.e - cr.left) * sx) - 2;
        const y1 = Math.floor((m.d * (b.y + b.h) + m.f - cr.top) * sx) - 2;
        for (let y = Math.max(0, y0); y < Math.min(height, y1); y++)
          for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) if (data[(y * width + x) * 4 + 3]) over++;
      }
      return { drawn, over };
    });
    expect(r.drawn, 'charges are flowing').toBeGreaterThan(0);
    expect(r.over, 'pixels of charges inside blocks').toBe(0);
  });
});

test.describe('a selected block during a run', () => {
  /** Two functions joined by a call wire, and a call elsewhere in the circuit: their entities and blocks. */
  async function twoCalls(page: Page) {
    const fn = page.locator('[data-level="function"]');
    if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
    return page.evaluate(() => {
      type N = { t: { entity?: { id: string } } };
      type E = { kind: string; src: string; dst: string };
      const app = (window as unknown as { codeGraph: { proj: { nodes: Map<string, N>; edges: E[] } } }).codeGraph;
      const p = app.proj;
      const ent = (id: string) => p.nodes.get(id)?.t.entity?.id;
      const calls = p.edges.filter((e) => e.kind === 'call' && e.src !== e.dst && ent(e.src) && ent(e.dst));
      const mine = calls[0];
      const other = calls.find((e) => ![mine.src, mine.dst].includes(e.src) && ![mine.src, mine.dst].includes(e.dst))!;
      return {
        mine: { a: ent(mine.src)!, b: ent(mine.dst)!, from: mine.src, to: mine.dst },
        other: { a: ent(other.src)!, b: ent(other.dst)!, from: other.src, to: other.dst },
      };
    });
  }

  const update = (i: number, c: Awaited<ReturnType<typeof twoCalls>>) => ({
    elapsedMs: 250 * i,
    threads: [
      { id: 1, name: 'main' },
      { id: 2, name: 'worker' },
    ],
    stacks: [
      { th: 1, fns: [c.mine.a, c.mine.b] },
      { th: 2, fns: [c.other.a, c.other.b] },
    ],
    edges: [
      [c.mine.a, c.mine.b, 3],
      [c.other.a, c.other.b, 5],
    ],
    hot: [
      [c.other.b, 5],
      [c.mine.a, 3],
    ],
    calls: 8 * i,
  });
  const post = (page: Page, u: unknown) => page.evaluate((m) => window.postMessage({ type: 'live', update: m }, '*'), u);

  test('live: a clicked block stays selected through the updates, with only its activity', async ({ page }) => {
    const c = await twoCalls(page);
    await relayout(page, () => post(page, update(1, c)));
    await page.locator(`svg .n[data-id="${c.mine.from}"]`).click();
    for (let i = 2; i <= 5; i++) {
      await post(page, update(i, c));
      await page.waitForTimeout(120);
    }
    await expect(page.locator('svg.has-sel'), 'still a selection after the updates').toHaveCount(1);
    await expect(page.locator(`svg .n[data-id="${c.mine.from}"]`)).toHaveClass(/\bsel\b/);
    await expect(page.locator(`svg .n[data-id="${c.mine.to}"]`), 'its callee lit').toHaveClass(/\bhl\b/);
    await expect(page.locator(`svg .n[data-id="${c.other.to}"]`), 'the rest dimmed').not.toHaveClass(/\bhl\b/);
    await expect(page.locator(`svg .n[data-id="${c.other.to}"]`), 'no thread shown outside the selection').not.toHaveClass(/\blive\b/);
    await expect(page.locator(`svg .n[data-id="${c.mine.to}"]`), 'the thread in it shown').toHaveClass(/\blive\b/);
    // nothing selected: every thread again
    await page.keyboard.press('Escape');
    await post(page, update(6, c));
    await expect(page.locator('svg.has-sel')).toHaveCount(0);
    await expect(page.locator(`svg .n[data-id="${c.other.to}"]`)).toHaveClass(/\blive\b/);
  });

  test('replay: everything outside a selected block is dimmed, wires of the run and heat included', async ({ page }) => {
    const c = await twoCalls(page);
    await page.click('[data-role=heat]');
    await page.click('.details [data-metric=total]'); // wires carry time: drawn bright
    await page.locator(`svg .n[data-id="${c.mine.from}"]`).click();
    await page.click('.tl-head [data-a=play]');
    await page.waitForTimeout(300);
    await page.click('.tl-head [data-a=play]');
    const bright = await page.evaluate(() =>
      [...document.querySelectorAll('svg.cc-svg .e:not(.hl)')].filter((e) => Number(getComputedStyle(e).opacity) > 0.3).length,
    );
    expect(bright, 'wires outside the selection left bright').toBe(0);
    await expect(page.locator('svg .z:not(.hl)').first()).toHaveCSS('opacity', '0.45');
  });

  test('replay: a thread chip lights that thread’s path in its colour, in place of a selected block', async ({ page }) => {
    const c = await twoCalls(page);
    await page.locator(`svg .n[data-id="${c.mine.from}"]`).click();
    await page.locator('.tl-head .chip.th').first().click();
    await page.waitForTimeout(150);
    await expect(page.locator(`svg .n[data-id="${c.mine.from}"]`), 'the block gives way to the thread').not.toHaveClass(/\bsel\b/);
    await expect(page.locator('svg.cc-svg.has-sel.solo'), 'the thread’s path lit').toHaveCount(1);
    await expect(page.locator('svg .e.hl').first()).toHaveCSS('stroke', /rgb/);
    // and still after the circuit is laid out again, at another level
    await relayout(page, () => page.click('[data-level="class"]'));
    await expect(page.locator('svg.cc-svg.has-sel.solo'), 'the chosen thread lit on the new picture').toHaveCount(1);
    expect(await page.locator('svg .n.hl').count(), 'its blocks at the class level').toBeGreaterThan(0);
    // the chip again: every thread
    await page.locator('.tl-head .chip.th').first().click();
    await expect(page.locator('svg.has-sel')).toHaveCount(0);
  });
});

test.describe('live run of several containers', () => {
  /** A live update of two containers: calls so far, calls in the last quarter second, threads running now. */
  const update = (i: number, calls: number, recent: number, threads: number, pid?: number) => ({
    elapsedMs: 250 * i,
    threads: ['service-a', 'service-b'].flatMap((proc, k) =>
      Array.from({ length: k ? 1 : threads }, (_, n) => ({ id: k * 100 + n + 1, name: `worker-${n}`, proc })),
    ),
    stacks: [],
    edges: [],
    hot: [],
    calls: 2 * calls,
    procs: [
      { name: 'service-a', pid, calls, recent, threads },
      { name: 'service-b', pid: 7, calls, recent: i % 2 ? recent : 0, threads: 1 },
    ],
  });

  test('container cards keep their size while the numbers change', async ({ page }) => {
    // bursts and pauses: counts from one digit to eight, threads coming and going, the pid known late
    const steps = [
      update(1, 3, 3, 1),
      update(2, 9_870, 9_867, 2),
      update(3, 9_870, 0, 30, 4242),
      update(4, 1_234_567, 1_224_697, 3, 4242),
      update(5, 98_765_432, 97_530_865, 12, 4242),
      update(6, 98_765_432, 0, 1, 4242),
    ];
    const sizes: number[][] = [];
    for (const u of steps) {
      await page.evaluate((m) => window.postMessage({ type: 'live', update: m }, '*'), u);
      await page.waitForFunction((n) => document.querySelectorAll('.procbar .pb-card').length === n, 2);
      sizes.push(await page.locator('.procbar .pb-card').evaluateAll((cards) => cards.map((c) => Math.round(c.getBoundingClientRect().height))));
    }
    for (const s of sizes) expect(s, `card heights over the updates: ${JSON.stringify(sizes)}`).toEqual(sizes[0]);
    // the call count is the number kept in view; the rest of the row is in its tooltip
    await expect(page.locator('.procbar .pb-card').first().locator('.pb-nums')).toHaveAttribute('title', /98,765,432/);
  });
});

test('heat: where the run’s time went, on the circuit and in a panel', async ({ page }) => {
  const fn = page.locator('[data-level="function"]');
  if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
  await page.click('[data-role=heat]');
  await expect(page.locator('[data-role=heat]')).toHaveClass(/\bon\b/);
  await expect(page.locator('svg.heat')).toHaveCount(1);
  await expect(page.locator('svg .n.ht'), 'blocks glow by their share of the run').not.toHaveCount(0);
  await expect(page.locator('.details')).toContainText('Where the time went');
  await expect(page.locator('.details .hrow').first()).toContainText('%');
  await expect(page.locator('.legend')).toContainText('share of the run');
  // the queue the sending threads wait in is not burning the CPU: drawn as waiting
  await expect(block(page, 'pop')).toHaveClass(/\bhwait\b/);
  // total time: wires carry the time of the calls they stand for
  await page.click('.details [data-metric=total]');
  await expect(page.locator('svg .e.hw'), 'wires carry time').not.toHaveCount(0);
  // a block's details: its time, and who made it spend it
  await block(page, 'pop').click();
  await expect(page.locator('.details')).toContainText('Called by, most time first');
  // the button brings the panel back, then turns heat off
  await page.click('[data-role=heat]');
  await expect(page.locator('.details')).toContainText('Where the time went');
  await page.click('[data-role=heat]');
  await expect(page.locator('svg .n.ht')).toHaveCount(0);
  await expect(page.locator('[data-role=heat]')).not.toHaveClass(/\bon\b/);
});

test('outside: what the program talks to, where each address comes from, wires that can be hidden', async ({ page }) => {
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.outside)));
  const fn = page.locator('[data-level="function"]');
  if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
  await expect(page.locator('svg .z.outside'), 'the Outside container').toHaveCount(1);
  await expect(page.locator('svg .n.endpoint'), 'one block per endpoint: three servers and a file').toHaveCount(4);
  await expect(page.locator('svg .e.k-net'), 'wires to the outside').not.toHaveCount(0);
  await expect(page.locator('.legend')).toContainText('talks outside');
  await block(page, '10.0.0.7:9000').click();
  await expect(page.locator('.details')).toContainText('it connects here');
  await expect(page.locator('.details')).toContainText('--peer (default 10.0.0.7)');
  // a file: what the program does with it, and where its path comes from
  await block(page, 'items.json').click();
  await expect(page.locator('.details')).toContainText('it writes this file');
  await expect(page.locator('.details')).toContainText('path = "items.json"');
  await page.keyboard.press('Escape');
  // Wires ▾ → talks outside: off
  await page.click('.toolbar .btn:has-text("Wires")');
  await relayout(page, () => page.locator('.pop.wires label', { hasText: 'talks outside' }).locator('input').click());
  await expect(page.locator('svg .e.k-net')).toHaveCount(0);
});

test('pins: parameters in, the return value out, a row per call with its wire, values of a replay', async ({ page }) => {
  const fn = page.locator('[data-level="function"]');
  if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
  await block(page, 'route').click();
  await relayout(page, () => page.keyboard.press('p'));
  const pinned = page.locator('svg .n.pinned');
  await expect(pinned).toHaveCount(1);
  await expect(pinned.locator('.pl')).toHaveText(['this: Router*', 'pkt: const Packet&', '→ bool']);
  await expect(pinned.locator('.pr').first()).toHaveText('lookup(dst = pkt.dst) → int → port');
  // the wire of a call leaves from the pin at the end of its row (in the circuit's own coordinates: pins are not
  // drawn when the view is zoomed far out)
  const gap = await page.evaluate(() => {
    const row = document.querySelector('svg .n.pinned .prow')!;
    const pin = row.querySelector<SVGCircleElement>('.pc')!;
    const at = (row.closest('.n') as SVGGElement).transform.baseVal.consolidate()!.matrix;
    const wire = document.querySelector<SVGPathElement>(`svg path.e[data-id="${CSS.escape(row.getAttribute('data-wire')!)}"]`)!;
    const p0 = wire.getPointAtLength(0);
    return Math.hypot(p0.x - (at.e + pin.cx.baseVal.value), p0.y - (at.f + pin.cy.baseVal.value));
  });
  expect(gap, 'distance from the row pin to the start of its wire').toBeLessThan(2);
  // a replay puts the values of the moment on the pins
  await page.keyboard.press('Escape');
  const lanes = (await page.locator('.tl-over').boundingBox())!;
  await page.mouse.click(lanes.x + lanes.width * 0.5, lanes.y + lanes.height - 6);
  await expect(pinned.locator('.pv[data-pin="pkt"]')).toHaveText(/^ = @/);
  // the details of the block fold them again
  await block(page, 'route').click();
  await expect(page.locator('.details [data-act=pins-toggle]')).toHaveText('⊟ Fold pins');
  await relayout(page, () => page.click('.details [data-act=pins-toggle]'));
  await expect(page.locator('svg .n.pinned')).toHaveCount(0);
});

test('change impact: what if a function were removed, and back', async ({ page }) => {
  const fn = page.locator('[data-level="function"]');
  if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
  await block(page, 'route').click();
  await page.click('.details [data-act=whatif]');
  await expect(page.locator('svg .n.st-changed'), 'the block itself').toHaveCount(1);
  await expect(page.locator('svg .n.st-cut'), 'its callers').not.toHaveCount(0);
  await expect(page.locator('[data-role=changes]')).toBeVisible();
  await expect(page.locator('.details')).toContainText('net::Router::route');
  await expect(page.locator('.legend')).toContainText(/changed/);
  await page.click('.details [data-act=hide]');
  await expect(page.locator('svg .n.st-changed')).toHaveCount(0);
  await expect(page.locator('svg.impact')).toHaveCount(0);
  await expect(page.locator('[data-role=changes]'), 'no host on the demo page: nothing to compare with').toBeHidden();
});

/** The settings the demo page draws with, as the extension sends them (`host`: analysis on request is there). */
const SETTINGS = { defaultLevel: 'auto', layout: 'circuit', flow: 'all', maxParticles: 2500, showGuesses: true, lang: 'en', host: true };
const load = (page: Page, graph: unknown) =>
  relayout(page, () => page.evaluate(([g, s]) => (window as unknown as { codeGraph: { loadDemo(g: unknown, s: unknown): void } }).codeGraph.loadDemo(g, s), [graph, SETTINGS] as const));

test.describe('a workspace with more source files than are analyzed at once', () => {
  // the examples, analyzed as a workspace over a limit of 20 files: the router's sources, with the headers they include
  let graph: unknown;
  test.beforeAll(() => {
    const out = path.join(os.tmpdir(), `cg-ui-partial-${process.pid}.json`);
    execFileSync(process.execPath, [path.join(ROOT, 'dist', 'cli.js'), path.join(ROOT, 'examples'), '--max-files', '20', '--only', 'cpp/router/src', '-o', out, '--quiet']);
    graph = JSON.parse(fs.readFileSync(out, 'utf8'));
    fs.rmSync(out, { force: true });
  });

  // what the view asks the extension for
  const asked = (page: Page) =>
    page.evaluate(() => (window as unknown as { __posted: { type: string }[] }).__posted.filter((m) => m.type === 'analyzePath'));

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __posted: unknown[]; acquireVsCodeApi: unknown };
      w.__posted = [];
      w.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => w.__posted.push(m), getState: () => undefined, setState: () => undefined });
    });
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
    await load(page, graph);
  });

  test('shows every folder: the part analyzed open, the headers it includes read, the rest by name', async ({ page }) => {
    await expect(page.locator('.status')).toContainText('10 of 92 files analyzed');
    await expect(page.locator('svg .z[data-id="d:cpp/router/src"]')).toHaveCount(1);
    await expect(page.locator('svg .n.p-dependency[data-id="d:cpp/router/include/net"]')).toHaveCount(1);
    // the folders with nothing read, together in one block
    const rest = page.locator('svg .n[data-id="rest:"]');
    await expect(rest).toHaveClass(/\bp-skipped\b/);
    await expect(rest).toContainText('3 more folders');
    expect(await page.locator('svg .e.k-call').count()).toBeGreaterThan(0);
  });

  test('a double-click analyzes a folder; a folder over the limit opens to pick one inside it', async ({ page }) => {
    await relayout(page, () => page.locator('svg .n[data-id="rest:"]').dblclick());
    await page.locator('svg .n[data-id="d:compose/net-pair/src"]').dblclick();
    await expect.poll(() => asked(page)).toEqual([{ type: 'analyzePath', path: 'compose/net-pair/src' }]);
    await expect(page.locator('.notice')).toContainText('Analyzing compose/net-pair/src');
    await page.keyboard.press('Escape');
    await relayout(page, () => page.locator('svg .n[data-id="d:python"]').dblclick());
    await expect(page.locator('svg .z[data-id="d:python"]')).toHaveCount(1);
    await expect(page.locator('.notice')).toContainText('more than are analyzed at once');
    expect(await asked(page)).toHaveLength(1);
  });

  test('the details of a folder not analyzed say so, with a button to analyze it', async ({ page }) => {
    await relayout(page, () => page.locator('svg .n[data-id="rest:"]').dblclick());
    const details = page.locator('.details');
    await page.locator('svg .n[data-id="d:python"]').click();
    await expect(details).toContainText('Not analyzed');
    await expect(details.locator('[data-act=analyze]'), '25 files, over the limit of 20').toBeDisabled();
    await page.locator('svg .n[data-id="d:compose/net-pair/src"]').click();
    await expect(details.locator('[data-act=analyze]')).toHaveText('Analyze this folder (7 files)');
    await details.locator('[data-act=analyze]').click();
    await expect.poll(() => asked(page)).toEqual([{ type: 'analyzePath', path: 'compose/net-pair/src' }]);
  });
});

test('a picture too big to draw at once: the biggest folder folds, and one that cannot fit is not opened', async ({ page }) => {
  // a folder of 3,100 files beside two small ones: more blocks at File level than one picture holds
  const paths = [...Array.from({ length: 3100 }, (_, i) => `big/f${i}.c`), ...Array.from({ length: 20 }, (_, i) => `${i < 10 ? 'one' : 'two'}/f${i}.c`)];
  const stats = { files: paths.length, entities: 0, functions: 0, classes: 0, relations: 0, callSites: 0, resolvedCalls: 0, unresolvedCalls: 0, parseMs: 0, linkMs: 0 };
  await load(page, { schema: 1, root: '/w', generatedAt: '', files: paths.map((p) => ({ id: 'f:' + p, path: p, lang: 'c', lines: 1 })), entities: [], relations: [], stats });
  await relayout(page, () => page.click('[data-level="file"]'));
  await expect(page.locator('.notice')).toContainText('were folded');
  await expect(page.locator('svg .n[data-id="d:big"]')).toHaveCount(1);
  await expect(page.locator('svg .z[data-id="d:one"]')).toHaveCount(1);
  // opened, it alone would be over the limit: the picture on screen stays
  await page.locator('svg .n[data-id="d:big"]').dblclick();
  await expect(page.locator('.notice')).toContainText('too many for one view');
  await expect(page.locator('svg .n[data-id="d:big"]')).toHaveCount(1);
  await expect(page.locator('svg .z[data-id="d:big"]')).toHaveCount(0);
});

test.describe('a file saved: the graph comes as what changed', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __posted: unknown[]; acquireVsCodeApi: unknown };
      w.__posted = [];
      w.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => w.__posted.push(m), getState: () => undefined, setState: () => undefined });
    });
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
  });

  test('the view shows the graph the change makes, and asks for the whole graph when it holds another', async ({ page }) => {
    const post = (m: unknown) => relayout(page, () => page.evaluate((x) => window.postMessage(x, '*'), m));
    const a = (await page.evaluate(() => (window as unknown as { __CODE_GRAPH_DEMO__: { graph: CodeGraph } }).__CODE_GRAPH_DEMO__.graph)) as CodeGraph;
    await post({ type: 'graph', graph: a, settings: SETTINGS, reason: 'initial', seq: 1 });
    const fns = a.stats.functions;
    const holds = (name: string) => page.evaluate((n) => (window as unknown as { codeGraph: { staticGraph: CodeGraph } }).codeGraph.staticGraph.entities.some((e) => e.name === n), name);
    await expect(page.locator('.status')).toContainText(`${fns} functions`);
    // a function added to the file of main, called by main
    const main = a.entities.find((e) => e.kind === 'function' && e.name === 'main')!;
    const added = { ...main, id: main.id + '_added', name: 'added_on_save', qname: 'added_on_save', def: { ...main.def!, line: main.def!.endLine + 2, endLine: main.def!.endLine + 4 } };
    const b: CodeGraph = {
      ...a,
      entities: [...a.entities, added],
      relations: [...a.relations, { id: 'r' + a.relations.length, kind: 'call', from: main.id, to: added.id, conf: 'exact', count: 1 }],
      stats: { ...a.stats, functions: fns + 1 },
    };
    const patch = diffGraph(a, b, 1);
    expect(patch, 'a small change goes as a patch').toBeTruthy();
    expect(JSON.stringify(patch).length).toBeLessThan(JSON.stringify(b).length / 4);
    await post({ type: 'graphPatch', patch, seq: 2, settings: SETTINGS, reason: 'update' });
    await expect(page.locator('.status')).toContainText(`${fns + 1} functions`);
    expect(await holds('added_on_save')).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { __posted: { type: string }[] }).__posted.some((m) => m.type === 'needGraph'))).toBe(false);
    // a patch of a graph this view does not hold (it was reloaded in between): nothing changes, the whole graph is asked for
    await page.evaluate((x) => window.postMessage(x, '*'), { type: 'graphPatch', patch: { ...diffGraph(b, a, 7), base: 7 }, seq: 8, settings: SETTINGS, reason: 'update' });
    await expect.poll(() => page.evaluate(() => (window as unknown as { __posted: { type: string }[] }).__posted.some((m) => m.type === 'needGraph'))).toBe(true);
    await expect(page.locator('.status')).toContainText(`${fns + 1} functions`);
    expect(await holds('added_on_save')).toBe(true);
  });
});

test.describe('hooks: set on the circuit, a run stopped at one', () => {
  type Posted = { type: string; [k: string]: unknown };
  // what the panel asks the host for on its own (a source preview once the pointer rests on a block, its code) is left out
  const posted = (page: Page) =>
    page.evaluate(() => (window as unknown as { __posted: Posted[] }).__posted.filter((m) => m.type !== 'ready' && m.type !== 'code' && m.type !== 'peek'));
  const post = (page: Page, m: unknown) => page.evaluate((x) => window.postMessage(x, '*'), m);
  // the C++ router sample: lookup(dst) is called by route() and calls matches()
  const LOOKUP = 'cc:net::RouteTable::lookup';
  const ROUTE = 'cc:net::Router::route';
  /** The block that stands for a function (entity id) on screen. */
  const blockOf = async (page: Page, entity: string) =>
    page.locator(`svg .n[data-id="${await page.evaluate((id) => (window as unknown as { codeGraph: { proj: { repOf(id: string): string } } }).codeGraph.proj.repOf(id), entity)}"]`);

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __posted: unknown[]; acquireVsCodeApi: unknown };
      w.__posted = [];
      w.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => w.__posted.push(m), getState: () => undefined, setState: () => undefined });
    });
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as { codeGraph?: unknown }).codeGraph);
    await settle(page);
    const g = await page.evaluate(() => (window as unknown as { __CODE_GRAPH_DEMO__: { graph: CodeGraph } }).__CODE_GRAPH_DEMO__.graph);
    await load(page, g);
    await relayout(page, () => page.click('[data-level="function"]'));
  });

  test('a function takes a hook with a condition; a wrong condition says where it is wrong', async ({ page }) => {
    await (await blockOf(page, LOOKUP)).click();
    const sec = page.locator('.details .hooks-sec');
    await expect(sec).toContainText('dst');
    await sec.locator('.hook-when').fill('dst >');
    await expect(sec.locator('.hook-msg.err')).toContainText('character');
    await expect(sec.locator('[data-act=hook-add]')).toBeDisabled();
    await sec.locator('.hook-when').fill('dst > 100 && size > 1');
    await expect(sec.locator('.hook-msg.warn'), 'a name that is no argument is only a warning').toContainText('size');
    await sec.locator('.hook-from').selectOption(ROUTE);
    await sec.locator('[data-act=hook-add]').click();
    await expect.poll(() => posted(page)).toEqual([{ type: 'setHook', hook: { fn: LOOKUP, from: ROUTE, when: 'dst > 100 && size > 1' } }]);
    await expect(sec.locator('.hook-when')).toHaveValue('');
    // the host keeps it and sends it back: the panel lists it, the wire from route() wears a dot
    await post(page, { type: 'hooks', hooks: [{ id: 'h1', fn: LOOKUP, from: ROUTE, when: 'dst > 100' }], pauses: null });
    await expect(page.locator('.details .hook-list li')).toContainText('dst > 100');
    await expect(page.locator('svg .hk[data-edge]')).toHaveCount(1);
    await expect(page.locator('.legend')).toContainText('hook');
    await page.locator('.details .hook-list [data-hook-on]').uncheck();
    await expect.poll(async () => (await posted(page)).at(-1)).toEqual({ type: 'setHook', hook: { id: 'h1', fn: LOOKUP, from: ROUTE, when: 'dst > 100', off: true } });
    await page.locator('.details .hook-list [data-hook-del]').click();
    await expect.poll(async () => (await posted(page)).at(-1)).toEqual({ type: 'removeHooks', ids: ['h1'] });
  });

  test('a wire sets a hook on its own call', async ({ page }) => {
    const edge = await page.evaluate(
      (to) => (window as unknown as { codeGraph: { proj: { edges: { id: string; kind: string; rels: { to: string }[] }[] } } }).codeGraph.proj.edges.find((e) => e.kind === 'call' && e.rels.some((r) => r.to === to))!.id,
      LOOKUP,
    );
    await page.evaluate((id) => (window as unknown as { codeGraph: { selectEdge(id: string): void } }).codeGraph.selectEdge(id), edge);
    await page.locator('.details .hk-btn').first().click();
    await expect.poll(() => posted(page)).toEqual([{ type: 'setHook', hook: { fn: LOOKUP, from: ROUTE } }]);
  });

  test('a stopped run: its threads, arguments and stack; resume and one step go to the host', async ({ page }) => {
    const pause = (key: string, th: number, thread: string, why: string, fn: string, extra = {}) => ({ key, pid: 7, th, thread, lang: 'cpp', why, at: 'call', fn, stack: ['cc:main', fn], since: 0, ...extra });
    const stopped = {
      local: true,
      stepping: false,
      unplaced: [],
      held: { n: 1, ms: 0 },
      paused: [pause('a.1', 1, 'tx-worker', 'hook', LOOKUP, { hook: 'h1', from: ROUTE, args: [['dst', 'i', '167772161']] }), pause('a.2', 0, 'main', 'hold', 'cc:main', { at: 'leave' })],
    };
    await post(page, { type: 'hooks', hooks: [{ id: 'h1', fn: LOOKUP, when: 'dst > 100' }], pauses: stopped });
    const bar = page.locator('.pausebar');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('tx-worker');
    await expect(bar).toContainText('dst > 100');
    await expect(bar.locator('.pb-args')).toContainText('167772161');
    await expect(await blockOf(page, LOOKUP)).toHaveClass(/\bpaused\b/);
    await expect(await blockOf(page, 'cc:main')).toHaveClass(/\bheld\b/);
    await expect(bar.locator('[data-act=pause-debug]'), 'C++ on this machine: a debugger can attach').toHaveCount(1);
    await post(page, { type: 'hooks', hooks: [], pauses: { local: true, stepping: false, unplaced: [], held: { n: 0, ms: 0 }, paused: [pause('a.1', 1, 'tx-worker', 'hook', LOOKUP, { lang: 'python' })] } });
    await expect(bar.locator('[data-act=pause-debug]'), 'Python: the stop itself shows the variables').toHaveCount(0);
    await post(page, { type: 'hooks', hooks: [{ id: 'h1', fn: LOOKUP, when: 'dst > 100' }], pauses: stopped });
    await bar.locator('[data-act=pause-step]').first().click();
    await expect.poll(async () => (await posted(page)).at(-1)).toEqual({ type: 'step', key: 'a.1' });
    // the run answers: the thread is stepping, the other one still held
    await post(page, { type: 'hooks', hooks: [{ id: 'h1', fn: LOOKUP, when: 'dst > 100' }], pauses: { local: true, stepping: true, unplaced: [], held: { n: 1, ms: 0 }, paused: [pause('a.2', 0, 'main', 'hold', 'cc:main')] } });
    await bar.locator('[data-act=resume]').click();
    await expect.poll(async () => (await posted(page)).at(-1)).toEqual({ type: 'resume' });
    await post(page, { type: 'hooks', hooks: [{ id: 'h1', fn: LOOKUP, when: 'dst > 100' }], pauses: null });
    await expect(bar).toBeHidden();
    await expect(page.locator('svg .n.paused, svg .n.held')).toHaveCount(0);
  });

  test('no hooks where nothing can run: the demo page has no host', async ({ page }) => {
    await page.evaluate(([g, s]) => (window as unknown as { codeGraph: { loadDemo(g: unknown, s: unknown): void } }).codeGraph.loadDemo(g, s), [
      await page.evaluate(() => (window as unknown as { __CODE_GRAPH_DEMO__: { graph: CodeGraph } }).__CODE_GRAPH_DEMO__.graph),
      { ...SETTINGS, host: false },
    ] as const);
    await settle(page);
    await page.locator('[data-level="function"]').click();
    await settle(page);
    await (await blockOf(page, LOOKUP)).click();
    await expect(page.locator('.details')).toBeVisible();
    await expect(page.locator('.details .hooks-sec')).toHaveCount(0);
  });
});
