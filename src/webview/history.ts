/**
 * The way back, as App methods: what the view is now (`snapshotView`), a change of view that keeps the view it leaves
 * (`changeView`), and Back (`goBack`), which brings that view back. The history itself and the list of methods that
 * change the view are in viewhistory.ts.
 */
import { api } from './common';
import { inSlices } from './giveway';
import { t } from './i18n';
import type { App } from './main';
import { viewKey, onlySelection, type Lens, type PanelKind, type PanelRef, type ViewSnapshot } from './viewhistory';

/** The view on screen now. */
export function snapshotView(this: App): ViewSnapshot {
  const s = this.state;
  const lens: Lens = this.changes?.whatIf && this.whatIfId ? { kind: 'whatif', id: this.whatIfId } : this.changes && !this.changes.whatIf ? { kind: 'compare', cs: this.changes } : { kind: 'none' };
  const d = this.details;
  const panel: PanelRef = d.hidden ? { kind: 'none' } : { kind: (d.dataset.panel as PanelKind) || 'none', ...(d.dataset.ref ? { ref: d.dataset.ref } : {}) };
  return {
    lens,
    level: s.level,
    mode: s.mode,
    folder: s.folder ?? null,
    style: s.style,
    expand: [...s.expand],
    collapse: [...s.collapse],
    focus: s.focus ? { ...s.focus } : null,
    selected: s.selected,
    edge: this.selectedEdge,
    heat: !!s.heat,
    panel,
    solo: this.soloThread,
    camera: { x: this.vp.x, y: this.vp.y, k: this.vp.k },
  };
}

/**
 * Runs a change of view (`fn`), keeping the view it leaves when the view changed. `selection`: `fn` only selects, so
 * another block or wire in place of the one before is not kept. What `fn` does after its first await is not watched.
 */
export function changeView<R>(this: App, fn: () => R, selection: boolean): R {
  const h = this.history;
  if (h.restoring || h.depth > 0) return fn();
  const before = this.snapshotView();
  h.depth++;
  try {
    return fn();
  } finally {
    h.depth--;
    const after = this.snapshotView();
    if (viewKey(before) !== viewKey(after) && !(selection && onlySelection(before, after))) {
      h.push(before);
      this.updateBackUi();
    }
  }
}

/** Back: the view before the last change of view, as it was. */
export async function goBack(this: App): Promise<void> {
  const h = this.history;
  if (h.restoring) return;
  const s = h.pop();
  if (!s) return;
  h.restoring = true;
  try {
    await this.restoreView(s);
  } finally {
    h.restoring = false;
    this.updateBackUi();
  }
}

export async function restoreView(this: App, s: ViewSnapshot): Promise<void> {
  // the lens first: the panels below show what it shows
  const cur = this.changes;
  if (s.lens.kind === 'whatif') {
    if (!cur?.whatIf || this.whatIfId !== s.lens.id) this.whatIf(s.lens.id);
  } else if (s.lens.kind === 'compare') {
    if (!cur || cur.whatIf || cur.base !== s.lens.cs.base || cur.label !== s.lens.cs.label) {
      this.whatIfId = undefined;
      this.setChanges(s.lens.cs);
      // the host compares again, and keeps the comparison up to date after each save
      if (this.settings?.host !== false) api.postMessage({ type: 'changes', resume: true });
    }
  } else if (cur) this.clearChanges();

  const st = this.state;
  const regroup = st.mode !== s.mode || (st.folder ?? null) !== s.folder;
  if (regroup && this.graph) await inSlices(this.ready(this.graph, { mode: s.mode, folder: s.folder }));
  const reheat = !!st.heat !== s.heat;
  Object.assign(st, { level: s.level, mode: s.mode, folder: s.folder, style: s.style, expand: [...s.expand], collapse: [...s.collapse], focus: s.focus, selected: s.selected, heat: s.heat });
  this.selectedEdge = s.edge;
  if (regroup) this.rebuildTree();
  this.save();
  this.buildToolbar();
  if (reheat) this.buildLegend();
  await this.refresh(undefined, true);

  if (this.trace && this.soloThread !== s.solo) this.setSolo(s.solo, false);
  this.showPanel(s.panel);
  this.redraw();
  this.vp.animateTo(s.camera.x, s.camera.y, s.camera.k);
}

/** Opens a panel again (nothing when what it showed is gone). */
export function showPanel(this: App, p: PanelRef): void {
  switch (p.kind) {
    case 'node':
      this.select(p.ref && this.proj?.nodes.has(p.ref) ? p.ref : null);
      break;
    case 'edge':
      if (p.ref && this.proj?.edges.some((e) => e.id === p.ref)) this.selectEdge(p.ref);
      else this.select(null);
      break;
    case 'problems':
      this.showProblems();
      break;
    case 'changes':
      this.showChanges();
      break;
    case 'heat':
      this.showHeat();
      break;
    case 'run':
      this.showTraceSummary();
      break;
    case 'trail':
      if (p.ref) this.setFollow(p.ref);
      break;
    case 'none':
      this.details.hidden = true;
      if (this.follow) this.setFollow(null);
  }
}

/**
 * Says which panel the details area shows (the way back keeps it) and gives it its Back button. Every panel calls it
 * once drawn.
 */
export function panelShown(this: App, kind: PanelKind, ref?: string): void {
  const d = this.details;
  d.dataset.panel = kind;
  if (ref) d.dataset.ref = ref;
  else delete d.dataset.ref;
  this.updateBackUi();
}

/** The Back buttons: in the toolbar, at the head of the panel, and beside a panel's own "Hide" (`[data-act=back]`). */
export function updateBackUi(this: App): void {
  const can = this.history.size > 0;
  const tb = this.toolbar.querySelector<HTMLButtonElement>('[data-role=back]');
  if (tb) tb.disabled = !can;
  const head = this.details.querySelector('h2');
  let hb = head?.querySelector<HTMLButtonElement>('.back');
  if (head && can && !hb) {
    hb = document.createElement('button');
    hb.className = 'back';
    hb.title = t('backHint');
    hb.setAttribute('aria-label', t('back'));
    hb.textContent = '←';
    hb.onclick = () => void this.goBack();
    head.prepend(hb);
  } else if (hb && !can) hb.remove();
  for (const b of this.details.querySelectorAll<HTMLButtonElement>('[data-act=back]')) {
    b.hidden = !can;
    b.onclick = () => void this.goBack();
  }
}
