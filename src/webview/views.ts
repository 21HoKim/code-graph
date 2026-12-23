/**
 * What the view shows: the tree of blocks made of a graph (tree.ts), and what of it is in the picture in each of the
 * states the view was in lately or may be in next (projection.ts, ahead.ts). Each is worked out once, in slices, and
 * kept, so that a level or a block come back to is there as it was; whoever asks for one that is being worked out goes
 * on with it.
 */
import type { CodeGraph } from '../core/analysis/model';
import { onceFor, Shared } from '../shared/slices';
import { partIn } from './folderscope';
import type { UIState } from './main';
import { fitted, type Projection } from './projection';
import { treeOf, type GroupMode, type Held, type ViewTree } from './tree';

/** What of a graph the view shows, and how its blocks are grouped. */
export interface Grouping {
  mode: GroupMode;
  /** The folder shown alone; null: all there is. */
  folder: string | null;
  /** Files: a source goes inside the header it implements. */
  pairSources: boolean;
}

export class Trees {
  /** What files held last, by their paths: in the next tree most of them hold the same. */
  private known: ReadonlyMap<string, Held> = new Map();

  /** The tree of a graph, kept for how that was last grouped; undefined when the folder holds nothing of it. */
  readonly of = onceFor(
    (g: CodeGraph, by: Grouping) => this.make(g, by),
    (a, b) => a.mode === b.mode && a.folder === b.folder && a.pairSources === b.pairSources,
  );

  private *make(g: CodeGraph, { mode, folder, pairSources }: Grouping): Generator<void, ViewTree | undefined> {
    const shown = folder === null ? g : yield* partIn(g, folder);
    if (!shown) return undefined;
    const { known } = this;
    const tree = yield* treeOf(shown, mode, { pairSources, known });
    // (of a folder alone: the other files still hold what they did)
    if (mode === 'files') this.known = folder === null ? tree.held : new Map([...known, ...tree.held]);
    return tree;
  }
}

/** All of the view's state that decides which blocks and wires it shows. */
type Asked = Pick<UIState, 'level' | 'expand' | 'collapse' | 'kinds' | 'minConf' | 'focus'>;

export interface Shown {
  proj: Projection;
  /** The containers folded so that the picture fits, in order, and what is open and closed with them. */
  folded: readonly string[];
  expand: ReadonlySet<string>;
  collapse: ReadonlySet<string>;
}

/** How much is kept of a tree, in blocks and wires: what was asked for longest ago goes first. */
const KEPT = 60_000;

/** The same for states that show the same. */
function keyOf({ level, expand, collapse, kinds, minConf, focus }: Asked): string {
  return JSON.stringify([level, minConf, focus?.id, focus?.hops, ...[expand, collapse, kinds].map((ids) => [...ids].sort())]);
}

/** What a state shows, and the block it was worked out for as the one just opened. */
type Kept = Shown & { opened?: string };
/** By state, what was asked for last at the end. */
type States = Map<string, Kept>;

export class Views {
  /** By tree, for the graph it is of. */
  private readonly kept = new WeakMap<ViewTree, { of: CodeGraph; states: States }>();
  /** What was begun last: one that nobody waits for any more is forgotten with the next. */
  private begun?: { states: States; key: string; opened?: string; made: Shared<Kept> };

  /**
   * What a state shows of a tree and its graph. A picture over the limit would freeze the panel: what is open folds,
   * from the inside out, before `opened` does (the block just opened or revealed).
   */
  *of(tree: ViewTree, graph: CodeGraph, asked: Asked, opened?: string): Generator<void, Shown> {
    const states = this.statesOf(tree, graph);
    const key = keyOf(asked);
    let shown = states.get(key);
    // (where all fits, it does not matter which block was opened last)
    if (!shown || (shown.folded.length && shown.opened !== opened)) {
      const { begun } = this;
      const work = begun?.states === states && begun.key === key && begun.opened === opened ? begun : { states, key, opened, made: new Shared(this.workOut(tree, graph, asked, opened)) };
      this.begun = work;
      shown = yield* work.made.get();
    }
    keep(states, key, shown);
    return shown;
  }

  private statesOf(tree: ViewTree, graph: CodeGraph): States {
    let known = this.kept.get(tree);
    if (known?.of !== graph) this.kept.set(tree, (known = { of: graph, states: new Map() }));
    return known.states;
  }

  private *workOut(tree: ViewTree, graph: CodeGraph, asked: Asked, opened: string | undefined): Generator<void, Kept> {
    const { level, minConf, focus } = asked;
    const o = { level, minConf, focus, expand: new Set(asked.expand), collapse: new Set(asked.collapse), kinds: new Set(asked.kinds) };
    const shown = { ...(yield* fitted(tree, graph, o, opened)), expand: o.expand, collapse: o.collapse, opened };
    // the state it leads to shows the same, and fits
    if (shown.folded.length) keep(this.statesOf(tree, graph), keyOf({ ...asked, expand: [...o.expand], collapse: [...o.collapse] }), { ...shown, folded: [] });
    return shown;
  }
}

function keep(states: States, key: string, shown: Kept): void {
  states.delete(key);
  states.set(key, shown);
  let all = 0;
  for (const { proj } of states.values()) all += proj.nodes.size + proj.edges.length;
  for (const [oldest, { proj }] of states) {
    if (all <= KEPT || oldest === key) return;
    states.delete(oldest);
    all -= proj.nodes.size + proj.edges.length;
  }
}
