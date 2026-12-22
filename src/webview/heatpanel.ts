/**
 * Heat: where the run's time went, on the circuit and in its panel, and the run summary.
 *
 * Methods of the view's `App` (main.ts), installed on its prototype: `this` is the App.
 */
import { endingOf } from '../core/runtime/ending';
import { endingFlag, exceptionHtml } from './endflag';
import { t } from './i18n';
import { esc } from './html';
import { pctText } from './scene/picture';
import { fmtNs, threadColor } from './traceview';
import type { RunTrace } from '../core/runtime/trace';
import { HEAT_LEVELS, calleesOf, callersOf, heatValue, hotPaths, ranking, waitOf, type FnHeat, type HeatMetric } from '../core/runtime/heat';
import { api } from './common';
import type { App } from './main';

/** Thread of every recorded call. */
function s_th(tr: RunTrace): number[] {
  return tr.spans.th;
}

export function heatMetric(this: App): HeatMetric {
  const m = this.state.heatMetric ?? 'self';
  return m === 'cpu' && !this.heat?.cpu ? 'self' : m;
}

export function setHeat(this: App, on: boolean): void {
  this.state.heat = on;
  this.save();
  this.buildToolbar();
  this.redraw();
  this.buildLegend();
  if (on) this.showHeat();
  else if (this.details.dataset.panel === 'heat' && !this.details.hidden) this.select(null);
}

export function setHeatMetric(this: App, m: HeatMetric): void {
  this.state.heatMetric = m;
  this.save();
  this.redraw();
  this.buildLegend();
  this.showHeat();
}

/** What the blocks show during a run and its replay: each look has one meaning, none of them heat. */
export function runLegend(this: App): string {
  // what the run talked to: the Outside blocks it used, and those only it found
  const io = this.trace && this.graph?.outside?.some((e) => e.run);
  return (
    (io
      ? `<div class="lg-x"><span class="sw-b seen"></span>${esc(t('lgRunSeen'))}</div>` +
        `<div class="lg-x"><span class="sw-b runonly"></span>${esc(t('lgRunOnly'))}</div>`
      : '') +
    `<div class="lg-x lg-sub">${esc(t('lgRunHead'))}</div>` +
    `<div class="lg-x" title="${esc(t('lgOnStackHint'))}"><span class="sw-r"></span>${esc(t('lgOnStack'))}</div>` +
    `<div class="lg-x" title="${esc(t('lgOnTopHint'))}"><span class="sw-r top"></span>${esc(t('lgOnTop'))}</div>` +
    `<div class="lg-x" title="${esc(t('lgBlinkHint'))}"><span class="sw-r blink"></span>${esc(t('lgBlink'))}</div>` +
    (this.liveBar ? `<div class="lg-x" title="${esc(t('lgRecentHint'))}"><span class="lg-n">+N</span>${esc(t('lgRecent'))}</div>` : '') +
    (this.heat && !this.heatOverlay ? `<div class="lg-x lg-sub">♨ ${esc(t('lgHeatOff'))}</div>` : '')
  );
}

export function heatLegend(this: App): string {
  const lv = HEAT_LEVELS.map((x) => `${Math.round(x * 100)}%`);
  const ranges = [`${lv[0]}–${lv[1]}`, `${lv[1]}–${lv[2]}`, `${lv[2]}–${lv[3]}`, `${lv[3]}–${lv[4]}`, `≥ ${lv[4]}`];
  return (
    `<div class="lg-x lg-sub">♨ ${esc(t('heatOfRun', { metric: t(this.heatMetric() === 'self' ? 'mSelf' : this.heatMetric() === 'total' ? 'mTotal' : 'mCpu') }))}</div>` +
    ranges.map((r, i) => `<div class="lg-x"><span class="sw-h l${i + 1}"></span>${esc(r)}</div>`).join('') +
    (this.heat?.cpu && this.heatMetric() === 'self' ? `<div class="lg-x"><span class="sw-h waiting"></span>${esc(t('lgWaiting'))}</div>` : '') +
    (this.heat?.cpu
      ? `<div class="lg-x"><span class="sw-h cpu"></span>${esc(t('cpuShort'))}</div><div class="lg-x"><span class="sw-h wait"></span>${esc(t('waitShort'))}</div>`
      : '')
  );
}

