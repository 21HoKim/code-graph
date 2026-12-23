/**
 * What the view shows in each of the states it was in lately or may be in next (ahead.ts): worked out once
 * (projection.ts) and kept, so that a level or a block come back to is there as it was.
 */
import type { CodeGraph } from '../core/analysis/model';
import type { UIState } from './main';
import { foldToFit, type Projection, type ViewTree } from './projection';

/** All of the view's state that decides which blocks and wires it shows. */
type Asked = Pick<UIState, 'level' | 'expand' | 'collapse' | 'kinds' | 'minConf' | 'focus'>;

export interface Shown {
  proj: Projection;
  /** The containers folded so that the picture fits, in order, and what is open and closed with them. */
  folded: readonly string[];
  expand: ReadonlySet<string>;
  collapse: ReadonlySet<string>;
}

/** How much is kept, in blocks and wires: what was asked for longest ago goes first. */
const KEPT = 60_000;

/** The same for states that show the same. */
function keyOf({ level, expand, collapse, kinds, minConf, focus }: Asked): string {
  return JSON.stringify([level, minConf, focus?.id, focus?.hops, ...[expand, collapse, kinds].map((ids) => [...ids].sort())]);
}

export class Views {
  /** What is kept is of this tree and graph. */
  private tree?: ViewTree;
  private graph?: CodeGraph;
  /** By state, what was asked for last at the end; `opened`: the block it was worked out for as the one just opened. */
  private readonly kept = new Map<string, Shown & { opened?: string }>();

  /**
   * What a state shows. A picture over the limit would freeze the panel: what is open folds, from the inside out,
   * before `opened` does (the block just opened or revealed).
   */
  of(tree: ViewTree, graph: CodeGraph, asked: Asked, opened?: string): Shown {
    if (tree !== this.tree || graph !== this.graph) {
      this.kept.clear();
      [this.tree, this.graph] = [tree, graph];
    }
    const key = keyOf(asked);
    let shown = this.kept.get(key);
    // (where all fits, it does not matter which block was opened last)
    if (!shown || (shown.folded.length && shown.opened !== opened)) {
      const { level, minConf, focus } = asked;
      const o = { level, minConf, focus, expand: new Set(asked.expand), collapse: new Set(asked.collapse), kinds: new Set(asked.kinds) };
      shown = { ...foldToFit(tree, graph, o, opened), expand: o.expand, collapse: o.collapse, opened };
      // the state it leads to shows the same, and fits
      if (shown.folded.length) this.keep(keyOf({ ...asked, expand: [...o.expand], collapse: [...o.collapse] }), { ...shown, folded: [] });
    }
    this.keep(key, shown);
    return shown;
  }

  private keep(key: string, shown: Shown & { opened?: string }): void {
    this.kept.delete(key);
    this.kept.set(key, shown);
    let all = 0;
    for (const { proj } of this.kept.values()) all += proj.nodes.size + proj.edges.length;
    for (const [oldest, { proj }] of this.kept) {
      if (all <= KEPT || oldest === key) return;
      this.kept.delete(oldest);
      all -= proj.nodes.size + proj.edges.length;
    }
  }
}
