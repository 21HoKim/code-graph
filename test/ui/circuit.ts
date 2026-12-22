/**
 * The circuit as the browser tests see it. It is drawn on a canvas (src/webview/scene/), so there are no elements to
 * look for: what is drawn, how it looks and what is lit or marked on it come from the view itself, clicks go to a
 * place on the screen (demo.mjs `clickOn`), and where it matters the pixels are looked at.
 */
import { expect, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { Badge, BlockLook, WireLook, ZoneLook } from '../../src/webview/scene/picture';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Shape {
  id: string;
  title: string;
  /** part of what is selected; everything is when nothing is */
  lit: boolean;
  /** on the page (px) */
  box: Box;
}

export interface Block extends Shape {
  sub: string;
  look: BlockLook;
  badges: Badge[];
  selected: boolean;
  /** reads / writes the member chosen in the class panel */
  reads: boolean;
  writes: boolean;
  /** on a thread's call stack */
  live: boolean;
  /** the block of a stopped thread: stopped by a hook, or held while another one is */
  stopped?: 'paused' | 'held';
  /** opened with its pins: their labels, its call rows, and a replay's values on them */
  pins?: { inputs: string[]; output?: string; rows: { text: string; wire: string; y: number }[]; values: Record<string, string> };
}

export interface Container extends Shape {
  look: ZoneLook;
}

export interface Wire {
  id: string;
  look: WireLook;
  width: number;
  lit: boolean;
  /** its first point (of the circuit's own coordinates, like `Block.world`) */
  from: { x: number; y: number };
}

export interface Circuit {
  blocks: Block[];
  containers: Container[];
  wires: Wire[];
  /** something is selected; `solo`: a thread, in its colour */
  selection: boolean;
  solo: boolean;
  heat: boolean;
  impact: boolean;
  /** dots of hooks, on blocks and on wires */
  hooks: { block: number; wire: number };
}

/** What is drawn now. */
export const circuit = (page: Page): Promise<Circuit> =>
  page.evaluate(() => {
    type SceneLike = import('../../src/webview/scene/scene').Scene;
    const { scene, stage } = (window as unknown as { codeGraph: { scene: SceneLike; stage: HTMLElement } }).codeGraph;
    const { state, camera, live, pinned } = scene;
    const { lit } = state;
    const pic = scene.pic!;
    const s = stage.getBoundingClientRect();
    const onPage = (boxes: Float32Array, i: number) => ({ x: boxes[i * 4] * camera.k + camera.x + s.left, y: boxes[i * 4 + 1] * camera.k + camera.y + s.top, w: boxes[i * 4 + 2] * camera.k, h: boxes[i * 4 + 3] * camera.k });
    return {
      blocks: pic.blocks.map((b, i) => {
        const stop = state.stops.find((x) => x.i === i);
        const values = pinned.find((v) => v.i === i);
        return {
          id: b.id,
          title: b.title,
          sub: b.sub,
          look: pic.blockLooks[b.look],
          badges: b.badges,
          lit: !lit || lit.nodes.has(b.id),
          selected: lit?.node === b.id,
          reads: !!lit?.reads?.has(b.id),
          writes: !!lit?.writes?.has(b.id),
          live: live.some((l) => l.i === i),
          stopped: stop && (stop.paused ? ('paused' as const) : ('held' as const)),
          pins: b.pins && {
            inputs: b.pins.inputs.map((x) => x.label),
            output: b.pins.output?.label,
            rows: b.pins.rows.map((r) => ({ text: r.parts.map((x) => x.text).join(''), wire: r.edge, y: r.y })),
            values: Object.fromEntries(values?.args ?? []),
          },
          box: onPage(pic.blockBoxes, i),
        };
      }),
      containers: pic.zones.map((z, i) => ({ id: z.id, title: z.title, look: pic.zoneLooks[z.look], lit: !lit || lit.nodes.has(z.id), box: onPage(pic.zoneBoxes, i) })),
      wires: pic.wires.ids.map((id, i) => ({
        id,
        look: pic.wireLooks[pic.wires.look[i]],
        width: pic.wires.width[i],
        lit: !lit || lit.edges.has(id),
        from: { x: pic.wires.points[pic.wires.start[i] * 2], y: pic.wires.points[pic.wires.start[i] * 2 + 1] },
      })),
      selection: !!lit,
      solo: !!lit?.solo,
      heat: state.heat,
      impact: pic.impact,
      hooks: { block: state.hooks.filter((h) => h.block !== undefined).length, wire: state.hooks.filter((h) => h.wire !== undefined).length },
    };
  });

/** Waits for something of the circuit to be as expected: `await seen(page, (c) => c.blocks.length, 'blocks').toBe(3)`. */
export const seen = <T>(page: Page, what: (c: Circuit) => T, message?: string) => expect.poll(async () => what(await circuit(page)), message);

/** A block by its title or id, as it is drawn now. */
export const blockOf = (c: Circuit, name: string): Block | undefined => c.blocks.find((b) => b.id === name) ?? c.blocks.find((b) => b.title === name);
export const containerOf = (c: Circuit, name: string): Container | undefined => c.containers.find((z) => z.id === name) ?? c.containers.find((z) => z.title === name);

export interface Pixels {
  width: number;
  height: number;
  /** RGBA bytes */
  data: Uint8Array;
}

/** What is on the circuit's canvas, all of it or in `box` (px of the page), once all of it is drawn. */
export async function pixels(page: Page, box?: Box): Promise<Pixels> {
  const { width, height, data } = await page.evaluate(async (b) => {
    type SceneLike = import('../../src/webview/scene/scene').Scene;
    const { scene, stage } = (window as unknown as { codeGraph: { scene: SceneLike; stage: HTMLElement } }).codeGraph;
    await scene.settled();
    const all = (await scene.pixels())!;
    const s = stage.getBoundingClientRect();
    const d = all.width / s.width;
    const [x, y, w, h] = b ? [(b.x - s.left) * d, (b.y - s.top) * d, b.w * d, b.h * d].map(Math.round) : [0, 0, all.width, all.height];
    const rows = Array.from({ length: h }, (_, i) => all.data.slice(((y + i) * all.width + x) * 4, ((y + i) * all.width + x + w) * 4));
    // as text: a list of millions of numbers takes half a minute to come over
    const url = await new Promise<string>((done) => {
      const read = new FileReader();
      read.onload = () => done(read.result as string);
      read.readAsDataURL(new Blob(rows));
    });
    return { width: w, height: h, data: url.slice(url.indexOf(',') + 1) };
  }, box);
  return { width, height, data: Buffer.from(data, 'base64') };
}

/** A part of the page as the screen shows it. */
export const onScreen = async (page: Page, clip: { x: number; y: number; width: number; height: number }): Promise<Pixels> => PNG.sync.read(await page.screenshot({ clip }));

/** How far two pictures of one size are apart: the mean and the largest difference of a colour value (0–255). */
export function apart(a: { data: ArrayLike<number> }, b: { data: ArrayLike<number> }): { mean: number; most: number } {
  expect(a.data.length).toBe(b.data.length);
  let sum = 0;
  let most = 0;
  for (let i = 0; i < a.data.length; i++) {
    const d = Math.abs(a.data[i] - b.data[i]);
    sum += d;
    most = Math.max(most, d);
  }
  return { mean: sum / Math.max(1, a.data.length), most };
}
