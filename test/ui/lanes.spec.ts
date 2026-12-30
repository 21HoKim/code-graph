/**
 * The swimlanes in a browser: the replay's timeline and the lanes of a run followed live. What their rows look like,
 * however many calls there are, is tested without one (test/lanes.test.ts).
 */
import { expect, test, type Page } from '@playwright/test';
import { openDemo } from './demo.mjs';

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  errors = await openDemo(page);
});

test.afterEach(() => {
  expect(errors, 'the view threw or logged an error').toEqual([]);
});

/** The lanes' measures, px (src/webview/lanes.ts, axis.ts). */
const NAME_W = 104;
const AXIS_H = 14;
const LANE = 32;
const ROW = 4;

const TIMELINE = '.timeline';
const LIVE = '.live-lanes';

/** The lanes in view: how large that is, how large their canvas, and what a band of it shows (`y0` to `y1`, px from the top). */
const lanes = (page: Page, of: string, y0 = 0, y1 = AXIS_H - 1) =>
  page.locator(`${of} .tl-body`).evaluate(
    (body, [top, bottom]) => {
      const canvas = body.querySelector('canvas')!;
      const [view, at] = [body.getBoundingClientRect(), canvas.getBoundingClientRect()];
      const k = canvas.width / at.width;
      const { data } = canvas.getContext('2d')!.getImageData(0, Math.round((view.y - at.y + top) * k), canvas.width, Math.round((bottom - top) * k));
      let picture = 7;
      for (const v of data) picture = (Math.imul(picture, 31) + v) | 0;
      return { x: view.x, y: view.y, width: view.width, height: view.height, scrolled: body.scrollTop, canvas: { width: canvas.width / k, height: canvas.height / k }, drawn: data.some((v) => v > 0), picture };
    },
    [y0, y1],
  );
/** Room for two lanes, so that there is something to scroll. */
const small = (page: Page, of: string) => page.locator(`${of} .tl-body`).evaluate((body) => ((body as HTMLElement).style.maxHeight = '78px'));
const scrollTo = async (page: Page, of: string, top: number) => {
  await page.locator(`${of} .tl-body`).evaluate((body, y) => (body.scrollTop = y), top);
  await page.waitForTimeout(100);
};

test.describe('the replay timeline’s lanes', () => {
  test('scroll under the time axis, on a canvas no larger than what is in view', async ({ page }) => {
    await small(page, TIMELINE);
    await page.waitForTimeout(100);
    const [axis, lane] = [await lanes(page, TIMELINE), await lanes(page, TIMELINE, AXIS_H, AXIS_H + LANE)];
    expect(axis.drawn && lane.drawn).toBe(true);
    expect(axis.canvas, 'however many threads there are').toEqual({ width: axis.width, height: axis.height });
    await scrollTo(page, TIMELINE, LANE + 8);
    const [axisNow, laneNow] = [await lanes(page, TIMELINE), await lanes(page, TIMELINE, AXIS_H, AXIS_H + LANE)];
    expect(axisNow.scrolled).toBe(LANE + 8);
    expect(axisNow.picture, 'the axis stays').toBe(axis.picture);
    expect(laneNow.picture, 'the lanes move').not.toBe(lane.picture);
  });

  test('name the call under the pointer and pick it with a click, scrolled or not', async ({ page }) => {
    await small(page, TIMELINE);
    // the longest call of the last thread
    const call = await page.evaluate(() => {
      const { trace } = (window as unknown as { codeGraph: { trace: { duration: number; tr: { fns: { name: string }[]; threads: { id: number }[]; spans: { t: number[]; end: number[]; th: number[]; fn: number[]; depth: number[] } } } } }).codeGraph;
      const { spans: s, threads, fns } = trace.tr;
      const lane = threads.length - 1;
      const its = s.t.map((_, i) => i).filter((i) => s.th[i] === threads[lane].id && s.depth[i] < 6);
      const [i] = its.sort((a, b) => s.depth[b] - s.depth[a] || s.end[b] - s.t[b] - (s.end[a] - s.t[a]));
      return { lane, at: (s.t[i] + s.end[i]) / 2 / trace.duration, depth: s.depth[i], name: fns[s.fn[i]].name.split(/\.|::/).pop()! };
    });
    expect(call.lane, 'a run of several threads').toBeGreaterThan(1);
    await scrollTo(page, TIMELINE, 10_000);
    const view = await lanes(page, TIMELINE);
    const x = view.x + NAME_W + call.at * (view.width - NAME_W - 8);
    const y = view.y + AXIS_H + call.lane * LANE + 6 + call.depth * ROW + 1.5 - view.scrolled;
    await page.mouse.move(x - 3, y);
    await page.mouse.move(x, y);
    await expect(page.locator(`${TIMELINE} .tooltip`)).toContainText(call.name);
    const time = await page.locator('.tl-time').innerText();
    await page.mouse.click(x, y);
    await expect(page.locator('.tl-time'), 'the replay is there').not.toHaveText(time);
    await expect(page.locator('.details'), 'and the call picked').toContainText(call.name);
  });

  test('pick a call where the playhead stands, but not at the end of a scrub', async ({ page }) => {
    // the outermost call of the last thread, where the playhead is put into the middle of it
    const call = await page.evaluate(() => {
      const view = (window as unknown as { codeGraph: { seek(t: number): void; trace: { duration: number; tr: { fns: { name: string }[]; threads: { id: number }[]; spans: { t: number[]; end: number[]; th: number[]; fn: number[]; depth: number[] } } } } }).codeGraph;
      const { spans: s, threads, fns } = view.trace.tr;
      const lane = threads.length - 1;
      const i = s.t.findIndex((_, k) => s.th[k] === threads[lane].id && s.depth[k] === 0);
      const at = (s.t[i] + s.end[i]) / 2;
      view.seek(at);
      return { lane, at: at / view.trace.duration, name: fns[s.fn[i]].name.split(/\.|::/).pop()! };
    });
    await scrollTo(page, TIMELINE, 10_000);
    const view = await lanes(page, TIMELINE);
    const x = view.x + NAME_W + call.at * (view.width - NAME_W - 8);
    const y = view.y + AXIS_H + call.lane * LANE + 6 + 1.5 - view.scrolled;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 30, y);
    await page.mouse.up();
    await expect(page.locator('.details'), 'the playhead was moved').toBeHidden();
    await page.mouse.click(x + 30, y);
    await expect(page.locator('.details')).toContainText(call.name);
  });
});

