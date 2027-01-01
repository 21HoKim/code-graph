/** A picture ready to be drawn: what all its drawings share, worked out once — paints, fonts, the paths of its wires. */
import { css } from './color';
import { Dashes } from './dashes';
import { badgePaint, blockPaint, wirePaint, zonePaint, type BadgePaint, type BlockPaint, type BlockState, type WirePaint, type ZonePaint } from './looks';
import { coversOf, type Badge, type Picture } from './picture';
import { contextOf, dot, newSurface, wholeSteps, type Ctx, type Surface, type View } from './surface';
import type { Theme } from './theme';
import { arrowOf, BEND, bendAt } from './wire';

/** The dots under everything are this far apart. */
export const GRID = 24;

export type Fonts = Record<'title' | 'address' | 'sub' | 'tag' | 'badge' | 'heat' | 'note' | 'fold' | 'small' | 'strong' | 'said' | 'more' | 'stop', string>;

function fontsOf({ font, mono }: Theme): Fonts {
  return {
    title: `600 12px ${font}`,
    address: `600 12px ${mono}`,
    sub: `10.5px ${mono}`,
    tag: `600 9px ${mono}`,
    badge: `600 9px ${font}`,
    heat: `700 9px ${font}`,
    note: `700 11px ${font}`,
    fold: `700 15px ${font}`,
    /** labels on wires, values, the count of calls inside */
    small: `10px ${mono}`,
    /** a callee's name and a value in a block with pins, and how often a run made a call */
    strong: `600 10.5px ${mono}`,
    said: `italic 10.5px ${mono}`,
    more: `italic 10px ${font}`,
    stop: `600 10px ${font}`,
  };
}

/** Values worked out on first use, by key. */
class Kept<V> {
  private byKey = new Map<string, V>();
  get(key: string, make: () => V): V {
    let v = this.byKey.get(key);
    if (v === undefined) this.byKey.set(key, (v = make()));
    return v;
  }
  get size(): number {
    return this.byKey.size;
  }
  clear(): void {
    this.byKey.clear();
  }
}

export class Prepared {
  readonly fonts: Fonts;
  /** what wires pass under (picture.ts `coversOf`) */
  readonly covers: Float32Array;
  /** x y x y of the two corners around each wire */
  readonly wireBounds: Float32Array;
  readonly bend: number;
  private blockPaints = new Kept<BlockPaint>();
  private zonePaints = new Kept<ZonePaint>();
  private wirePaints = new Kept<WirePaint>();
  private badges = new Kept<BadgePaint>();
  private lines: (Path2D | undefined)[] = [];
  private heads: (Path2D | undefined)[] = [];

  constructor(
    readonly pic: Picture,
    readonly theme: Theme,
  ) {
    this.fonts = fontsOf(theme);
    this.covers = coversOf(pic);
    this.bend = BEND[pic.style];
    this.wireBounds = boundsOf(pic.wires);
  }

  /** The paint of a block; `key`: the state, as a text of its own for each. */
  block(i: number, key: string, state: BlockState): BlockPaint {
    const look = this.pic.blocks[i].look;
    return this.blockPaints.get(look + key, () => blockPaint(this.pic.blockLooks[look], state, this.pic.impact, this.theme));
  }

  zone(i: number, dim: boolean, hover: boolean): ZonePaint {
    const look = this.pic.zones[i].look;
    return this.zonePaints.get(`${look}${dim ? 'd' : ''}${hover ? 'h' : ''}`, () => zonePaint(this.pic.zoneLooks[look], { dim, hover }, this.theme));
  }

  wire(i: number, key: string, state: Parameters<typeof wirePaint>[1], heat: boolean): WirePaint {
    const look = this.pic.wires.look[i];
    return this.wirePaints.get(`${look}${key}${heat ? 'h' : ''}`, () => wirePaint(this.pic.wireLooks[look], state, this.pic.impact, heat, this.theme));
  }

  badge(b: Badge, hover: boolean): BadgePaint {
    return this.badges.get(`${b.kind}${b.level ?? ''}${b.waiting ? 'w' : ''}${hover ? 'h' : ''}`, () => badgePaint(b, hover, this.theme));
  }

  /** The line of a wire, its corners rounded. */
  line(i: number): Path2D {
    return (this.lines[i] ??= roundedLine(this.pic.wires, i, this.bend));
  }

  /** The arrowhead at a wire's end: slim, or the wide hollow one of an inheritance. */
  head(i: number, wide: boolean): Path2D {
    return (this.heads[i] ??= arrowhead(this.pic.wires, i, wide));
  }

