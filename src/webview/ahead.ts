/**
 * What may be asked for next is worked out ahead, while the page has nothing else to do: the pictures of the other
 * levels and of the block the pointer is on, opened or closed (laid out in the worker, layout/layouts.ts), then what the
 * details of a class tell of its uses. So most changes of view start moving at once, however large the picture they
 * lead to, and no work done ahead is in the way of what is asked for.
 */
import type { CodeGraph } from '../core/analysis/model';
import { inSlices, whenIdle } from './giveway';
import type { NamedSheet } from './layout/sheet';
import type { App, UIState } from './main';
import { usesReady } from './members';
import { overLimit } from './projection';
import type { ViewTree } from './tree';

/** How long the pointer is on a block (ms) before it may be meant, and how long a new picture is looked at first. */
const MEANT_MS = 60;
const REST_MS = 700;

export class Ahead {
  /** The block under the pointer, and the picture a click on it leads to. */
  private under = '';
  private block?: NamedSheet;
  /** The pictures of the other levels, as far as they are known. */
  private levels: NamedSheet[] = [];
  private meant = 0;
  private rest = 0;
  /** Counts the pictures shown: what was begun for one before stops. */
  private turn = 0;

  constructor(private readonly app: App) {}

  /** Another picture is on the screen. */
  shown(): void {
    const { tree, graph, liveBar } = this.app;
    const turn = ++this.turn;
    this.levels = [];
    this.over('');
    this.ask();
    clearTimeout(this.rest);
    // a run in progress may add to the code at any moment, and everything would be laid out again
    if (!tree || !graph || liveBar) return;
    this.rest = window.setTimeout(() => void this.next(tree, graph, () => turn === this.turn), REST_MS);
  }

  private async next(tree: ViewTree, graph: CodeGraph, wanted: () => boolean): Promise<void> {
    const { app } = this;
    const { state } = app;
    for (const level of app.levels()) {
      if (!wanted()) return;
      if (level === state.level && !state.expand.length && !state.collapse.length) continue;
      const sheet = await whenIdle(this.sheet(tree, graph, { ...state, level, expand: [], collapse: [] }), wanted);
      if (!sheet) continue;
      this.levels.push(sheet);
      this.ask();
    }
    await whenIdle(usesReady(graph), wanted);
  }

  /** The pointer is on block `id`, or on none (''). */
  over(id: string): void {
    if (id === this.under) return;
    this.under = id;
    this.block = undefined;
    clearTimeout(this.meant);
    if (id) this.meant = window.setTimeout(() => void this.lookInto(id), MEANT_MS);
  }

  private async lookInto(id: string): Promise<void> {
    const { app } = this;
    const { tree, graph } = app;
    const n = app.proj?.nodes.get(id);
    if (!tree || !graph || !n?.t.children.length) return;
    const wanted = () => id === this.under && tree === app.tree;
    const sheet = await inSlices(this.sheet(tree, graph, { ...app.state, ...app.toggled(n) }, n.container ? undefined : id), wanted);
    if (!sheet || !wanted()) return;
    this.block = sheet;
    this.ask();
  }

  /** The sheet of what a state shows (`opened`: the block it opens); none when that is too large to be shown. */
  private *sheet(tree: ViewTree, graph: CodeGraph, s: UIState, opened?: string): Generator<void, NamedSheet | undefined> {
    const { proj } = yield* this.app.views.of(tree, graph, s, opened);
    return overLimit(proj) ? undefined : (yield* this.app.sheet(proj, s.level)).named;
  }

  private ask(): void {
    this.app.layouts.ahead(this.block ? [this.block, ...this.levels] : this.levels);
  }
}
