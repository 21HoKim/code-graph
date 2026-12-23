/**
 * The view of one folder (folderscope.ts): picking the folder (toolbar picker, a folder block's details, the host's
 * explorer command) and leaving it.
 *
 * Methods of the view's `App` (main.ts), installed on its prototype: `this` is the App.
 */
import { isUnder } from '../core/analysis/partial';
import { h } from './common';
import { folderPath, graphFolders } from './folderscope';
import { t } from './i18n';
import { pickLevel } from './projection';
import { esc } from './html';
import type { App } from './main';

/** Folders listed in the picker at once; typing narrows the list. */
const PICKER_ROWS = 200;

/**
 * Show only folder `p` (null: the whole workspace). In a workspace analyzed in part, a folder with nothing analyzed in
 * it yet is analyzed too, when it fits under the limit: the user asked to see it.
 */
export function setFolder(this: App, p: string | null): void {
  const folder = folderPath(p);
  if ((this.state.folder ?? null) === folder) return;
  this.state.folder = folder;
  this.state.focus = null;
  this.state.selected = null;
  this.selectedEdge = null;
  this.fitPending = true;
  this.rebuildTree();
  // the folder may read best at another level (unless one was chosen)
  if (!this.state.levelChosen && this.tree && this.settings?.defaultLevel === 'auto') this.state.level = pickLevel(this.tree, this.blockBudget());
  this.save();
  this.buildToolbar();
  void this.refresh();
  const part = this.graph?.partial;
  if (folder && part && this.state.folder === folder && !part.paths.some((q) => isUnder(folder, q) || isUnder(q, folder))) {
    const files = this.filesUnder(folder);
    if (files && files <= part.limit && this.settings?.host !== false) this.analyzePart(folder);
  }
}

/** A folder was picked: shown once that is worked out. */
export function chooseFolder(this: App, p: string | null): void {
  this.regroup({ folder: folderPath(p) }, () => this.setFolder(p));
}

/** Is workspace path `p` drawn in the view now (always so without a folder view)? */
export function inFolder(this: App, p: string): boolean {
  return !this.state.folder || isUnder(p, this.state.folder);
}

/** The toolbar's folder button: the folder shown (or the whole workspace), a picker on click, ✕ to leave it. */
export function folderControl(this: App): HTMLElement {
  const box = h('span', { class: `folder-pick${this.state.folder ? ' on' : ''}`, 'data-role': 'folder' });
  const label = this.state.folder ?? t('wholeWorkspace');
  const btn = h('button', { class: 'btn', title: t('folderHint') }, `📁 ${esc(label)} ▾`);
  btn.onclick = (e) => {
    e.stopPropagation();
    this.toggleFolderPicker(btn);
  };
  box.append(btn);
  if (this.state.folder) {
    const x = h('button', { class: 'btn', title: t('wholeWorkspace') }, '✕');
    x.onclick = () => this.chooseFolder(null);
    box.append(x);
  }
  return box;
}

export function toggleFolderPicker(this: App, anchor: HTMLElement): void {
  const existing = document.querySelector('.pop.folders');
  if (existing) {
    existing.remove();
    return;
  }
  const folders = this.graph ? graphFolders(this.graph) : [];
  const pop = h('div', { class: 'pop folders ui' });
  const r = anchor.getBoundingClientRect();
  pop.style.left = `${r.left}px`;
  pop.style.top = `${r.bottom + 4}px`;
  const input = h('input', { type: 'search', placeholder: t('folderFilter'), spellcheck: 'false' });
  const list = h('div', { class: 'list' });
  const close = () => {
    pop.remove();
    document.removeEventListener('mousedown', outside);
  };
  const outside = (e: MouseEvent) => {
    if (!pop.contains(e.target as Node)) close();
  };
  const pick = (p: string | null) => {
    close();
    this.chooseFolder(p);
  };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    const hits = q ? folders.filter((f) => f.path.toLowerCase().includes(q)) : folders;
    const rows: string[] = [];
    if (!q) rows.push(`<div class="r${this.state.folder ? '' : ' active'}" data-p="">${esc(t('wholeWorkspace'))}</div>`);
    for (const f of hits.slice(0, PICKER_ROWS)) {
      const active = f.path === this.state.folder ? ' active' : '';
      rows.push(`<div class="r${active}" data-p="${esc(f.path)}"><span>${esc(f.path)}</span><span class="q">${esc(t('filesN', { n: f.files.toLocaleString() }))}</span></div>`);
    }
    if (hits.length > PICKER_ROWS) rows.push(`<div class="r q">${esc(t('folderMore', { n: (hits.length - PICKER_ROWS).toLocaleString() }))}</div>`);
    if (!hits.length && q) rows.push(`<div class="r q">${esc(t('noResults'))}</div>`);
    list.innerHTML = rows.join('');
  };
  input.oninput = render;
  input.onkeydown = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter') {
      const first = list.querySelector<HTMLElement>('[data-p]');
      if (first) pick(first.dataset.p || null);
    }
  };
  list.onmousedown = (e) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-p]');
    if (row) pick(row.dataset.p || null);
  };
  render();
  pop.append(input, list);
  document.body.append(pop);
  input.focus();
  setTimeout(() => document.addEventListener('mousedown', outside));
}
