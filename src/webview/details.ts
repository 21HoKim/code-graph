/**
 * Selection and the details panel: what a click on a block or wire shows (functions, classes, member uses, calls
 * inside, outside endpoints, problems, change impact, the runtime of a block), and the code the panel asks the host
 * for.
 *
 * Methods of the view's `App` (main.ts), installed on its prototype: `this` is the App.
 */
import { impactPath } from '../core/verify/health';
import { impactChain, impactCounts, type ChangeSet, type ImpactLevel } from '../core/analysis/impact';
import type { Diagnostic, Endpoint, Entity, Relation } from '../core/analysis/model';
import type { CodeAsk, CodeSnip } from '../shared/protocol';
import { t } from './i18n';
import { signature } from './layout';
import { CONF_RANK, pathOfNode, type PEdge, type PNode, type TNode, type ViewKind } from './projection';
import { esc } from './render';
import { fmtBytes, opsText } from '../core/runtime/runio';
import { MemberIndex } from './members';
import { TypeIndex, typeUsages } from './usage';
import { api, KIND_ICON, epRoleText } from './common';
import type { App } from './main';
import { backAction } from './viewhistory';

/** A place in the details panel waiting for code from the host. */
interface CodeSlot {
  slot: string;
  ask: CodeAsk;
}

/** A function's signature as its language writes it, one parameter per line: what the panel colours. */
function declText(e: Entity): string {
  const ps = e.params ?? [];
  if (e.lang === 'python') {
    const list = ps.map((p) => `${p.name ?? ''}${p.type ? ': ' + p.type : ''}`);
    return `def ${e.name}(${list.length ? '\n    ' + list.join(',\n    ') + ',\n' : ''})${e.returns ? ' -> ' + e.returns : ''}`;
  }
  const list = ps.map((p) => `${p.type ?? ''}${p.name ? ' ' + p.name : ''}`.trim());
  return `${e.returns ? e.returns + ' ' : ''}${e.name}(${list.length ? '\n    ' + list.join(',\n    ') + '\n' : ''})`;
}

/** How sure an endpoint's address (a file's path) is, as the panel says it. */
const CONF_TEXT = { known: 'confKnown', likely: 'confLikely', unknown: 'confUnknown' } as const;

const CONF_PATH = { known: 'confKnownPath', likely: 'confLikely', unknown: 'confUnknownPath' } as const;

/** An endpoint's address: the code's, or where that tells none, the run's. */
const epLabel = (ep: Endpoint): string => ep.run?.label ?? ep.label;

function epConfText(ep: Endpoint): string {
  if (ep.run?.only) return t('confRun');
  return t((ep.role === 'file' ? CONF_PATH : CONF_TEXT)[ep.conf]);
}

