/**
 * A run on the circuit: the live view (threads, container cards, swimlanes), the replay (play, seek, step, threads,
 * containers, views of other containers kept in step) and the data passed along.
 *
 * Methods of the view's `App` (main.ts), installed on its prototype: `this` is the App.
 */
import { exceptionHtml, exceptionType } from './endflag';
import { t } from './i18n';
import type { PNode, Projection } from './projection';
import { esc, type PinValues } from './render';
import { Timeline, replayRate } from './timeline';
import { LiveLanes } from './livelanes';
import { ProcBar, type ProcCard } from './procbar';
import { ReplayCards } from './replaycards';
import { TraceModel, argsText, augmentGraph, fmtNs, retText, threadColor, valText } from './traceview';
import type { LiveUpdate } from '../core/runtime/live';
import type { RunTrace } from '../core/runtime/trace';
import { buildHeat } from '../core/runtime/heat';
import { api, readPalette, h } from './common';
import type { App } from './main';

/** Replay time shown before the first call when a replay starts before it (ms on screen). */
const LEAD_MS = 300;

/** Wires pulsing at once from one moment of a replay: more would run together. */
const MAX_PULSES = 40;

/** A container card's calls per second: over this much of the run. */
const RATE_WINDOW_MS = 1000;

export function clearTraceState(this: App): void {
  this.stopPlay();
  this.timeline?.el.remove();
  this.timeline = undefined;
  this.trace = undefined;
  this.rtmap = undefined;
  this.applyFlowMode();
  this.heat = undefined;
  this.heatOverlay = undefined;
  this.follow = null;
  this.soloThread = null;
  this.procThreads = null;
  this.replayCards = undefined;
  this.live = [];
  this.replay.t = 0;
  this.flow.setRunning(null);
}

export function setTrace(this: App, tr: RunTrace | null, notes: string[]): void {
  if (tr) this.endLive();
  this.clearTraceState();
  this.traceNotes = notes;
  if (tr) {
    this.trace = new TraceModel(tr);
    this.fnOfEntity = new Map(tr.fns.flatMap((f, i) => (f.id ? [[f.id, i] as [string, number]] : [])));
    this.applyFlowMode();
    this.heat = buildHeat(tr);
    this.timeline = new Timeline(this.trace, {
      seek: (x) => this.seek(x),
      togglePlay: () => this.togglePlay(),
      step: (d) => this.step(d),
      setSpeed: (x) => {
        this.replay.speed = x;
        this.timeline?.setSpeed(x);
        this.shareReplay();
      },
      selectSpan: (sp) => this.selectSpan(sp),
      soloThread: (th) => this.chooseThread(th, false),
      close: () => {
        this.setTrace(null, []);
        if (this.settings?.host !== false) api.postMessage({ type: 'clearTrace' });
      },
      fnName: (f) => this.fnName(f),
      t: (k, v) => t(k as never, v),
    });
    this.root.insertBefore(this.timeline.el, this.status);
    this.timeline.setTime(0);
    // each run starts at its own speed: real time, slowed down when the run is short
    this.replay.speed = this.timeline.speed;
  }
  if (tr?.procs && tr.procs.length > 1) {
    this.replayCards = new ReplayCards(tr, this.trace!, (k, v) => t(k as never, v));
    this.ensureProcBar().update(this.replayCards.at(0, true));
    this.procBar!.select(this.procSel);
    this.procThreads = this.procSel.size ? new Set(tr.procs.filter((p) => this.procSel.has(p.name)).flatMap((p) => p.threads)) : null;
    this.timeline?.setLanes(this.procThreads);
  } else if (!this.liveBar) this.dropProcBar();
  if (this.staticGraph) {
    this.graph = tr ? augmentGraph(this.staticGraph, tr) : this.staticGraph;
    // what the run talked to marks the Outside blocks and may add some of its own: blocks from this graph
    this.rebuildTree();
  }
  this.typeIndex = undefined;
  this.memberIndex = undefined;
  this.buildToolbar();
  this.buildLegend();
  // the picture keeps its place on screen: a run, its replay and the code alone show the same circuit (the wires only
  // a run found take no part in placing the blocks, layout.ts runOnly), so the view does not jump when the run
  // starts, ends or is closed; only a view with nothing drawn yet is fitted
  this.fitPending ||= !this.proj;
  void this.refresh();
}

export function fnName(this: App, f: number): string {
  const fn = this.trace?.tr.fns[f];
  if (!fn) return '?';
  return (fn.id && this.entities.get(fn.id)?.qname) || fn.name;
}

/** Trace functions shown by a visible block. */
export function fnsOfNode(this: App, id: string): Set<number> {
  const out = new Set<number>();
  this.rtmap?.fnNode.forEach((n, f) => {
    if (n === id) out.add(f);
  });
  return out;
}

export function togglePlay(this: App): void {
  if (this.replay.playing) this.stopPlay();
  else this.startPlay();
}