  /**
   * The dots of the grid as `v` shows them: a tile of as many dots as come out closest to whole pixels, stretched
   * the rest of the way, so that no dot is off by a part of a pixel at the far end of the view.
   */
  grid(ctx: Ctx, v: View): CanvasPattern {
    if (this.dots?.k !== v.k) {
      const step = GRID * v.k;
      const n = wholeSteps(step, Math.max(1, Math.ceil(48 / step)), 256 / step);
      const size = Math.round(n * step);
      const tile = newSurface(size, size);
      const g = contextOf(tile);
      const cell = size / n;
      const r = cell / GRID;
      const fg = this.theme.colors.fg;
      g.fillStyle = css([fg[0], fg[1], fg[2], fg[3] * 0.09]);
      g.beginPath();
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) dot(g, x * cell + r, y * cell + r, r);
      g.fill();
      this.dots = { k: v.k, pattern: ctx.createPattern(tile, 'repeat')!, scale: (n * step) / size };
    }
    const { pattern, scale } = this.dots;
    pattern.setTransform(new DOMMatrix([scale, 0, 0, scale, v.x, v.y]));
    return pattern;
  }
  private dots?: { k: number; pattern: CanvasPattern; scale: number };

  /** What draws the dashed wires of a look and a width (px of the world) at scale `k`. */
  dashes({ dash: [dash, gap], stroke, opacity }: WirePaint, width: number, k: number): Dashes {
    // a run gives every wire a width of its own: those within 5 % of each other, which no eye tells apart, are drawn alike
    const wide = 2 ** (Math.round(Math.log2(width) * 16) / 16) * k;
    // a slide shows many scales, one after another
    if (this.dashed.size > 200) this.dashed.clear();
    return this.dashed.get(`${k} ${dash} ${gap} ${wide} ${stroke} ${opacity}`, () => new Dashes({ dash: dash * k, gap: gap * k, width: wide, color: stroke, opacity }));
  }
  private dashed = new Kept<Dashes>();

  /** An empty canvas at least this large, for a layer drawn apart from the rest; given back when it is done with. */
  borrow(w: number, h: number): { canvas: Surface; ctx: Ctx } {
    const s = this.spare.pop();
    if (!s) {
      const canvas = newSurface(w, h);
      return { canvas, ctx: contextOf(canvas) };
    }
    const { canvas, ctx } = s;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    if (canvas.width < w || canvas.height < h) {
      canvas.width = Math.max(w, canvas.width);
      canvas.height = Math.max(h, canvas.height);
      ctx.textRendering = 'geometricPrecision';
    } else ctx.clearRect(0, 0, w, h);
    return s;
  }
  giveBack(s: { canvas: Surface; ctx: Ctx }): void {
    this.spare.push(s);
  }
  /** Lets go of the canvases kept for the next drawing. */
  drop(): void {
    this.spare = [];
    this.dashed.clear();
  }
  private spare: { canvas: Surface; ctx: Ctx }[] = [];
}

function boundsOf({ ids, start, points }: Picture['wires']): Float32Array {
  const out = new Float32Array(ids.length * 4);
  for (let i = 0; i < ids.length; i++) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let p = start[i] * 2; p < start[i + 1] * 2; p += 2) {
      x0 = Math.min(x0, points[p]);
      x1 = Math.max(x1, points[p]);
      y0 = Math.min(y0, points[p + 1]);
      y1 = Math.max(y1, points[p + 1]);
    }
    out.set([x0, y0, x1, y1], i * 4);
  }
  return out;
}

/** The line of a wire, its corners rounded. */
function roundedLine({ start, points }: Picture['wires'], i: number, r: number): Path2D {
  const path = new Path2D();
  const a = start[i] * 2;
  const z = start[i + 1] * 2 - 2;
  path.moveTo(points[a], points[a + 1]);
  for (let p = a + 2; p < z; p += 2) {
    const b = bendAt(points, p, r);
    if (b) {
      path.lineTo(b.ax, b.ay);
      path.quadraticCurveTo(points[p], points[p + 1], b.bx, b.by);
    } else path.lineTo(points[p], points[p + 1]);
  }
  path.lineTo(points[z], points[z + 1]);
  return path;
}

function arrowhead(wires: Picture['wires'], i: number, wide: boolean): Path2D {
  const [a, tip, b] = arrowOf(wires, i, wide);
  const path = new Path2D();
  path.moveTo(a.x, a.y);
  path.lineTo(tip.x, tip.y);
  path.lineTo(b.x, b.y);
  path.closePath();
  return path;
}
