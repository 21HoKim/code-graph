/**
 * How much work the view does for what it shows, counted on a made-up screen (canvas.ts) with made-up programs
 * (made-up.ts): the same numbers on every machine, however fast it is. `npm run lint` holds each to the number in
 * scripts/lint/work.json (scripts/lint/work.mjs), so what became cheap stays cheap.
 *
 * Each is counted for a small, a large and a very large picture. What a frame shows costs what changed in it; a
 * number that grows with the picture where it did not before is the way every slowdown of the view began.
 */
import { Placer } from '../src/webview/layout/place';
import type { Engine } from '../src/webview/scene/engine';
import { PLAIN } from '../src/webview/scene/paint';
import type { Picture } from '../src/webview/scene/picture';
import { valueOf } from '../src/webview/scene/values';
import { fit, on, Screen, SCREEN } from './canvas';
import { elk } from './elk';
import { drawn, madeUp, measure, type Drawn, type Shape } from './made-up';

/** What was counted, by what was done. */
export type Counts = Record<string, number>;

const SIZES: Shape[] = [
  { folders: 2, files: 5, methods: 6 },
  { folders: 8, files: 15, methods: 6 },
  { folders: 16, files: 30, methods: 6 },
];

/** The counts of every picture, by its size. */
export function work(sizes = SIZES): Record<string, Counts> {
  const out = new Map<string, Counts>();
  for (const shape of sizes) {
    const { counts, program } = layingOut(shape);
    const { pic } = program;
    const screen = new Screen();
    const restore = screen.install();
    try {
      out.set(`${pic.blocks.length} blocks, ${pic.wires.ids.length} wires`, { ...counts, ...drawing(program, screen) });
    } finally {
      restore();
    }
  }
  return Object.fromEntries(out);
}

/** What it takes to lay the picture out (src/webview/layout/) with one file closed, and once more when that is opened. */
function layingOut(shape: Shape): { counts: Counts; program: Drawn } {
  const graph = madeUp(shape);
  const placer = new Placer(elk);
  const lay = (collapse: string[]) => {
    const before = { ...placer.work };
    const program = drawn(graph, 'function', { collapse }, placer);
    const { graphs, blocks, wires } = placer.work;
    return { program, graphs: graphs - before.graphs, held: blocks + wires - before.blocks - before.wires };
  };
  const closed = lay([graph.files[1].id]);
  const opened = lay([]);
  const counts = {
    'graphs ELK lays out for the picture': closed.graphs,
    'blocks and wires in them': closed.held,
    'graphs ELK lays out when a file is opened': opened.graphs,
    'blocks and wires in those': opened.held,
  };
  return { counts, program: opened.program };
}

/** What the engine draws (src/webview/scene/engine.ts). */
function drawing({ pic, proj }: Drawn, screen: Screen): Counts {
  const round = (n: number) => Math.round(n * 10) / 10;
  /** Shapes, texts and images drawn for `run`, `times` times, each. */
  const draws = (run: (i: number) => void, times = 1) => {
    screen.take();
    for (let i = 0; i < times; i++) run(i);
    return round(screen.take().draws / times);
  };
  const block = (i: number) => (i * 7) % pic.blocks.length;

  const whole = screen.showing(pic);
  const still = draws(() => {
    screen.now += 60_000;
    screen.still();
  });
  const selected = draws((i) => {
    const { id } = pic.blocks[block(i)];
    const wires = proj.edges.filter((e) => e.src === id || e.dst === id);
    whole.setState({ lit: { node: id, nodes: new Set([id, ...wires.flatMap((e) => [e.src, e.dst])]), edges: new Set(wires.map((e) => e.id)) } });
    screen.still();
  }, 5);
  const replayed = replay(screen.showing(pic), pic, screen);

  const near = on(pic, block(3));
  const part = screen.showing(pic, near);
  const over = draws((i) => {
    part.setOver(i % 2 ? {} : { block: block(3) });
    screen.still();
  }, 10);
  const panned = draws((i) => {
    part.setCamera({ ...near, x: near.x - i * 6, y: near.y - i * 4 });
    screen.frame();
  }, 10);

  const away = screen.showing(pic, near);
  const before = away.stats.painted;
  for (let i = 0; i <= 200; i++) {
    away.setCamera({ ...near, x: near.x - i * 8, y: near.y });
    screen.frame();
  }
  screen.still();
  const zoomed = screen.showing(pic);
  const { sheets } = zoomed.stats;
  for (let i = 1; i <= 20; i++) {
    const at = fit(pic);
    const k = at.k * 1.05 ** i;
    zoomed.setCamera({ k, x: SCREEN.w / 2 - (pic.width / 2) * k, y: SCREEN.h / 2 - (pic.height / 2) * k });
    screen.frame();
  }
  screen.still();

  // every wire dashed, as those between the files of a program that include each other are
  screen.showing({ ...pic, wireLooks: pic.wireLooks.map((l) => ({ ...l, kind: 'include' as const })) }).setCamera(near);
  screen.still();
  const { dashes } = screen.take();

  const sliding = screen.showing(pic);
  sliding.expect();
  screen.still();
  sliding.setPicture(shaken(pic), 2, PLAIN, fit(pic), { world: { sx: 1, sy: 1, tx: 0, ty: 0 }, maxMove: 1e9 });
  screen.take();
  const slid = screen.still();

  return {
    'things drawn in a minute with nothing to do': still,
    'things drawn in a step of a pan': panned,
    'things drawn when the pointer goes on or off a block': over,
    'things drawn in a frame of a replay': replayed.draws,
    'thousand pixels copied in a frame of a replay': replayed.copied,
    'things drawn when a block is selected': selected,
    'things drawn in a frame of a slide to another picture': round(screen.take().draws / slid.frames),
    'dashes outlined one by one on a screen of dashed wires': Math.round(dashes),
    'screens drawn for one screen panned across': round((away.stats.painted - before) / (SCREEN.w * SCREEN.h)),
    'times drawn anew in 20 steps of a zoom': zoomed.stats.sheets - sheets,
  };
}

/** The same picture with its blocks elsewhere, near where they were. */
function shaken(pic: Picture): Picture {
  return { ...pic, blockBoxes: pic.blockBoxes.map((v, q) => (q % 4 < 2 ? v + 40 * ((q >> 2) % 3) : v)) };
}

/** A second of a run played back: four threads, a call into a block in every frame, a value now and then. */
function replay(e: Engine, pic: Picture, screen: Screen): { draws: number; copied: number } {
  const frames = 60;
  screen.take();
  for (let f = 0; f < frames; f++) {
    e.setLive([0, 1, 2, 3].map((th) => ({ i: (th * 11 + (f >> 2)) % pic.blocks.length, color: '#5ce1ff', top: f % 2 === 0 })));
    e.blink((f * 7) % pic.blocks.length, '#ff9f43');
    if (f % 6 === 0) e.addValues([valueOf(f % pic.blocks.length, { text: 'v = 1', color: '#7ee787' }, measure)], false);
    screen.frame();
  }
  const { draws, copied } = screen.take();
  screen.still();
  return { draws: Math.round((draws / frames) * 10) / 10, copied: Math.round((copied / frames) * 10_000) / 10 };
}
