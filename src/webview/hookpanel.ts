/**
 * Hooks on the circuit (see core/runtime/hooks.ts): set on a function (its details) or on one call (a wire's
 * details), with a condition on the arguments if wanted. While a run is stopped at one, a bar says which threads
 * stopped where, with their arguments, call stacks and (Python) local variables, and lets them go on (resume, one
 * step) or hands the process to a debugger. The host keeps the hooks and follows the run (host/hooks.ts); this side
 * draws them and asks.
 *
 * App methods (installed by main.ts).
 */
import { relationsTo } from '../core/analysis/lookup';
import type { Entity, Relation } from '../core/analysis/model';
import { parseCondition, type ConditionError, type Hook } from '../core/runtime/hooks';
import type { Pause } from '../core/runtime/pauses';
import { familyTraits } from '../shared/langs';
import type { RunPauses } from '../shared/protocol';
import { api } from './common';
import { t, type Strings } from './i18n';
import { esc } from './html';
import { threadColor } from './scene/color';
import { valText } from './traceview';
import type { App } from './main';

const COND_ERROR: Record<ConditionError, keyof Strings> = {
  empty: 'hookErrEmpty',
  unexpected: 'hookErrUnexpected',
  unclosed: 'hookErrUnclosed',
  string: 'hookErrString',
  number: 'hookErrNumber',
};

/** A function a hook can stop at: its body is in the workspace (so a run traces it). */
function hookable(e: Entity | undefined): e is Entity {
  return !!e && e.kind === 'function' && !!e.def;
}

function paramNames(e: Entity): string[] {
  return (e.params ?? []).map((p) => p.name ?? '').filter(Boolean);
}

/** What is wrong with a condition as typed (nothing: it is empty or fine); unknown names only warn (they are nil). */
function checkCondition(src: string, params: string[]): { error?: string; warn?: string } {
  if (!src.trim()) return {};
  const p = parseCondition(src);
  if ('error' in p) return { error: `${t(COND_ERROR[p.error])} (${t('hookErrAt', { n: p.at + 1 })})` };
  const unknown = p.names.filter((n) => !params.includes(n));
  if (params.length && unknown.length) return { warn: t('hookUnknownNames', { names: unknown.join(', '), params: params.join(', ') }) };
  return {};
}

// ---------------------------------------------------------------------------
// state from the host
// ---------------------------------------------------------------------------

/** The host's hooks and the run's stopped threads: marks, the bar, the details panel, a new stop brought into view. */
export function setHooks(this: App, hooks: Hook[], pauses: RunPauses | null): void {
  const hooksChanged = JSON.stringify(hooks) !== JSON.stringify(this.hooks);
  const unplaced = (pauses?.unplaced ?? []).join(',');
  const unplacedChanged = unplaced !== (this.pauses?.unplaced ?? []).join(',');
  const legendBefore = this.hookLegendKey();
  this.hooks = hooks;
  this.pauses = pauses;
  this.paintHooks();
  this.renderPauseBar();
  if (legendBefore !== this.hookLegendKey()) this.buildLegend();
  if (hooksChanged || unplacedChanged) this.refreshHookUi();
  if (unplacedChanged && pauses?.unplaced.length) this.showNotice(t('hooksUnplaced', { n: pauses.unplaced.length }), 8000);
  if (!pauses) {
    this.pauseSeen.clear();
    return;
  }
  // a thread stopped by a hook or a step that was not seen before: bring its block into view
  const fresh = pauses.paused.find((p) => p.why !== 'hold' && !this.pauseSeen.has(p.key));
  for (const p of pauses.paused) this.pauseSeen.add(p.key);
  if (fresh?.fn) this.showPaused(fresh);
}

/** What the legend shows of hooks (it is built again when this changes). */
export function hookLegendKey(this: App): string {
  return `${this.hooks.length > 0}${!!this.pauses?.paused.length}`;
}

/** The legend's hook items. */
export function hookLegend(this: App): string {
  let html = '';
  if (this.hooks.length) html += `<div class="lg-x"><span class="sw-hk"></span>${esc(t('lgHook'))}</div>`;
  if (this.pauses?.paused.length) html += `<div class="lg-x"><span class="sw-b paused"></span>${esc(t('lgPaused'))}</div>`;
  return html;
}