export function startPlay(this: App): void {
  if (!this.trace) return;
  if (this.replay.t >= this.trace.duration) this.replay.t = 0;
  // from before the first call: straight to a moment before it (a slowed-down replay of an interpreter's start-up
  // would show nothing for seconds)
  const first = this.trace.tr.spans.t[0];
  if (first !== undefined && this.replay.t < first) this.replay.t = Math.max(this.replay.t, first - LEAD_MS * this.rate());
  this.replay.playing = true;
  this.replay.wall = performance.now();
  this.timeline?.setPlaying(true);
  this.replay.raf = requestAnimationFrame(this.tick);
  this.shareReplay();
}

export function stopPlay(this: App): void {
  cancelAnimationFrame(this.replay.raf);
  if (!this.replay.playing) return;
  this.replay.playing = false;
  this.paintReplayCards(this.replay.t > 0); // the moment it stopped at, not the last throttled one
  this.timeline?.setPlaying(false);
  this.shareReplay();
}

/**
 * A run in progress: each thread's blocks light up in its colour (where it is right now), calls since
 * the last update pulse along their wires, busy functions show how many calls they just took.
 */
export function applyLive(this: App, u: LiveUpdate): void {
  if (!this.liveBar) {
    if (this.trace) this.setTrace(null, []);
    this.stopPlay();
    // built once (updates only change its text: a click on Stop must not land on a replaced button);
    // Stop first, since notifications cover the right end of the panel
    this.liveBar = h('div', { class: 'timeline ui live-bar', title: t('liveHint') });
    this.liveBar.innerHTML =
      `<div class="tl-head"><span class="live-dot"></span><b>${esc(t('live'))}</b>` +
      (this.settings?.host !== false ? `<button class="btn stop" title="${esc(t('stopHint'))}">■ ${esc(t('stopRun'))}</button>` : '') +
      `<span class="tl-time mono"></span><span class="flag live-calls"></span><span class="tl-threads"></span></div>`;
    this.liveBar.querySelector<HTMLElement>('.stop')?.addEventListener('click', () => api.postMessage({ type: 'stopRun' }));
    // a thread chip follows that thread in the circuit (again: all)
    this.liveBar.querySelector<HTMLElement>('.tl-threads')!.addEventListener('click', (e) => {
      const chip = (e.target as Element).closest<HTMLElement>('[data-th]');
      if (chip) this.setLiveSolo(Number(chip.dataset.th) === this.liveSolo ? null : Number(chip.dataset.th));
    });
    this.liveLanes = new LiveLanes({
      nameOf: (id) => this.graph?.entities.find((e) => e.id === id)?.qname ?? id,
      soloThread: (th) => this.setLiveSolo(th),
      t: (k, v) => t(k as never, v),
    });
    this.liveBar.querySelector('.tl-head')!.append(this.liveLanes.nowButton);
    this.liveBar.append(this.liveLanes.el);
    this.liveThreads = '';
    this.root.insertBefore(this.liveBar, this.status);
    this.buildLegend(); // what a run's blocks show
    this.applyFlowMode();
  }
  const prev = this.lastLive;
  this.lastLive = u;
  if (u.procs && u.procs.length > 1) {
    this.ensureProcBar().update(this.liveCards(u, prev));
    this.procBar!.select(this.procSel);
  }
  this.procThreads = this.procSel.size ? new Set(u.threads.filter((x) => x.proc && this.procSel.has(x.proc)).map((x) => x.id)) : null;
  this.liveLanes?.setFilter(this.procThreads);
  this.liveLanes?.push(u);
  this.liveBar.querySelector<HTMLElement>('.tl-time')!.textContent = `${(u.elapsedMs / 1000).toFixed(1)} s`;
  this.liveBar.querySelector<HTMLElement>('.live-calls')!.textContent = t('liveCalls', { n: u.calls.toLocaleString() });
  this.applyLiveHead(u);
  this.paintLive(u, true);
}

/**
 * What a live update shows on the circuit: where the shown threads are, and (`fresh`) the calls since the last
 * update along their wires and on the busiest blocks. With a container or a thread chosen, only theirs; what they
 * lit stays lit and the rest is dimmed.
 */
