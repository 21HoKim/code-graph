/**
 * What may be asked for next is laid out ahead (layout/layouts.ts), in the worker and while the view rests: the block
 * the pointer is on, opened or closed, and the other levels. So most changes of view start moving at once, however
 * large the picture they lead to.
 */
import type { NamedSheet } from './layout/sheet';
import type { App, UIState } from './main';
import { overLimit } from './projection';

/** How long the pointer is on a block (ms) before it may be meant, and how long a new picture is looked at first. */
const MEANT_MS = 60;
const REST_MS = 700;

/** Does something short once the page has nothing else to do. */
function whenIdle(todo: () => void): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(todo);
  else setTimeout(todo, 50);
}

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
    const { app } = this;
    const { state } = app;
    const turn = ++this.turn;
    this.levels = [];
    this.over('');
    this.ask();
    clearTimeout(this.rest);
    // a run in progress may add to the code at any moment, and everything would be laid out again
    if (app.liveBar) return;
    const left = app.levels().filter((l) => l !== state.level || state.expand.length > 0 || state.collapse.length > 0);
    const next = () => {
      const level = turn === this.turn ? left.shift() : undefined;
      if (level === undefined) return;
      const sheet = this.sheet({ ...state, level, expand: [], collapse: [] });
      if (sheet) this.levels.push(sheet);
      this.ask();
      whenIdle(next);
    };
    this.rest = window.setTimeout(() => whenIdle(next), REST_MS);
  }

  /** The pointer is on block `id`, or on none (''). */
  over(id: string): void {
    if (id === this.under) return;
    const { app } = this;
    this.under = id;
    this.block = undefined;
    clearTimeout(this.meant);
    if (!id) return;
    this.meant = window.setTimeout(() => {
      const n = app.proj?.nodes.get(id);
      if (!n?.t.children.length) return;
      this.block = this.sheet({ ...app.state, ...app.toggled(n) }, n.container ? undefined : id);
      this.ask();
    }, MEANT_MS);
  }

  /** The sheet of what a state shows (`opened`: the block it opens); none when that is too large to be shown. */
  private sheet(s: UIState, opened?: string): NamedSheet | undefined {
    const { app } = this;
    if (!app.tree || !app.graph) return undefined;
    const { proj } = app.projected(app.tree, app.graph, s, opened);
    return overLimit(proj) ? undefined : app.sheet(proj, s.level).named;
  }

  private ask(): void {
    this.app.layouts.ahead(this.block ? [this.block, ...this.levels] : this.levels);
  }
}
