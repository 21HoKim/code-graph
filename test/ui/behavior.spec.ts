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
import { apart, blockOf, circuit, containerOf, pixels, seen } from './circuit';
import { clickOn, openDemo, relayout, ROOT, SAMPLE, settle } from './demo.mjs';
import type { CodeGraph } from '../../src/core/analysis/model';
import { sendGraph, type GraphSent } from '../../src/shared/graphpatch';

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  errors = await openDemo(page);
});

test.afterEach(() => {
  expect(errors, 'the view threw or logged an error').toEqual([]);
});

const blocks = async (page: Page) => (await circuit(page)).blocks.length;
const functionLevel = async (page: Page) => {
  const fn = page.locator('[data-level="function"]');
  if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
};

/** The screen shows the picture and nothing else: the same as when all of it is drawn again. */
async function nothingLeftOver(page: Page, message: string) {
  // the pointer lights up what is under it: not here
  await page.mouse.move(1, 1);
  const now = await pixels(page);
  await page.evaluate(() => (window as unknown as { codeGraph: { scene: { resize(): void } } }).codeGraph.scene.resize());
  expect(apart(now, await pixels(page)).most, message).toBeLessThanOrEqual(2);
}

test('every sample opens and draws its circuit', async ({ page }) => {
  for (const [name, i] of Object.entries(SAMPLE)) {
    if (i) await relayout(page, () => page.selectOption('#demo-sample', String(i)));
    expect(await blocks(page), name).toBeGreaterThan(0);
    await nothingLeftOver(page, `${name}: nothing left over from the last picture`);
    await expect(page.locator('.status'), name).toContainText(/\d/);
  }
});

test('each level shows its blocks and nothing is left over', async ({ page }) => {
  for (const level of ['dir', 'file', 'namespace', 'class', 'function']) {
    const button = page.locator(`[data-level="${level}"]`);
    if (!(await button.count())) continue;
    if (!(await button.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => button.click());
    await expect(button, level).toHaveClass(/\bon\b/);
    expect(await blocks(page), level).toBeGreaterThan(0);
    await nothingLeftOver(page, level);
  }
});

test('network style and back', async ({ page }) => {
  await relayout(page, () => page.click('[data-style="network"]'));
  await expect(page.locator('[data-style="network"]')).toHaveClass(/\bon\b/);
  expect(await blocks(page)).toBeGreaterThan(0);
  await relayout(page, () => page.click('[data-style="circuit"]'));
  await expect(page.locator('[data-style="circuit"]')).toHaveClass(/\bon\b/);
});

test('opening a block keeps it where it was, closing it brings the block back', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="class"]'));
  const before = blockOf(await circuit(page), 'Router')!;
  await relayout(page, () => clickOn(page, 'Router', { double: true }));
  const open = containerOf(await circuit(page), before.id)!;
  // the clicked block keeps its top-left corner on screen
  expect(Math.abs(open.box.x - before.box.x)).toBeLessThan(3);
  expect(Math.abs(open.box.y - before.box.y)).toBeLessThan(3);
  expect(open.box.w).toBeGreaterThan(before.box.w);
  await page.keyboard.press('Escape');
  await nothingLeftOver(page, 'opened');

  await relayout(page, () => clickOn(page, { id: before.id, act: 'collapse' }));
  const closed = await circuit(page);
  expect(containerOf(closed, before.id)).toBeUndefined();
  const back = blockOf(closed, before.id)!;
  expect(Math.abs(back.box.x - open.box.x)).toBeLessThan(3);
  expect(Math.abs(back.box.y - open.box.y)).toBeLessThan(3);
  await nothingLeftOver(page, 'closed');
});