export function paintLive(this: App, u: LiveUpdate, fresh: boolean): void {
  const proj = this.proj;
  if (!proj) return;
  const shows = (th: number) => (this.liveSolo === null || th === this.liveSolo) && (!this.procThreads || this.procThreads.has(th));
  const procOk = (p?: string) => !this.procSel.size || !p || this.procSel.has(p);
  const solo = this.liveSolo;
  if (solo !== null) for (const st of u.stacks) if (st.th === solo) for (const f of st.fns) this.liveSoloPath.add(f);
  const onPath = (a: string, b: string) => solo === null || this.liveSoloPath.has(a) || this.liveSoloPath.has(b);
  const focused = solo !== null || this.procSel.size > 0;
  const lit = this.lit;
  // where every thread is: its stack, innermost first
  const active = new Map<string, { color: string; top: boolean }>();
  const owner = new Map<string, number>();
  for (const st of u.stacks) {
    if (!shows(st.th)) continue;
    const color = threadColor(st.th);
    let top = true;
    for (let i = st.fns.length - 1; i >= 0; i--) {
      const node = proj.repOf(st.fns[i]);
      if (!node) continue;
      if (top) owner.set(st.fns[i], st.th);
      if (!active.has(node)) active.set(node, { color, top });
      top = false;
    }
  }
  if (focused) for (const n of active.keys()) this.liveLit.nodes.add(n);
  // charges flow along the shown threads' call stacks, as in a replay
  if (this.liveEnds?.proj !== proj) this.liveEnds = { proj, map: wireMap(proj) };
  const running = new Set<string>();
  for (const st of u.stacks) {
    if (!shows(st.th)) continue;
    for (let i = 1; i < st.fns.length; i++) {
      const a = proj.repOf(st.fns[i - 1]);
      const b = proj.repOf(st.fns[i]);
      const edge = a && b && a !== b ? this.liveEnds.map.get(a + '\u0001' + b) : undefined;
      if (edge) running.add(edge);
    }
  }
  this.flow.setRunning(running);
  // something selected: only the threads in what it lights up
  if (lit) for (const n of active.keys()) if (!lit.nodes.has(n)) active.delete(n);
  this.renderer.setActive(active);
  if (!fresh) {
    this.paintLiveFocus(focused);
    return;
  }
  // calls since the last update, along their wires
  const pal = readPalette();
  let fired = 0;
  for (const [a, b, , p] of u.edges) {
    if (fired >= 40 || !a || !procOk(p) || !onPath(a, b)) continue;
    const na = proj.repOf(a);
    const nb = proj.repOf(b);
    const edge = na && nb && na !== nb ? this.liveEnds.map.get(na + '\u0001' + nb) : undefined;
    if (!edge) continue;
    if (focused) this.liveLit.edges.add(edge);
    if (lit && !lit.edges.has(edge)) continue;
    const th = owner.get(b) ?? owner.get(a);
    const color = th !== undefined ? threadColor(th) : pal.call;
    this.flow.pulse(edge, color, false, 600);
    if (nb) this.renderer.blink(nb, color);
    fired++;
  }
  // the busiest functions of the last moment
  const now = performance.now();
  const labelled = new Set(this.live.filter((x) => now - x.born < 900).map((x) => x.node));
  const counted = ([e, , p]: LiveUpdate['hot'][number]) =>
    procOk(p) && (solo === null || this.liveSoloPath.has(e)) && (!lit || lit.own.has(proj.repOf(e) ?? ''));
  for (const [e, n] of u.hot.filter(counted).slice(0, 5)) {
    const node = proj.repOf(e);
    if (!node || labelled.has(node)) continue;
    labelled.add(node);
    const th = owner.get(e);
    this.live.push({ node, text: `+${n.toLocaleString()}`, color: th !== undefined ? threadColor(th) : pal.call, born: now, up: true });
  }
  const life = 1500;
  this.live = this.live.filter((x) => now - x.born < life).slice(-30);
  this.renderer.liveLabels(
    this.live.map((x) => ({ node: x.node, text: x.text, color: x.color, age: (now - x.born) / life, up: x.up })),
    this.measure,
  );
  this.paintLiveFocus(focused);
}

export function paintLiveFocus(this: App, focused: boolean): void {
  if (this.lit) return; // a selected block or wire keeps its own highlight
  if (!focused) {
    this.renderer.highlight(null);
    return;
  }
  this.renderer.highlight({ nodes: this.withAncestors(this.liveLit.nodes), edges: this.liveLit.edges });
}

/** Nothing selected any more: a run lights up again what its thread or container choice shows. */
export function restoreRunFocus(this: App): void {
  if (this.lastLive) this.paintLiveFocus(this.liveSolo !== null || this.procSel.size > 0);
  else if (this.trace && (this.soloThread !== null || this.procThreads)) this.setSolo(this.soloThread, false);
}

/** Live: follow one thread in the circuit (null: all of them). */
export function setLiveSolo(this: App, th: number | null): void {
  this.liveSolo = th;
  this.liveSoloPath = new Set();
  this.liveLit = { nodes: new Set(), edges: new Set() };
  this.liveLanes?.setSolo(th);
  if (!this.lastLive) return;
  this.applyLiveHead(this.lastLive); // chips show the new choice
  this.paintLive(this.lastLive, false);
}

/** The container cards, on the right of the circuit (made once, kept between live and replay). */
export function ensureProcBar(this: App): ProcBar {
  if (!this.procBar) {
    this.procBar = new ProcBar({
      onSelect: (sel) => this.onProcSelect(sel),
      onOpen: this.settings?.host !== false ? (name) => api.postMessage({ type: 'splitTrace', proc: name }) : undefined,
      t: (k, v) => t(k as never, v),
    });
    this.stage.append(this.procBar.el);
  }
  return this.procBar;
}