test.describe('a live run’s lanes', () => {
  const THREADS = 40;
  /** `n` updates of a run, four a second, from the `from`th on: every thread in the same two functions. */
  const follow = async (page: Page, n: number, from = 0) => {
    await page.evaluate(
      ([count, first, threads]) => {
        const app = (window as unknown as { codeGraph: { graph: { entities: { id: string; kind: string }[] }; applyLive(u: unknown): void } }).codeGraph;
        const fns = app.graph.entities.filter((e) => e.kind === 'function' || e.kind === 'method').slice(0, 2).map((e) => e.id);
        const all = Array.from({ length: threads }, (_, i) => ({ id: i + 1, name: `worker-${i + 1}` }));
        for (let i = first; i < first + count; i++)
          app.applyLive({ elapsedMs: i * 250, calls: i, threads: all, stacks: all.map(({ id }) => ({ th: id, fns })), edges: [], hot: [] });
      },
      [n, from, THREADS],
    );
    await page.waitForTimeout(100);
  };

  test('fill from the left, then follow now until they are dragged away from it', async ({ page }) => {
    await follow(page, 40);
    const now = page.locator('.ll-now');
    await expect(now).toBeHidden();
    const start = await lanes(page, LIVE, AXIS_H, AXIS_H + LANE);
    expect(start.drawn).toBe(true);
    expect(start.canvas, 'a canvas no larger than what is in view').toEqual({ width: start.width, height: start.height });
    await follow(page, 200, 40);
    const [x, y] = [start.x + start.width / 2, start.y + AXIS_H + LANE / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 200, y, { steps: 4 });
    await page.mouse.up();
    await expect(now, 'no longer at now').toBeVisible();
    const away = await lanes(page, LIVE);
    await follow(page, 8, 240);
    expect((await lanes(page, LIVE)).picture, 'and stays there as the run goes on').toBe(away.picture);
    await now.click();
    await expect(now).toBeHidden();
    expect((await lanes(page, LIVE)).picture).not.toBe(away.picture);
  });

  test('name the function a thread was in, and follow a thread whose name is clicked', async ({ page }) => {
    await follow(page, 60);
    await small(page, LIVE);
    await scrollTo(page, LIVE, 10 * LANE);
    const view = await lanes(page, LIVE);
    const y = view.y + AXIS_H + 2 + 1.5;
    await page.mouse.move(view.x + NAME_W + 60, y);
    await expect(page.locator(`${LIVE} .tooltip`)).toContainText('worker-11: ');
    const before = await lanes(page, LIVE, AXIS_H + LANE, AXIS_H + 2 * LANE);
    await page.mouse.click(view.x + 40, y);
    expect((await lanes(page, LIVE, AXIS_H + LANE, AXIS_H + 2 * LANE)).picture, 'the other lanes are dimmed').not.toBe(before.picture);
  });
});
