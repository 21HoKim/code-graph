/**
 * What the circuit's engine draws, and how much of it (src/webview/scene/engine.ts), on a canvas that counts
 * (test/canvas.ts): a frame costs what changed in it, not what the picture has. Every slowdown of the view so far
 * came from work that grew with the picture, so each kind of frame is tried on a small and on a large one.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { PLAIN } from '../src/webview/scene/paint';
import type { Picture } from '../src/webview/scene/picture';
import { valueOf } from '../src/webview/scene/values';
import { fit, on, Screen, SCREEN, theme } from './canvas';
import { drawn, madeUp, measure } from './made-up';

let small: Picture;
let large: Picture;
let opened: Picture;
let restore: () => void;
let screen: Screen;
before(() => {
  small = drawn(madeUp({ folders: 2, files: 5, methods: 6 }), 'function').pic;
  const graph = madeUp({ folders: 8, files: 10, methods: 6 });
  opened = drawn(graph, 'function').pic;
  large = drawn(graph, 'function', { collapse: ['f:src/part0/Unit0_1.cpp'] }).pic;
});
beforeEach(() => {
  restore?.();
  screen = new Screen();
  restore = screen.install();
});
after(() => restore());

describe('a frame', () => {
  it('is not drawn when nothing changed', () => {
    for (const pic of [small, large]) {
      const e = screen.showing(pic);
      const { frames } = e.stats;
      assert.equal(screen.waiting, false);
      screen.now += 60_000;
      screen.still();
      e.setCamera(fit(pic));
      e.setLive([]);
      assert.equal(screen.waiting, false, 'told again what it knows');
      assert.equal(e.stats.frames, frames);
    }
  });

  it('of a pan draws nothing: the page moves what is drawn; of what comes into view, a strip now and then', () => {
    for (const pic of [small, large]) {
      const at = on(pic, 0);
      const e = screen.showing(pic, at);
      const { painted } = e.stats;
      const pan = (x: number, y: number) => {
        e.setCamera({ ...at, x: at.x + x, y: at.y + y });
        screen.frame();
        return screen.take().draws;
      };
      for (let i = 1; i <= 10; i++) assert.equal(pan(i * 6, i * 4), 0);
      // on and on, past the room around the screen: 1,200 px to the side, 800 down
      for (let i = 10; i <= 200; i++) pan(i * 6, i * 4);
      screen.still();
      const drawn = (e.stats.painted - painted) / (SCREEN.w * SCREEN.h);
      assert.ok(drawn > 1 && drawn < 2.4, `${drawn.toFixed(2)} times the screen drawn, for as much that came into view`);
      const { t, i, no } = e.told.at(-1)!;
      assert.deepEqual([t, no], ['front', 1]);
      assert.ok(e.told.length > 6 && e.told.every((n, j) => !j || n.t !== 'front' || n.i !== e.told[j - 1].i), 'the two fronts take turns');
      assert.ok(i === 0 || i === 1);
    }
  });

  it('with the pointer on another block draws that place again', () => {
    const cost: number[] = [];
    for (const pic of [small, large]) {
      const e = screen.showing(pic, on(pic, 7));
      const { full, sheets } = e.stats;
      e.setOver({ block: 7 });
      screen.still();
      cost.push(screen.take().draws);
      e.setOver({});
      screen.still();
      cost.push(screen.take().draws);
      assert.deepEqual([e.stats.full, e.stats.sheets], [full, sheets], 'neither the screen nor the sheet drawn again');
    }
    for (const c of cost) assert.ok(c > 0 && c < 120, `${cost.join(', ')} things drawn`);
  });

  it('of a run costs what the run does in it, not what the picture has', () => {
    const cost = [small, large].map((pic) => {
      const e = screen.showing(pic);
      const { full, sheets } = e.stats;
      let most = 0;
      for (let f = 0; f < 60; f++) {
        // four threads, each deeper in or back out of its calls; a call into a block; a value now and then
        e.setLive([0, 1, 2, 3].map((th) => ({ i: (th * 11 + (f >> 2)) % pic.blocks.length, color: '#5ce1ff', top: f % 2 === 0 })));
        e.blink((f * 7) % pic.blocks.length, '#ff9f43');
        if (f % 6 === 0) e.addValues([valueOf(f % pic.blocks.length, { text: 'v = 1', color: '#7ee787' }, measure)], false);
        const ms = screen.frame();
        assert.ok(ms < 8, `${ms.toFixed(1)} ms for a frame`);
        most = Math.max(most, screen.take().draws);
      }
      assert.deepEqual([e.stats.full, e.stats.sheets], [full, sheets], 'only the places of the blocks that changed');
      screen.still();
      return most;
    });
    assert.ok(cost[1] < cost[0] * 1.5, `${cost[0]} things drawn at most in the small picture, ${cost[1]} in the large one`);
  });
});

describe('the picture', () => {
  it('is drawn anew a few milliseconds at a time, with frames in between', () => {
    const e = screen.showing(large);
    const { sheets } = e.stats;
    e.setState({ lit: { nodes: new Set(), edges: new Set() } });
    const { longest, frames } = screen.still();
    const w = screen.take();
    assert.equal(e.stats.sheets, sheets + 1);
    assert.ok(w.draws > 3000, `${w.draws} things drawn`);
    assert.ok(frames > 2 && longest < 40, `${frames} frames, the longest ${longest.toFixed(1)} ms`);
  });

  it('marks the block selected at once, before the rest is dimmed', () => {
    const e = screen.showing(large);
    const { sheets, full } = e.stats;
    e.setState({ lit: { node: large.blocks[9].id, nodes: new Set([large.blocks[9].id]), edges: new Set() } });
    screen.frame();
    // (what is drawn of the sheet in this frame is not on the screen yet)
    assert.deepEqual([e.stats.sheets, e.stats.full], [sheets, full]);
    assert.ok(screen.take().copied > 0, 'its place on the screen drawn again');
    screen.still();
    assert.equal(e.stats.full, full + 1, 'then all of it, once');
  });

  it('is drawn once more after a zoom, sharp, however many steps the zoom took', () => {
    const e = screen.showing(large);
    const at = fit(large);
    const { sheets } = e.stats;
    // a wheel turned quickly: a step in every frame
    for (let i = 1; i <= 20; i++) {
      const k = at.k * 1.05 ** i;
      e.setCamera({ k, x: SCREEN.w / 2 - (large.width / 2) * k, y: SCREEN.h / 2 - (large.height / 2) * k });
      const ms = screen.frame();
      assert.ok(ms < 30, `${ms.toFixed(1)} ms for a step`);
    }
    screen.still();
    assert.ok(e.stats.sheets - sheets <= 22, `${e.stats.sheets - sheets} sheets for twenty steps`);
  });

  it('stays when the screen gets smaller, as when the details open beside it, and as large as before again', () => {
    const e = screen.showing(large, on(large, 20));
    const { sheets, painted } = e.stats;
    for (const w of [SCREEN.w - 320, SCREEN.w]) {
      e.setSize(w, SCREEN.h, 1);
      screen.still();
      assert.deepEqual([e.stats.sheets, e.stats.painted], [sheets, painted], `${w} px wide`);
    }
  });

  it('takes the place of the one before when a block is selected and the details open, whichever is told first', () => {
    const select = (e: ReturnType<Screen['showing']>) => e.setState({ lit: { node: large.blocks[9].id, nodes: new Set([large.blocks[9].id]), edges: new Set() } });
    const smaller = (e: ReturnType<Screen['showing']>) => e.setSize(SCREEN.w - 320, SCREEN.h, 1);
    for (const both of [[select, smaller], [smaller, select]]) {
      const e = screen.showing(large);
      const { sheets } = e.stats;
      const told = e.told.length;
      for (const one of both) {
        one(e);
        screen.frame();
      }
      screen.still();
      assert.equal(e.stats.sheets, sheets + 1);
      assert.deepEqual(e.told.slice(told).filter((n) => n.t === 'front'), [], 'no other canvas to wait for');
    }
  });

  it('is drawn only where it comes into view when the screen gets larger', () => {
    const e = screen.showing(large, on(large, 20));
    const { painted } = e.stats;
    e.setSize(SCREEN.w + 320, SCREEN.h, 1);
    screen.still();
    const share = (e.stats.painted - painted) / (SCREEN.w * SCREEN.h);
    assert.ok(share > 0.2 && share < 0.4, `${share.toFixed(2)} times the screen drawn, for a fifth more of it`);
  });

  it('draws less the less of it is on the screen', () => {
    const [all, part] = [fit(large), on(large, 20)].map((camera) => {
      const e = screen.showing(large, camera);
      const { sheets } = e.stats;
      e.setState({ heat: true });
      while (e.stats.sheets === sheets) screen.frame();
      return screen.take().draws;
    });
    assert.ok(part < all / 3, `${part} things drawn of ${all}`);
  });
});

describe('from one picture to the next', () => {
  const start = { world: { sx: 1, sy: 1, tx: 0, ty: 0 }, maxMove: 1e9 };

  it('slides in steady frames and ends', () => {
    const e = screen.showing(large);
    e.expect();
    for (let i = 0; i < 6; i++) screen.frame();
    e.setPicture(opened, 2, PLAIN, fit(large), start);
    const first = screen.frame();
    let longest = 0;
    let frames = 0;
    while (screen.waiting && frames < 200) {
      longest = Math.max(longest, screen.frame());
      frames++;
    }
    assert.ok(frames > 20 && frames < 60, `${frames} frames`);
    assert.ok(longest < 16, `${longest.toFixed(1)} ms for the longest (the first, which draws the picture: ${first.toFixed(1)})`);
  });

  it('is there at once for someone who asked for no motion', () => {
    const e = screen.showing(large, fit(large), { ...theme, still: true });
    e.expect();
    const { frames } = e.stats;
    e.setPicture(opened, 2, PLAIN, fit(large), start);
    screen.still();
    assert.ok(e.stats.frames - frames < 12, `${e.stats.frames - frames} frames`);
  });

  it('keeps nothing of a run', () => {
    const e = screen.showing(small);
    e.setLive([{ i: 3, color: '#fff', top: true }]);
    e.blink(4, '#fff');
    e.setPicture(small, 2, PLAIN, fit(small));
    screen.still();
    const { frames } = e.stats;
    screen.take();
    e.setLive([]);
    assert.equal(screen.waiting, false);
    assert.equal(e.stats.frames, frames);
  });
});

describe('what goes by itself', () => {
  it('a blink and a value are gone after a while, and no frame is drawn after them', () => {
    const e = screen.showing(small);
    e.blink(2, '#fff');
    e.addValues([valueOf(2, { text: 'v', color: '#fff' }, measure)], false);
    const t0 = screen.now;
    screen.still();
    const took = screen.now - t0;
    assert.ok(took > 1500 && took < 3600, `${Math.round(took)} ms`);
    assert.equal(screen.waiting, false);
  });

  it('a value of a paused replay stays, without a frame', () => {
    const e = screen.showing(small);
    e.addValues([valueOf(2, { text: 'v', color: '#fff' }, measure)], true);
    screen.still();
    assert.equal(screen.waiting, false);
    e.clearValues();
    assert.equal(screen.waiting, true);
    screen.still();
  });

  it('says when everything asked for is on the screen', async () => {
    const e = screen.showing(small);
    e.setState({ heat: true });
    let done = false;
    void e.settled().then(() => (done = true));
    await Promise.resolve();
    assert.equal(done, false);
    screen.still();
    await Promise.resolve();
    assert.equal(done, true);
  });
});
