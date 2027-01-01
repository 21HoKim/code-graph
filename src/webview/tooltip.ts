/**
 * Hover and keys: the tooltip with its source preview (asked from the host, cached) and the keyboard shortcuts.
 *
 * Methods of the view's `App` (main.ts), installed on its prototype: `this` is the App.
 */
import { t } from './i18n';
import { signature } from './layout/labels';
import { esc } from './html';
import { threadColor } from './scene/color';
import type { Peek } from '../core/source/peek';
import { api, KIND_ICON } from './common';
import type { App } from './main';

export function onHover(this: App, ev: PointerEvent): void {
  // over a panel on the circuit, not on the circuit
  const hit = this.scene.hover((ev.target as Element).closest('.ui') ? null : ev);
  if (ev.buttons) return;
  this.lastHover = ev;
  // (a click on an open block's body, its background, does not close it)
  this.ahead.over(hit && !hit.edge && !hit.body ? hit.id : '');
  // buttons and badges explain themselves; an open block's body is background
  if (!hit || hit.act || hit.body || !this.proj) {
    this.tooltip.hidden = true;
    this.wantPeek(null);
    this.peekShown = '';
    this.tip.id = '';
    return;
  }
  const { id } = hit;
  const src = this.sourceOf(id, hit.edge);
  let html = '';
  if (hit.edge) {
    const e = this.proj.edges.find((x) => x.id === id);
    if (!e) return;
    const a = this.proj.nodes.get(e.src)!.t.label;
    const b = this.proj.nodes.get(e.dst)!.t.label;
    html = `<b>${esc(KIND_ICON[e.kind])} ${esc(a)} → ${esc(b)}</b> <span class="mono">×${e.count} · ${esc(t(e.conf))}</span><div class="mono">${esc(this.wireText(e, 200))}</div>`;
  } else {
    const n = this.proj.nodes.get(id);
    if (!n) return;
    const e = n.t.entity;
    const sig = signature(n);
    html = `<b>${esc(e?.qname ?? n.t.file?.path ?? n.t.label)}</b>${sig ? `<div class="mono">${esc(sig)}</div>` : ''}`;
    if (n.t.loc) html += `<div class="mono">${esc(n.t.loc.file)}:${n.t.loc.line}</div>`;
    const rb = this.rtmap?.overlay.blocks.get(id);
    if (rb) html += `<div class="mono">◉ ×${rb.n} · ${rb.threads.map((th) => `<span style="color:${threadColor(th)}">●</span>`).join('')}</div>`;
    else if (this.trace && !n.container) html += `<div class="mono q">○ ${esc(t('notExecuted'))}</div>`;
    const st = this.overlay?.blocks.get(id);
    if (st?.state === 'broken' && st.diags[0]) html += `<div class="tip-bad">✕ ${esc(st.diags[0].message)}</div>`;
    else if (st?.state === 'affected') html += `<div class="tip-warn">⚠ ${esc(t('dependsOn'))} +${st.dist}</div>`;
    else if (st?.state === 'unpowered') html += `<div class="mono">○ ${esc(t('legendUnpowered'))}</div>`;
  }
  const peek = this.peekHtml(src);
  html += peek;
  const r = this.stage.getBoundingClientRect();
  // same element: the tooltip stays where it appeared; it only changes when its content does (colours arriving)
  const same = id === this.tip.id && !this.tooltip.hidden;
  if (same && html === this.tip.html) return;
  if (!same) this.tip = { id, html, x: ev.clientX - r.left, y: ev.clientY - r.top };
  this.tip.html = html;
  this.tooltip.classList.toggle('wide', !!peek);
  this.tooltip.innerHTML = html;
  this.tooltip.hidden = false;
  // measure at the top-left corner, where nothing squeezes it: its width no longer depends on where it was
  this.tooltip.style.left = '0px';
  this.tooltip.style.top = '0px';
  const w = this.tooltip.offsetWidth;
  const h = this.tooltip.offsetHeight;
  const { x: px, y: py } = this.tip;
  // right of and below the pointer; left of / above it when there is no room
  let x = px + 14;
  if (x + w > r.width - 8) x = px - w - 14 >= 4 ? px - w - 14 : r.width - w - 8;
  let y = py + 16;
  if (y + h > r.height - 8) y = py - h - 12 >= 4 ? py - h - 12 : r.height - h - 8;
  this.tooltip.style.left = `${Math.max(4, x)}px`;
  this.tooltip.style.top = `${Math.max(4, y)}px`;
}