export function dropProcBar(this: App): void {
  this.procBar?.el.remove();
  this.procBar = undefined;
}

/** Containers chosen: the circuit, the swimlanes and the replay show only theirs. */
export function onProcSelect(this: App, sel: ReadonlySet<string>): void {
  this.procSel = new Set(sel);
  this.liveLit = { nodes: new Set(), edges: new Set() };
  if (this.liveBar && this.lastLive) {
    const u = this.lastLive;
    this.procThreads = sel.size ? new Set(u.threads.filter((x) => x.proc && sel.has(x.proc)).map((x) => x.id)) : null;
    if (this.liveSolo !== null && this.procThreads && !this.procThreads.has(this.liveSolo)) this.setLiveSolo(null);
    this.liveLanes?.setFilter(this.procThreads);
    this.liveThreads = '';
    this.applyLiveHead(u);
    this.paintLive(u, false);
    return;
  }
  const tr = this.trace?.tr;
  if (!tr?.procs) return;
  this.procThreads = sel.size ? new Set(tr.procs.filter((p) => sel.has(p.name)).flatMap((p) => p.threads)) : null;
  if (this.soloThread !== null && this.procThreads && !this.procThreads.has(this.soloThread)) this.soloThread = null;
  this.timeline?.setLanes(this.procThreads);
  this.setSolo(this.soloThread, false);
}

/** The live bar's thread chips for the current choice. */
export function applyLiveHead(this: App, u: LiveUpdate): void {
  const procs = new Set(u.threads.map((x) => x.proc).filter(Boolean));
  const name = (x: LiveUpdate['threads'][number]) => (procs.size > 1 && x.proc ? `${x.proc} · ${x.name}` : x.name);
  const chips = u.threads
    .filter((x) => !this.procThreads || this.procThreads.has(x.id))
    .map(
      (x) =>
        `<button class="chip th${this.liveSolo === x.id ? ' on' : ''}" data-th="${x.id}" title="${esc(name(x))} — ${esc(t('liveThreadHint'))}"><i style="background:${threadColor(x.id)}"></i>${esc(name(x))}</button>`,
    )
    .join('');
  if (this.liveBar && chips !== this.liveThreads) {
    this.liveThreads = chips;
    this.liveBar.querySelector<HTMLElement>('.tl-threads')!.innerHTML = chips;
  }
}

/** Live container cards: calls per second from the calls since the previous update, and their recent history. */
export function liveCards(this: App, u: LiveUpdate, prev: LiveUpdate | undefined): ProcCard[] {
  const dt = prev ? Math.max(0.05, (u.elapsedMs - prev.elapsedMs) / 1000) : 0.25;
  return (u.procs ?? []).map((p) => {
    const spark = this.liveSpark.get(p.name) ?? [];
    spark.push(p.recent);
    if (spark.length > 40) spark.shift();
    this.liveSpark.set(p.name, spark);
    // calls per second over the last second: one update's count (a quarter of a second) swings from 0 to
    // hundreds with every burst, the sparkline already shows those swings
    const seen = this.liveRate.get(p.name) ?? [];
    seen.push({ t: u.elapsedMs, calls: p.calls });
    while (seen.length > 2 && u.elapsedMs - seen[1].t >= RATE_WINDOW_MS) seen.shift();
    this.liveRate.set(p.name, seen);
    const since = seen[0];
    const rate = u.elapsedMs > since.t ? ((p.calls - since.calls) * 1000) / (u.elapsedMs - since.t) : p.recent / dt;
    return {
      name: p.name,
      state: p.ended ? 'ok' : 'run',
      status: t(p.ended ? 'procEnded' : 'procRunning'),
      pid: p.pid,
      threads: p.threads,
      calls: p.calls,
      rate: p.ended ? 0 : rate,
      spark,
      colors: u.threads.filter((x) => x.proc === p.name).map((x) => threadColor(x.id)),
    };
  });
}

export function endLive(this: App): void {
  if (!this.liveBar) return;
  this.liveBar.remove();
  this.liveBar = undefined;
  this.liveLanes = undefined;
  this.liveSolo = null;
  this.liveSoloPath = new Set();
  this.liveLit = { nodes: new Set(), edges: new Set() };
  this.lastLive = undefined;
  this.liveSpark.clear();
  this.liveRate.clear();
  this.procThreads = null;
  this.dropProcBar();
  this.live = [];
  this.flow.setRunning(null);
  this.renderer.setActive(new Map());
  this.renderer.highlight(null);
  this.renderer.liveLabels([], this.measure);
  this.applyFlowMode();
  this.buildLegend();
}

/** Views of one run (one per container) play together: tell the others where this one is. */
export function shareReplay(this: App): void {
  if (this.syncing || !this.trace || this.settings?.host === false) return;
  api.postMessage({ type: 'replay', t: this.replay.t, playing: this.replay.playing, speed: this.replay.speed });
}