/** Dots where hooks are, badges where threads are stopped (again after every drawing). */
export function paintHooks(this: App): void {
  const p = this.proj;
  if (!p || !this.layout) return;
  const blocks = new Map<string, boolean>();
  const wires = new Map<string, boolean>();
  for (const hk of this.hooks) {
    const on = !hk.off;
    // a hook on one call sits on its wire; when the two ends share a block (no wire), on the block
    const wire = hk.from ? p.edges.find((e) => e.kind === 'call' && e.rels.some((r) => r.from === hk.from && r.to === hk.fn))?.id : undefined;
    if (wire) wires.set(wire, (wires.get(wire) ?? false) || on);
    else {
      const b = p.repOf(hk.fn);
      if (b) blocks.set(b, (blocks.get(b) ?? false) || on);
    }
  }
  const stopped = new Map<string, { text: string; paused: boolean }>();
  for (const ps of this.pauses?.paused ?? []) {
    const b = ps.fn ? p.repOf(ps.fn) : undefined;
    if (!b) continue;
    const cur = stopped.get(b);
    const paused = ps.why !== 'hold';
    stopped.set(b, cur ? { text: `${cur.text}, ${ps.thread}`, paused: cur.paused || paused } : { text: ps.thread, paused });
  }
  this.scene.hookMarks({ blocks, wires, stopped }, this.measure);
}

/** The block of a new stop: centred when it is on screen, opened up to otherwise. */
export function showPaused(this: App, p: Pause): void {
  const id = this.proj?.repOf(p.fn);
  const b = id ? this.layout?.boxes.get(id) : undefined;
  if (b) this.vp.centerOn(b.x + b.w / 2, b.y + b.h / 2, Math.max(this.vp.k, 0.8));
  else this.revealEntity(p.fn);
}

// ---------------------------------------------------------------------------
// setting hooks: a function's details, a wire's details
// ---------------------------------------------------------------------------

/** The hooks of a function, and a form to add one (empty when the view cannot run code or the function has no body). */
export function hookSection(this: App, e: Entity): string {
  if (this.settings?.host === false || !hookable(e)) return '';
  const mine = this.hooks.filter((x) => x.fn === e.id);
  const unplaced = new Set(this.pauses?.unplaced ?? []);
  const callers = [...new Set(relationsTo(this.graph!)(e.id).filter((r) => r.kind === 'call' && r.from !== e.id).map((r) => r.from))];
  const params = paramNames(e);
  let html = `<div class="hooks-sec" data-fn="${esc(e.id)}"><h3>${esc(t('hooks'))}</h3>`;
  if (mine.length) {
    html += '<ul class="lst hook-list">';
    for (const hk of mine) {
      const when = hk.when ? `<code>${esc(hk.when)}</code>` : `<span class="q">${esc(t('hookAlways'))}</span>`;
      const from = hk.from ? ` <span class="q">· ${esc(t('hookFrom', { name: this.nameOf(hk.from) }))}</span>` : '';
      const warn = unplaced.has(hk.id) ? `<div class="hk-warn">${esc(t('hookUnplaced'))}</div>` : '';
      html +=
        `<li data-hook="${esc(hk.id)}"><input type="checkbox" data-hook-on${hk.off ? '' : ' checked'} title="${esc(t('hookOnHint'))}">` +
        `<span class="hk-when" data-hook-edit title="${esc(t('hookEditHint'))}">${when}${from}${warn}</span>` +
        `<button class="x" data-hook-del title="${esc(t('hookRemove'))}">✕</button></li>`;
    }
    html += '</ul>';
  }
  html +=
    `<div class="hook-add"><input class="hook-when" type="text" spellcheck="false" autocomplete="off" placeholder="${esc(t('hookWhenPlaceholder'))}">` +
    '<div class="row">' +
    (callers.length
      ? `<select class="hook-from" title="${esc(t('hookFromHint'))}"><option value="">${esc(t('hookAnyCaller'))}</option>` +
        callers.map((c) => `<option value="${esc(c)}">${esc(t('hookFrom', { name: this.nameOf(c) }))}</option>`).join('') +
        '</select>'
      : '') +
    `<button class="btn" data-act="hook-add">${esc(t('hookAdd'))}</button></div><div class="hook-msg"></div></div>`;
  html += `<div class="row q">${esc(params.length ? t('hookHint', { params: params.join(', ') }) : t('hookHintNoParams'))}</div></div>`;
  return html;
}