test('a block opens and closes in one steady movement, from where it is to where it goes', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="class"]'));
  const id = blockOf(await circuit(page), 'Router')!.id;
  // the shapes of the picture on the screen in every frame, from the click on
  const frames = await page.evaluate(async (what) => {
    const { codeGraph } = window as unknown as { codeGraph: { toggle(id: string): void; layout: unknown; scene: { slideMs: number; pixels(): Promise<ImageData> } } };
    const was = codeGraph.layout;
    codeGraph.toggle(what);
    while (codeGraph.layout === was) await new Promise(requestAnimationFrame);
    const t0 = performance.now();
    const out: { at: number; sum: number }[] = [];
    while (performance.now() - t0 < codeGraph.scene.slideMs + 400) {
      const { data } = await codeGraph.scene.pixels();
      let sum = 0;
      for (let i = 0; i < data.length; i += 4 * 97) sum = (sum * 31 + data[i] + data[i + 1] * 7 + data[i + 2] * 13) % 1e9;
      out.push({ at: performance.now() - t0, sum });
      await new Promise(requestAnimationFrame);
    }
    return out;
  }, id);
  const different = new Set(frames.map((f) => f.sum)).size;
  expect(different, 'pictures on the way').toBeGreaterThan(4);
  const last = frames.at(-1)!;
  expect(frames.find((f) => f.sum === last.sum)!.at, 'ms until it stands still').toBeLessThan(900);
});

test('a click opens the details of a block; Escape closes them', async ({ page }) => {
  await clickOn(page, 'main');
  const details = page.locator('.details');
  await expect(details).toBeVisible();
  await expect(details).toContainText('main');
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
});

test('folder view: one folder picked in the toolbar is drawn alone, ✕ brings the whole workspace back', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="function"]'));
  expect(blockOf(await circuit(page), 'main')).toBeTruthy();
  const all = await blocks(page);
  await page.click('[data-role=folder] .btn');
  const picker = page.locator('.pop.folders');
  await expect(picker).toBeVisible();
  await relayout(page, async () => {
    await picker.locator('input').fill('src/net');
    await picker.locator('input').press('Enter');
  });
  await expect(page.locator('[data-role=folder]')).toContainText('src/net');
  const alone = await circuit(page);
  expect(blockOf(alone, 'main'), 'main.cpp is outside src/net').toBeUndefined();
  expect(blockOf(alone, 'rxLoop')).toBeTruthy();
  expect(alone.blocks.length).toBeLessThan(all);
  await nothingLeftOver(page, 'one folder alone');
  // the search finds only what is drawn
  await page.locator('.search input').fill('main');
  await expect(page.locator('.search .results')).not.toContainText('src/main.cpp');
  await page.locator('.search input').fill('');
  await relayout(page, () => page.click('[data-role=folder] .btn:nth-child(2)'));
  expect(blockOf(await circuit(page), 'main')).toBeTruthy();
  expect(await blocks(page)).toBe(all);
});

test('folder view: a folder block\'s details show only that folder', async ({ page }) => {
  await relayout(page, () => page.click('[data-level="dir"]'));
  const { id } = (await circuit(page)).blocks.find((b) => b.id.startsWith('d:'))!;
  await clickOn(page, { id });
  const button = page.locator('.details [data-act=folder]');
  await expect(button).toBeVisible();
  await relayout(page, () => button.click());
  await expect(page.locator('[data-role=folder]')).toContainText(id.slice(2));
  for (const other of (await circuit(page)).blocks) {
    if (other.id.startsWith('f:')) expect(other.id.startsWith('f:' + id.slice(2) + '/'), other.id).toBe(true);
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
  await clickOn(page, { id: containerOf(await circuit(page), 'Router')!.id });
  const uses = page.locator('.details .mu');
  expect(await uses.count()).toBeGreaterThan(0);
  await uses.first().locator('.mu-h').click();
  await expect(uses.first()).toHaveClass(/\bopen\b/);
  await seen(page, (c) => c.blocks.filter((b) => b.reads || b.writes).length).toBeGreaterThan(0);
});

test('problems: broken code is marked and counted', async ({ page }) => {
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.brokenCpp)));
  const { blocks: shown } = await circuit(page);
  for (const state of ['broken', 'affected']) expect(shown.filter((b) => b.look.health === state).length, state).toBeGreaterThan(0);
  await expect(page.locator('.toolbar .health')).toHaveClass(/\bbad\b/);
});