export function followReplay(this: App, t: number, playing: boolean, speed: number): void {
  if (!this.trace) return;
  this.syncing = true;
  try {
    if (speed !== this.replay.speed) {
      this.replay.speed = speed;
      this.timeline?.setSpeed(speed);
    }
    this.seek(t);
    if (playing && !this.replay.playing) this.startPlay();
    else if (!playing && this.replay.playing) this.stopPlay();
  } finally {
    this.syncing = false;
  }
}

/** ns of program time per ms of replay: 1× is real time. */
export function rate(this: App): number {
  return replayRate(this.replay.speed);
}

/** Calls / returns / exceptions in (t0, t1], and what goes out to the outside and comes in: pulses on wires, values on blocks. */
export function fire(this: App, t0: number, t1: number): void {
  const m = this.trace;
  const rt = this.rtmap;
  if (!m || !rt) return;
  const tr = m.tr;
  const s = tr.spans;
  const now = performance.now();
  const edgeOf = (i: number): string | undefined => {
    const p = s.parent[i];
    if (p >= 0) return rt.edgeOf(s.fn[p], s.fn[i]);
    const th = tr.threads.find((x) => x.id === s.th[i]);
    return th?.parent !== undefined ? rt.spawnEdge(th.parent, s.fn[i], s.t[i]) : undefined;
  };
  // with a block or wire selected, only the calls along its wires or into it
  const lit = this.lit;
  const mine = (i: number) => {
    if (!lit) return true;
    const node = rt.fnNode[s.fn[i]];
    if (node && lit.own.has(node)) return true;
    const e = edgeOf(i);
    return !!e && lit.edges.has(e);
  };
  const starts = m.startedIn(t0, t1, 600).filter((i) => this.showsThread(s.th[i]) && mine(i));
  const readable = starts.length <= 6;
  const seen = new Set<string>();
  const blinked = new Set<string>();
  for (const i of starts) {
    const f = s.fn[i];
    const edge = edgeOf(i);
    const color = threadColor(s.th[i]);
    // the block called blinks (once per call while the replay is slow enough to show each)
    const callee = rt.fnNode[f];
    if (callee && !blinked.has(callee)) {
      blinked.add(callee);
      this.renderer.blink(callee, color);
    }
    if (edge && !seen.has(edge) && seen.size < MAX_PULSES) {
      seen.add(edge);
      this.flow.pulse(edge, color, false, readable ? 700 : 450);
    }
    if (readable) {
      const node = rt.fnNode[f];
      const txt = argsText(tr.args[i], tr.lang);
      if (node && txt) this.live.push({ node, text: txt, color, born: now });
    }
  }
  // what went out to the outside and came in, along its wires
  const moved = new Set<string>();
  for (const x of rt.ioIn(t0, t1, 600)) {
    if (moved.size >= MAX_PULSES) break;
    if (moved.has(x.edge) || !this.showsThread(x.th) || (lit && !lit.edges.has(x.edge))) continue;
    moved.add(x.edge);
    const color = threadColor(x.th);
    this.flow.pulse(x.edge, color, false, 700);
    if (x.endpoint && !blinked.has(x.endpoint)) {
      blinked.add(x.endpoint);
      this.renderer.blink(x.endpoint, color);
    }
  }
  const ends = m.endedIn(t0, t1, 600).filter((i) => this.showsThread(s.th[i]) && mine(i));
  if (ends.length <= 6) {
    const ret = readPalette().ret;
    for (const i of ends) {
      const v = retText(tr.rets[i], tr.lang);
      if (!v) continue;
      const p = s.parent[i];
      const edge = p >= 0 ? rt.edgeOf(s.fn[p], s.fn[i]) : undefined;
      if (edge) this.flow.pulse(edge, ret, true, 650);
      const node = rt.fnNode[s.fn[i]];
      if (node) this.live.push({ node, text: '⟲ ' + v, color: ret, born: now, up: true });
    }
  }
  for (const x of tr.exceptions) {
    if (x.t <= t0 || x.t > t1 || x.fn < 0) continue;
    const node = rt.fnNode[x.fn];
    if (node && (!lit || lit.nodes.has(node))) this.live.push({ node, text: `✕ ${exceptionType(x, t)}`, color: '#ff4d5e', born: now });
  }
}