/** Makes the hook section of the details panel work; `keep`: what was typed before it was drawn again. */
export function bindHookSection(this: App, keep?: { when: string; from: string; edit: string }): void {
  const sec = this.details.querySelector<HTMLElement>('.hooks-sec');
  if (!sec) return;
  const fn = sec.dataset.fn!;
  const e = this.entities.get(fn);
  const params = e ? paramNames(e) : [];
  const input = sec.querySelector<HTMLInputElement>('.hook-when')!;
  const from = sec.querySelector<HTMLSelectElement>('.hook-from');
  const add = sec.querySelector<HTMLButtonElement>('[data-act=hook-add]')!;
  const msg = sec.querySelector<HTMLElement>('.hook-msg')!;
  const editing = () => sec.dataset.edit ?? '';
  const setEdit = (id: string) => {
    sec.dataset.edit = id;
    add.textContent = t(id ? 'hookSave' : 'hookAdd');
  };
  const check = () => {
    const r = checkCondition(input.value, params);
    msg.textContent = r.error ?? r.warn ?? '';
    msg.className = `hook-msg${r.error ? ' err' : r.warn ? ' warn' : ''}`;
    add.disabled = !!r.error;
    return !r.error;
  };
  const submit = () => {
    if (!check()) return;
    const id = editing();
    api.postMessage({ type: 'setHook', hook: { ...(id ? { id } : {}), fn, ...(from?.value ? { from: from.value } : {}), ...(input.value.trim() ? { when: input.value.trim() } : {}) } });
    input.value = '';
    if (from) from.value = '';
    setEdit('');
    check();
  };
  if (keep) {
    input.value = keep.when;
    if (from && [...from.options].some((o) => o.value === keep.from)) from.value = keep.from;
    if (keep.edit && this.hooks.some((x) => x.id === keep.edit)) setEdit(keep.edit);
    check();
  }
  input.addEventListener('input', check);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submit();
    } else if (ev.key === 'Escape' && (input.value || editing())) {
      // the first Esc leaves the form, the next one closes the panel
      ev.stopPropagation();
      input.value = '';
      setEdit('');
      check();
    }
  });
  add.addEventListener('click', submit);
  for (const li of sec.querySelectorAll<HTMLElement>('[data-hook]')) {
    const hk = this.hooks.find((x) => x.id === li.dataset.hook);
    if (!hk) continue;
    li.querySelector<HTMLInputElement>('[data-hook-on]')!.addEventListener('change', (ev) => {
      const on = (ev.target as HTMLInputElement).checked;
      api.postMessage({ type: 'setHook', hook: { ...hk, off: !on } });
    });
    li.querySelector('[data-hook-del]')!.addEventListener('click', () => api.postMessage({ type: 'removeHooks', ids: [hk.id] }));
    li.querySelector('[data-hook-edit]')!.addEventListener('click', () => {
      input.value = hk.when ?? '';
      if (from) from.value = hk.from ?? '';
      setEdit(hk.id);
      check();
      input.focus();
    });
  }
}

/** A wire's call: a button that sets (or removes) a hook on this one call. */
export function wireHookButton(this: App, r: Relation): string {
  if (this.settings?.host === false || r.kind !== 'call' || !hookable(this.entities.get(r.to))) return '';
  const hk = this.hooks.find((x) => x.fn === r.to && x.from === r.from);
  return hk
    ? `<button class="hk-btn on" data-hook-rm="${esc(hk.id)}" title="${esc(t('hookCallRemove'))}">● ${esc(t('hookShort'))}</button>`
    : `<button class="hk-btn" data-hook-call="${esc(r.from)}" data-hook-to="${esc(r.to)}" title="${esc(t('hookCallHint'))}">○ ${esc(t('hookShort'))}</button>`;
}

