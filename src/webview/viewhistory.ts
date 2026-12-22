/**
 * The way back. Every change of view keeps the view it leaves, and Back brings that view back as it was: the change
 * impact lens (a what-if or a comparison with git), the folder shown alone, the level, grouping and layout style, what is open and focused,
 * the selected block or wire, the panel on the right, the chosen thread and the camera.
 *
 * One mechanism for every view: the App methods that change the view are listed in `VIEW_CHANGES`, and each call
 * of one of them (the outermost, when one calls another) compares the view before and after it. When they differ,
 * the view before is kept. A new mode only has to add its method to the list, and its panel to `PanelKind` /
 * `showPanel`, to get a way back.
 *
 * Selecting another block or wire on the circuit is not a change of view (it would fill the history with clicks);
 * leaving one of the other panels (problems, change impact, heat, the run, a data trail) is.
 */
import type { ChangeSet } from '../core/analysis/impact';
import type { GroupMode, ViewKind } from './projection';
import type { LayoutStyle } from './layout/model';
import { esc } from './html';
import { t } from './i18n';
import type { App } from './main';

/** The panels on the right. `node` / `edge` / `trail` name what they show in `PanelRef.ref`. */
export type PanelKind = 'none' | 'node' | 'edge' | 'problems' | 'changes' | 'heat' | 'run' | 'trail';
export interface PanelRef {
  kind: PanelKind;
  ref?: string;
}

/** The change impact shown on the circuit. */
export type Lens = { kind: 'none' } | { kind: 'whatif'; id: string } | { kind: 'compare'; cs: ChangeSet };

export interface ViewSnapshot {
  lens: Lens;
  level: ViewKind;
  mode: GroupMode;
  /** The one folder shown alone (folderview.ts), or null for the whole workspace. */
  folder: string | null;
  style: LayoutStyle;
  expand: string[];
  collapse: string[];
  focus: { id: string; hops: number } | null;
  selected: string | null;
  edge: string | null;
  heat: boolean;
  panel: PanelRef;
  solo: number | null;
  camera: { x: number; y: number; k: number };
}

/** App methods that change the view: each call keeps the view it leaves (see the top of this file). */
export const VIEW_CHANGES = [
  'whatIf',
  'clearChanges',
  'setChanges',
  'setLevel',
  'setMode',
  'setFolder',
  'setStyle',
  'setFocus',
  'reveal',
  'showProblems',
  'showChanges',
  'showHeat',
  'setHeat',
  'showTraceSummary',
  'setFollow',
  'chooseThread',
  'setSolo',
] as const;

/** Methods that only select: kept in the history when they leave a panel other than a block's or a wire's. */
export const SELECTIONS = ['select', 'selectEdge'] as const;

/** Views kept at most; the oldest go first. */
const LIMIT = 50;

/** The kept views, oldest first, and whether a change of view is being watched or undone. */
export class ViewHistory {
  readonly stack: ViewSnapshot[] = [];
  /** Calls of view changes in progress: only the outermost keeps the view. */
  depth = 0;
  /** Back is bringing a view back: what it calls keeps nothing. */
  restoring = false;

  push(s: ViewSnapshot): void {
    const top = this.stack[this.stack.length - 1];
    if (top && viewKey(top) === viewKey(s)) return;
    this.stack.push(s);
    if (this.stack.length > LIMIT) this.stack.shift();
  }

  pop(): ViewSnapshot | undefined {
    return this.stack.pop();
  }

  clear(): void {
    this.stack.length = 0;
  }

  get size(): number {
    return this.stack.length;
  }
}

/** What makes two views the same (the camera aside: a pan is not a change of view). */
export function viewKey(s: ViewSnapshot): string {
  const lens = s.lens.kind === 'compare' ? { kind: 'compare', base: s.lens.cs.base, label: s.lens.cs.label } : s.lens;
  return JSON.stringify([lens, s.level, s.mode, s.folder, s.style, s.expand, s.collapse, s.focus, s.selected, s.edge, s.heat, s.panel, s.solo]);
}

const PLAIN_PANELS: ReadonlySet<PanelKind> = new Set(['none', 'node', 'edge']);

/** Only another block or wire selected, with nothing else changed. */
export function onlySelection(a: ViewSnapshot, b: ViewSnapshot): boolean {
  if (!PLAIN_PANELS.has(a.panel.kind) || !PLAIN_PANELS.has(b.panel.kind)) return false;
  const rest = (s: ViewSnapshot) => viewKey({ ...s, selected: null, edge: null, panel: { kind: 'none' } });
  return rest(a) === rest(b);
}

/** Wraps the methods that change the view (`VIEW_CHANGES`, `SELECTIONS`) of App's prototype. */
export function installHistory(proto: object): void {
  const p = proto as Record<string, (...args: unknown[]) => unknown>;
  for (const name of VIEW_CHANGES) {
    const f = p[name];
    p[name] = function (this: App, ...args: unknown[]) {
      return this.changeView(() => f.apply(this, args), false);
    };
  }
  for (const name of SELECTIONS) {
    const f = p[name];
    p[name] = function (this: App, ...args: unknown[]) {
      return this.changeView(() => f.apply(this, args), true);
    };
  }
}


/** A Back button for a panel's row of actions (shown while there is a view to go back to). */
export function backAction(): string {
  return `<button class="btn" data-act="back" title="${esc(t('backHint'))}">← ${esc(t('back'))}</button>`;
}