/** Blocks on the call stacks at the replay time glow in their thread's colour. */
export function applyReplay(this: App): void {
  const m = this.trace;
  const rt = this.rtmap;
  if (!m || !rt) return;
  const s = m.tr.spans;
  const active = new Map<string, { color: string; top: boolean }>();
  const showStacks = this.replay.playing || this.replay.t > 0;
  // once the replay is under way, charges flow along the threads' call stacks at the playhead (as in a live run)
  const running = showStacks ? new Set<string>() : null;
  if (showStacks) {
    for (const [th, span] of m.activeAt(this.replay.t)) {
      if (!this.showsThread(th)) continue;
      const color = threadColor(th);
      let top = true;
      for (let i = span; i >= 0; i = s.parent[i]) {
        const node = rt.fnNode[s.fn[i]];
        if (node && !active.has(node) && (!this.lit || this.lit.nodes.has(node))) active.set(node, { color, top });
        top = false;
        const p = s.parent[i];
        const edge = p >= 0 ? rt.edgeOf(s.fn[p], s.fn[i]) : undefined;
        if (edge) running!.add(edge);
      }
    }
  }
  this.flow.setRunning(running);
  this.renderer.setActive(active);
  this.renderer.pinValues(showStacks ? this.pinReplayValues(m, this.replay.t) : new Map());
  this.paintReplayCards(showStacks);
  const now = performance.now();
  const life = 1500;
  this.live = this.live.filter((x) => now - x.born < life).slice(-30);
  this.renderer.liveLabels(
    this.live.map((x) => ({ node: x.node, text: x.text, color: x.color, age: (now - x.born) / life, up: x.up })),
    this.measure,
  );
}

/** The container cards follow the playhead: a few times a second while playing, at once after a seek. */
export function paintReplayCards(this: App, started: boolean): void {
  if (!this.replayCards || !this.procBar) return;
  const now = performance.now();
  if (this.replay.playing && now - this.cardsAt < 200) return;
  this.cardsAt = now;
  this.procBar.update(this.replayCards.at(this.replay.t, !started));
}

/**
 * Replay: what the pins of the blocks with pins hold at time `t` — the arguments of the function's last call begun
 * by then (on a thread shown), and its return value once it has returned.
 */
export function pinReplayValues(this: App, m: TraceModel, t: number): Map<string, PinValues> {
  const out = new Map<string, PinValues>();
  const tr = m.tr;
  for (const id of this.pinned.keys()) {
    const e = this.proj?.nodes.get(id)?.t.entity;
    const f = e ? this.fnOfEntity.get(e.id) : undefined;
    if (f === undefined) continue;
    const span = m.lastCallOf(f, t, (i) => this.showsThread(tr.spans.th[i]));
    if (span < 0) continue;
    const args = new Map<string, string>();
    for (const a of tr.args[span] ?? []) args.set(a[0], valText(a[1], a[2], tr.lang, 40));
    const self = tr.selfs[span];
    const selfName = tr.lang === 'python' ? 'self' : 'this';
    if (self && !args.has(selfName)) args.set(selfName, valText('o', self, tr.lang));
    const ret = tr.spans.end[span] <= t ? retText(tr.rets[span], tr.lang) : '';
    out.set(id, { args, ret: ret || undefined, color: threadColor(tr.spans.th[span]) });
  }
  return out;
}

export function seek(this: App, t: number): void {
  if (!this.trace) return;
  this.replay.t = Math.max(0, Math.min(this.trace.duration, t));
  this.live = [];
  this.applyReplay();
  this.timeline?.setTime(this.replay.t);
  this.shareReplay();
}

/** Jump to the next / previous call (of the soloed thread) and show it. */
export function step(this: App, dir: 1 | -1): void {
  const m = this.trace;
  if (!m) return;
  this.stopPlay();
  const s = m.tr.spans;
  const ok = (i: number) => this.showsThread(s.th[i]);
  let target = -1;
  if (dir > 0) target = m.startedIn(this.replay.t, Infinity, 5000).find(ok) ?? -1;
  else {
    const list = m.startedIn(-1, this.replay.t - 1, Number.MAX_SAFE_INTEGER);
    for (let k = list.length - 1; k >= 0; k--)
      if (ok(list[k])) {
        target = list[k];
        break;
      }
  }
  if (target < 0) return;
  const tt = s.t[target];
  this.seek(tt);
  this.fire(tt - 1, tt);
  this.applyReplay();
  const node = this.rtmap?.fnNode[s.fn[target]];
  if (node) this.renderer.pulseNode(node);
  this.status.dataset.task = '';
  this.showNotice(`${this.fnName(s.fn[target])}${argsText(m.tr.args[target], m.tr.lang, 3) ? ' (' + argsText(m.tr.args[target], m.tr.lang, 3) + ')' : ''}`, 2500);
}

export function selectSpan(this: App, span: number): void {
  const m = this.trace;
  if (!m) return;
  const f = m.tr.spans.fn[span];
  this.seek(m.tr.spans.t[span]);
  const id = m.tr.fns[f]?.id;
  if (id) this.revealEntity(id);
}

/** The replay shows this thread: the soloed one, or one of the chosen containers'. */
export function showsThread(this: App, th: number): boolean {
  return (this.soloThread === null || th === this.soloThread) && (this.procThreads === null || this.procThreads.has(th));
}

/** Show only one thread's work (or the chosen containers'): its blocks and wires lit, the others dimmed. */
/** A thread chosen by the user (a chip): its path lit, in place of a selected block, wire or followed object. */
export function chooseThread(this: App, th: number | null, fromPanel: boolean): void {
  if (th !== null && (this.lit || this.selectedEdge || this.follow)) {
    this.soloThread = th;
    this.select(null); // lights the chosen thread (restoreRunFocus)
    if (fromPanel) this.showTraceSummary();
    return;
  }
  this.setSolo(th, fromPanel);
}