export function bindWireHooks(this: App): void {
  for (const b of this.details.querySelectorAll<HTMLElement>('[data-hook-call]')) {
    b.onclick = () => api.postMessage({ type: 'setHook', hook: { fn: b.dataset.hookTo!, from: b.dataset.hookCall! } });
  }
  for (const b of this.details.querySelectorAll<HTMLElement>('[data-hook-rm]')) b.onclick = () => api.postMessage({ type: 'removeHooks', ids: [b.dataset.hookRm!] });
}

/** The hooks changed: the details panel shows them again (keeping what was being typed). */
export function refreshHookUi(this: App): void {
  if (this.details.hidden) return;
  if (this.selectedEdge) {
    if (this.details.querySelector('.hk-btn')) this.selectEdge(this.selectedEdge);
    return;
  }
  const sec = this.details.querySelector<HTMLElement>('.hooks-sec');
  const e = sec ? this.entities.get(sec.dataset.fn!) : undefined;
  if (!sec || !e) return;
  const keep = {
    when: sec.querySelector<HTMLInputElement>('.hook-when')?.value ?? '',
    from: sec.querySelector<HTMLSelectElement>('.hook-from')?.value ?? '',
    edit: sec.dataset.edit ?? '',
  };
  const focused = document.activeElement?.classList.contains('hook-when');
  sec.outerHTML = this.hookSection(e);
  this.bindHookSection(keep);
  if (focused) this.details.querySelector<HTMLInputElement>('.hook-when')?.focus();
}

// ---------------------------------------------------------------------------
// a run stopped at a hook
// ---------------------------------------------------------------------------

/** The bar over the circuit while threads are stopped (or one is stepping): its buttons work by delegation. */
export function initPauseBar(this: App): void {
  const bar = this.pauseBar;
  bar.addEventListener('click', (ev) => {
    const el = (ev.target as Element).closest<HTMLElement>('[data-act], [data-entity], [data-open]');
    if (!el) return;
    if (el.dataset.entity) {
      this.revealEntity(el.dataset.entity);
      return;
    }
    if (el.dataset.open) {
      this.openLoc(el.dataset.open, Number(el.dataset.line));
      return;
    }
    const key = el.dataset.key ?? '';
    // one press each: the buttons come back with the run's next state
    if (el.dataset.act === 'resume') api.postMessage({ type: 'resume' });
    else if (el.dataset.act === 'pause-step') api.postMessage({ type: 'step', key });
    else if (el.dataset.act === 'pause-debug') api.postMessage({ type: 'debugPause', key });
    else return;
    if (el.dataset.act === 'pause-debug') return;
    bar.classList.add('sent');
    // the run did not answer (its state did not change): the buttons work again
    window.setTimeout(() => bar.classList.remove('sent'), 1500);
  });
}

export function renderPauseBar(this: App): void {
  const ps = this.pauses;
  const bar = this.pauseBar;
  bar.classList.remove('sent');
  if (!ps || (!ps.paused.length && !ps.stepping)) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  // folded parts stay as they were
  const open = new Set([...bar.querySelectorAll<HTMLDetailsElement>('details[data-k]')].filter((d) => d.open).map((d) => d.dataset.k!));
  const origin = ps.paused.filter((p) => p.why !== 'hold');
  const held = ps.paused.filter((p) => p.why === 'hold');
  let html =
    `<div class="pb-head"><span class="pb-ic"></span><b>${esc(t(origin.length || held.length ? 'pauseTitle' : 'pauseStepping'))}</b>` +
    (ps.paused.length ? `<span class="q">${esc(t('pauseThreads', { n: ps.paused.length }))}</span>` : '') +
    `<span class="spacer"></span><button class="btn primary" data-act="resume" title="${esc(t('pauseResumeHint'))}">▶ ${esc(t('pauseResume'))}</button></div>`;
  html += '<div class="pb-body">';
  for (const p of origin) html += this.pauseItem(p, ps.local, open);
  if (held.length) {
    const k = 'held';
    html +=
      `<details class="pb-held" data-k="${k}"${open.has(k) || !origin.length ? ' open' : ''}><summary>${esc(t('pauseHeld', { n: held.length }))}</summary>` +
      held.map((p) => this.pauseItem(p, ps.local, open)).join('') +
      '</details>';
  }
  html += `<div class="q pb-note">${esc(t('pauseNote'))}</div></div>`;
  bar.innerHTML = html;
  bar.hidden = false;
}