/** Where Ctrl/Cmd+click and F12 go: a block's definition, or the line of a wire's (first) call. */
export function sourceOf(this: App, id: string, edge: boolean): { file: string; line: number; endLine?: number; site: boolean } | undefined {
  if (edge) {
    const e = this.proj?.edges.find((x) => x.id === id);
    const site = e?.rels.find((r) => r.sites?.length)?.sites?.[0];
    return site ? { file: site.file, line: site.line, site: true } : undefined;
  }
  const loc = this.proj?.nodes.get(id)?.t.loc;
  return loc ? { file: loc.file, line: loc.line, endLine: loc.endLine, site: false } : undefined;
}

/** The source lines for the tooltip if the host already sent them; otherwise asked for after a short rest. */
export function peekHtml(this: App, src: ReturnType<App['sourceOf']>): string {
  this.peekShown = '';
  if (!src || this.settings?.host === false) {
    this.wantPeek(null);
    return '';
  }
  const count = src.site ? 1 : 6;
  const key = `${src.file}:${src.line}:${count}`;
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  const hint = `<div class="mono peek-hint">${esc(t(src.site ? 'peekSite' : 'peekOpen', { key: mod }))}</div>`;
  if (!this.peeks.has(key)) {
    this.wantPeek(key, () => api.postMessage({ type: 'peek', req: this.askPeek(key), file: src.file, line: src.line, endLine: src.endLine, count }));
    return hint;
  }
  this.wantPeek(null);
  const p = this.peeks.get(key);
  if (!p?.lines.length) return hint;
  this.peekShown = key;
  const rows = p.lines.map((l, i) => {
    const n = p.first + i;
    // html: the host's syntax colours, already escaped
    const row = `<span class="ln">${n}</span>${p.html?.[i] || esc(l) || ' '}`;
    return n === src.line ? `<span class="hd">${row}</span>` : row;
  });
  if (p.more && !src.site) rows.push('<span class="ln"> </span>…');
  return `<pre class="peek">${rows.join('\n')}</pre>${hint}`;
}

/** Ask the host for `key` once the pointer rests on it; null cancels. */
export function wantPeek(this: App, key: string | null, ask?: () => void): void {
  if (key === this.peekWant) return;
  clearTimeout(this.peekTimer);
  this.peekWant = key ?? '';
  if (key && ask) this.peekTimer = window.setTimeout(ask, 220);
}

export function askPeek(this: App, key: string): number {
  const req = ++this.peekReq;
  this.peekAsked.set(req, key);
  return req;
}

/** `final`: the last answer to `req` (the host may first send plain lines, then the coloured ones). */
export function gotPeek(this: App, req: number, peek: Peek | null, final = true): void {
  const key = this.peekAsked.get(req);
  if (final) this.peekAsked.delete(req);
  if (key === undefined) return;
  if (this.peeks.size > 300) this.peeks.delete(this.peeks.keys().next().value!);
  this.peeks.set(key, peek);
  // still hovering what asked for it, or showing its plain lines: show it now
  if ((key === this.peekWant || key === this.peekShown) && !this.tooltip.hidden && this.lastHover) {
    this.peekWant = '';
    this.onHover(this.lastHover);
  }
}

export function onKey(this: App, e: KeyboardEvent): void {
  const tag = (e.target as Element)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  // Back, as in a browser and the editor: Alt+← (or Backspace)
  if ((e.altKey && e.key === 'ArrowLeft') || (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey)) {
    e.preventDefault();
    void this.goBack();
    return;
  }
  if (this.trace && (e.key === ' ' || e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    if (e.key === ' ') this.togglePlay();
    else this.step(e.key === 'ArrowRight' ? 1 : -1);
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    this.toolbar.querySelector<HTMLInputElement>('.search input')?.focus();
  } else if (e.key === 'Escape') {
    if (this.state.selected || this.selectedEdge) this.select(null);
    else if (this.state.focus) this.setFocus(null);
  } else if (e.key === 'f' || e.key === 'F') this.fit();
  else if ((e.key === 'p' || e.key === 'P') && this.state.selected) this.togglePins(this.state.selected);
  else if (/^[1-9]$/.test(e.key)) {
    const l = this.levels()[Number(e.key) - 1];
    if (l) this.setLevel(l);
  }
  else if ((e.key === 'Enter' || e.key === 'F12') && (this.state.selected || this.selectedEdge)) {
    const src = this.selectedEdge ? this.sourceOf(this.selectedEdge, true) : this.sourceOf(this.state.selected!, false);
    if (src) {
      e.preventDefault();
      this.openLoc(src.file, src.line);
    }
  }
}