export function setSolo(this: App, th: number | null, fromPanel = true): void {
  this.soloThread = th;
  const rt = this.rtmap;
  const ths = th !== null ? new Set([th]) : this.procThreads;
  // a selected block or wire stays lit: the thread choice then only decides whose activity the replay shows
  if (!this.lit && (!ths || !rt)) {
    this.renderer.highlight(null);
    this.flow.setFocus(null);
  } else if (!this.lit && ths && rt) {
    const nodes = new Set<string>();
    const edges = new Set<string>();
    for (const [id, b] of rt.overlay.blocks) if (b.threads.some((x) => ths.has(x))) nodes.add(id);
    for (const [id, w] of rt.overlay.wires) if (w.threads.some((x) => ths.has(x))) edges.add(id);
    this.renderer.highlight({ nodes: this.withAncestors(nodes), edges, color: th !== null ? threadColor(th) : undefined });
    this.flow.setFocus(edges);
  }
  this.applyReplay();
  if (fromPanel) this.showTraceSummary();
}

/** Data tracking: light up every block an object passed through, in order. */
export function setFollow(this: App, id: string | null): void {
  this.follow = id;
  const m = this.trace;
  const rt = this.rtmap;
  if (!id || !m || !rt) {
    this.timeline?.setMarks([]);
    this.renderer.highlight(null);
    this.flow.setFocus(null);
    return;
  }
  const s = m.tr.spans;
  const sights = m.sightings(id);
  const nodes = new Set<string>();
  const edges = new Set<string>();
  let prev = -1;
  for (const x of sights) {
    const f = s.fn[x.span];
    const node = rt.fnNode[f];
    if (node) nodes.add(node);
    if (prev >= 0) {
      const e = rt.edgeOf(prev, f) ?? rt.edgeOf(f, prev);
      if (e) edges.add(e);
    }
    prev = f;
  }
  this.renderer.highlight({ nodes: this.withAncestors(nodes), edges });
  this.flow.setFocus(edges);
  this.timeline?.setMarks(sights.map((x) => ({ t: s.t[x.span], th: s.th[x.span] })));
  const obj = m.tr.objects.find((o) => o.id === id);
  const threads = [...new Set(sights.map((x) => s.th[x.span]))];
  let html = `<h2><span class="pill" style="--k:var(--cc-ret)">◆</span>${esc(t('dataTrail'))}<button class="close">✕</button></h2>`;
  html += `<div class="qn">${esc(obj?.label ?? '')} ${esc(id)}</div>`;
  html += `<div class="row">${threads.map((th) => this.threadChip(th)).join('')}<span class="flag">${esc(t('sightings', { n: sights.length }))}</span></div>`;
  if (threads.length > 1) html += `<div class="row"><span class="flag warn">⚠ ${esc(t('sharedAcross', { n: threads.length }))}</span></div>`;
  // where it went: per function, with the threads that handled it there
  const byFn = new Map<number, { n: number; th: Set<number>; first: number; roles: Set<string> }>();
  for (const x of sights) {
    const f = s.fn[x.span];
    const e = byFn.get(f) ?? byFn.set(f, { n: 0, th: new Set(), first: x.span, roles: new Set() }).get(f)!;
    e.n++;
    e.th.add(s.th[x.span]);
    e.roles.add(x.role === 'ret' ? t('returned') : x.role === 'self' ? 'self' : x.name ?? 'arg');
  }
  html += `<h3>${esc(t('passedThrough'))} (${byFn.size})</h3><ul class="lst">`;
  for (const [f, e] of [...byFn].sort((a, b) => s.t[a[1].first] - s.t[b[1].first])) {
    html +=
      `<li><span class="dot" style="background:${threadColor(s.th[e.first])}"></span><a data-entity="${esc(m.tr.fns[f]?.id ?? '')}">${esc(this.fnName(f))}</a>` +
      `<span class="cnt">×${e.n} ${[...e.th].map((th) => `<span style="color:${threadColor(th)}">●</span>`).join('')}</span>` +
      `<span class="args">${esc([...e.roles].join(', '))} · <a data-span="${e.first}">${fmtNs(s.t[e.first])}</a></span></li>`;
  }
  html += '</ul>';
  // the first hand-overs, in time order
  html += `<h3>${esc(t('firstSteps'))}</h3><ul class="lst">`;
  const rows: { x: (typeof sights)[number]; n: number }[] = [];
  for (const x of sights) {
    const last = rows[rows.length - 1];
    if (last && s.fn[last.x.span] === s.fn[x.span] && s.th[last.x.span] === s.th[x.span] && last.x.role === x.role) last.n++;
    else rows.push({ x, n: 1 });
  }
  for (const { x, n } of rows.slice(0, 16)) {
    const f = s.fn[x.span];
    const role = x.role === 'ret' ? t('returned') : x.role === 'self' ? 'self' : x.name ?? 'arg';
    html +=
      `<li><span class="dot" style="background:${threadColor(s.th[x.span])}"></span><a data-entity="${esc(m.tr.fns[f]?.id ?? '')}">${esc(this.fnName(f))}</a>` +
      `<span class="cnt">${esc(role)}${n > 1 ? ' ×' + n : ''}</span><span class="args"><a data-span="${x.span}">${fmtNs(s.t[x.span])}</a></span></li>`;
  }
  html += '</ul>';
  this.details.innerHTML = html;
  this.details.hidden = false;
  this.wireDetails(null);
  this.panelShown('trail', id);
}