/** What a run moved through an endpoint: "↑ sent 1.2 KB · ↓ received 300 B" (written / read for a file). */
function epBytesText(ep: Endpoint): string {
  const r = ep.run;
  if (!r) return '';
  const file = ep.role === 'file';
  return [
    r.bytesOut ? `↑ ${t(file ? 'runWritten' : 'runSent')} ${fmtBytes(r.bytesOut)}` : '',
    r.bytesIn ? `↓ ${t(file ? 'runRead' : 'runReceived')} ${fmtBytes(r.bytesIn)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function onTap(this: App, target: Element | null, ev?: PointerEvent): void {
  document.querySelector('.pop.wires')?.remove();
  // Ctrl+click (⌘+click on macOS), as in the editor: straight to the code
  if (ev && (ev.ctrlKey || ev.metaKey)) {
    const el = target?.closest('[data-id]');
    const src = el ? this.sourceOf(el.getAttribute('data-id')!, el.hasAttribute('data-edge')) : undefined;
    if (src) {
      this.openLoc(src.file, src.line);
      return;
    }
  }
  if (target?.closest('[data-act=collapse]') || target?.closest('[data-act=expand]')) {
    const z = target.closest('[data-id]');
    if (z) this.toggle(z.getAttribute('data-id')!);
    return;
  }
  if (target?.closest('[data-act=pins]')) {
    const z = target.closest('[data-id]');
    if (z) this.togglePins(z.getAttribute('data-id')!);
    return;
  }
  const row = target?.closest('[data-wire]');
  if (row) {
    this.selectEdge(row.getAttribute('data-wire')!);
    return;
  }
  if (target?.closest('[data-act=internal]')) {
    const z = target.closest('[data-id]');
    if (z) {
      this.showInternal = true;
      this.select(z.getAttribute('data-id')!);
    }
    return;
  }
  const el = target?.closest('[data-id]');
  if (!el) {
    this.select(null);
    return;
  }
  const id = el.getAttribute('data-id')!;
  if (el.hasAttribute('data-edge')) this.selectEdge(id);
  else this.select(this.state.selected === id && !this.details.hidden ? id : id);
}

export function onDoubleTap(this: App, target: Element | null): void {
  const el = target?.closest('[data-id]');
  if (!el || el.hasAttribute('data-edge')) return;
  const id = el.getAttribute('data-id')!;
  const n = this.proj?.nodes.get(id);
  if (!n) return;
  if (this.openPart(n)) return;
  if (n.t.children.length) this.toggle(id);
  else if (n.t.loc) this.openLoc(n.t.loc.file, n.t.loc.line);
}

export function select(this: App, id: string | null, showPanel = true): void {
  this.selectedEdge = null;
  this.state.selected = id;
  this.save();
  const p = this.proj;
  if (!id || !p?.nodes.has(id)) {
    this.lit = null;
    this.renderer.highlight(null);
    this.flow.setFocus(null);
    // `showPanel` false: only the light goes, another panel open stays
    if (showPanel) this.details.hidden = true;
    this.timeline?.setHighlight(new Set());
    if (this.follow && showPanel) this.setFollow(null);
    this.restoreRunFocus();
    return;
  }
  const inside = (nid: string) => {
    for (let c: string | null = nid; c; c = p.nodes.get(c)?.parent ?? null) if (c === id) return true;
    return false;
  };
  const nodes = new Set<string>([id]);
  const edges = new Set<string>();
  const touching: PEdge[] = [];
  for (const e of p.edges) {
    if (inside(e.src) || inside(e.dst)) {
      edges.add(e.id);
      nodes.add(e.src);
      nodes.add(e.dst);
      touching.push(e);
    }
  }
  for (const a of this.withAncestors(nodes)) nodes.add(a);
  // children of a selected container stay lit
  const own = new Set<string>([id]);
  const stack = [id];
  while (stack.length) {
    const c = p.nodes.get(stack.pop()!)!;
    for (const ch of c.children) {
      nodes.add(ch);
      own.add(ch);
      stack.push(ch);
    }
  }
  this.lit = { own, nodes, edges };
  this.renderer.highlight({ node: id, nodes, edges });
  this.renderer.dataLabels(
    touching.map((e) => ({ edge: e, text: this.wireText(e) })),
    this.measure,
  );
  this.flow.setFocus(edges);
  this.timeline?.setHighlight(this.fnsOfNode(id));
  if (showPanel) this.renderNodeDetails(p.nodes.get(id)!, touching);
}

export function selectEdge(this: App, id: string, showPanel = true): void {
  const p = this.proj;
  const e = p?.edges.find((x) => x.id === id);
  if (!p || !e) return;
  this.selectedEdge = id;
  this.lit = { own: new Set(), nodes: this.withAncestors([e.src, e.dst]), edges: new Set([id]) };
  this.renderer.highlight({ nodes: this.lit.nodes, edges: this.lit.edges });
  this.renderer.dataLabels([{ edge: e, text: this.wireText(e) }], this.measure);
  this.flow.setFocus(new Set([id]));
  if (showPanel) this.renderEdgeDetails(e);
}

export function ancestorsVisible(this: App, id: string): string[] {
  const out: string[] = [];
  for (let c = this.proj?.nodes.get(id)?.parent ?? null; c; c = this.proj?.nodes.get(c)?.parent ?? null) out.push(c);
  return out;
}

/** `ids` and every block holding one of them, in the picture on screen (each holder walked up to once). */
export function withAncestors(this: App, ids: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const id of ids) for (let c: string | null = id; c && !out.has(c); c = this.proj?.nodes.get(c)?.parent ?? null) out.add(c);
  return out;
}

export function sigTypes(this: App, e: Entity | undefined): string {
  if (!e || e.kind !== 'function') return '';
  return `(${(e.params ?? []).map((p) => p.type ?? p.name ?? '?').join(', ')})`;
}

/** What travels on a wire, compactly (`max`: longest text for one link; the tooltip asks for more). */
export function wireText(this: App, e: PEdge, max = 46): string {
  if (e.kind === 'spawn') return `⚡ ${e.rels[0]?.via ?? 'thread'}`;
  if (e.kind === 'inherit') return t('extends');
  if (e.kind === 'include') return '#include';
  if (e.kind === 'import') return 'import';
  if (e.rels.length === 1) {
    const r = e.rels[0];
    const callee = this.entities.get(r.to);
    const args = r.sites?.[0]?.args;
    const a = args ? `(${args.join(', ')})` : this.sigTypes(callee);
    const ret = callee?.returns && !/^(void|None)$/.test(callee.returns) ? ` ⟲ ${callee.returns}` : '';
    const text = (e.kind === 'instantiate' ? 'new ' : '') + a + ret + (r.count > 1 ? ` ×${r.count}` : '');
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }
  // aggregated wire: name what is reached through it
  const names = [...new Set(e.rels.map((r) => this.entities.get(e.kind === 'inherit' ? r.from : r.to)?.name ?? '?'))];
  const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '');
  return `${shown} ×${e.count}`;
}

export function nameOf(this: App, id: string): string {
  if (id.startsWith('f:')) return id.slice(2);
  if (id.startsWith('net:')) {
    const ep = this.graph?.outside?.find((x) => x.id === id);
    return ep ? epLabel(ep) : id;
  }
  return this.entities.get(id)?.qname ?? id;
}

/** An endpoint: what it is, its address and how the code arrives at it; the Outside container: its endpoints. */
export function outsideSection(this: App, tn: TNode): string {
  const ep = tn.endpoint;
  if (!ep) {
    if (!tn.outside || !this.graph?.outside) return '';
    let html = `<div class="row q">${esc(t('outsideHint'))}</div><ul class="lst">`;
    for (const x of this.graph.outside) {
      const run = x.run ? `✓ ${epBytesText(x) || `×${x.run.calls}`}` : this.trace ? t('runNotSeen') : '';
      html += `<li><span class="dot" style="background:var(--cc-net)"></span><a data-node="${esc(x.id)}">${esc(epLabel(x))}</a><span class="cnt">${esc(epRoleText(x))}</span><span class="args">${esc([x.proto?.toUpperCase(), epConfText(x), run].filter(Boolean).join(' · '))}</span></li>`;
    }
    return html + '</ul>';
  }
  let html =
    `<div class="row"><span class="flag net">⇄ ${esc(epRoleText(ep))}</span>` +
    (ep.proto ? `<span class="flag">${esc(ep.proto.toUpperCase())}</span>` : '') +
    `<span class="flag ${ep.conf === 'unknown' && !ep.run ? 'warn' : ''}">${esc(epConfText(ep))}</span>` +
    (ep.run && !ep.run.only ? `<span class="flag good">✓ ${esc(t('runSeen'))}</span>` : '') +
    `</div>`;
  html += this.endpointRunSection(ep);
  if (ep.run?.only) return html;
  html += `<h3>${esc(t(ep.role === 'file' ? 'pathTitle' : 'addrTitle'))}</h3><ul class="lst">`;
  for (const [key, a] of [
    ['addrUrl', ep.url],
    ['addrHost', ep.host],
    ['addrPort', ep.port],
    ['addrPath', ep.path],
  ] as const) {
    if (!a) continue;
    const chain = a.steps
      .map((s) => `${esc(s.text)}${s.file && s.line ? ` <span class="q">(${this.locLink(s.file, s.line)})</span>` : ''}`)
      .join(' <span class="q">←</span> ');
    html += `<li><span class="dot" style="background:var(--cc-net)"></span><b>${esc(t(key))}</b><span class="cnt mono">${esc(a.value ?? '?')}</span><span class="args">${chain}</span></li>`;
  }
  return html + '</ul>';
}

/** What the loaded run did at an endpoint: the addresses (paths) as seen, the calls, the bytes, who it reached. */
export function endpointRunSection(this: App, ep: Endpoint): string {
  const r = ep.run;
  if (!r) return this.trace ? `<div class="row q">${esc(t('runNotSeen'))}</div>` : '';
  let html = `<h3>${esc(t('runSeen'))}</h3><ul class="lst">`;
  const item = (label: string, value: string, more = '') =>
    `<li><span class="dot" style="background:var(--cc-net)"></span><b>${esc(label)}</b><span class="cnt mono">${esc(value)}</span><span class="args">${more}</span></li>`;
  for (const s of r.seen) html += item(t('runAs'), s);
  html += item(t('runCalls'), String(r.calls), esc(opsText(r.ops)) + (r.errors ? ` · <span class="bad">${esc(t('runFailed', { n: r.errors }))}</span>` : ''));
  const moved = epBytesText(ep);
  if (moved) html += item('', moved);
  if (r.procs?.length) html += item(t('runProcs'), r.procs.join(', '));
  html += '</ul>';
  const peers = (r.peers ?? []).map((id) => this.graph?.outside?.find((x) => x.id === id)).filter((x): x is Endpoint => !!x);
  if (peers.length) {
    html += `<h3>${esc(t('runPeers'))}</h3><ul class="lst">`;
    for (const p of peers)
      html += `<li><span class="dot" style="background:var(--cc-net)"></span><a data-node="${esc(p.id)}">${esc(epLabel(p))}</a><span class="cnt">${esc(epRoleText(p))}</span><span class="args">${esc(p.run?.procs?.join(', ') ?? '')}</span></li>`;
    html += '</ul>';
  }
  return html;
}

export function locLink(this: App, file: string, line: number): string {
  return `<a data-open="${esc(file)}" data-line="${line}">${esc(file)}:${line}</a>`;
}

export function diagItem(this: App, d: Diagnostic): string {
  return (
    `<li class="diag sev-${d.severity}"><span class="dot"></span><span><span class="pill src">${esc(t(d.source))}</span> ${esc(d.message)}</span>` +
    `<span class="args">${this.locLink(d.file, d.line)}</span></li>`
  );
}

/** Problems section for a block: its errors, or the path to the break that affects it. */
export function problemsSection(this: App, n: PNode): string {
  const st = this.overlay?.impact ? undefined : this.overlay?.blocks.get(n.id);
  const h = this.health;
  if (!st || !h || !this.graph) return '';
  if (st.state === 'broken') {
    const ids = this.idsUnder(n.id);
    const dependents = [...h.affected.values()].filter((a) => ids.has(a.cause)).length;
    return (
      `<h3 class="bad">✕ ${esc(t('brokenHere'))} (${st.errors})</h3><ul class="lst">${st.diags.slice(0, 30).map((d) => this.diagItem(d)).join('')}</ul>` +
      (dependents ? `<div class="row"><span class="flag bad">${esc(t('impactText', { n: dependents }))}</span></div>` : '')
    );
  }
  if (st.state === 'affected') {
    const id = [...this.idsUnder(n.id)].find((x) => h.affected.get(x)?.dist === st.dist);
    if (!id) return '';
    const path = impactPath(h, this.graph, id);
    const chain = path
      .map((p, i) => {
        const name = this.nameOf(p.node);
        const last = i === path.length - 1;
        return `<a data-entity="${esc(p.node)}" class="${last ? 'bad' : ''}">${esc(name)}</a>` + (p.rel ? ` <span class="q">${esc(KIND_ICON[p.rel.kind])}</span> ` : '');
      })
      .join('');
    return `<h3 class="warn">⚠ ${esc(t('dependsOn'))}</h3><div class="sig">${chain}</div>`;
  }
  return `<h3>○ ${esc(t('legendUnpowered'))}</h3><div class="row q">${esc(t('unpoweredText'))}</div>`;
}

/** Change impact for a block: what changed in it, or the way back to the change that reaches it. */
export function impactSection(this: App, n: PNode): string {
  const st = this.overlay?.impact ? this.overlay.blocks.get(n.id) : undefined;
  const imp = this.impact;
  if (!st || !imp || !this.graph) return '';
  const ids = this.idsUnder(n.id);
  if (st.state === 'changed') {
    const mine = [...ids].map((id) => imp.changed.get(id)).filter((c): c is NonNullable<typeof c> => !!c);
    const reach = [...imp.reached.values()].filter((r) => ids.has(r.cause)).length;
    return (
      `<h3 class="chg">Δ ${esc(t('changedList'))}</h3><ul class="lst">${mine.map((c) => this.changeItem(c)).join('')}</ul>` +
      (reach ? `<div class="row"><span class="flag chg">${esc(t('reachesN', { n: reach }))}</span></div>` : '')
    );
  }
  const level = st.state as ImpactLevel;
  const id = [...ids].find((x) => imp.reached.get(x)?.level === level && imp.reached.get(x)?.dist === st.dist);
  if (!id) return '';
  const chain = impactChain(imp, this.graph, id)
    .map((p, i, all) => `<a data-entity="${esc(p.node)}" class="${i === all.length - 1 ? 'chg' : ''}">${esc(this.nameOf(p.node))}</a>` + (p.rel ? ` <span class="q">${esc(KIND_ICON[p.rel.kind])}</span> ` : i < all.length - 1 ? ' ← ' : ''))
    .join('');
  const cls = level === 'cut' ? 'bad' : level === 'risk' ? 'warn' : 'beh';
  const head = level === 'cut' ? 'lvCut' : level === 'risk' ? 'lvRisk' : 'lvBehavior';
  const text = level === 'cut' ? 'cutText' : level === 'risk' ? 'riskText' : 'behaviorText';
  return `<h3 class="${cls}">${esc(t(head))}</h3><div class="row q">${esc(t(text))}</div><h3>${esc(t('wayBack'))}</h3><div class="sig">${chain}</div>`;
}

export function changeItem(this: App, c: ChangeSet['changes'][number]): string {
  const kind = { body: 'chgBody', signature: 'chgSignature', added: 'chgAdded', removed: 'chgRemoved' }[c.kind] as 'chgBody';
  const known = this.entities.has(c.id) || (c.id.startsWith('f:') && !!this.tree?.fileNode.get(c.id));
  const name = known ? `<a data-entity="${esc(c.id)}">${esc(this.nameOf(c.id))}</a>` : `<span>${esc(c.qname)}</span>`;
  let more = esc(t(kind));
  if (c.kind === 'signature' && c.before && c.after) more += `: <code>${esc(c.before)}</code> → <code>${esc(c.after)}</code>`;
  if (c.kind === 'removed' && c.callers?.length) more += ' · ' + esc(t('usedBy', { names: c.callers.slice(0, 4).map((x) => this.nameOf(x)).join(', ') + (c.callers.length > 4 ? ' …' : '') }));
  return `<li><span class="dot" style="background:var(--cc-changed)"></span>${name}<span class="args">${more}</span></li>`;
}

/** The change impact panel: what changed, what it reaches (cut, at risk, may behave differently), entry points. */
export function showChanges(this: App): void {
  const cs = this.changes;
  const imp = this.impact;
  if (!cs || !imp || !this.graph) return;
  const n = impactCounts(imp);
  let html = `<h2><span class="pill chg">Δ</span>${esc(t('changes'))}<button class="close">✕</button></h2>`;
  html += `<div class="qn">${esc(cs.whatIf ? t('whatIfLabel', { name: cs.label }) : t('changesAgainst', { base: cs.label }))}</div>`;
  html +=
    `<div class="row"><span class="flag chg">${esc(t('changedN', { n: n.changed }))}</span>` +
    (n.cut ? `<span class="flag bad">${esc(t('cutN', { n: n.cut }))}</span>` : '') +
    (n.risk ? `<span class="flag warn">${esc(t('riskN', { n: n.risk }))}</span>` : '') +
    (n.behavior ? `<span class="flag beh">${esc(t('behaviorN', { n: n.behavior }))}</span>` : '') +
    '</div>';
  if (imp.entries.length) html += `<h3>${esc(t('entriesReached'))}</h3><div class="row">${imp.entries.map((id) => `<a data-entity="${esc(id)}">${esc(this.nameOf(id))}</a>`).join(' · ')}</div>`;
  html += `<h3 class="chg">Δ ${esc(t('changedList'))}</h3><ul class="lst">${cs.changes.slice(0, 60).map((c) => this.changeItem(c)).join('')}</ul>`;
  // functions and classes first (files and modules are counted with them), nearest first
  const order = (id: string) => (this.entities.get(id)?.kind === 'function' ? 0 : this.entities.has(id) ? 1 : 2);
  for (const [level, head, text, color] of [
    ['cut', 'lvCut', 'cutText', 'var(--cc-broken)'],
    ['risk', 'lvRisk', 'riskText', 'var(--cc-affected)'],
    ['behavior', 'lvBehavior', 'behaviorText', 'var(--cc-behavior)'],
  ] as const) {
    const list = [...imp.reached].filter(([, r]) => r.level === level).sort((a, b) => a[1].dist - b[1].dist || order(a[0]) - order(b[0]));
    if (!list.length) continue;
    html += `<h3 class="${level === 'cut' ? 'bad' : level === 'risk' ? 'warn' : 'beh'}">${esc(t(head))} (${list.length})</h3><div class="row q">${esc(t(text))}</div><ul class="lst">`;
    for (const [id, r] of list.slice(0, 40))
      html += `<li><span class="dot" style="background:${color}"></span><a data-entity="${esc(id)}">${esc(this.nameOf(id))}</a><span class="args">+${r.dist} · ${esc(this.nameOf(r.cause))}</span></li>`;
    if (list.length > 40) html += `<li class="q">${esc(t('legendMore', { n: list.length - 40 }))}</li>`;
    html += '</ul>';
  }
  html += '<div class="row">';
  if (this.settings?.host !== false) html += `<button class="btn" data-act="rebase">${esc(t('compareWith'))}</button>`;
  html += `${backAction()}<button class="btn" data-act="hide">${esc(t('hideChanges'))}</button></div>`;
  this.details.innerHTML = html;
  this.details.hidden = false;
  this.details.querySelector<HTMLElement>('[data-act=rebase]')?.addEventListener('click', () => api.postMessage({ type: 'changes', pick: true }));
  this.details.querySelector<HTMLElement>('[data-act=hide]')?.addEventListener('click', () => this.clearChanges());
  this.wireDetails(null);
  this.panelShown('changes');
}

/** Entity / file ids represented by a visible node (itself and everything collapsed into it). */
export function idsUnder(this: App, nodeId: string): Set<string> {
  const out = new Set<string>();
  if (!this.tree) return out;
  const walk = (id: string) => {
    const tn = this.tree!.nodes.get(id);
    if (!tn) return;
    if (tn.entity) out.add(tn.entity.id);
    if (tn.file) out.add(tn.file.id);
    tn.children.forEach(walk);
  };
  walk(nodeId);
  return out;
}

export function showProblems(this: App): void {
  const h = this.health;
  if (!h || !this.graph) return;
  const info = this.diagSets.get('compile')?.info ?? this.diagSets.get('build')?.info;
  let html = `<h2><span class="pill bad">✕</span>${esc(t('problems'))}<button class="close">✕</button></h2>`;
  html += `<div class="row"><span class="flag bad">${esc(t('errorsN', { n: h.errors }))}</span><span class="flag warn">${esc(t('affectedN', { n: h.affected.size }))}</span>`;
  html += `<span class="flag">${esc(t('unpoweredN', { n: h.unpowered.size }))}</span>${h.warningCount ? `<span class="flag">${esc(t('warningsN', { n: h.warningCount }))}</span>` : ''}</div>`;
  html += `<div class="row q">${esc(info ? t('checkedWith', { c: info.checkedC, p: info.checkedPython, ms: info.ms }) : t('notVerified'))}</div>`;
  if (this.settings?.trusted === false) html += `<div class="row q">${esc(t('untrusted'))}</div>`;
  if (this.settings?.host !== false) html += `<div class="row"><button class="btn" data-act="verify">✓ ${esc(t('verifyAgain'))}</button></div>`;
  const impactOf = new Map<string, number>();
  for (const a of h.affected.values()) impactOf.set(a.cause, (impactOf.get(a.cause) ?? 0) + 1);
  for (const [target, diags] of h.broken) {
    if (target.startsWith('py:mod:') && h.broken.get('f:' + target.slice(7)) === diags) continue;
    const n = impactOf.get(target) ?? 0;
    html +=
      `<h3><a data-entity="${esc(target)}" class="bad">✕ ${esc(this.nameOf(target))}</a>${n ? ` <span class="nocase warn">→ ${esc(t('affectedN', { n }))}</span>` : ''}</h3>` +
      `<ul class="lst">${diags.slice(0, 12).map((d) => this.diagItem(d)).join('')}</ul>`;
  }
  const aff = [...h.affected.entries()].filter(([id]) => this.entities.get(id)?.kind === 'function').sort((a, b) => a[1].dist - b[1].dist);
  if (aff.length) {
    html += `<h3 class="warn">⚠ ${esc(t('impact'))}</h3><ul class="lst">`;
    for (const [id, a] of aff.slice(0, 30))
      html += `<li><span class="dot" style="background:var(--cc-affected)"></span><a data-entity="${esc(id)}">${esc(this.nameOf(id))}</a><span class="args">+${a.dist} · ${esc(this.nameOf(a.cause))}</span></li>`;
    html += '</ul>';
  }
  const warn = [...h.warnings.values()].flat();
  if (warn.length) html += `<h3>${esc(t('warningsN', { n: warn.length }))}</h3><ul class="lst">${warn.slice(0, 40).map((d) => this.diagItem(d)).join('')}</ul>`;
  if (info?.notes.length) html += `<h3>${esc(t('notes'))}</h3>${info.notes.map((x) => `<div class="row q">${esc(x)}</div>`).join('')}`;
  this.details.innerHTML = html;
  this.details.hidden = false;
  this.details.querySelector<HTMLElement>('[data-act=verify]')?.addEventListener('click', () => api.postMessage({ type: 'verify' }));
  this.wireDetails(null);
  this.panelShown('problems');
}

export function renderNodeDetails(this: App, n: PNode, touching: PEdge[]): void {
  const tn = n.t;
  const e = tn.entity;
  const d = this.details;
  const asks: CodeSlot[] = [];
  const host = this.settings?.host !== false;
  const k = `--k:var(--cc-${tn.outside ? 'net' : tn.kind})`;
  let html = `<h2><span class="pill" style="${k}">${esc(tn.tag)}</span>${esc(tn.label)}<button class="close" title="Esc">✕</button></h2>`;
  html += `<div class="qn">${esc(e?.qname ?? tn.file?.path ?? tn.label)}</div>`;
  const flags = (e?.flags ?? []).filter((f) => f !== 'threadEntry');
  html += '<div class="row">';
  if (e?.flags?.includes('threadEntry')) html += `<span class="flag thread">⚡ ${esc(t('threadEntry'))}</span>`;
  for (const f of flags) html += `<span class="flag">${esc(f === 'decl' ? t('decl') : f)}</span>`;
  if (tn.fragment) html += `<span class="flag">${esc(t('fragmentNote'))}</span>`;
  html += '</div>';
  const part = this.graph?.partial;
  const partPath = part && tn.partial ? pathOfNode(tn) : undefined;
  if (part && tn.partial) html += `<div class="row q">${esc(t(tn.partial === 'skipped' ? 'partSkippedNote' : 'partDepNote'))}</div>`;
  const locs: string[] = [];
  if (e?.def) locs.push(this.locLink(e.def.file, e.def.line));
  if (e?.decl && (e.decl.file !== e.def?.file || e.decl.line !== e.def?.line)) locs.push(this.locLink(e.decl.file, e.decl.line));
  if (!e && tn.loc) locs.push(this.locLink(tn.loc.file, tn.loc.line));
  if (locs.length) html += `<div class="row">${locs.join(' · ')}</div>`;
  html += this.outsideSection(tn);
  if (e?.kind === 'function') {
    const sig = declText(e);
    html += `<h3>${esc(t('params'))} → ${esc(t('returns'))}</h3><div class="sig code-slot" data-slot="sig">${esc(sig)}</div>`;
    if (host) asks.push({ slot: 'sig', ask: { file: '', line: 0, what: 'text', text: sig, lang: e.lang } });
    // every `return`, as written: what it gives back and when
    html += `<h3>${esc(t('retStatements'))}</h3>`;
    if (!e.def) html += `<div class="row q">${esc(t('noBody'))}</div>`;
    else if (host) {
      html += `<div class="code-slot" data-slot="ret"><span class="q">…</span></div>`;
      asks.push({ slot: 'ret', ask: { file: e.def.file, line: e.def.line, endLine: e.def.endLine, what: 'returns', lines: e.rets ?? [] } });
    }
  }
  if (e?.kind === 'class') html += this.classSection(e, host ? asks : undefined);
  html += this.problemsSection(n);
  html += this.impactSection(n);
  html += this.runtimeSection(n);
  if (e?.kind === 'function') html += this.hookSection(e);
  if (n.internal) html += this.internalSection(n, host ? asks : undefined);
  html += '<div class="row">';
  if (tn.loc) html += `<button class="btn" data-act="open">${esc(t('openSource'))}</button>`;
  html += `<button class="btn" data-act="focus">${esc(t('focus'))}</button>`;
  if (tn.children.length) html += `<button class="btn" data-act="toggle">${esc(n.container ? t('collapse') : t('expand'))}</button>`;
  const dirPath = tn.kind === 'dir' ? pathOfNode(tn) : undefined;
  if (dirPath !== undefined && dirPath !== this.state.folder) html += `<button class="btn" data-act="folder">📁 ${esc(t('folderOnly'))}</button>`;
  if (part && partPath !== undefined && host) {
    const files = this.filesUnder(partPath);
    const fits = files <= part.limit;
    const label = tn.kind === 'file' ? t('analyzeFile') : t('analyzeFolder', { n: files.toLocaleString() });
    html += `<button class="btn" data-act="analyze"${fits ? '' : ` disabled title="${esc(t('partOverLimit', { limit: part.limit.toLocaleString() }))}"`}>${esc(label)}</button>`;
  }
  if (e?.kind === 'function' && !tn.children.length) {
    const on = this.pinned.has(n.id);
    html += `<button class="btn" data-act="pins-toggle" title="${esc(t('pinsHint'))}">${esc(on ? t('pinsHide') : t('pinsShow'))}</button>`;
  }
  if (e && (e.kind === 'function' || e.kind === 'class')) html += `<button class="btn" data-act="whatif" title="${esc(t('whatIfHint'))}">${esc(t('whatIfRemoved'))}</button>`;
  html += '</div>';

  if (e && !n.container && !tn.children.length && e.kind === 'function') {
    const inc = this.graph!.relations.filter((r) => r.to === e.id);
    const out = this.graph!.relations.filter((r) => r.from === e.id);
    html += this.relList(t('incoming'), inc, 'from', host ? asks : undefined);
    html += this.relList(t('outgoing'), out, 'to', host ? asks : undefined);
  } else if (!(e?.kind === 'class' && !n.container && !tn.children.length)) {
    const inc = touching.filter((x) => !this.isInside(x.src, n.id));
    const out = touching.filter((x) => this.isInside(x.src, n.id) && !this.isInside(x.dst, n.id));
    html += this.edgeList(t('incoming'), inc, 'src');
    html += this.edgeList(t('outgoing'), out, 'dst');
  }
  if (tn.children.length) {
    const byKind = new Map<string, number>();
    const walk = (id: string) => {
      const c = this.tree!.nodes.get(id)!;
      byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + 1);
      c.children.forEach(walk);
    };
    tn.children.forEach(walk);
    html += `<h3>${esc(t('contains'))}</h3><div class="row">${[...byKind]
      .map(([kk, c]) => `<span class="pill" style="--k:var(--cc-${kk})">${esc(t(kk as ViewKind))} ${c}</span>`)
      .join(' ')}</div>`;
  }
  d.innerHTML = html;
  d.hidden = false;
  this.wireDetails(n.id, tn);
  this.panelShown('node', n.id);
  this.bindHookSection();
  if (e?.kind === 'class') this.wireMemberUses(n.id, e);
  if (asks.length) this.askCode(n.id, asks);
  if (this.showInternal) d.querySelector('.internal-calls')?.scrollIntoView({ block: 'start' });
  this.showInternal = false;
}

/** ↻: the calls that start and end inside this block, so they draw no wire out of it. */
export function internalSection(this: App, n: PNode, asks?: CodeSlot[]): string {
  const tree = this.tree!;
  const inside = (id: string) => {
    for (let c = id.startsWith('f:') ? tree.fileNode.get(id) : tree.entityNode.get(id); c; c = tree.nodes.get(c)?.parent ?? undefined) if (c === n.id) return true;
    return false;
  };
  const kinds = new Set(this.state.kinds);
  const minRank = CONF_RANK[this.state.minConf];
  const rels = this.graph!.relations
    .filter((r) => kinds.has(r.kind) && CONF_RANK[r.conf] >= minRank && inside(r.from) && inside(r.to))
    .sort((a, b) => b.count - a.count);
  if (!rels.length) return '';
  const items = rels.slice(0, 60).map((r, k) => {
    const site = r.sites?.[0];
    let code = '';
    if (asks && site && k < 15) {
      const slot = 's' + asks.length;
      asks.push({ slot, ask: { file: site.file, line: site.line, what: 'stmt' } });
      code = `<div class="code-slot" data-slot="${slot}"></div>`;
    }
    return (
      `<li class="conf-${r.conf}"><span class="dot" style="background:var(--cc-${r.kind})"></span>` +
      `<span><a data-entity="${esc(r.from)}">${esc(this.nameOf(r.from))}</a> ${esc(KIND_ICON[r.kind])} <a data-entity="${esc(r.to)}">${esc(this.nameOf(r.to))}</a></span>` +
      `<span class="cnt">${r.count > 1 ? '×' + r.count : ''}</span>` +
      (site ? `<span class="args">${site.args ? esc('(' + site.args.join(', ') + ')') + ' ' : ''}${this.locLink(site.file, site.line)}</span>` : '') +
      code +
      `</li>`
    );
  });
  const total = rels.reduce((s, r) => s + r.count, 0);
  return `<h3 class="internal-calls">↻ ${esc(t('internalCalls'))} (${total})</h3><div class="row q">${esc(t('internalHint'))}</div><ul class="lst">${items.join('')}</ul>`;
}

/** Class: its members, family, where its objects are made, and where they live. */
export function classSection(this: App, e: Entity, asks?: CodeSlot[]): string {
  const rels = this.graph!.relations;
  let html = '';
  if (e.fields?.length) {
    const text = e.fields.map((f) => (e.lang === 'python' ? `${f.name}${f.type ? ': ' + f.type : ''}` : `${f.type ?? ''} ${f.name ?? ''};`.trim())).join('\n');
    html += `<h3>${esc(t('members'))} (${e.fields.length})</h3><div class="sig code-slot" data-slot="mem">${esc(text)}</div>`;
    asks?.push({ slot: 'mem', ask: { file: '', line: 0, what: 'text', text, lang: e.lang } });
    html += this.memberUsesSection(e);
  }
  const link = (id: string, extra = '') =>
    `<li><span class="dot" style="background:var(--cc-inherit)"></span><a data-entity="${esc(id)}">${esc(this.nameOf(id))}</a>${extra ? `<span class="args">${extra}</span>` : ''}</li>`;
  const bases = rels.filter((r) => r.kind === 'inherit' && r.from === e.id);
  const derived = rels.filter((r) => r.kind === 'inherit' && r.to === e.id);
  if (bases.length) html += `<h3>${esc(t('bases'))} (${bases.length})</h3><ul class="lst">${bases.map((r) => link(r.to)).join('')}</ul>`;
  if (derived.length) html += `<h3>${esc(t('derived'))} (${derived.length})</h3><ul class="lst">${derived.map((r) => link(r.from)).join('')}</ul>`;
  html += this.relList(t('createdAt'), rels.filter((r) => r.kind === 'instantiate' && r.to === e.id), 'from', asks);
  // where objects of it live: members of other classes, parameters, return values (types looked up by scope)
  this.typeIndex ??= new TypeIndex(this.graph!);
  const use = typeUsages(this.graph!, e, this.typeIndex);
  // one step further up: where each holder itself goes (click it to keep climbing)
  const onward = (id: string): string => {
    const h = this.graph!.entities.find((x) => x.id === id);
    if (!h) return '';
    const up = typeUsages(this.graph!, h, this.typeIndex);
    const names = [...up.holders.map((u) => `${u.id}|${this.nameOf(u.id)}.${u.name}`), ...up.takers.map((u) => `${u.id}|${this.nameOf(u.id)}(${u.name ?? ''})`)];
    if (!names.length) return '';
    const shown = names.slice(0, 4).map((s) => {
      const [i, label] = [s.slice(0, s.indexOf('|')), s.slice(s.indexOf('|') + 1)];
      return `<a data-entity="${esc(i)}">${esc(label)}</a>`;
    });
    return `<div class="onward">↳ ${esc(t('goesOn', { name: h.name }))} ${shown.join(', ')}${names.length > 4 ? ` +${names.length - 4}` : ''}</div>`;
  };
  const holders = use.holders.map((u) => link(u.id, esc(`${u.name}: ${u.type}`)).replace(/<\/li>$/, `${onward(u.id)}</li>`));
  const takers = use.takers.map((u) => link(u.id, esc(`${u.name ?? ''}: ${u.type}`)));
  const givers = use.givers.map((u) => link(u.id, esc(`→ ${u.type}`)));
  const list = (title: string, items: string[]) => (items.length ? `<h3>${esc(title)} (${items.length})</h3><ul class="lst">${items.slice(0, 40).join('')}</ul>` : '');
  html += list(t('heldBy'), holders) + list(t('passedTo'), takers) + list(t('returnedBy'), givers);
  return html;
}

/** Each member with how many functions read and write it; opening one lists them (filled by `wireMemberUses`). */
export function memberUsesSection(this: App, e: Entity): string {
  this.typeIndex ??= new TypeIndex(this.graph!);
  this.memberIndex ??= new MemberIndex(this.graph!, this.typeIndex);
  const used = this.memberIndex.of(e.id);
  const rows = (e.fields ?? [])
    .filter((f) => f.name && used.has(f.name))
    .map((f) => {
      const sites = used.get(f.name!)!;
      const r = sites.filter((x) => !x.write).length;
      const w = sites.filter((x) => x.write).length;
      return `<li class="mu" data-mem="${esc(f.name!)}"><button class="mu-h"><code>${esc(f.name!)}</code><span class="args">${esc(t('readsWrites', { r, w }))}</span></button><div class="mu-list" hidden></div></li>`;
    });
  if (!rows.length) return '';
  return `<h3>${esc(t('memberUses'))}</h3><div class="row q">${esc(t('memberUsesHint'))}</div><ul class="lst mu-lst">${rows.join('')}</ul>`;
}

/** Opening a member lists the functions using it, with the line of code, and lights them up on the circuit. */
export function wireMemberUses(this: App, node: string, cls: Entity): void {
  const used = this.memberIndex?.of(cls.id);
  if (!used) return;
  const items = [...this.details.querySelectorAll<HTMLElement>('.mu')];
  for (const li of items) {
    li.querySelector<HTMLElement>('.mu-h')!.onclick = () => {
      const open = !li.classList.contains('open');
      for (const o of items) {
        o.classList.remove('open');
        o.querySelector<HTMLElement>('.mu-list')!.hidden = true;
      }
      if (!open) {
        this.select(node, false);
        return;
      }
      li.classList.add('open');
      const list = li.querySelector<HTMLElement>('.mu-list')!;
      list.hidden = false;
      const sites = [...(used.get(li.dataset.mem!) ?? [])].sort((a, b) => Number(b.write) - Number(a.write));
      const asks: CodeSlot[] = [];
      let html = '';
      for (const [k, site] of sites.slice(0, 16).entries()) {
        const fn = this.entities.get(site.fn);
        const file = fn?.def?.file ?? fn?.decl?.file;
        html += `<div class="mu-site"><span class="flag ${site.write ? 'mu-w' : 'mu-r'}">${esc(t(site.write ? 'writes' : 'reads'))}</span> <a data-entity="${esc(site.fn)}">${esc(this.nameOf(site.fn))}</a>`;
        if (file && this.settings?.host !== false) {
          html += `<div class="code-slot" data-slot="mu${k}"><span class="q">…</span></div>`;
          asks.push({ slot: `mu${k}`, ask: { file, line: site.lines[0], what: 'stmt' } });
        } else if (file) html += ` ${this.locLink(file, site.lines[0])}`;
        if (site.lines.length > 1) html += `<div class="row q">${site.lines.slice(1).map((l) => (file ? this.locLink(file, l) : String(l))).join(' · ')}</div>`;
        html += '</div>';
      }
      if (sites.length > 16) html += `<div class="row q">${esc(t('moreSites', { n: sites.length - 16 }))}</div>`;
      list.innerHTML = html;
      for (const a of list.querySelectorAll<HTMLElement>('[data-entity]')) a.onclick = () => this.revealEntity(a.dataset.entity!);
      for (const a of list.querySelectorAll<HTMLElement>('[data-open]')) a.onclick = () => this.openLoc(a.dataset.open!, Number(a.dataset.line));
      if (asks.length) this.askCode(node, asks, false);
      // light the blocks that read (blue) and write (orange) it
      const reads = new Set<string>();
      const writes = new Set<string>();
      for (const site of sites) {
        const b = this.proj?.repOf(site.fn);
        if (b && b !== node) (site.write ? writes : reads).add(b);
      }
      for (const b of writes) reads.delete(b);
      const nodes = new Set<string>([node, ...this.ancestorsVisible(node)]);
      for (const b of [...reads, ...writes]) for (const a of this.ancestorsVisible(b)) nodes.add(a);
      this.renderer.highlight({ node, nodes, edges: new Set(), reads, writes });
      this.flow.setFocus(new Set());
    };
  }
}

/** Ask the host for the code of these slots; the answer fills them if the panel still shows `node`. */
export function askCode(this: App, node: string, asks: CodeSlot[], fresh = true): void {
  const req = ++this.codeReq;
  if (fresh) this.codeAsked.clear(); // a new panel: earlier answers have nowhere to go
  this.codeAsked.set(req, { node, slots: asks.map((a) => ({ slot: a.slot, file: a.ask.file })) });
  api.postMessage({ type: 'code', req, items: asks.map((a) => a.ask) });
}

export function gotCode(this: App, req: number, items: (CodeSnip[] | null)[]): void {
  const asked = this.codeAsked.get(req);
  this.codeAsked.delete(req);
  if (!asked || this.details.hidden) return;
  asked.slots.forEach(({ slot, file }, i) => {
    const el = this.details.querySelector<HTMLElement>(`.code-slot[data-slot="${slot}"]`);
    if (!el) return;
    const snips = items[i];
    if (slot === 'sig' || slot === 'mem') {
      // coloured in place, no line numbers
      if (snips?.[0]?.html) el.innerHTML = snips[0].html.map((h, k) => h || esc(snips[0].lines[k])).join('\n');
      return;
    }
    if (!snips) el.innerHTML = '';
    else if (!snips.length) el.innerHTML = slot === 'ret' ? `<div class="row q">${esc(t('noReturn'))}</div>` : '';
    else el.innerHTML = snips.map((s) => this.snipHtml(file, s)).join('');
    for (const a of el.querySelectorAll<HTMLElement>('[data-open]')) a.onclick = () => this.openLoc(a.dataset.open!, Number(a.dataset.line));
  });
}

/** A snippet as code with line numbers, in the editor's colours; clicking it opens it. */
export function snipHtml(this: App, file: string, s: CodeSnip): string {
  const rows = s.lines.map((l, i) => `<span class="ln">${s.first + i}</span>${s.html?.[i] || esc(l) || ' '}`);
  return `<pre class="snip" data-open="${esc(file)}" data-line="${s.first}">${rows.join('\n')}</pre>`;
}

export function isInside(this: App, nid: string, container: string): boolean {
  for (let c: string | null = nid; c; c = this.proj?.nodes.get(c)?.parent ?? null) if (c === container) return true;
  return false;
}

/** `asks`: also show the whole statement of each first call site (filled in when the host answers). */
export function relList(this: App, title: string, rels: Relation[], end: 'from' | 'to', asks?: CodeSlot[]): string {
  if (!rels.length) return '';
  const sorted = [...rels].sort((a, b) => b.count - a.count).slice(0, 60);
  const items = sorted
    .map((r, k) => {
      const other = r[end];
      const args = r.sites?.[0]?.args;
      const site = r.sites?.[0];
      let code = '';
      if (asks && site && k < 15) {
        const slot = 's' + asks.length;
        asks.push({ slot, ask: { file: site.file, line: site.line, what: 'stmt' } });
        code = `<div class="code-slot" data-slot="${slot}"></div>`;
      }
      return (
        `<li class="conf-${r.conf}"><span class="dot" style="background:var(--cc-${r.kind})" title="${esc(t(r.kind))}"></span>` +
        `<a data-entity="${esc(other)}">${esc(KIND_ICON[r.kind])} ${esc(this.nameOf(other))}</a><span class="cnt">${r.count > 1 ? '×' + r.count : ''} ${esc(t(r.conf))}</span>` +
        (args || site ? `<span class="args">${args ? esc('(' + args.join(', ') + ')') + ' ' : ''}${site ? this.locLink(site.file, site.line) : ''}</span>` : '') +
        code +
        `</li>`
      );
    })
    .join('');
  return `<h3>${esc(title)} (${rels.length})</h3><ul class="lst">${items}</ul>`;
}

export function edgeList(this: App, title: string, edges: PEdge[], end: 'src' | 'dst'): string {
  if (!edges.length) return '';
  const items = edges
    .sort((a, b) => b.count - a.count)
    .slice(0, 60)
    .map((e) => {
      const other = this.proj!.nodes.get(e[end])!;
      return (
        `<li><span class="dot" style="background:var(--cc-${e.kind})"></span><a data-node="${esc(other.id)}">${esc(KIND_ICON[e.kind])} ${esc(other.t.label)}</a>` +
        `<span class="cnt">×${e.count}</span><span class="args">${esc(this.wireText(e))}</span></li>`
      );
    })
    .join('');
  return `<h3>${esc(title)} (${edges.length})</h3><ul class="lst">${items}</ul>`;
}

export function renderEdgeDetails(this: App, e: PEdge): void {
  const a = this.proj!.nodes.get(e.src)!.t;
  const b = this.proj!.nodes.get(e.dst)!.t;
  let html = `<h2><span class="pill" style="--k:var(--cc-${e.kind})">${esc(KIND_ICON[e.kind])} ${esc(t(e.kind))}</span>×${e.count}<button class="close">✕</button></h2>`;
  html += `<div class="row"><a data-node="${esc(e.src)}">${esc(a.label)}</a> → <a data-node="${esc(e.dst)}">${esc(b.label)}</a></div>`;
  html += `<div class="row"><span class="flag">${esc(t('confidence'))}: ${esc(t(e.conf))}</span>${e.returns ? `<span class="flag">${esc(t('returnFlow'))}</span>` : ''}</div>`;
  const items = e.rels
    .slice(0, 80)
    .map((r) => {
      const sites = (r.sites ?? [])
        .slice(0, 4)
        .map((s) => `${this.locLink(s.file, s.line)}${s.args ? ' <span class="q">' + esc('(' + s.args.join(', ') + ')') + '</span>' : ''}`)
        .join('<br>');
      const callee = this.entities.get(r.to);
      const sig = callee?.kind === 'function' ? signature({ t: { entity: callee } } as unknown as PNode) ?? '' : '';
      return (
        `<li class="conf-${r.conf}"><span class="dot" style="background:var(--cc-${r.kind})"></span>` +
        `<span><a data-entity="${esc(r.from)}">${esc(this.nameOf(r.from))}</a> → <a data-entity="${esc(r.to)}">${esc(this.nameOf(r.to))}</a></span>` +
        `<span class="cnt">${r.count > 1 ? '×' + r.count : ''}${r.via ? ' ' + esc(r.via) : ''}${this.wireHookButton(r)}</span>` +
        `<span class="args">${sig ? esc(sig) + '<br>' : ''}${sites}</span></li>`
      );
    })
    .join('');
  html += `<h3>${esc(t('sites'))} (${e.rels.length})</h3><ul class="lst">${items}</ul>`;
  this.details.innerHTML = html;
  this.details.hidden = false;
  this.wireDetails(null);
  this.panelShown('edge', e.id);
  this.bindWireHooks();
}

export function wireDetails(this: App, nodeId: string | null, tn?: TNode): void {
  const d = this.details;
  d.dataset.panel = '';
  d.querySelector('.close')?.addEventListener('click', () => this.select(null));
  for (const a of d.querySelectorAll<HTMLElement>('[data-open]')) a.onclick = () => this.openLoc(a.dataset.open!, Number(a.dataset.line));
  for (const a of d.querySelectorAll<HTMLElement>('[data-entity]')) {
    a.onclick = () => {
      const id = a.dataset.entity!;
      if (id.startsWith('f:')) {
        const nid = this.tree?.fileNode.get(id);
        if (nid) void this.reveal(nid);
      } else this.revealEntity(id);
    };
  }
  for (const a of d.querySelectorAll<HTMLElement>('[data-node]')) a.onclick = () => this.select(a.dataset.node!);
  for (const a of d.querySelectorAll<HTMLElement>('[data-follow]')) a.onclick = () => this.setFollow(a.dataset.follow!);
  for (const a of d.querySelectorAll<HTMLElement>('[data-span]')) a.onclick = () => this.seek(this.trace!.tr.spans.t[Number(a.dataset.span)]);
  for (const a of d.querySelectorAll<HTMLElement>('[data-th]')) a.onclick = () => this.chooseThread(Number(a.dataset.th) === this.soloThread ? null : Number(a.dataset.th), true);
  if (nodeId && tn) {
    d.querySelector<HTMLElement>('[data-act=open]')?.addEventListener('click', () => tn.loc && this.openLoc(tn.loc.file, tn.loc.line));
    d.querySelector<HTMLElement>('[data-act=focus]')?.addEventListener('click', () => this.setFocus({ id: nodeId, hops: 1 }));
    d.querySelector<HTMLElement>('[data-act=toggle]')?.addEventListener('click', () => this.toggle(nodeId));
    d.querySelector<HTMLElement>('[data-act=folder]')?.addEventListener('click', () => {
      const p = pathOfNode(tn);
      if (p !== undefined) this.setFolder(p);
    });
    d.querySelector<HTMLElement>('[data-act=analyze]')?.addEventListener('click', () => {
      const p = pathOfNode(tn);
      if (p !== undefined) this.analyzePart(p);
    });
    d.querySelector<HTMLElement>('[data-act=whatif]')?.addEventListener('click', () => tn.entity && this.whatIf(tn.entity.id));
    d.querySelector<HTMLElement>('[data-act=pins-toggle]')?.addEventListener('click', () => this.togglePins(nodeId));
  }
}
