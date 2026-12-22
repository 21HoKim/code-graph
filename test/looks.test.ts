/**
 * How the circuit is painted (src/webview/scene/looks.ts): what each state of a block, a container and a wire does to
 * its colours, widths and dashes, and which of two states wins. No browser: the same in Node.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { css, fade, mix, parseColor, type Color } from '../src/webview/scene/color';
import { badgePaint, blinkPaint, blockPaint, wirePaint, zonePaint, type BlockState } from '../src/webview/scene/looks';
import type { BlockLook, WireLook } from '../src/webview/scene/picture';
import type { ColorName, Theme } from '../src/webview/scene/theme';

/** A theme whose every colour is another one, so that a test can tell which was used. */
const names: ColorName[] = [];
const colors = new Proxy({} as Record<ColorName, Color>, {
  get(made, name: ColorName) {
    if (!made[name]) made[name] = [names.push(name), 100, 200, 1];
    return made[name];
  },
});
const theme: Theme = { colors, light: false, font: 'sans-serif', mono: 'monospace', still: false };
const block = (look: Partial<BlockLook> = {}, state: BlockState = {}, impact = false) => blockPaint({ kind: 'function', ...look }, state, impact, theme);
const wire = (look: Partial<WireLook> = {}, state: Parameters<typeof wirePaint>[1] = {}, { impact = false, heat = false } = {}) => wirePaint({ kind: 'call', ...look }, state, impact, heat, theme);

describe('colours', () => {
  it('are read as the browser writes them', () => {
    assert.deepEqual(parseColor('rgb(1, 2, 3)'), [1, 2, 3, 1]);
    assert.deepEqual(parseColor('rgba(1, 2, 3, 0.5)'), [1, 2, 3, 0.5]);
    assert.deepEqual(parseColor('color(srgb 1 0.5 0 / 0.25)'), [255, 127.5, 0, 0.25]);
    assert.deepEqual(parseColor('#fa0'), [255, 170, 0, 1]);
    assert.deepEqual(parseColor('#ffaa0080').map((v) => Math.round(v * 100) / 100), [255, 170, 0, 0.5]);
    assert.deepEqual(parseColor('something else'), [0, 0, 0, 0]);
  });

  it('are mixed as color-mix() mixes them, the see-through one counting less', () => {
    assert.deepEqual(mix([100, 0, 0, 1], 0.25, [0, 100, 0, 1]), [25, 75, 0, 1]);
    assert.deepEqual(mix([100, 0, 0, 0], 0.5, [0, 100, 0, 1]), [0, 100, 0, 0.5]);
    assert.equal(css(fade([10, 20, 30, 1], 0.4)), 'rgba(10,20,30,0.4)');
  });
});

describe('a wire', () => {
  const looks: Partial<WireLook>[] = [{}, { guess: true }, { state: 'cut' }, { state: 'dead' }, { run: 'ran' }, { run: 'observed' }, { run: 'cold' }, { heat: 5 }, { run: 'ran', heat: 5 }];

  it('outside of what is selected is dim, whatever else it shows', () => {
    for (const kind of ['call', 'spawn', 'inherit', 'net', 'include'] as const)
      for (const look of looks) {
        const p = wire({ kind, ...look }, { rest: true }, { heat: true });
        assert.ok(p.opacity <= 0.12, `${kind} ${JSON.stringify(look)}: ${p.opacity}`);
      }
    assert.ok(wire({ run: 'cold' }, { rest: true }).opacity < wire({}, { rest: true }).opacity, 'one the run did not use dimmer still');
  });

  it('that is part of it is bright, in the colour of a chosen thread', () => {
    assert.equal(wire({}, { lit: true }).opacity, 1);
    assert.equal(wire({ run: 'ran' }, { lit: true, solo: [9, 9, 9, 1] }).stroke, css([9, 9, 9, 1]));
  });

  it('is dashed for what is guessed, whole again where it is cut', () => {
    assert.deepEqual(wire().dash, []);
    assert.deepEqual(wire({ guess: true }).dash, [3, 5]);
    assert.deepEqual(wire({ guess: true, state: 'cut' }).dash, []);
    assert.equal(wire({ state: 'cut' }).stroke, css(colors.broken));
    assert.deepEqual(wire({ kind: 'net', guess: true }).dash, [7, 3], 'one to the outside keeps its own');
  });

  it('ends in a hollow head only where it is an inheritance', () => {
    assert.deepEqual([wire().wide, wire().headLine], [false, undefined]);
    assert.deepEqual([wire({ kind: 'inherit' }).wide, wire({ kind: 'inherit' }).headLine], [true, css(colors.inherit)]);
  });
});

describe('a block', () => {
  it('is dimmed by a selection it is not part of, by a run that did not use it, by impact that does not reach it', () => {
    assert.equal(block().opacity, 1);
    assert.equal(block({}, { dim: true }).opacity, 0.18);
    assert.equal(block({ run: 'cold' }).opacity, 0.42);
    assert.equal(block({}, {}, true).opacity, 0.3);
    assert.equal(block({ health: 'cut' }, {}, true).opacity, 1);
  });

  it('shows a run by its outline and fill, each in the thread’s colour', () => {
    const color: Color = [1, 2, 3, 1];
    const on = block({ run: 'ran' }, { live: { color, top: false } });
    const top = block({ run: 'ran' }, { live: { color, top: true } });
    assert.deepEqual([on.stroke, top.stroke], [css(color), css(color)]);
    assert.equal(on.fill, block().fill, 'on the stack: outlined');
    assert.notEqual(top.fill, block().fill, 'running its own code: filled');
    assert.ok(top.width > on.width);
  });

  it('that a hook stopped shows that over the run and the heat', () => {
    const p = block({ run: 'ran', heat: 5 }, { live: { color: [1, 2, 3, 1], top: true }, paused: 0.5 });
    assert.equal(p.stroke, css(colors.paused));
    assert.ok(p.glow);
  });

  it('blinks in the colour of the call and ends as it was', () => {
    const rest = block();
    const color: Color = [1, 2, 3, 1];
    assert.equal(blinkPaint(rest, color, 0, theme).stroke, css(color));
    const end = blinkPaint(rest, color, 1, theme);
    assert.deepEqual([end.stroke, end.fill, end.width], [rest.stroke, rest.fill, rest.width]);
  });
});

describe('a container', () => {
  it('lights its title bar under the pointer, not its outline', () => {
    const [still, over] = [zonePaint({ kind: 'class' }, {}, theme), zonePaint({ kind: 'class' }, { hover: true }, theme)];
    assert.notEqual(over.head, still.head);
    assert.deepEqual([over.stroke, over.fill], [still.stroke, still.fill]);
  });
});

describe('a badge', () => {
  it('that does something is outlined under the pointer', () => {
    assert.equal(badgePaint({ kind: 'plain' }, true, theme).stroke, css(colors.fg));
    assert.equal(badgePaint({ kind: 'err' }, false, theme).stroke, undefined);
  });
  it('of heat keeps its text readable on every level', () => {
    for (let level = 1; level <= 5; level++) assert.equal(badgePaint({ kind: 'heat', level }, false, theme).ink, level >= 4 ? '#fff' : '#1a0f05');
    assert.equal(badgePaint({ kind: 'heat', level: 5, waiting: true }, false, theme).ink, css(colors['wait-ink']));
  });
});