/** A function's line in heat lists: share, CPU / waiting bar (scaled to the first line), name, time, calls. */
export function heatRow(this: App, fh: FnHeat, m: HeatMetric, top: number): string {
  const model = this.heat!;
  const v = heatValue(fh, m);
  const width = top > 0 ? (64 * v) / top : 0;
  const wait = waitOf(fh);
  const split = m !== 'total' && wait !== undefined && fh.self > 0;
  const cpuPart = split ? (m === 'cpu' ? 1 : fh.cpu / fh.self) : 1;
  const bar =
    `<span class="bar" style="width:${Math.max(2, width).toFixed(1)}px">` +
    `<i class="c" style="width:${(cpuPart * 100).toFixed(1)}%"></i>${split && cpuPart < 1 ? `<i class="w" style="width:${((1 - cpuPart) * 100).toFixed(1)}%"></i>` : ''}</span>`;
  const id = this.trace?.tr.fns[fh.fn]?.id;
  const name = id ? `<a data-entity="${esc(id)}">${esc(this.fnName(fh.fn))}</a>` : `<span>${esc(this.fnName(fh.fn))}</span>`;
  const detail = [
    this.callsText(fh.calls, fh.calls ? (m === 'total' ? fh.total : fh.self) / fh.calls : 0),
    split && m === 'self' ? `${t('cpuShort')} ${pctText(fh.cpu / Math.max(1, fh.self))} · ${t('waitShort')} ${pctText(1 - fh.cpu / Math.max(1, fh.self))}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    `<li class="hrow"><span class="pct">${pctText(v / model.span)}</span><span class="nm">${bar}${name}</span>` +
    `<span class="cnt">${fmtNs(v)}</span><span class="args">${esc(detail)}</span></li>`
  );
}

export function callsText(this: App, n: number, avg: number): string {
  return n === 1 ? t('callOnce', { avg: fmtNs(avg) }) : t('callsAvg', { n: n.toLocaleString(), avg: fmtNs(avg) });
}

/** The heat panel: the hottest functions, where each thread's time goes, the hottest files. */
export function showHeat(this: App): void {
  const model = this.heat;
  const tr = this.trace?.tr;
  if (!model || !tr) return;
  const m = this.heatMetric();
  let html = `<h2><span class="pill" style="--k:var(--cc-heat-3)">♨</span>${esc(t('heatTitle'))}<button class="close">✕</button></h2>`;
  html += `<div class="seg metric" role="group">${(['self', 'total', 'cpu'] as HeatMetric[])
    .filter((x) => x !== 'cpu' || model.cpu)
    .map((x) => `<button data-metric="${x}" class="${x === m ? 'on' : ''}" title="${esc(t(x === 'self' ? 'mSelfHint' : x === 'total' ? 'mTotalHint' : 'mCpuHint'))}">${esc(t(x === 'self' ? 'mSelf' : x === 'total' ? 'mTotal' : 'mCpu'))}</button>`)
    .join('')}</div>`;
  html += `<div class="row q">${esc(t(m === 'self' ? 'mSelfHint' : m === 'total' ? 'mTotalHint' : 'mCpuHint'))}</div>`;
  html += `<div class="row"><span class="flag" title="${esc(t('runTimeHint'))}">${esc(model.wall > model.span * 1.02 ? t('runTimeNet', { t: fmtNs(model.span), wall: fmtNs(model.wall) }) : t('runTime', { t: fmtNs(model.span) }))}</span>`;
  if (!this.state.heat) html += `<button class="btn" data-act="heat-on">♨ ${esc(t('heatShow'))}</button>`;
  else html += `<button class="btn" data-act="heat-off">${esc(t('heatHide'))}</button>`;
  html += '</div>';
  const list = ranking(model, m, 15);
  const top = list.length ? heatValue(list[0], m) : 0;
  if (!list.length || top / model.span < HEAT_LEVELS[0]) html += `<div class="row q">${esc(t('heatNone'))}</div>`;
  if (list.length) html += `<h3>${esc(t('hotFns'))}</h3><ul class="lst">${list.map((fh) => this.heatRow(fh, m, top)).join('')}</ul>`;
  // where each thread's time goes
  const paths = hotPaths(model, 4);
  if (paths.length) {
    html += `<h3>${esc(t('hotPath'))}</h3><div class="row q">${esc(t('hotPathHint'))}</div>`;
    for (const path of paths) {
      html +=
        `<div class="row hpath">` +
        path
          .map((st, i) => {
            const id = tr.fns[st.fn]?.id;
            const name = esc(this.fnName(st.fn).split(/::|\./).pop() ?? '');
            return (i ? '<span class="arr">→</span>' : '') + (id ? `<a data-entity="${esc(id)}">${name}</a>` : name) + `<span class="q">${pctText(st.time / model.span)}</span>`;
          })
          .join('') +
        `</div>`;
    }
  }
  // by file: the self (or CPU) time of the functions in it
  const files = new Map<string, number>();
  for (const fh of model.fns) {
    const f = tr.fns[fh.fn]?.file;
    if (f) files.set(f, (files.get(f) ?? 0) + (m === 'cpu' ? Math.max(0, fh.cpu) : fh.self));
  }
  const fileList = [...files].filter(([, v]) => v / model.span >= HEAT_LEVELS[0]).sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (fileList.length > 1) {
    html += `<h3>${esc(t('byFile'))}</h3><ul class="lst">`;
    for (const [f, v] of fileList)
      html += `<li class="hrow"><span class="pct">${pctText(v / model.span)}</span><span class="nm"><a data-entity="${esc('f:' + f)}">${esc(f)}</a></span><span class="cnt">${fmtNs(v)}</span></li>`;
    html += '</ul>';
  }
  // how it was measured
  const notes: string[] = [];
  if (!model.exact) notes.push(t('heatFromEvents'));
  else notes.push(model.cal ? t('heatCalibrated', { t: fmtNs(model.cal[1]) }) : t('heatExact'));
  if (model.sampledEvery) notes.push(t('heatSampled', { t: fmtNs(model.sampledEvery) }));
  else if (!model.cpu) notes.push(t('heatNoCpu'));
  notes.push(t('heatShares'));
  html += `<h3>${esc(t('notes'))}</h3>${notes.map((x) => `<div class="row q">${esc(x)}</div>`).join('')}`;
  this.details.innerHTML = html;
  this.details.hidden = false;
  this.wireDetails(null);
  this.panelShown('heat');
  for (const b of this.details.querySelectorAll<HTMLElement>('[data-metric]')) b.onclick = () => this.setHeatMetric(b.dataset.metric as HeatMetric);
  this.details.querySelector<HTMLElement>('[data-act=heat-on]')?.addEventListener('click', () => this.setHeat(true));
  this.details.querySelector<HTMLElement>('[data-act=heat-off]')?.addEventListener('click', () => this.setHeat(false));
}

/** Details of a block: how much of the run it took, CPU or waiting, and who made it spend that time. */
export function timeSection(this: App, fns: number[]): string {
  const model = this.heat;
  if (!model) return '';
  const rows = fns.map((f) => model.byFn.get(f)).filter((x): x is FnHeat => !!x);
  if (!rows.length) return '';
  const sum = (k: 'self' | 'total' | 'calls') => rows.reduce((a, r) => a + r[k], 0);
  const self = sum('self');
  const calls = sum('calls');
  const cpuKnown = rows.every((r) => r.cpu >= 0) && model.cpu;
  const cpu = rows.reduce((a, r) => a + Math.max(0, r.cpu), 0);
  let html = `<h3>♨ ${esc(t('timeTitle'))}</h3><div class="row">`;
  html += `<span class="flag" title="${esc(t('mSelfHint'))}">${esc(t('mSelf'))} ${fmtNs(self)} · ${pctText(self / model.span)}</span>`;
  if (rows.length === 1) html += `<span class="flag" title="${esc(t('mTotalHint'))}">${esc(t('mTotal'))} ${fmtNs(rows[0].total)} · ${pctText(rows[0].total / model.span)}</span>`;
  if (cpuKnown) html += `<span class="flag">${esc(t('cpuShort'))} ${fmtNs(cpu)}</span><span class="flag">${esc(t('waitShort'))} ${fmtNs(Math.max(0, self - cpu))}</span>`;
  html += '</div>';
  html += `<div class="row q">${esc(this.callsText(calls, calls ? self / calls : 0))}${rows.length === 1 ? ' · ' + esc(t('longest', { t: fmtNs(rows[0].max) })) : ''}</div>`;
  const mine = new Set(fns);
  const edgeList = (edges: { from: number; to: number; calls: number; time: number }[], other: (e: { from: number; to: number }) => number) => {
    const merged = new Map<number, { calls: number; time: number }>();
    for (const e of edges) {
      const o = other(e);
      if (mine.has(o)) continue;
      const x = merged.get(o) ?? merged.set(o, { calls: 0, time: 0 }).get(o)!;
      x.calls += e.calls;
      x.time += e.time;
    }
    return [...merged].sort((a, b) => b[1].time - a[1].time).slice(0, 6);
  };
  const callers = edgeList(fns.flatMap((f) => callersOf(model, f)), (e) => e.from);
  const callees = edgeList(fns.flatMap((f) => calleesOf(model, f)), (e) => e.to);
  const item = (f: number, x: { calls: number; time: number }) => {
    const id = f >= 0 ? this.trace?.tr.fns[f]?.id : undefined;
    const name = f < 0 ? t('threadStart') : this.fnName(f);
    return `<li><span class="dot" style="background:var(--cc-heat-3)"></span>${id ? `<a data-entity="${esc(id)}">${esc(name)}</a>` : `<span>${esc(name)}</span>`}<span class="cnt">${fmtNs(x.time)}</span><span class="args">${pctText(x.time / model.span)} · ×${x.calls.toLocaleString()}</span></li>`;
  };
  if (callers.length) html += `<h3>${esc(t('callersByTime'))}</h3><ul class="lst">${callers.map(([f, x]) => item(f, x)).join('')}</ul>`;
  if (callees.length) html += `<h3>${esc(t('calleesByTime'))}</h3><ul class="lst">${callees.map(([f, x]) => item(f, x)).join('')}</ul>`;
  return html;
}

/** Run summary: exit, threads (who started whom), failures, data shared between threads. */
export function showTraceSummary(this: App): void {
  const m = this.trace;
  if (!m) return;
  const tr = m.tr;
  const ex = tr.exit;
  let html = `<h2><span class="pill" style="--k:var(--cc-call)">◉</span>${esc(t('runTitle'))}<button class="close">✕</button></h2>`;
  html += `<div class="qn">${esc(tr.command)}</div><div class="row">`;
  html += endingFlag(endingOf(ex), t);
  html += `<span class="flag">${fmtNs(tr.durationNs)}</span><span class="flag">${esc(t('callsN', { n: tr.spans.t.length }))}</span></div>`;
  if (this.settings?.host !== false) {
    const split = tr.procs && tr.procs.length > 1 ? `<button class="btn" data-act="split" title="${esc(t('splitHint'))}">⧉ ${esc(t('split'))}</button>` : '';
    html += `<div class="row"><button class="btn" data-act="rerun">▶ ${esc(t('runAgain'))}</button>${split}</div>`;
  }
  // processes (containers of a Compose run): how each ended, which threads are theirs
  if (tr.procs && tr.procs.length > 1) {
    html += `<h3>▣ ${esc(t('processes'))} (${tr.procs.length})</h3><ul class="lst">`;
    for (const p of tr.procs) {
      const flag = endingFlag(endingOf(p.exit), t);
      const name = this.settings?.host !== false ? `<a data-proc="${esc(p.name)}" title="${esc(t('splitOne'))}">${esc(p.name)}</a>` : esc(p.name);
      html +=
        `<li><span class="dot" style="background:var(--cc-call)"></span><b>${name}</b>${flag}` +
        `<span class="cnt">${p.threads.map((id) => `<span style="color:${threadColor(id)}">●</span>`).join('')}</span>` +
        (p.pid !== undefined ? `<span class="args">pid ${p.pid}</span>` : '') +
        `</li>`;
    }
    html += '</ul>';
  }
  // thread tree
  html += `<h3>⚡ ${esc(t('threads'))} (${tr.threads.length})</h3><ul class="lst">`;
  const kids = new Map<number, number[]>();
  for (const th of tr.threads) if (th.parent !== undefined) (kids.get(th.parent) ?? kids.set(th.parent, []).get(th.parent)!).push(th.id);
  const roots = tr.threads.filter((th) => th.parent === undefined || !tr.threads.some((x) => x.id === th.parent));
  const callsOf = new Map<number, number>();
  for (const th of s_th(tr)) callsOf.set(th, (callsOf.get(th) ?? 0) + 1);
  const row = (id: number, depth: number): string => {
    const th = tr.threads.find((x) => x.id === id)!;
    const entry = th.entry !== undefined ? this.fnName(th.entry) : '';
    let r =
      `<li><span class="dot" style="background:${threadColor(id)}"></span><span style="padding-left:${depth * 12}px">${depth ? '↳ ' : ''}${this.threadChip(id)}</span>` +
      `<span class="cnt">×${callsOf.get(id) ?? 0}</span>` +
      (entry ? `<span class="args">${esc(t('startsIn'))} <a data-entity="${esc(tr.fns[th.entry!]?.id ?? '')}">${esc(entry)}</a> · ${fmtNs((th.end ?? tr.durationNs) - th.start)}</span>` : '') +
      `</li>`;
    for (const k of kids.get(id) ?? []) r += row(k, depth + 1);
    return r;
  };
  html += roots.map((r) => row(r.id, 0)).join('') + '</ul>';
  // failures
  const fails = tr.exceptions.filter((x) => x.uncaught);
  if (fails.length) {
    html += `<h3 class="bad">✕ ${esc(t('exceptions'))}</h3><ul class="lst">`;
    for (const x of fails.slice(0, 12)) {
      const where = x.fn >= 0 ? `<a data-entity="${esc(tr.fns[x.fn]?.id ?? '')}">${esc(this.fnName(x.fn))}</a>` : esc(x.file ?? '');
      const path = (x.frames ?? []).map(([f]) => this.fnName(f).split(/::|\./).pop()).join(' → ');
      html +=
        `<li><span class="dot" style="background:var(--cc-broken)"></span><span>${exceptionHtml(x, t)}</span><span class="cnt"><a data-span-t="${x.t}">${fmtNs(x.t)}</a></span>` +
        `<span class="args">${where}${path ? ' · ' + esc(path) : ''}</span></li>`;
    }
    html += '</ul>';
  }
  // shared data
  const shared = tr.objects.filter((o) => o.threads.length > 1);
  const travel = tr.objects.filter((o) => o.threads.length <= 1);
  const objList = (list: typeof tr.objects) =>
    list
      .slice(0, 16)
      .map(
        (o) =>
          `<li><span class="dot" style="background:var(--cc-ret)"></span><a data-follow="${esc(o.id)}">◆ ${esc(o.label.length > 30 ? o.label.slice(0, 29) + '…' : o.label)}</a>` +
          `<span class="cnt">${o.threads.map((th) => `<span style="color:${threadColor(th)}">●</span>`).join('')}</span>` +
          `<span class="args">${esc(o.fns.slice(0, 4).map((f) => this.fnName(f).split(/::|\./).pop()).join(' → '))}${o.fns.length > 4 ? ' …' : ''} · ×${o.n}</span></li>`,
      )
      .join('');
  if (shared.length) html += `<h3>◆ ${esc(t('sharedData'))} (${shared.length})</h3><div class="row q">${esc(t('sharedHint'))}</div><ul class="lst">${objList(shared)}</ul>`;
  if (travel.length) html += `<h3>◆ ${esc(t('dataFlow'))} (${travel.length})</h3><ul class="lst">${objList(travel)}</ul>`;
  const notes = [...this.traceNotes, ...(tr.truncated ? [t('traceCapped', { n: tr.events })] : [])];
  if (notes.length) html += `<h3>${esc(t('notes'))}</h3>${notes.map((x) => `<div class="row q">${esc(x)}</div>`).join('')}`;
  if (tr.output.trim()) html += `<h3>${esc(t('output'))}</h3><pre class="sig out">${esc(tr.output.slice(-3000))}</pre>`;
  this.details.innerHTML = html;
  this.details.hidden = false;
  this.wireDetails(null);
  this.panelShown('run');
  this.details.querySelector<HTMLElement>('[data-act=rerun]')?.addEventListener('click', () => api.postMessage({ type: 'runTrace', compose: !!tr.procs || !!this.traceScope }));
  this.details.querySelector<HTMLElement>('[data-act=split]')?.addEventListener('click', () => api.postMessage({ type: 'splitTrace' }));
  for (const a of this.details.querySelectorAll<HTMLElement>('[data-proc]')) a.onclick = () => api.postMessage({ type: 'splitTrace', proc: a.dataset.proc });
  for (const a of this.details.querySelectorAll<HTMLElement>('[data-span-t]')) a.onclick = () => this.seek(Number(a.dataset.spanT));
}

export function openLoc(this: App, file: string, line: number): void {
  if (this.settings?.host === false) {
    this.showNotice(`${file}:${line}`, 2500);
    return;
  }
  api.postMessage({ type: 'open', file, line });
}
