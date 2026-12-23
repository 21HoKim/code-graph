/**
 * What is put on the screen of a picture laid out: its blocks and wires with what is marked on them (problems or change
 * impact, a run, where that one's time went), and what flows along the wires. Worked out in slices while the picture
 * before is still there, so that putting it on the screen takes next to nothing.
 */
import type { Impact } from '../core/analysis/impact';
import type { CodeGraph } from '../core/analysis/model';
import type { HeatMetric } from '../core/runtime/heat';
import type { Health } from '../core/verify/health';
import { Shared } from '../shared/slices';
import { currentsOf, type Currents } from './currents';
import type { LayoutResult } from './layout/model';
import { buildHeatOverlay, buildImpactOverlay, buildOverlay, type HeatOverlay, type Overlay } from './overlay';
import type { Projection } from './projection';
import { coversOf, pictureOf, type Picture, type PictureInput } from './scene/picture';
import type { RuntimeMap, TraceModel } from './traceview';

/** What is shown, and how: all that decides what a layout is painted like. */
export interface Look extends Pick<PictureInput, 'style' | 'dir' | 'measure' | 'counts' | 'pinned'> {
  proj: Projection;
  graph: CodeGraph;
  /** The language of the texts (i18n.ts). */
  lang: string;
  /** What is broken, if that is shown, and what a change reaches, which goes before it. */
  health?: Health;
  impact?: Impact;
  run?: TraceModel;
  /** By what the blocks of a run glow, if they do. */
  heatBy?: HeatMetric;
}

export interface Painting {
  pic: Picture;
  currents: Currents;
  covers: Float32Array;
  overlay?: Overlay;
  run?: RuntimeMap;
  heat?: HeatOverlay;
}

function* painted(layout: LayoutResult, look: Look): Generator<void, Painting> {
  const { proj, graph, health, impact } = look;
  const overlay = impact ? yield* buildImpactOverlay(proj, impact) : health && (health.broken.size || health.affected.size) ? yield* buildOverlay(proj, graph, health) : undefined;
  const run = look.run && (yield* look.run.shownOn(proj, graph));
  yield;
  const time = look.heatBy && look.run?.heat;
  const heat = run && look.heatBy && time ? buildHeatOverlay(proj, time, look.heatBy, run.fnNode, (a, b) => run.edgeOf(a, b)) : undefined;
  yield;
  const pic = yield* pictureOf({ ...look, layout, overlay, runtime: run?.overlay, heat });
  return { pic, currents: currentsOf(proj, pic, overlay, run?.overlay), covers: coversOf(pic), overlay, run, heat };
}

export class Paintings {
  /** The one asked for last. */
  private last?: { layout: LayoutResult; look: Look; made: Shared<Painting> };

  /** How a layout looks: there at once when it was asked for just before, or is on the screen as it is. */
  of(layout: LayoutResult, look: Look): Generator<void, Painting> {
    const { last } = this;
    const same = last?.layout === layout && (Object.keys(look) as (keyof Look)[]).every((k) => last.look[k] === look[k]);
    this.last = same ? last : { layout, look, made: new Shared(painted(layout, look)) };
    return this.last.made.get();
  }
}