export function threadChip(this: App, th: number): string {
  const name = this.trace?.tr.threads.find((x) => x.id === th)?.name ?? `thread ${th}`;
  return `<a class="chip th${this.soloThread === th ? ' on' : ''}" data-th="${th}"><i style="background:${threadColor(th)}"></i>${esc(name)}</a>`;
}

/** Details panel: what this block did at runtime. */
export function runtimeSection(this: App, n: PNode): string {
  const m = this.trace;
  if (!m || !this.rtmap) return '';
  const fns = [...this.fnsOfNode(n.id)];
  const inside = n.container || n.t.children.length > 0;
  // the outside has no code to run: what the run did there is its own section (endpointRunSection)
  if (!fns.length) return inside || n.t.outside ? '' : `<h3>◉ ${esc(t('runTitle'))}</h3><div class="row q">○ ${esc(t('notExecuted'))}</div>`;
  const tr = m.tr;
  const s = tr.spans;
  let calls = 0;
  let ns = 0;
  const threads = new Set<number>();
  for (const f of fns) {
    calls += m.stats[f].n;
    ns += m.stats[f].ns;
    for (const th of m.stats[f].threads) threads.add(th);
  }
  let html = `<h3>◉ ${esc(t('runTitle'))}</h3>`;
  html += `<div class="row"><span class="flag">×${calls}</span><span class="flag">${fmtNs(ns)}</span>${[...threads].map((th) => this.threadChip(th)).join('')}</div>`;
  if (threads.size > 1) html += `<div class="row"><span class="flag thread">⚡ ${esc(t('ranOnThreads', { n: threads.size }))}</span></div>`;
  html += this.timeSection(fns);
  const main = fns.sort((a, b) => m.stats[b].n - m.stats[a].n)[0];
  const recent = m.recentCalls(main, 8);
  if (recent.length) {
    html += `<h3>${esc(t('recentCalls'))}</h3><ul class="lst">`;
    for (const i of recent) {
      const args = (tr.args[i] ?? []).filter((a) => a[0] !== 'self');
      const argHtml = args
        .slice(0, 4)
        .map((a) => {
          const v = esc(valText(a[1], a[2], tr.lang, 28));
          return `${esc(a[0])}=${a[3] && (a[1] === 'o' || a[1] === 'c') ? `<a data-follow="${esc(a[3])}">${v}</a>` : v}`;
        })
        .join(', ');
      const rv = tr.rets[i];
      const ret = rv && rv[0] !== 'n' ? ` → ${rv[2] && (rv[0] === 'o' || rv[0] === 'c') ? `<a data-follow="${esc(rv[2])}">${esc(valText(rv[0], rv[1], tr.lang, 28))}</a>` : esc(valText(rv[0], rv[1], tr.lang, 28))}` : '';
      const self = tr.selfs[i];
      html +=
        `<li><span class="dot" style="background:${threadColor(s.th[i])}"></span><span class="mono">(${argHtml || ''})${ret}</span>` +
        `<span class="cnt"><a data-span="${i}">${fmtNs(s.t[i])}</a></span>` +
        (self ? `<span class="args">self <a data-follow="${esc(self)}">@${esc(self.slice(-6))}</a> · ${fmtNs(s.end[i] - s.t[i])}</span>` : `<span class="args">${fmtNs(s.end[i] - s.t[i])}</span>`) +
        `</li>`;
    }
    html += '</ul>';
  }
  const exc = tr.exceptions.filter((x) => fns.includes(x.fn));
  if (exc.length) {
    html += `<h3 class="bad">✕ ${esc(t('exceptions'))}</h3><ul class="lst">`;
    for (const x of exc.slice(0, 8))
      html += `<li><span class="dot" style="background:var(--cc-broken)"></span><span>${exceptionHtml(x, t)}</span><span class="cnt">${fmtNs(x.t)}</span></li>`;
    html += '</ul>';
  }
  return html;
}

/** The wire between two blocks, by `from\u0001to` (a call wire where there are several kinds). */
function wireMap(proj: Projection): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of proj.edges) if (!map.has(e.src + '\u0001' + e.dst) || e.kind === 'call') map.set(e.src + '\u0001' + e.dst, e.id);
  return map;
}