/** One stopped thread: where, why, its arguments; its call stack and (Python) local variables folded. */
export function pauseItem(this: App, p: Pause, local: boolean, open: Set<string>): string {
  const fnLink = (id: string | undefined) => (id ? `<a data-entity="${esc(id)}">${esc(this.entities.get(id)?.name ?? this.nameOf(id))}</a>` : `<span class="q">${esc(t('pauseOutside'))}</span>`);
  const hk = p.hook ? this.hooks.find((x) => x.id === p.hook) : undefined;
  const why =
    p.why === 'hook' ? (hk?.when ? t('pauseWhyHookIf', { when: hk.when }) : t('pauseWhyHook')) : p.why === 'step' ? t('pauseWhyStep') : t('pauseWhyHold');
  const at = p.at === 'leave' ? t('pauseAtLeave') : p.at === 'enter' ? t('pauseAtEnter') : t('pauseAtCall');
  let html = `<div class="pb-item${p.why === 'hold' ? ' held' : ''}" data-key="${esc(p.key)}">`;
  html +=
    `<div class="pb-line"><span class="sw" style="background:${threadColor(p.th)}"></span><b>${esc(p.thread)}</b>` +
    (p.proc ? `<span class="flag">${esc(p.proc)}</span>` : '') +
    `<span>${fnLink(p.fn)}${p.from ? ` <span class="q">←</span> ${fnLink(p.from)}` : ''}</span>` +
    `<span class="flag${p.why === 'hold' ? '' : ' hk'}">${esc(why)}</span><span class="q">${esc(at)}</span><span class="spacer"></span>` +
    `<button class="btn" data-act="pause-step" data-key="${esc(p.key)}" title="${esc(t('pauseStepHint'))}">⤼ ${esc(t('pauseStep'))}</button>` +
    // a debugger takes the whole process: offered once, on the thread that stopped it
    (p.why !== 'hold' && p.lang && familyTraits(p.lang).native && local
      ? `<button class="btn" data-act="pause-debug" data-key="${esc(p.key)}" title="${esc(t('pauseDebugHint'))}">${esc(t('pauseDebug'))}</button>`
      : '') +
    '</div>';
  if (p.args?.length) {
    html += `<div class="pb-args">${p.args
      .map((a) => `<span><b>${esc(a[0])}</b> = <code>${esc(valText(a[1], a[2], p.lang, 80))}</code></span>`)
      .join('')}</div>`;
  }
  if (p.stack.length > 1) {
    const k = `st:${p.key}`;
    html +=
      `<details data-k="${esc(k)}"${open.has(k) ? ' open' : ''}><summary>${esc(t('pauseStack', { n: p.stack.length }))}</summary><ol class="pb-stack">` +
      [...p.stack]
        .reverse()
        .map((id) => `<li>${fnLink(id || undefined)}</li>`)
        .join('') +
      '</ol></details>';
  }
  if (p.frames?.length) {
    const k = `fr:${p.key}`;
    html +=
      `<details data-k="${esc(k)}"${open.has(k) || p.why !== 'hold' ? ' open' : ''}><summary>${esc(t('pauseLocals'))}</summary>` +
      p.frames
        .map((f) => {
          const file = f.fn ? this.entities.get(f.fn)?.def?.file : undefined;
          const where = file ? this.locLink(file, f.line) : `<span class="q">:${f.line}</span>`;
          const vars = f.vars.length
            ? f.vars.map((v) => `<span><b>${esc(v[0])}</b> = <code>${esc(valText(v[1], v[2], p.lang, 80))}</code></span>`).join('')
            : `<span class="q">${esc(t('pauseNoLocals'))}</span>`;
          return `<div class="pb-frame"><div>${fnLink(f.fn || undefined)} ${where}</div><div class="pb-args">${vars}</div></div>`;
        })
        .join('') +
      '</details>';
  }
  return html + '</div>';
}