test('toolbar: the badge of a check, a build or a run stands in its row and covers no button', async ({ page }) => {
  for (const task of ['verify', 'build', 'run']) {
    await page.evaluate((m) => window.postMessage(m, '*'), { type: 'task', task, state: 'progress', done: 1, total: 12 });
    await expect(page.locator('.toolbar .health .spin'), task).toBeVisible();
    const covered = await page.locator('.toolbar button').evaluateAll((all) => {
      const shown = all.map((b) => ({ name: b.textContent, r: b.getBoundingClientRect() })).filter(({ r }) => r.width > 0);
      return shown.flatMap((a, i) =>
        shown.slice(i + 1).filter((b) => a.r.left < b.r.right - 1 && b.r.left < a.r.right - 1 && a.r.top < b.r.bottom - 1 && b.r.top < a.r.bottom - 1).map((b) => `${a.name} / ${b.name}`),
      );
    });
    expect(covered, task).toEqual([]);
    await page.evaluate((m) => window.postMessage(m, '*'), { type: 'task', task, state: 'done' });
    await expect(page.locator('.toolbar .health .spin'), task).toHaveCount(0);
  }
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
   * A wire that runs across a block. No wire of a layout does (layout/ways.ts), so the first one is made to: straight
   * through the middle of a block that selecting the wire's caller leaves dimmed (not on a wire of the caller, not
   * holding one of its ends).
   */
  async function crossing(page: Page) {
    const fn = page.locator('[data-level="function"]');
    if (!(await fn.evaluate((b) => b.classList.contains('on')))) await relayout(page, () => fn.click());
    return page.evaluate(() => {
      type B = { x: number; y: number; w: number; h: number };
      const app = (window as unknown as {
        codeGraph: {
          layout: { boxes: Map<string, B>; lines: { first: Uint32Array; points: Float64Array } };
          proj: { nodes: Map<string, { container: boolean }>; edges: { id: string; src: string; dst: string }[] };
          lit: { nodes: Set<string> } | null;
          select(id: string | null): void;
          paint(): void;
        };
      }).codeGraph;
      const { boxes, lines } = app.layout;
      const e = app.proj.edges[0];
      app.select(e.src);
      const lit = new Set(app.lit?.nodes ?? [e.src]);
      app.select(null);
      const [id, bx] = [...boxes].find(([b]) => !app.proj.nodes.get(b)?.container && !lit.has(b) && b !== e.dst)!;
      const y = bx.y + bx.h / 2;
      for (let k = 0; k < lines.first[1]; k++) lines.points.set([k ? bx.x + bx.w + 60 : bx.x - 60, y], 2 * k);
      // (another layout: how one looks is kept)
      app.layout = { ...app.layout };
      app.paint();
      return { edge: e.id, from: e.src, block: id, x: bx.x + bx.w / 2, y };
    });
  }

  test('a wire across a block does not show through it, even dimmed', async ({ page }) => {
    const c = await crossing(page);
    type AppLike = {
      layout: { lines: { first: Uint32Array; points: Float64Array } };
      vp: { x: number; y: number; k: number; fit(...a: unknown[]): void };
      stage: HTMLElement;
      scene: { dataLabels(items: [], measure: () => number): void };
      select(id: string | null): void;
      paint(): void;
    };
    // the wire's caller selected: the wire lit, the block it crosses dimmed (see-through). What travels on a lit wire
    // is written over the blocks: not here
    const select = (s: typeof c) => {
      const app = (window as unknown as { codeGraph: AppLike }).codeGraph;
      app.select(s.from);
      app.scene.dataLabels([], () => 0);
    };
    await page.evaluate(select, c);
    const place = await page.evaluate((s) => {
      const app = (window as unknown as { codeGraph: AppLike }).codeGraph;
      app.vp.fit(s.x - 60, s.y - 40, 120, 80, 0, 3, false);
      const r = app.stage.getBoundingClientRect();
      return { x: r.left + app.vp.x + s.x * app.vp.k, y: r.top + app.vp.y + s.y * app.vp.k };
    }, c);
    await settle(page);
    expect(blockOf(await circuit(page), c.block)!.lit, 'the block is dimmed').toBe(false);
    const inBlock = () => pixels(page, { x: place.x - 3, y: place.y - 3, w: 7, h: 7 });
    const whole = () => pixels(page);
    const [covered, before] = [await inBlock(), await whole()];
    // the same picture without the wire: far away from it
    await page.evaluate(() => {
      const app = (window as unknown as { codeGraph: AppLike }).codeGraph;
      const { first, points } = app.layout.lines;
      points.fill(-1e6, 0, 2 * first[1]);
      app.layout = { ...app.layout };
      app.paint();
    });
    await page.evaluate(select, c);
    await settle(page);
    expect(apart(before, await whole()).most, 'the wire is seen beside the block').toBeGreaterThan(20);
    expect(apart(covered, await inBlock()).most, 'covered: as if the wire were not there').toBeLessThanOrEqual(1);
  });

  test('no charge is drawn over a block', async ({ page }) => {
    await crossing(page);
    await page.waitForTimeout(400);
    const r = await page.evaluate(async () => {
      type B = { x: number; y: number; w: number; h: number };
      type Px = { width: number; height: number; data: Uint8ClampedArray };
      const app = (window as unknown as { codeGraph: { stage: HTMLElement; vp: { x: number; y: number; k: number }; layout: { boxes: Map<string, B> }; proj: { nodes: Map<string, { container: boolean }> }; flow: { pixels(): Promise<Px> } } })
        .codeGraph;
      // what the charges' canvas holds (drawn in a worker: asked from it)
      const { data, width, height } = await app.flow.pixels();
      const { x, y, k } = app.vp;
      const sx = width / app.stage.getBoundingClientRect().width;
      let drawn = 0;
      let over = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]) drawn++;
      for (const [id, b] of app.layout.boxes) {
        if (app.proj.nodes.get(id)?.container) continue;
        const x0 = Math.ceil((k * b.x + x) * sx) + 2;
        const y0 = Math.ceil((k * b.y + y) * sx) + 2;
        const x1 = Math.floor((k * (b.x + b.w) + x) * sx) - 2;
        const y1 = Math.floor((k * (b.y + b.h) + y) * sx) - 2;
        for (let py = Math.max(0, y0); py < Math.min(height, y1); py++)
          for (let px = Math.max(0, x0); px < Math.min(width, x1); px++) if (data[(py * width + px) * 4 + 3]) over++;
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
    await functionLevel(page);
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
    await clickOn(page, { id: c.mine.from });
    for (let i = 2; i <= 5; i++) {
      await post(page, update(i, c));
      await page.waitForTimeout(120);
    }
    const now = await circuit(page);
    expect(now.selection, 'still a selection after the updates').toBe(true);
    expect(blockOf(now, c.mine.from)!.selected).toBe(true);
    expect(blockOf(now, c.mine.to), 'its callee lit, the thread in it shown').toMatchObject({ lit: true, live: true });
    expect(blockOf(now, c.other.to), 'the rest dimmed, no thread shown outside the selection').toMatchObject({ lit: false, live: false });
    // nothing selected: every thread again
    await page.keyboard.press('Escape');
    await post(page, update(6, c));
    await seen(page, (x) => [x.selection, blockOf(x, c.other.to)!.live]).toEqual([false, true]);
  });

  test('replay: everything outside a selected block is dimmed, wires of the run and heat included', async ({ page }) => {
    const c = await twoCalls(page);
    await page.click('[data-role=heat]');
    await page.click('.details [data-metric=total]'); // wires carry time: drawn bright
    await clickOn(page, { id: c.mine.from });
    const callees = [c.mine.from, c.mine.to];
    await page.click('.tl-head [data-a=play]');
    await page.waitForTimeout(300);
    await page.click('.tl-head [data-a=play]');
    await settle(page);
    // only what belongs to the block is lit; how dim the rest is, whatever else it shows: test/looks.test.ts
    const now = await circuit(page);
    expect(now).toMatchObject({ selection: true, heat: true });
    for (const id of callees) expect(blockOf(now, id)!.lit, id).toBe(true);
    const wires = await page.evaluate(() => (window as unknown as { codeGraph: { proj: { edges: { id: string; src: string; dst: string }[] } } }).codeGraph.proj.edges);
    for (const w of now.wires) {
      const e = wires.find((x) => x.id === w.id)!;
      if (e.src !== c.mine.from && e.dst !== c.mine.from) expect(w.lit, `${e.src} → ${e.dst}`).toBe(false);
    }
    expect(blockOf(now, c.other.to)!.lit).toBe(false);
  });

  test('replay: a thread chip lights that thread’s path in its colour, in place of a selected block', async ({ page }) => {
    const c = await twoCalls(page);
    await clickOn(page, { id: c.mine.from });
    await page.locator('.tl-head .chip.th').first().click();
    await seen(page, (x) => [blockOf(x, c.mine.from)!.selected, x.solo], 'the block gives way to the thread, whose path is lit').toEqual([false, true]);
    expect((await circuit(page)).wires.some((w) => w.lit)).toBe(true);
    // and still after the circuit is laid out again, at another level
    await relayout(page, () => page.click('[data-level="class"]'));
    const now = await circuit(page);
    expect(now.solo, 'the chosen thread lit on the new picture').toBe(true);
    expect(now.blocks.filter((b) => b.lit).length, 'its blocks at the class level').toBeGreaterThan(0);
    // the chip again: every thread
    await page.locator('.tl-head .chip.th').first().click();
    await seen(page, (x) => x.selection).toBe(false);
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
  await functionLevel(page);
  await page.click('[data-role=heat]');
  await expect(page.locator('[data-role=heat]')).toHaveClass(/\bon\b/);
  await seen(page, (c) => c.heat).toBe(true);
  expect((await circuit(page)).blocks.filter((b) => b.look.heat).length, 'blocks glow by their share of the run').toBeGreaterThan(0);
  await expect(page.locator('.details')).toContainText('Where the time went');
  await expect(page.locator('.details .hrow').first()).toContainText('%');
  await expect(page.locator('.legend')).toContainText('share of the run');
  // the queue the sending threads wait in is not burning the CPU: drawn as waiting
  expect(blockOf(await circuit(page), 'pop')!.look.waiting).toBe(true);
  // total time: wires carry the time of the calls they stand for
  await page.click('.details [data-metric=total]');
  await seen(page, (c) => c.wires.filter((w) => w.look.heat).length, 'wires carry time').toBeGreaterThan(0);
  // a block's details: its time, and who made it spend it
  await clickOn(page, 'pop');
  await expect(page.locator('.details')).toContainText('Called by, most time first');
  // the button brings the panel back, then turns heat off
  await page.click('[data-role=heat]');
  await expect(page.locator('.details')).toContainText('Where the time went');
  await page.click('[data-role=heat]');
  await seen(page, (c) => c.blocks.filter((b) => b.look.heat).length).toBe(0);
  await expect(page.locator('[data-role=heat]')).not.toHaveClass(/\bon\b/);
});

test('outside: what the program talks to, where each address comes from, wires that can be hidden', async ({ page }) => {
  await relayout(page, () => page.selectOption('#demo-sample', String(SAMPLE.outside)));
  await functionLevel(page);
  const c = await circuit(page);
  expect(c.containers.filter((z) => z.look.outside).length, 'the Outside container').toBe(1);
  expect(c.blocks.filter((b) => b.look.endpoint).length, 'one block per endpoint: three servers and a file').toBe(4);
  expect(c.wires.filter((w) => w.look.kind === 'net').length, 'wires to the outside').toBeGreaterThan(0);
  await expect(page.locator('.legend')).toContainText('talks outside');
  await clickOn(page, '10.0.0.7:9000');
  await expect(page.locator('.details')).toContainText('it connects here');
  await expect(page.locator('.details')).toContainText('--peer (default 10.0.0.7)');
  // a file: what the program does with it, and where its path comes from
  await clickOn(page, 'items.json');
  await expect(page.locator('.details')).toContainText('it writes this file');
  await expect(page.locator('.details')).toContainText('path = "items.json"');
  await page.keyboard.press('Escape');
  // Wires ▾ → talks outside: off
  await page.click('.toolbar .btn:has-text("Wires")');
  await relayout(page, () => page.locator('.pop.wires label', { hasText: 'talks outside' }).locator('input').click());
  expect((await circuit(page)).wires.filter((w) => w.look.kind === 'net').length).toBe(0);
});

test('pins: parameters in, the return value out, a row per call with its wire, values of a replay', async ({ page }) => {
  await functionLevel(page);
  await clickOn(page, 'route');
  await relayout(page, () => page.keyboard.press('p'));
  const pinned = async () => (await circuit(page)).blocks.filter((b) => b.pins);
  const [route] = await pinned();
  expect(await pinned()).toHaveLength(1);
  expect([...route.pins!.inputs, route.pins!.output]).toEqual(['this: Router*', 'pkt: const Packet&', '→ bool']);
  const [row] = route.pins!.rows;
  expect(row.text).toBe('lookup(dst = pkt.dst) → int → port');
  // the wire of a call leaves from the pin at the end of its row
  const gap = await page.evaluate(
    ([id, at]) => {
      const b = (window as unknown as { codeGraph: { layout: { boxes: Map<string, { x: number; y: number; w: number }> } } }).codeGraph.layout.boxes.get(id)!;
      return Math.hypot(at.from.x - (b.x + b.w), at.from.y - (b.y + at.y));
    },
    [route.id, { y: row.y, from: (await circuit(page)).wires.find((w) => w.id === row.wire)!.from }] as const,
  );
  expect(gap, 'distance from the row pin to the start of its wire').toBeLessThan(2);
  // a replay puts the values of the moment on the pins
  await page.keyboard.press('Escape');
  const lanes = (await page.locator('.tl-over').boundingBox())!;
  await page.mouse.click(lanes.x + lanes.width * 0.5, lanes.y + lanes.height - 6);
  await seen(page, (c) => blockOf(c, 'route')!.pins!.values.pkt).toMatch(/^@/);
  // the details of the block fold them again
  await clickOn(page, 'route');
  await expect(page.locator('.details [data-act=pins-toggle]')).toHaveText('⊟ Fold pins');
  await relayout(page, () => page.click('.details [data-act=pins-toggle]'));
  expect(await pinned()).toEqual([]);
});

test('change impact: what if a function were removed, and back', async ({ page }) => {
  await functionLevel(page);
  await clickOn(page, 'route');
  await page.click('.details [data-act=whatif]');
  const marked = (state: string) => seen(page, (c) => c.blocks.filter((b) => b.look.health === state).length, state);
  await marked('changed').toBe(1); // the block itself
  await marked('cut').toBeGreaterThan(0); // its callers
  await expect(page.locator('[data-role=changes]')).toBeVisible();
  await expect(page.locator('.details')).toContainText('net::Router::route');
  await expect(page.locator('.legend')).toContainText(/changed/);
  await page.click('.details [data-act=hide]');
  await marked('changed').toBe(0);
  expect((await circuit(page)).impact).toBe(false);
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
    const c = await circuit(page);
    expect(containerOf(c, 'd:cpp/router/src')).toBeTruthy();
    expect(blockOf(c, 'd:cpp/router/include/net')!.look.partial).toBe('dependency');
    // the folders with nothing read, together in one block
    const rest = blockOf(c, 'rest:')!;
    expect(rest.look.partial).toBe('skipped');
    expect(`${rest.title} ${rest.sub}`).toContain('3 more folders');
    expect(c.wires.filter((w) => w.look.kind === 'call').length).toBeGreaterThan(0);
  });

  test('a double-click analyzes a folder; a folder over the limit opens to pick one inside it', async ({ page }) => {
    await relayout(page, () => clickOn(page, { id: 'rest:' }, { double: true }));
    await clickOn(page, { id: 'd:compose/net-pair/src' }, { double: true });
    await expect.poll(() => asked(page)).toEqual([{ type: 'analyzePath', path: 'compose/net-pair/src' }]);
    await expect(page.locator('.notice')).toContainText('Analyzing compose/net-pair/src');
    await page.keyboard.press('Escape');
    await relayout(page, () => clickOn(page, { id: 'd:python' }, { double: true }));
    expect(containerOf(await circuit(page), 'd:python')).toBeTruthy();
    await expect(page.locator('.notice')).toContainText('more than are analyzed at once');
    expect(await asked(page)).toHaveLength(1);
  });

  test('the details of a folder not analyzed say so, with a button to analyze it', async ({ page }) => {
    await relayout(page, () => clickOn(page, { id: 'rest:' }, { double: true }));
    const details = page.locator('.details');
    await clickOn(page, { id: 'd:python' });
    await expect(details).toContainText('Not analyzed');
    await expect(details.locator('[data-act=analyze]'), '25 files, over the limit of 20').toBeDisabled();
    await clickOn(page, { id: 'd:compose/net-pair/src' });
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
  const folded = await circuit(page);
  expect(blockOf(folded, 'd:big')).toBeTruthy();
  expect(containerOf(folded, 'd:one')).toBeTruthy();
  // opened, it alone would be over the limit: the picture on screen stays
  await clickOn(page, { id: 'd:big' }, { double: true });
  await expect(page.locator('.notice')).toContainText('too many for one view');
  const same = await circuit(page);
  expect(blockOf(same, 'd:big')).toBeTruthy();
  expect(containerOf(same, 'd:big')).toBeUndefined();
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

  // as the extension posts them: the bytes arrive as an ArrayBuffer
  const post = (page: Page, ...sent: GraphSent[]) =>
    page.evaluate(
      (all) => {
        for (const { numbers, ...m } of all) window.postMessage({ ...m, bytes: Uint8Array.from(numbers).buffer }, '*');
      },
      sent.map(({ bytes, ...m }) => ({ type: 'graph', settings: SETTINGS, reason: m.base === undefined ? 'initial' : 'update', ...m, numbers: [...new Uint8Array(bytes!)] })),
    );
  const demo = (page: Page): Promise<CodeGraph> => page.evaluate(() => (window as unknown as { __CODE_GRAPH_DEMO__: { graph: CodeGraph } }).__CODE_GRAPH_DEMO__.graph);
  /** The graph once a function called by `main` was added at the end of its file. */
  const withFunction = (g: CodeGraph, name: string): CodeGraph => {
    const main = g.entities.find((e) => e.kind === 'function' && e.name === 'main')!;
    const line = 2 + Math.max(...g.entities.filter((e) => e.def?.file === main.def!.file).map((e) => e.def!.endLine));
    const added = { ...main, id: main.id + name, name, qname: name, def: { ...main.def!, line, endLine: line + 2 } };
    return {
      ...g,
      entities: [...g.entities, added],
      relations: [...g.relations, { kind: 'call', from: main.id, to: added.id, conf: 'exact', count: 1 }],
      stats: { ...g.stats, functions: g.stats.functions + 1 },
    };
  };
  const holds = (page: Page, name: string) => page.evaluate((n) => (window as unknown as { codeGraph: { staticGraph: CodeGraph } }).codeGraph.staticGraph.entities.some((e) => e.name === n), name);
  const askedForAll = (page: Page) => page.evaluate(() => (window as unknown as { __posted: { type: string }[] }).__posted.some((m) => m.type === 'needGraph'));

  test('the view shows the graph the change makes, and asks for the whole graph when it holds another', async ({ page }) => {
    const first = { seq: 1, graph: await demo(page) };
    await relayout(page, () => post(page, sendGraph(first)));
    const fns = first.graph.stats.functions;
    await expect(page.locator('.status')).toContainText(`${fns} functions`);
    const second = { seq: 2, graph: withFunction(first.graph, 'added_on_save') };
    const change = sendGraph(second, first);
    expect(change.base, 'a small change goes as what changed').toBe(1);
    await relayout(page, () => post(page, change));
    await expect(page.locator('.status')).toContainText(`${fns + 1} functions`);
    expect(await holds(page, 'added_on_save')).toBe(true);
    expect(await askedForAll(page)).toBe(false);
    // a change of a graph this view does not hold (it was reloaded in between): nothing changes, the whole graph is asked for
    await post(page, sendGraph({ seq: 8, graph: first.graph }, { seq: 7, graph: second.graph }));
    await expect.poll(() => askedForAll(page)).toBe(true);
    await expect(page.locator('.status')).toContainText(`${fns + 1} functions`);
    expect(await holds(page, 'added_on_save')).toBe(true);
  });

  test('graphs that come faster than they are taken in are taken in one after the other', async ({ page }) => {
    const names = ['first_save', 'second_save', 'third_save'];
    let last = { seq: 1, graph: await demo(page) };
    const fns = last.graph.stats.functions;
    const sent = [sendGraph(last)];
    for (const name of names) {
      const next = { seq: last.seq + 1, graph: withFunction(last.graph, name) };
      sent.push(sendGraph(next, last));
      last = next;
    }
    await relayout(page, () => post(page, ...sent));
    await expect(page.locator('.status')).toContainText(`${fns + names.length} functions`);
    for (const name of names) expect(await holds(page, name), name).toBe(true);
    expect(await askedForAll(page), 'each was the change of the one before').toBe(false);
  });

  test('a search being typed goes on while a file is saved', async ({ page }) => {
    const first = { seq: 1, graph: await demo(page) };
    await relayout(page, () => post(page, sendGraph(first)));
    const input = page.locator('.search input');
    await input.pressSequentially('added_on');
    await relayout(page, () => post(page, sendGraph({ seq: 2, graph: withFunction(first.graph, 'added_on_save') }, first)));
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('added_on');
    // and finds what the save brought
    await page.keyboard.type('_save');
    await expect(page.locator('.search .results')).toContainText('added_on_save');
    await page.keyboard.press('Enter');
    await settle(page);
    await expect(page.locator('.details')).toContainText('added_on_save');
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
  const standsFor = async (page: Page, entity: string) => ({ id: await page.evaluate((id) => (window as unknown as { codeGraph: { proj: { repOf(id: string): string } } }).codeGraph.proj.repOf(id), entity) });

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
    await clickOn(page, await standsFor(page, LOOKUP));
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
    await seen(page, (c) => c.hooks).toEqual({ block: 0, wire: 1 });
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
    const [lookup, main] = [await standsFor(page, LOOKUP), await standsFor(page, 'cc:main')];
    await seen(page, (c) => [blockOf(c, lookup.id)!.stopped, blockOf(c, main.id)!.stopped]).toEqual(['paused', 'held']);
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
    await seen(page, (c) => c.blocks.filter((b) => b.stopped).length).toBe(0);
  });

  test('no hooks where nothing can run: the demo page has no host', async ({ page }) => {
    await page.evaluate(([g, s]) => (window as unknown as { codeGraph: { loadDemo(g: unknown, s: unknown): void } }).codeGraph.loadDemo(g, s), [
      await page.evaluate(() => (window as unknown as { __CODE_GRAPH_DEMO__: { graph: CodeGraph } }).__CODE_GRAPH_DEMO__.graph),
      { ...SETTINGS, host: false },
    ] as const);
    await settle(page);
    await page.locator('[data-level="function"]').click();
    await settle(page);
    await clickOn(page, await standsFor(page, LOOKUP));
    await expect(page.locator('.details')).toBeVisible();
    await expect(page.locator('.details .hooks-sec')).toHaveCount(0);
  });
});
