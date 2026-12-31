/**
 * CodeGraph webview app.
 * State → project() → layout/ (a worker) → the circuit (scene/) and its charges (flow.ts), each on a canvas.
 */
import './style.css';
import { computeHealth, healthOf, type Health } from '../core/verify/health';
import { computeImpact, impactCounts, impactOf, removalOf, whatIfRemoved, type ChangeSet, type Impact } from '../core/analysis/impact';
import { entitiesOf, entitiesReady, membersOf } from '../core/analysis/lookup';
import type { CodeGraph, Confidence, Diagnostic, Entity, RelationKind } from '../core/analysis/model';
import { isUnder } from '../core/analysis/partial';
import { graphFrom, type GraphSent } from '../shared/graphpatch';
import { familyOf, languageOf } from '../shared/langs';
import { unpacked } from '../shared/pack';
import type { DiagSet, HostMessage, RunPauses, VerifyInfo, ViewSettings } from '../shared/protocol';
import { atOnce } from '../shared/slices';
import { Ahead } from './ahead';
import { FlowLayer, type FlowMode } from './flow';
import { inSlices, inTurn } from './giveway';
import { langNow, langs, setLang, t } from './i18n';
import type { Measure } from './layout/labels';
import { Layouts } from './layout/layouts';
import { startMaker } from './layout/maker';
import type { FlowDir, LayoutResult, LayoutStyle } from './layout/model';
import { sheetOf, type NamedSheet } from './layout/sheet';
import { ALL_KINDS, VIEW_LIMIT, effectiveLevel, overLimit, pickLevel, type PNode, type Projection } from './projection';
import type { HeatOverlay, Overlay } from './overlay';
import { esc } from './html';
import { Paintings, type Look } from './painting';
import { threadColor } from './scene/color';
import type { PinnedBlock } from './scene/picture';
import { Scene, type Hit } from './scene/scene';
import { blockPins, pinGeometry, type PinLookup } from './pins';
import { Timeline } from './timeline';
import { LiveLanes } from './livelanes';
import { ProcBar } from './procbar';
import { processesOf, type ReplayCards } from './replaycards';
import { graphWithRun, modelOf, type RuntimeMap, type TraceModel } from './traceview';
import type { LiveUpdate } from '../core/runtime/live';
import type { Peek } from '../core/source/peek';
import type { Run, RunTrace } from '../core/runtime/trace';
import type { ShownRun } from '../core/runtime/values';
import type { HeatMetric, HeatModel } from '../core/runtime/heat';
import type { Hook } from '../core/runtime/hooks';
import { Viewport } from './viewport';
import { api, KIND_ICON, epRoleText, readPalette, h } from './common';
import * as details from './details';
import * as replay from './replay';
import * as heatpanel from './heatpanel';
import * as folderview from './folderview';
import { folderGraph, folderPath } from './folderscope';
import * as tooltip from './tooltip';
import { LEVELS, OUTSIDE, hasSymbolsMode, levelWord, nodeOfPath, pathOfNode, type GroupMode, type TNode, type ViewKind, type ViewTree } from './tree';
import * as hookpanel from './hookpanel';
import * as history from './history';
import { installHistory, ViewHistory } from './viewhistory';
import { Trees, Views, type Grouping } from './views';

declare global {
  interface Window {
    __CODE_GRAPH_DEMO__?: { graph: CodeGraph; settings: ViewSettings; trace?: RunTrace };
  }
}

export interface UIState {
  level: ViewKind;
  levelChosen: boolean;
  mode: GroupMode;
  style: LayoutStyle;
  expand: string[];
  collapse: string[];
  kinds: RelationKind[];
  minConf: Confidence;
  /** Charges on the wires: `run` only while a run is followed live or replayed, else as FlowLayer's modes. */
  flow: FlowMode | 'run';
  focus: { id: string; hops: number } | null;
  selected: string | null;
  /** Only this workspace folder is drawn (folderscope.ts); null or absent: the whole workspace. */
  folder?: string | null;
  /** Show the problems overlay (red / orange / grey). */
  health: boolean;
  /** The legend is folded to its title. */
  legendFolded?: boolean;
  /** Wires to the outside were offered once (a state saved before them gets them switched on). */
  netSeen?: boolean;
  /** Function blocks drawn with their pins (entity ids). */
  pins?: string[];
  /** With a run: blocks glow by their share of its time, measured as `heatMetric`. */
  heat?: boolean;
  heatMetric?: HeatMetric;
}

const DEFAULT_STATE: UIState = {
  level: 'file',
  levelChosen: false,
  mode: 'files',
  style: 'circuit',
  expand: [],
  collapse: [],
  kinds: [...ALL_KINDS],
  minConf: 'guess',
  flow: 'run',
  focus: null,
  selected: null,
  health: true,
};

/** Before there is a graph. */
const NO_ENTITIES: ReadonlyMap<string, Entity> = new Map();

/** Threads listed in the legend; the rest are counted ("+3 more"). */
const LEGEND_THREADS = 8;

// ---------------------------------------------------------------------------

function makeMeasure(): Measure {
  const ctx = document.createElement('canvas').getContext('2d')!;
  const cs = getComputedStyle(document.body);
  const fam = cs.getPropertyValue('--cc-font').trim() || 'sans-serif';
  const mono = cs.getPropertyValue('--cc-mono').trim() || 'monospace';
  const known = new Map<string, Map<string, number>>();
  return (text, font) => {
    let widths = known.get(font);
    if (!widths) known.set(font, (widths = new Map<string, number>()));
    let w = widths.get(text);
    if (w === undefined) {
      ctx.font = font.replace('var(--cc-font)', fam).replace('var(--cc-mono)', mono);
      w = ctx.measureText(text).width;
      if (widths.size > 10_000) widths.clear();
      widths.set(text, w);
    }
    return w;
  };
}

const LOGO = `<svg viewBox="0 0 16 16"><rect x="1" y="1" width="5" height="5" rx="1.2" fill="none" stroke="var(--cc-call)" stroke-width="1.4"/><rect x="10" y="10" width="5" height="5" rx="1.2" fill="none" stroke="var(--cc-class)" stroke-width="1.4"/><path d="M6 3.5h3.5v9H10" fill="none" stroke="var(--cc-call)" stroke-width="1.4"/><circle cx="9.5" cy="8" r="1.6" fill="var(--cc-ret)"/></svg>`;

// ---------------------------------------------------------------------------

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- the methods in other files: Object.assign at the end of this file, typed from those files
export class App {
  state: UIState;
  settings?: ViewSettings;
  graph?: CodeGraph;
  tree?: ViewTree;
  proj?: Projection;
  layout?: LayoutResult;
  gen = 0;
  trees = new Trees();
  /** Counts the parts and groupings asked for (`regroup`). */
  regrouped = 0;
  views = new Views();
  layouts = new Layouts(startMaker);
  paintings = new Paintings();
  ahead = new Ahead(this);
  measure: Measure;
  scene: Scene;
  flow: FlowLayer;
  vp: Viewport<Hit>;
  /** Top-level blocks only the run found: beside the circuit, which stays where the code alone puts it (rebuildTree). */
  aside?: ReadonlySet<string>;
  /** Level and open / closed blocks of the picture on screen (put back when a change would not fit, see refresh). */
  drawn?: { level: ViewKind; expand: string[]; collapse: string[] };
  /** A workspace analyzed in part: the part revealed last (the most recently analyzed path). */
  partShown?: string;
  fitPending = true;
  selectedEdge: string | null = null;
  /**
   * What the selected block or wire lights up: `own` the block and what it contains (nothing for a wire), `nodes`
   * every lit block, `edges` every lit wire. While something is selected, a live run and a replay show its activity
   * only, and the thread or container choice no longer changes what is lit.
   */
  lit: { own: Set<string>; nodes: Set<string>; edges: Set<string> } | null = null;
  dir: FlowDir = 'RIGHT';
  diagSets = new Map<DiagSet, { diags: Diagnostic[]; info?: VerifyInfo }>();
  health?: Health;
  overlay?: Overlay;
  /** Change impact: what changed (against a git version, or "what if this were removed") and what it reaches. */
  changes?: ChangeSet;
  impact?: Impact;
  /** The block of a what-if, made again on every new graph. */
  whatIfId?: string;
  task?: { task: string; state: string; message?: string; done?: number; total?: number };
  /** Graph as analysed; `graph` adds the calls only a run revealed. */
  staticGraph?: CodeGraph;
  /** The number the host gave `staticGraph`, which the next one may be told by (shared/graphpatch.ts). */
  graphSeq?: number;
  trace?: TraceModel;
  rtmap?: RuntimeMap;
  /** Where the run's time went, on the circuit now. */
  heatOverlay?: HeatOverlay;
  /** Blocks of the current projection drawn with their pins. */
  pinned = new Map<string, PinnedBlock>();
  /** Replay: the trace's function index of each entity. */
  fnOfEntity = new Map<string, number>();
  timeline?: Timeline;
  traceNotes: string[] = [];
  /** This view shows one process (container) of a trace of several. */
  traceScope?: string;
  /** Applying another view's replay state: do not send it back. */
  syncing = false;
  /** A run in progress, followed live: its bar (threads, time, Stop). */
  liveBar?: HTMLElement;
  liveThreads = '';
  replay = { t: 0, playing: false, speed: 1, raf: 0, wall: 0 };
  /** Live: the blocks whose new calls were just counted on them, and when (ms). */
  counted = new Map<string, number>();
  follow: string | null = null;
  /** The views Back brings back (history.ts). */
  history = new ViewHistory();
  soloThread: number | null = null;
  /** Replay of several containers: their cards at the playhead (`cardsAt`: when they were last drawn). */
  replayCards?: ReplayCards;
  cardsAt = 0;
  /** Containers chosen in the container cards (empty: all), kept from the live view into its replay. */
  procSel = new Set<string>();
  /** Threads of the chosen containers in what is shown now (null: every thread). */
  procThreads: Set<number> | null = null;
  procBar?: ProcBar;
  /** Live: swimlanes, the thread followed in the circuit, and what it went through since. */
  liveLanes?: LiveLanes;
  liveSolo: number | null = null;
  liveSoloPath = new Set<string>();
  lastLive?: LiveUpdate;
  liveSpark = new Map<string, number[]>();
  /** Per container: elapsed time and calls of the updates within the last second (its calls per second). */
  liveRate = new Map<string, { t: number; calls: number }[]>();
  /** Live, with a container or thread chosen: what it lit so far, kept lit while the rest is dimmed. */
  liveLit = { nodes: new Set<string>(), edges: new Set<string>() };
  /** Hover previews of source lines from the host, by `file:line:count`; the one the tooltip waits for. */
  peeks = new Map<string, Peek | null>();
  peekAsked = new Map<number, string>();
  peekReq = 0;
  peekTimer = 0;
  peekWant = '';
  /** The preview in the tooltip now: plain lines get replaced when their colours arrive. */
  peekShown = '';
  /** Code the details panel asked the host for: which node it was for and which slots to fill. */
  codeReq = 0;
  /** The next details panel opens at its "calls inside" list (the ↻ badge was clicked). */
  showInternal = false;
  codeAsked = new Map<number, { node: string; slots: { slot: string; file: string }[] }>();
  lastHover?: PointerEvent;
  /** What the tooltip shows and where it was put: it stays there while the pointer stays on that element. */
  tip = { id: '', html: '', x: 0, y: 0 };
  /** The workspace's hooks, the threads they stopped in the run in progress, and the stops brought into view. */
  hooks: Hook[] = [];
  pauses: RunPauses | null = null;
  pauseSeen = new Set<string>();

  // DOM
  root = document.getElementById('app') ?? document.body.appendChild(h('div', { id: 'app' }));
  toolbar = h('div', { class: 'toolbar ui' });
  /** The circuit is a drawing: assistive technology is told what it shows (`updateStatus`), the panels are read. */
  stage = h('div', { class: 'stage', role: 'group' });
  details = h('aside', { class: 'details ui', hidden: '' });
  status = h('div', { class: 'status ui' });
  tooltip = h('div', { class: 'tooltip', hidden: '' });
  busy = h('div', { class: 'busy ui', hidden: '' });
  notice = h('div', { class: 'notice ui', hidden: '' });
  pauseBar = h('div', { class: 'pausebar ui', hidden: '' });
  legend = h('div', { class: 'legend ui' });
  /** The legend lists every thread (after "+N more"), not only the first ones. */
  legendAllThreads = false;
  empty = h('div', { class: 'empty' });
  canvas = h('canvas');

  constructor() {
    const saved = api.getState() as Partial<UIState> | undefined;
    this.state = { ...DEFAULT_STATE, ...saved };
    if (!this.state.netSeen) {
      if (!this.state.kinds.includes('net')) this.state.kinds = [...this.state.kinds, 'net'];
      this.state.netSeen = true;
    }
    setLang(document.body.dataset.lang ?? navigator.language);
    this.measure = makeMeasure();

    const main = h('div', { class: 'main' });
    main.append(this.stage, this.details);
    this.root.append(this.toolbar, main, this.status);
    this.scene = new Scene(this.stage);
    this.stage.append(this.canvas, this.legend, this.busy, this.notice, this.pauseBar, this.tooltip, this.empty);
    this.empty.innerHTML = `<div>${esc(t('analyzing'))}</div><div class="bar"><i></i></div>`;
    this.flow = new FlowLayer(this.canvas, readPalette());

    this.vp = new Viewport(this.stage, {
      onChange: () => {
        this.scene.setCamera(this.vp.x, this.vp.y, this.vp.k);
        this.flow.setTransform(this.vp.x, this.vp.y, this.vp.k, true);
      },
      pick: (x, y) => this.scene.pick(x, y),
      onTap: (hit, ev) => this.onTap(hit, ev),
      onDoubleTap: (hit, ev) => {
        if (!ev.ctrlKey && !ev.metaKey) this.onDoubleTap(hit);
      },
    });
    new ResizeObserver(() => {
      this.scene.resize();
      this.flow.resize();
      // phone rotated / panel reshaped: re-flow the circuit along the long side
      if (this.graph && this.direction() !== this.dir) {
        this.fitPending = true;
        void this.refresh();
      }
    }).observe(this.stage);
    new MutationObserver(() => this.flow.setPalette(readPalette())).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    this.stage.addEventListener('pointermove', (e) => this.onHover(e));
    this.stage.addEventListener('pointerleave', () => {
      this.scene.hover(null);
      this.ahead.over('');
      this.tooltip.hidden = true;
    });
    window.addEventListener('keydown', (e) => this.onKey(e));
    // the mouse's back button, as in a browser
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 3) return;
      e.preventDefault();
      void this.goBack();
    });
    window.addEventListener('message', (e) => this.onHost(e.data as HostMessage));
    this.buildToolbar();
    this.buildLegend();
    this.initPauseBar();
    this.applyFlowMode();
    this.flow.resize();
    api.postMessage({ type: 'ready' });
  }

  // -------------------------------------------------------------------------
  // host messages
  // -------------------------------------------------------------------------

  /** What the host sends is taken in one after the other, a large graph a few milliseconds at a time. */
  readonly onHost = inTurn((m: HostMessage) => this.take(m));

  private *take(m: HostMessage): Generator<void, void> {
    switch (m.type) {
      case 'progress': {
        const bar = this.empty.querySelector('.bar i') as HTMLElement | null;
        if (bar) bar.style.width = `${Math.round((100 * m.done) / Math.max(1, m.total))}%`;
        this.status.textContent = `${t('analyzing')} ${m.done}/${m.total}`;
        break;
      }
      case 'graph': {
        const g = yield* this.received(m);
        if (g) {
          yield* this.ready(yield* this.withRun(g), { pairSources: m.settings.headerWrapsSource !== false });
          this.setGraph(g, m.settings, m.reason);
          // a change of a graph this view does not hold (it was reloaded in between): the whole one again
        } else api.postMessage({ type: 'needGraph' });
        this.graphSeq = g && m.seq;
        break;
      }
      case 'cursor':
        this.onCursor(m.file, m.line);
        break;
      case 'focusFile':
        if (!this.inFolder(m.file)) yield* this.showFolder(null);
        this.focusFile(m.file);
        break;
      case 'revealPath': {
        if (!this.inFolder(m.path)) yield* this.showFolder(null);
        const id = this.tree && nodeOfPath(this.tree, m.path);
        if (!id) break;
        if (this.tree!.get(id)?.children.length) this.state.expand = [...new Set([...this.state.expand, id])];
        this.state.collapse = this.state.collapse.filter((c) => c !== id);
        void this.reveal(id);
        break;
      }
      case 'diagnostics':
        this.diagSets.set(m.set, { diags: m.diagnostics, info: m.info });
        if (this.graph) yield* healthOf(this.graph, this.mergedDiagnostics(this.graph));
        this.recomputeHealth();
        this.redraw();
        this.updateToolbarState();
        break;
      case 'task':
        this.task = m.state === 'done' || m.state === 'error' ? undefined : m;
        if (m.state === 'error' && m.message) this.showNotice(m.message, 8000);
        else if (m.state === 'progress' && m.message && m.task !== 'verify') this.status.dataset.task = m.message;
        this.updateToolbarState();
        break;
      case 'trace': {
        const run = m.trace && (yield* unpacked<ShownRun>(m.trace));
        if (run) yield* processesOf(yield* modelOf(run));
        if (this.staticGraph) yield* this.ready(yield* this.withRun(this.staticGraph, run));
        this.traceScope = run ? m.scope : undefined;
        this.setTrace(run, m.notes ?? []);
        break;
      }
      case 'showProblems':
        this.showProblems();
        break;
      case 'changes':
        // nothing from the host while the view shows a what-if of its own (its error aside)
        if (!m.changes && !m.error && this.whatIfId) break;
        if (this.graph && m.changes) yield* impactOf(this.graph, m.changes);
        this.changeView(() => {
          this.whatIfId = undefined;
          this.setChanges(m.changes, m.error);
        }, false);
        break;
      case 'replay':
        this.followReplay(m.t, m.playing, m.speed);
        break;
      case 'live':
        if (m.state === 'end') this.endLive();
        else if (m.update) this.applyLive(m.update);
        break;
      case 'peek':
        this.gotPeek(m.req, m.peek, m.final !== false);
        break;
      case 'code':
        this.gotCode(m.req, m.items);
        break;
      case 'peekReset':
        this.peeks.clear();
        this.peekWant = '';
        break;
      case 'hooks':
        this.setHooks(m.hooks, m.pauses);
        break;
      case 'error':
        this.showNotice(m.message, 8000);
        break;
      case 'showFolder':
        yield* this.showFolder(m.path || null);
        break;
    }
  }

  private *received(sent: GraphSent): Generator<void, CodeGraph | undefined> {
    const { staticGraph: graph, graphSeq: seq } = this;
    try {
      return yield* graphFrom(sent, graph && seq !== undefined ? { graph, seq } : undefined);
    } catch (e) {
      console.error(e);
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // what a graph is shown by
  // -------------------------------------------------------------------------

  /** A graph with what a run adds to it: the one shown now, if none is given (null: none is). */
  *withRun(g: CodeGraph, tr: Run | null | undefined = this.trace?.tr): Generator<void, CodeGraph> {
    return tr ? yield* graphWithRun(g, tr) : g;
  }

  /** What of a graph is shown, and how it is grouped. */
  private grouping(g: CodeGraph): Grouping {
    const { mode, folder } = this.state;
    return { mode: mode === 'symbols' && hasSymbolsMode(g) ? mode : 'files', folder: folder ?? null, pairSources: this.settings?.headerWrapsSource !== false };
  }

  /**
   * Works out in slices what the view needs to change to a graph, or to another part or grouping of it (`by`). It is
   * kept where it is looked for then (`setGraph`, `rebuildTree` …), so that the change itself takes no time.
   */
  *ready(g: CodeGraph, by: Partial<Grouping> = {}): Generator<void, void> {
    yield* entitiesReady(g);
    yield* this.trees.of(g, { ...this.grouping(g), ...by });
    yield* healthOf(g, this.mergedDiagnostics(g));
    const changes = this.whatIfId === undefined ? this.changes : yield* removalOf(g, this.whatIfId);
    if (changes) yield* impactOf(g, changes);
  }

  /** Changes the view to another part or grouping of the graph, unless another is asked for before that one is ready. */
  regroup(by: Partial<Grouping>, change: () => void): void {
    const turn = ++this.regrouped;
    const wanted = () => turn === this.regrouped;
    if (!this.graph) change();
    else void inSlices(this.ready(this.graph, by), wanted).then(() => wanted() && change());
  }

  /** Shows one folder alone, or all there is, once that is worked out. */
  private *showFolder(path: string | null): Generator<void, void> {
    if (this.graph) yield* this.ready(this.graph, { folder: folderPath(path) });
    this.setFolder(path);
  }

  /** Standalone demo: swap the whole dataset and reset the view. */
  loadDemo(g: CodeGraph, settings: ViewSettings, trace?: RunTrace): void {
    this.state = { ...DEFAULT_STATE, style: this.state.style, flow: this.state.flow };
    this.graph = undefined;
    this.staticGraph = undefined;
    this.graphSeq = undefined;
    this.partShown = undefined;
    this.diagSets.clear();
    this.fitPending = true;
    this.clearTraceState();
    this.setGraph(g, settings, 'initial');
    if (trace) {
      // CLI runs carry their build / runtime problems and notes along
      const extra = trace as RunTrace & { diagnostics?: Diagnostic[]; notes?: string[] };
      if (extra.diagnostics?.length) this.diagSets.set('runtime', { diags: extra.diagnostics });
      this.recomputeHealth();
      this.setTrace(trace, extra.notes ?? []);
    }
  }

  setGraph(g: CodeGraph, settings: ViewSettings, reason: 'initial' | 'update'): void {
    const first = !this.graph;
    // another workspace or sample: the views kept were of other code
    if (reason === 'initial') this.history.clear();
    const prev = this.staticGraph;
    this.staticGraph = g;
    this.graph = atOnce(this.withRun(g));
    this.settings = settings;
    setLang(settings.lang);
    this.flow.maxParticles = settings.maxParticles;
    if (g.compile && !this.diagSets.has('compile')) this.diagSets.set('compile', { diags: g.compile.diagnostics, info: g.compile.info });
    this.empty.hidden = g.files.length > 0;
    if (!g.files.length) this.empty.innerHTML = `<div>${esc(t('empty', { langs: langs() }))}</div>`;
    if (first && !(api.getState() as UIState | undefined)) {
      this.state.style = settings.layout;
      this.state.flow = settings.flow;
      this.state.minConf = settings.showGuesses ? 'guess' : 'likely';
      this.applyFlowMode();
    }
    this.rebuildTree();
    this.recomputeHealth();
    this.recomputeImpact();
    this.buildLegend(); // wires to the outside come and go with the code
    if (!this.state.levelChosen && (first || reason === 'initial')) {
      this.state.level = settings.defaultLevel === 'auto' ? pickLevel(this.tree!, this.blockBudget()) : settings.defaultLevel;
    }
    this.fitPending = this.fitPending || reason === 'initial';
    this.buildToolbar();
    if (!this.onPartial(g, prev)) void this.refresh();
  }

  /**
   * A workspace analyzed in part (CodeGraph.partial): says what is analyzed, and when a part was just analyzed,
   * opens it with every other part folded (true: that draws the view).
   */
  onPartial(g: CodeGraph, prev: CodeGraph | undefined): boolean {
    const part = g.partial;
    if (!part) {
      this.partShown = undefined;
      return false;
    }
    const fmt = (n: number) => n.toLocaleString();
    // how to start, once nothing is analyzed (not again at every re-analysis while it stays so)
    if (!part.paths.length && (!prev?.partial || prev.partial.paths.length)) this.showNotice(t('partIntro', { n: fmt(part.total), limit: fmt(part.limit) }), 15000);
    const gone = (part.dropped ?? []).filter((p) => prev?.partial?.paths.includes(p));
    if (gone.length) this.showNotice(t('partDropped', { limit: fmt(part.limit), paths: gone.join(', ') }), 9000);
    const newest = part.paths[part.paths.length - 1];
    if (newest === undefined || newest === this.partShown) return false;
    this.partShown = newest;
    void this.revealPart(newest);
    return true;
  }

  /** The part of the workspace analyzed last: open, every other part folded, framed in the view. */
  async revealPart(p: string): Promise<void> {
    // a part outside the folder shown: the whole workspace again, to show it
    if (!this.inFolder(p)) {
      if (this.graph) await inSlices(this.ready(this.graph, { folder: null }));
      this.state.folder = null;
      this.rebuildTree();
      this.buildToolbar();
    }
    const tree = this.tree;
    const id = tree && nodeOfPath(tree, p);
    if (!tree || !id) return this.refresh();
    const chain = [id, ...tree.around(id)];
    const onChain = new Set(chain);
    const collapse = new Set<string>();
    for (const q of this.graph?.partial?.paths ?? []) {
      const other = q === p ? undefined : nodeOfPath(tree, q);
      // the outermost block of the other part that is not on the way to this one
      const top = other ? [other, ...tree.around(other)].reverse().find((x) => !onChain.has(x)) : undefined;
      if (top) collapse.add(top);
    }
    // a level the new part reads at (unless one was chosen): its folders, or its files when they are few
    if (!this.state.levelChosen) this.state.level = pickLevel(tree, this.blockBudget());
    this.state.expand = chain;
    this.state.collapse = [...collapse];
    this.state.focus = null;
    this.state.selected = id;
    this.save();
    await this.refresh(undefined, true, id);
    // something else asked for meanwhile (a file to focus on): that one wins
    if (this.state.selected !== id || this.state.focus) return;
    const b = this.layout?.boxes.get(id);
    if (b) this.vp.fit(b.x, b.y, b.w, b.h, 40, 1.1, true);
    this.select(id);
  }

  /** Source files under a workspace path (`isUnder`). */
  filesUnder(p: string): number {
    let n = 0;
    for (const f of this.graph?.files ?? []) if (isUnder(f.path, p)) n++;
    return n;
  }

  /**
   * Double-click on a block with nothing read in it (a workspace analyzed in part): analyzed if it fits under the
   * limit, else said so (false: it opens as any block, to pick a folder inside it; so it does without the extension).
   */
  openPart(n: PNode): boolean {
    const part = this.graph?.partial;
    const p = part && n.t.partial === 'skipped' && !n.container ? pathOfNode(n.t) : undefined;
    if (!part || p === undefined) return false;
    if (this.settings?.host === false) {
      // nothing to analyze with (a page outside VS Code): it opens, to show what is in it
      this.showNotice(t('partNoHost'), 6000);
      return false;
    }
    const files = this.filesUnder(p);
    if (files > part.limit) {
      this.showNotice(t('partTooBig', { path: p, n: files.toLocaleString(), limit: part.limit.toLocaleString() }), 8000);
      return false;
    }
    this.analyzePart(p);
    return true;
  }

  /** Ask the host to analyze a folder or file next (older parts go when they no longer fit). */
  analyzePart(p: string): void {
    if (this.settings?.host === false) {
      this.showNotice(t('partNoHost'), 6000);
      return;
    }
    api.postMessage({ type: 'analyzePath', path: p });
    this.showNotice(t('partAnalyzing', { path: p }), 8000);
  }

  rebuildTree(): void {
    const { graph, staticGraph } = this;
    if (!graph) return;
    const by = this.grouping(graph);
    this.state.mode = by.mode;
    let tree = atOnce(this.trees.of(graph, by));
    if (!tree) {
      // nothing is left in the folder: all there is again
      this.showNotice(t('folderGone', { path: by.folder! }), 8000);
      this.state.folder = by.folder = null;
      this.save();
      tree = atOnce(this.trees.of(graph, by))!;
    }
    this.tree = tree;
    // (what a run adds to the code besides wires is on the Outside block)
    const alone = staticGraph && by.folder !== null ? folderGraph(staticGraph, by.folder) : staticGraph;
    this.aside = graph !== staticGraph && !alone?.outside?.length ? new Set([OUTSIDE]) : undefined;
    const out = tree.get(OUTSIDE);
    if (out) out.label = t('outside');
    if (!graph.partial) return;
    for (const n of tree.walk) {
      if (!n.rest) continue;
      const dirs = n.children.filter((c) => tree.get(c)?.kind === 'dir').length;
      n.label = t(dirs === n.children.length ? 'restDirs' : dirs ? 'restMixed' : 'restFiles', { n: n.children.length.toLocaleString() });
    }
  }

  get entities(): ReadonlyMap<string, Entity> {
    return this.graph ? entitiesOf(this.graph) : NO_ENTITIES;
  }

  /** Where the run's time went, if there is one and its trace tells. */
  get heat(): HeatModel | undefined {
    return this.trace?.heat;
  }

  /** Abstraction levels that exist for the languages in this graph (Namespace only for C++, …). */
  levels(): readonly ViewKind[] {
    return this.tree?.levels ?? LEVELS;
  }

  // -------------------------------------------------------------------------
  // pipeline
  // -------------------------------------------------------------------------

  counts = (n: PNode): string => {
    const tn = n.t;
    if (tn.endpoint) return `${epRoleText(tn.endpoint)}${tn.endpoint.proto ? ' · ' + tn.endpoint.proto.toUpperCase() : ''}`;
    if (tn.outside) return t('endpointsN', { n: tn.children.length });
    if (tn.partial && (tn.kind === 'dir' || tn.kind === 'file')) {
      const what = t(tn.partial === 'skipped' ? 'notAnalyzed' : 'dependency');
      if (tn.kind === 'file') return tn.partial === 'skipped' ? what : `${t('fns', { n: tn.fnCount })} · ${what}`;
      return `${t('filesN', { n: tn.fileCount.toLocaleString() })} · ${what}`;
    }
    switch (tn.kind) {
      case 'dir':
        return `${t('filesN', { n: tn.fileCount })} · ${t('fns', { n: tn.fnCount })}`;
      case 'file':
        return `${t('fns', { n: tn.fnCount })} · ${t('lines', { n: tn.file?.lines ?? 0 })}`;
      case 'class':
        return t('methods', { n: tn.fnCount });
      case 'namespace':
      case 'function':
        return t('fns', { n: tn.fnCount });
    }
  };

  save(): void {
    api.setState(this.state);
  }

  /** Based on the window, not the stage, so opening the details sheet doesn't re-flow the circuit. */
  direction(): FlowDir {
    if (this.state.style === 'network') return 'DOWN';
    return window.innerHeight > window.innerWidth * 1.15 ? 'DOWN' : 'RIGHT';
  }

  /** How many blocks fit legibly on this screen (phone ≈ 16, laptop ≈ 40). */
  blockBudget(): number {
    return Math.max(16, Math.min(45, (window.innerWidth * window.innerHeight) / 30000));
  }

  /** The sheet a projection is laid out on, at a level of the view, and its blocks drawn with their pins. */
  *sheet(proj: Projection, level: ViewKind): Generator<void, { named: NamedSheet; pinned: Map<string, PinnedBlock> }> {
    const { measure, counts, aside, layout } = this;
    const pinned = this.pinsOf(proj);
    const dir = this.direction();
    const named = yield* sheetOf(proj, {
      style: this.state.style,
      dir,
      measure,
      counts,
      pins: new Map([...pinned].map(([id, pb]) => [id, pb.geo])),
      aside,
      // what is on the screen at this level stays in its order; another level is a picture of its own
      ...(this.proj && layout && this.drawn?.level === level && this.dir === dir ? { after: { proj: this.proj, layout } } : {}),
    });
    return { named, pinned };
  }

  /**
   * What the state of the view shows, and the sheet that is laid out on; none when it is too much for a picture: the one
   * on screen stays. `opened`: the block just opened (or revealed); the others fold first when there is too much.
   */
  private *toShow(tree: ViewTree, graph: CodeGraph, opened?: string): Generator<void, { proj: Projection; named: NamedSheet; pinned: Map<string, PinnedBlock> } | undefined> {
    const s = this.state;
    const { proj, folded, expand, collapse } = yield* this.views.of(tree, graph, s, opened);
    const n = (x: number) => x.toLocaleString();
    const tooBig = overLimit(proj);
    if (tooBig && this.proj && this.drawn) {
      // still too big: the picture on screen stays, as it was
      Object.assign(s, { level: this.drawn.level, expand: [...this.drawn.expand], collapse: [...this.drawn.collapse] });
      this.save();
      this.updateToolbarState();
      this.showNotice(t('tooMany', { n: n(proj.nodes.size), w: n(proj.edges.length) }), 8000);
      return undefined;
    }
    if (folded.length) {
      s.expand = [...expand];
      s.collapse = [...collapse];
      this.save();
    }
    // nothing on screen yet: drawn as it is, said so
    if (tooBig) this.showNotice(t('tooMany', { n: n(proj.nodes.size), w: n(proj.edges.length) }), 8000);
    else if (folded.length) this.showNotice(t('foldedToFit', { n: folded.length, b: n(VIEW_LIMIT.blocks), w: n(VIEW_LIMIT.wires) }), 7000);
    return { proj, ...(yield* this.sheet(proj, s.level)) };
  }

  /** Draws what the state of the view shows. `anchor`: a block that keeps its place on screen; `opened`: as in `toShow`. */
  async refresh(anchor?: { id: string; sx: number; sy: number }, animate = true, opened?: string): Promise<void> {
    if (!this.graph || !this.tree) return;
    const gen = ++this.gen;
    const wanted = () => gen === this.gen;
    const next = await inSlices(this.toShow(this.tree, this.graph, opened), wanted);
    if (!next || !wanted()) return;
    const { proj, named, pinned } = next;
    const s = this.state;
    const busyTimer = setTimeout(() => {
      // (another picture was asked for since: that one says so itself, and may be there already)
      if (!wanted()) return;
      this.busy.innerHTML = `<span class="spin"></span>${esc(t('layingOut', { n: proj.leaves }))}`;
      this.busy.hidden = false;
    }, 160);
    if (animate) this.scene.expect();
    let layout: LayoutResult;
    try {
      layout = await this.layouts.get(named);
    } catch (err) {
      clearTimeout(busyTimer);
      if (!wanted()) return;
      this.busy.hidden = true;
      this.showNotice(String((err as Error)?.message ?? err), 8000);
      return;
    }
    await inSlices(this.paintings.of(layout, this.look(proj, pinned, named.sheet.dir)), wanted);
    clearTimeout(busyTimer);
    if (!wanted()) return;
    this.busy.hidden = true;
    this.drawn = { level: s.level, expand: [...s.expand], collapse: [...s.collapse] };
    // the same picture, rearranged (open / close, level, focus): blocks slide to their new places
    const before = this.proj && this.layout && this.proj.nodes.size && animate ? { x: this.vp.x, y: this.vp.y, k: this.vp.k } : undefined;
    this.proj = proj;
    this.layout = layout;
    this.pinned = pinned;
    this.dir = named.sheet.dir;
    this.vp.world = { width: layout.width, height: layout.height };
    if (anchor) {
      // the block that was clicked keeps its place on screen
      const b = layout.boxes.get(anchor.id);
      if (b) this.vp.set(anchor.sx - b.x * this.vp.k, anchor.sy - b.y * this.vp.k, this.vp.k);
    } else if (this.fitPending) {
      this.fitPending = false;
      this.fit(false);
    }
    if (before) {
      const s1 = before.k / this.vp.k;
      const r = this.stage.getBoundingClientRect();
      this.scene.slideFrom({ sx: s1, sy: s1, tx: (before.x - this.vp.x) / this.vp.k, ty: (before.y - this.vp.y) / this.vp.k }, (0.8 * Math.hypot(r.width, r.height)) / this.vp.k);
    }
    this.paint();
    if (this.scene.slideMs) this.flow.fadeIn(this.scene.slideMs);
    this.scene.setCamera(this.vp.x, this.vp.y, this.vp.k);
    this.flow.setTransform(this.vp.x, this.vp.y, this.vp.k);
    this.reselect();
    this.updateStatus();
    this.updateToolbarState();
    this.ahead.shown();
  }

  /** Merge problem sets: the compiler / interpreter verdict replaces tree-sitter's coarse parse errors. */
  mergedDiagnostics(g: CodeGraph): Diagnostic[] {
    const checked = this.diagSets.get('compile')?.info?.checked;
    const checkedFile = (file: string) => {
      const lang = languageOf(file);
      return !!lang && checked?.[familyOf(lang)] !== undefined;
    };
    const out: Diagnostic[] = [];
    for (const d of g.diagnostics ?? []) {
      if (d.source === 'syntax' && checkedFile(d.file)) continue;
      out.push(d);
    }
    for (const set of this.diagSets.values()) out.push(...set.diags);
    const seen = new Set<string>();
    return out.filter((d) => {
      const k = `${d.file}:${d.line}:${d.severity}:${d.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  recomputeHealth(): void {
    if (!this.graph) return;
    this.health = computeHealth(this.graph, this.mergedDiagnostics(this.graph));
  }

  /** Change impact on (a change set) or off (null), drawn at once; `error`: why the host has none. */
  setChanges(cs: ChangeSet | null, error?: string): void {
    const was = this.changes;
    const open = this.details.dataset.panel === 'changes' && !this.details.hidden;
    this.changes = cs ?? undefined;
    this.recomputeImpact();
    this.redraw();
    this.buildLegend();
    this.updateToolbarState();
    // the same comparison again after a save: the panel only follows if it is open
    const fresh = !was || was.base !== cs?.base || was.label !== cs?.label || !!was.whatIf !== !!cs?.whatIf;
    if (error) this.showNotice(t('changesError', { msg: error }), 7000);
    else if (cs && !cs.changes.length && fresh) this.showNotice(t('noChanges', { base: cs.label, langs: langs() }), 5000);
    if (cs && (open || (fresh && cs.changes.length))) this.showChanges();
    else if (!cs && open) this.select(null);
  }

  recomputeImpact(): void {
    if (this.graph && this.whatIfId) {
      // a what-if follows the code: made again from today's graph, gone with its block
      this.changes = this.entities.has(this.whatIfId) ? whatIfRemoved(this.graph, this.whatIfId) : undefined;
      if (!this.changes) this.whatIfId = undefined;
    }
    this.impact = this.changes && this.graph ? computeImpact(this.graph, this.changes) : undefined;
  }

  /** "What if this were removed": everything using the block today, nothing changed on disk. */
  whatIf(id: string): void {
    if (!this.graph) return;
    // a comparison with git the host keeps up to date would come back on the next save: stop it
    if (this.changes && !this.changes.whatIf && this.settings?.host !== false) api.postMessage({ type: 'changes', off: true });
    this.whatIfId = id;
    this.setChanges(whatIfRemoved(this.graph, id));
  }

  clearChanges(): void {
    if (this.changes && !this.changes.whatIf && this.settings?.host !== false) api.postMessage({ type: 'changes', off: true });
    this.whatIfId = undefined;
    this.setChanges(null);
  }

  /** What a projection looks like now, once it is laid out. */
  private look(proj: Projection, pinned: ReadonlyMap<string, PinnedBlock>, dir: FlowDir): Look {
    const { state, measure, counts, health, impact, trace } = this;
    return { proj, graph: this.graph!, pinned, dir, style: state.style, measure, counts, lang: langNow(), health: state.health ? health : undefined, impact, run: trace, heatBy: state.heat ? this.heatMetric() : undefined };
  }

  /** Draw the current layout, as it was laid out: blocks, wires, overlay, flow. */
  paint(): void {
    const { proj, layout } = this;
    if (!proj || !layout || !this.graph) return;
    const marked = () => this.overlay && (this.overlay.impact ? 'impact' : 'problems');
    const had = marked();
    const { pic, currents, covers, overlay, run, heat } = atOnce(this.paintings.of(layout, this.look(proj, this.pinned, this.dir)));
    this.overlay = overlay;
    this.rtmap = run;
    this.heatOverlay = heat;
    if (had !== marked()) this.buildLegend();
    this.scene.draw(pic, !!heat);
    this.flow.setWires(currents);
    this.flow.setCovers(covers);
    // a soloed thread or chosen containers stay lit on the new picture
    if (this.trace && (this.soloThread !== null || this.procThreads)) this.setSolo(this.soloThread, false);
    else if (this.trace) this.applyReplay();
    this.paintHooks();
  }

  /** Re-render without a new layout (diagnostics changed). */
  redraw(): void {
    if (!this.proj || !this.layout) return;
    this.paint();
    this.reselect();
  }

  /**
   * After a new picture: the selected block or wire lit again. Its details are drawn again only when they are the
   * panel open; another panel (problems, change impact, heat, the run, a data trail) stays as it is.
   */
  reselect(): void {
    if (!this.proj) return;
    const panel = this.details.hidden ? 'none' : this.details.dataset.panel;
    const own = panel === 'node' || panel === 'edge';
    const sel = this.state.selected && this.proj.nodes.has(this.state.selected) ? this.state.selected : null;
    if (this.selectedEdge && this.proj.edges.some((e) => e.id === this.selectedEdge)) this.selectEdge(this.selectedEdge, own);
    else if (!sel && this.follow) this.setFollow(this.follow);
    else this.select(this.state.selected && this.proj.nodes.has(this.state.selected) ? this.state.selected : null, own);
  }

  fit(animate = true): void {
    if (this.layout?.width) this.vp.fitAll(animate);
  }

  updateStatus(): void {
    const g = this.graph;
    if (!g) return;
    const st = g.stats;
    const pct = st.callSites ? Math.round((100 * st.resolvedCalls) / st.callSites) : 100;
    const part = g.partial;
    const files = part ? t('statPartial', { a: part.analyzed.toLocaleString(), n: part.total.toLocaleString() }) : t('statFiles', { n: st.files });
    const shown = [files, t('statFns', { n: st.functions }), t('statLinks', { n: this.proj?.edges.length ?? 0 })];
    this.stage.setAttribute('aria-label', `CodeGraph: ${shown.join(', ')}`);
    this.status.innerHTML =
      shown.map((s) => `<span>${esc(s)}</span>`).join('') +
      `<span>${esc(t('statResolved', { p: pct }))}</span><span>${esc(t('statLayout', { ms: Math.round(this.layout?.ms ?? 0) }))}</span><span class="hint">${esc(t('hint'))}</span>`;
  }

  showNotice(msg: string, ms: number): void {
    this.notice.textContent = msg;
    this.notice.hidden = false;
    clearTimeout((this.notice as unknown as { _t?: number })._t);
    (this.notice as unknown as { _t?: number })._t = window.setTimeout(() => (this.notice.hidden = true), ms);
  }

  // -------------------------------------------------------------------------
  // toolbar & legend
  // -------------------------------------------------------------------------

  /** The toolbar's buttons; built again only when they are others, as a search may be under way in it. */
  buildToolbar(): void {
    const tb = this.toolbar;
    const { trace, graph, settings } = this;
    const levelNames = this.levels().map((l) => [l, t(l), t(levelWord(l, graph))]);
    const run = trace && [this.traceScope, trace.tr.threads.length, trace.timed, trace.tr.procs?.length, this.state.heat];
    const shows = JSON.stringify([levelNames, !graph || hasSymbolsMode(graph), this.state.folder, run, settings?.host]);
    if (tb.dataset.shows === shows) {
      this.updateToolbarState();
      return;
    }
    tb.dataset.shows = shows;
    tb.innerHTML = '';
    tb.append(h('span', { class: 'brand' }, `${LOGO}<span>CodeGraph</span>`));
    const back = h('button', { class: 'btn back', 'data-role': 'back', title: t('backHint'), 'aria-label': t('back') }, '←');
    back.onclick = () => void this.goBack();
    tb.append(back);

    const levels = h('div', { class: 'seg', role: 'group', 'data-role': 'levels' });
    levelNames.forEach(([l, name, word], i) => {
      const b = h('button', { 'data-level': l, title: `${name} (${i + 1})` }, esc(word));
      b.onclick = () => this.setLevel(l as ViewKind);
      levels.append(b);
    });
    const modes = h('div', { class: 'seg', 'data-role': 'modes' });
    if (!this.graph || hasSymbolsMode(this.graph)) {
      for (const m of ['files', 'symbols'] as GroupMode[]) {
        const b = h('button', { 'data-mode': m }, esc(t(m)));
        b.onclick = () => this.regroup({ mode: m }, () => this.setMode(m));
        modes.append(b);
      }
    } else modes.hidden = true;
    const styles = h('div', { class: 'seg', 'data-role': 'styles' });
    for (const st of ['circuit', 'network'] as LayoutStyle[]) {
      const b = h('button', { 'data-style': st }, esc(t(st)));
      b.onclick = () => this.setStyle(st);
      styles.append(b);
    }
    tb.append(levels, modes, styles, this.folderControl());

    // search
    const search = h('div', { class: 'search' });
    const input = h('input', { type: 'search', placeholder: t('search'), spellcheck: 'false' });
    const results = h('div', { class: 'results', hidden: '' });
    search.append(input, results);
    let active = 0;
    let hits: TNode[] = [];
    const renderHits = () => {
      results.hidden = !input.value.trim();
      results.innerHTML = hits.length
        ? hits
            .map(
              (n, i) =>
                `<div class="r${i === active ? ' active' : ''}" data-i="${i}"><span class="pill" style="--k:var(--cc-${n.kind})">${esc(n.tag)}</span>` +
                `<span>${esc(n.label)}</span><span class="q">${esc(n.entity?.qname ?? n.file?.path ?? '')}</span></div>`,
            )
            .join('')
        : `<div class="r">${esc(t('noResults'))}</div>`;
    };
    input.oninput = () => {
      hits = this.searchNodes(input.value);
      active = 0;
      renderHits();
    };
    input.onkeydown = (e) => {
      if (e.key === 'ArrowDown') active = Math.min(hits.length - 1, active + 1);
      else if (e.key === 'ArrowUp') active = Math.max(0, active - 1);
      else if (e.key === 'Enter' && hits[active]) {
        void this.reveal(hits[active].id);
        results.hidden = true;
        input.blur();
        return;
      } else if (e.key === 'Escape') {
        results.hidden = true;
        input.blur();
        return;
      } else return;
      e.preventDefault();
      renderHits();
    };
    input.onblur = () => setTimeout(() => (results.hidden = true), 150);
    results.onmousedown = (e) => {
      const r = (e.target as Element).closest('[data-i]');
      if (!r) return;
      void this.reveal(hits[Number(r.getAttribute('data-i'))].id);
      results.hidden = true;
    };
    tb.append(search);

    const flowBtn = h('button', { class: 'btn', 'data-role': 'flow' });
    flowBtn.onclick = () => {
      const order: UIState['flow'][] = ['run', 'all', 'focus', 'off'];
      this.state.flow = order[(order.indexOf(this.state.flow) + 1) % order.length];
      this.applyFlowMode();
      this.save();
      this.updateToolbarState();
    };
    const wires = h('button', { class: 'btn' }, `${esc(t('edges'))} ▾`);
    wires.onclick = (e) => {
      e.stopPropagation();
      this.toggleWirePopover(wires);
    };
    const fit = h('button', { class: 'btn', title: 'F' }, esc(t('fit')));
    fit.onclick = () => this.fit();
    tb.append(flowBtn, wires, fit);
    const focusChip = h('span', { class: 'chip', 'data-role': 'focus', hidden: '' });
    tb.append(focusChip);
    const healthBtn = h('button', { class: 'btn health', 'data-role': 'health', hidden: '' });
    healthBtn.onclick = () => this.showProblems();
    tb.append(healthBtn);
    const changesBtn = h('button', { class: 'btn changes', 'data-role': 'changes', title: t('changesHint') });
    changesBtn.onclick = () => (this.changes ? this.showChanges() : api.postMessage({ type: 'changes' }));
    tb.append(changesBtn);
    tb.append(h('span', { class: 'spacer' }));
    if (this.trace) {
      const tr = this.trace.tr;
      const label = this.traceScope ? t('traceChipScope', { name: this.traceScope, n: tr.threads.length }) : t('traceChip', { n: tr.threads.length });
      const chip = h('button', { class: 'btn trace-chip', title: t('traceHint') }, `◉ ${esc(label)}`);
      chip.onclick = () => this.showTraceSummary();
      tb.append(chip);
      if (this.trace.timed) {
        const hb = h('button', { class: `btn heat${this.state.heat ? ' on' : ''}`, 'data-role': 'heat', title: t('heatHint') }, `♨ ${esc(t('heat'))}`);
        hb.onclick = () => (this.state.heat && this.details.dataset.panel !== 'heat' ? this.showHeat() : this.setHeat(!this.state.heat));
        tb.append(hb);
      }
      if (this.settings?.host !== false && tr.procs && tr.procs.length > 1) {
        const split = h('button', { class: 'btn', 'data-role': 'split', title: t('splitHint') }, `⧉ ${esc(t('split'))}`);
        split.onclick = () => api.postMessage({ type: 'splitTrace' });
        tb.append(split);
      }
    }
    if (this.settings?.host !== false) {
      const verify = h('button', { class: 'btn', 'data-role': 'verify', title: t('verifyHint') }, `✓ ${esc(t('verify'))}`);
      verify.onclick = () => api.postMessage({ type: 'verify' });
      const run = h('button', { class: 'btn run', 'data-role': 'run', title: t('runHint') }, `▶ ${esc(t('run'))}`);
      run.onclick = () => api.postMessage({ type: 'runTrace' });
      tb.append(verify, run);
    }
    if (this.settings?.host !== false) {
      const re = h('button', { class: 'btn', title: t('reanalyze') }, '↻');
      re.onclick = () => api.postMessage({ type: 'reanalyze' });
      tb.append(re);
    }
    this.updateToolbarState();
  }

  /**
   * Charges as the Flow button says. `run`: while a run is followed live or replayed, on its wires; the code alone
   * stays still, with nothing drawn while nothing changes.
   */
  applyFlowMode(): void {
    const f = this.state.flow;
    this.flow.setMode(f !== 'run' ? f : this.trace || this.liveBar ? 'all' : 'off');
  }

  updateToolbarState(): void {
    const s = this.state;
    const eff = this.tree ? effectiveLevel(this.tree, s.level) : s.level;
    for (const b of this.toolbar.querySelectorAll<HTMLButtonElement>('[data-level]')) {
      b.classList.toggle('on', b.dataset.level === eff);
    }
    for (const b of this.toolbar.querySelectorAll<HTMLButtonElement>('[data-mode]')) b.classList.toggle('on', b.dataset.mode === s.mode);
    for (const b of this.toolbar.querySelectorAll<HTMLButtonElement>('[data-style]')) b.classList.toggle('on', b.dataset.style === s.style);
    const fb = this.toolbar.querySelector<HTMLButtonElement>('[data-role=flow]');
    if (fb) {
      fb.textContent = '⚡ ' + t(s.flow === 'run' ? 'flowRun' : s.flow === 'all' ? 'flowAll' : s.flow === 'focus' ? 'flowFocus' : 'flowOff');
      fb.classList.toggle('on', s.flow !== 'off');
    }
    const hb = this.toolbar.querySelector<HTMLButtonElement>('[data-role=health]');
    if (hb) {
      const hl = this.health;
      const ran = this.diagSets.has('compile') || this.diagSets.has('build');
      hb.classList.remove('bad', 'good', 'working');
      if (this.task) {
        hb.hidden = false;
        hb.classList.add('working');
        const prog = this.task.total ? ` ${this.task.done ?? 0}/${this.task.total}` : '';
        hb.innerHTML = `<span class="spin"></span>${esc(t(this.task.task === 'run' ? 'running' : this.task.task === 'build' ? 'building' : 'verifying'))}${prog}`;
      } else if (hl && hl.errors) {
        hb.hidden = false;
        hb.classList.add('bad');
        hb.textContent = `✕ ${hl.errors}` + (hl.affected.size ? `  ⚠ ${hl.affected.size}` : '') + (hl.unpowered.size ? `  ○ ${hl.unpowered.size}` : '');
        hb.title = t('problemsHint');
      } else if (ran) {
        hb.hidden = false;
        hb.classList.add('good');
        hb.textContent = '✓ ' + t('noErrors');
      } else hb.hidden = true;
      const vb = this.toolbar.querySelector<HTMLButtonElement>('[data-role=verify]');
      if (vb) vb.disabled = !!this.task || this.settings?.trusted === false;
      const rb = this.toolbar.querySelector<HTMLButtonElement>('[data-role=run]');
      if (rb) rb.disabled = !!this.task || this.settings?.trusted === false;
    }
    const cb = this.toolbar.querySelector<HTMLButtonElement>('[data-role=changes]');
    if (cb) {
      const n = this.impact ? impactCounts(this.impact) : undefined;
      cb.hidden = this.settings?.host === false && !this.changes;
      cb.classList.toggle('on', !!this.changes);
      cb.textContent = n
        ? `Δ ${n.changed}` + (n.cut ? `  ✂ ${n.cut}` : '') + (n.risk ? `  ⚠ ${n.risk}` : '') + (n.behavior ? `  ~ ${n.behavior}` : '')
        : `Δ ${t('changes')}`;
    }
    this.updateBackUi();
    const chip = this.toolbar.querySelector<HTMLElement>('[data-role=focus]');
    if (chip) {
      const fnode = s.focus ? this.tree?.get(s.focus.id) : undefined;
      chip.hidden = !fnode;
      if (fnode) {
        chip.innerHTML = `${esc(t('focusOn', { name: fnode.label }))} <button title="${esc(t('clearFocus'))}">✕</button>`;
        chip.querySelector('button')!.onclick = () => this.setFocus(null);
      }
    }
  }

  toggleWirePopover(anchor: HTMLElement): void {
    const existing = document.querySelector('.pop.wires');
    if (existing) {
      existing.remove();
      return;
    }
    const pop = h('div', { class: 'pop wires ui' });
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${r.left}px`;
    pop.style.top = `${r.bottom + 4}px`;
    for (const k of ALL_KINDS) {
      const lab = h('label');
      const cb = h('input', { type: 'checkbox' });
      cb.checked = this.state.kinds.includes(k);
      cb.onchange = () => {
        this.state.kinds = cb.checked ? [...new Set([...this.state.kinds, k])] : this.state.kinds.filter((x) => x !== k);
        this.save();
        void this.refresh();
      };
      lab.append(cb, h('span', { class: 'sw', style: `background:var(--cc-${k})` }), document.createTextNode(`${KIND_ICON[k]} ${t(k)}`));
      pop.append(lab);
    }
    const g = h('label');
    const cb = h('input', { type: 'checkbox' });
    cb.checked = this.state.minConf === 'guess';
    cb.onchange = () => {
      this.state.minConf = cb.checked ? 'guess' : 'likely';
      this.save();
      void this.refresh();
    };
    g.append(cb, document.createTextNode(t('guesses')));
    const hl = h('label');
    const hcb = h('input', { type: 'checkbox' });
    hcb.checked = this.state.health;
    hcb.onchange = () => {
      this.state.health = hcb.checked;
      this.save();
      this.redraw();
    };
    hl.append(hcb, document.createTextNode(t('showProblems')));
    pop.append(h('hr', { style: 'border:0;border-top:1px solid var(--cc-border);margin:6px 0' }), g, hl);
    document.body.append(pop);
    setTimeout(() => {
      const close = (e: MouseEvent) => {
        if (!pop.contains(e.target as Node)) {
          pop.remove();
          document.removeEventListener('mousedown', close);
        }
      };
      document.addEventListener('mousedown', close);
    });
  }

  buildLegend(): void {
    const item = (k: string, label: string, dashed = false) =>
      `<div><span class="sw" style="background:${dashed ? `repeating-linear-gradient(90deg,var(--cc-${k}) 0 5px,transparent 5px 8px)` : `var(--cc-${k})`}"></span>${esc(label)}</div>`;
    const threads = this.trace?.tr.threads ?? [];
    const more = threads.length - LEGEND_THREADS;
    const folded = !!this.state.legendFolded;
    const body =
      item('call', `${KIND_ICON.call} ${t('call')}`) +
      item('ret', t('returnFlow')) +
      item('spawn', `${KIND_ICON.spawn} ${t('spawn')}`, true) +
      item('instantiate', `${KIND_ICON.instantiate} ${t('instantiate')}`) +
      item('inherit', `${KIND_ICON.inherit} ${t('inherit')}`) +
      item('include', `${t('include')} / ${t('import')}`, true) +
      (this.graph?.outside?.length ? item('net', `${KIND_ICON.net} ${t('net')}`, true) : '') +
      (this.trace
        ? // every thread once "+N more" is clicked, in a list of its own that the wheel scrolls
          `<div class="lg-threads${this.legendAllThreads ? ' all' : ''}">` +
          threads
            .slice(0, this.legendAllThreads ? threads.length : LEGEND_THREADS)
            .map((th) => `<div class="lg-x"><span class="sw" style="background:${threadColor(th.id)}"></span>${esc(th.name)}</div>`)
            .join('') +
          '</div>' +
          (more > 0
            ? `<button class="lg-more" data-act="threads">${esc(this.legendAllThreads ? t('legendFewer') : t('legendMore', { n: more }))}</button>`
            : '') +
          `<div class="lg-x"><span class="sw" style="background:var(--cc-muted);opacity:.35"></span>${esc(t('coldCode'))}</div>`
        : '') +
      (this.trace || this.liveBar ? this.runLegend() : '') +
      (this.heatOverlay ? this.heatLegend() : '') +
      this.hookLegend() +
      (this.overlay?.impact
        ? `<div class="lg-x"><span class="sw-b chg"></span>Δ ${esc(t('lgChanged'))}</div>` +
          `<div class="lg-x"><span class="sw-b bad"></span>✂ ${esc(t('lgCut'))}</div>` +
          `<div class="lg-x"><span class="sw-b warn"></span>⚠ ${esc(t('lgRisk'))}</div>` +
          `<div class="lg-x"><span class="sw-b beh"></span>~ ${esc(t('lgBehavior'))}</div>`
        : this.overlay
        ? `<div class="lg-x"><span class="sw-b bad"></span>✕ ${esc(t('legendBroken'))}</div>` +
          `<div class="lg-x"><span class="sw-b warn"></span>⚠ ${esc(t('legendAffected'))}</div>` +
          `<div class="lg-x"><span class="sw-b off"></span>○ ${esc(t('legendUnpowered'))}</div>`
        : '');
    this.legend.classList.toggle('folded', folded);
    this.legend.innerHTML =
      `<button class="lg-head" aria-expanded="${!folded}" title="${esc(t(folded ? 'legendUnfold' : 'legendFold'))}"><span class="lg-caret">▾</span>${esc(t('legend'))}</button>` +
      `<div class="lg-body"><div class="lg-grid">${body}</div></div>`;
    this.legend.querySelector<HTMLElement>('.lg-head')!.onclick = () => {
      this.state.legendFolded = !this.state.legendFolded;
      this.save();
      this.buildLegend();
    };
    const moreBtn = this.legend.querySelector<HTMLElement>('[data-act=threads]');
    if (moreBtn) {
      moreBtn.onclick = () => {
        this.legendAllThreads = !this.legendAllThreads;
        this.buildLegend();
      };
    }
  }

  // -------------------------------------------------------------------------
  // view changes
  // -------------------------------------------------------------------------

  setLevel(l: ViewKind): void {
    if (!this.levels().includes(l)) return;
    this.state.level = l;
    this.state.levelChosen = true;
    this.state.expand = [];
    this.state.collapse = [];
    this.fitPending = true;
    this.save();
    void this.refresh();
  }

  setMode(m: GroupMode): void {
    if (this.state.mode === m) return;
    this.state.mode = m;
    this.state.expand = [];
    this.state.collapse = [];
    this.state.selected = null;
    this.state.focus = null;
    this.rebuildTree();
    if (!this.state.levelChosen && this.tree) this.state.level = pickLevel(this.tree, this.blockBudget());
    this.fitPending = true;
    this.save();
    this.buildToolbar();
    void this.refresh();
  }

  setStyle(st: LayoutStyle): void {
    if (this.state.style === st) return;
    this.state.style = st;
    this.fitPending = true;
    this.save();
    void this.refresh();
  }

  setFocus(f: { id: string; hops: number } | null): void {
    this.state.focus = f;
    this.fitPending = true;
    this.save();
    void this.refresh();
  }

  anchorOf(id: string): { id: string; sx: number; sy: number } | undefined {
    const b = this.layout?.boxes.get(id);
    return b ? { id, sx: b.x * this.vp.k + this.vp.x, sy: b.y * this.vp.k + this.vp.y } : undefined;
  }

  /** What is open once a collapsed block is expanded, or a container collapsed. */
  toggled({ id, container }: PNode): Pick<UIState, 'expand' | 'collapse'> {
    const expand = new Set(this.state.expand);
    const collapse = new Set(this.state.collapse);
    if (container) {
      expand.delete(id);
      collapse.add(id);
    } else {
      collapse.delete(id);
      expand.add(id);
    }
    return { expand: [...expand], collapse: [...collapse] };
  }

  /** Expand a collapsed block / collapse a container. */
  toggle(id: string): void {
    const n = this.proj?.nodes.get(id);
    if (!n || !n.t.children.length) return;
    Object.assign(this.state, this.toggled(n));
    this.save();
    void this.refresh(this.anchorOf(id), true, n.container ? undefined : id);
  }

  /** What the rows of a block with pins look up: callees, and the constructor an object is made with. */
  readonly pinLookup: PinLookup = {
    entity: (id) => this.entities.get(id),
    ctor: (cls, argc) => {
      const list = this.graph ? membersOf(this.graph)(cls.id).filter((e) => e.kind === 'function' && e.sub === 'ctor') : [];
      return list.find((c) => (c.params?.length ?? 0) === argc) ?? list[0];
    },
  };

  /** The function blocks of a projection drawn with their pins, with where everything sits in them. */
  pinsOf(proj: Projection): Map<string, PinnedBlock> {
    const out = new Map<string, PinnedBlock>();
    const want = new Set(this.state.pins ?? []);
    if (!want.size) return out;
    for (const n of proj.nodes.values()) {
      if (!n.t.entity || !want.has(n.t.entity.id)) continue;
      const pins = blockPins(n, proj, this.pinLookup);
      if (pins) out.set(n.id, { pins, geo: pinGeometry(pins, n, this.measure), moreText: pins.more ? t('pinsMore', { n: pins.more }) : '' });
    }
    return out;
  }

  /** A function block with its pins, or back to a plain block. */
  togglePins(id: string): void {
    const e = this.proj?.nodes.get(id)?.t.entity;
    if (!e || e.kind !== 'function') return;
    const pins = new Set(this.state.pins ?? []);
    if (!pins.delete(e.id)) pins.add(e.id);
    this.state.pins = [...pins];
    this.save();
    void this.refresh(this.anchorOf(id));
  }

  /** Make a tree node visible (expand its ancestors), select and center it. */
  async reveal(id: string, keepFocus = false): Promise<void> {
    if (!this.tree) return;
    const expand = new Set(this.state.expand);
    const collapse = new Set(this.state.collapse);
    for (const a of this.tree.around(id)) {
      collapse.delete(a);
      expand.add(a);
    }
    this.state.expand = [...expand];
    this.state.collapse = [...collapse];
    if (this.state.focus && !keepFocus) this.state.focus = null;
    this.state.selected = id;
    this.save();
    await this.refresh(undefined, true, id);
    this.select(id);
    const b = this.layout?.boxes.get(id);
    if (b) this.vp.centerOn(b.x + b.w / 2, b.y + b.h / 2, Math.max(this.vp.k, 0.9));
  }

  revealEntity(entityId: string): void {
    const id = this.tree?.nodeFor(entityId)?.id;
    if (id) void this.reveal(id);
  }

  focusFile(file: string): void {
    if (!this.inFolder(file)) this.setFolder(null);
    const id = this.tree?.nodeFor('f:' + file)?.id;
    if (!id) return;
    this.state.focus = { id, hops: 1 };
    this.state.selected = id;
    this.fitPending = true;
    void this.reveal(id, true);
  }

  onCursor(file: string, line: number): void {
    if (!this.tree || !this.proj) return;
    let best: TNode | undefined;
    let bestSpan = Infinity;
    for (const n of this.tree.walk) {
      const l = n.loc;
      if (!l || l.file !== file || n.kind === 'file' || n.kind === 'dir') continue;
      if (line < l.line || line > l.endLine) continue;
      const span = l.endLine - l.line;
      if (span < bestSpan) {
        best = n;
        bestSpan = span;
      }
    }
    const target = best?.id ?? this.tree.nodeFor('f:' + file)?.id;
    if (!target) return;
    let vis: string | undefined = target;
    while (vis && !this.proj.nodes.has(vis)) vis = this.tree.get(vis)?.parent ?? undefined;
    this.scene.pulse(vis ?? null);
  }

  searchNodes(q: string): TNode[] {
    const query = q.trim().toLowerCase();
    if (!query || !this.tree) return [];
    const scored: { n: TNode; s: number }[] = [];
    const { walk, depth } = this.tree;
    for (const [at, n] of walk.entries()) {
      if (n.fragment) continue;
      const label = n.label.toLowerCase();
      const qn = (n.entity?.qname ?? n.file?.path ?? '').toLowerCase();
      let s = 0;
      if (label === query) s = 4;
      else if (label.startsWith(query)) s = 3;
      else if (label.includes(query)) s = 2;
      else if (qn.includes(query)) s = 1;
      if (s) scored.push({ n, s: s * 10 - depth[at] * 0.1 + (n.kind === 'function' ? 0.5 : 0) });
    }
    return scored
      .sort((a, b) => b.s - a.s)
      .slice(0, 40)
      .map((x) => x.n);
  }

  // -------------------------------------------------------------------------
  // replay loop (the rest of the run on the circuit: replay.ts)
  // -------------------------------------------------------------------------

  tick = (now: number): void => {
    if (!this.replay.playing || !this.trace) return;
    const dt = Math.min(100, now - this.replay.wall);
    this.replay.wall = now;
    const t0 = this.replay.t;
    const t1 = Math.min(this.trace.duration, t0 + dt * this.rate());
    this.replay.t = t1;
    this.fire(t0, t1);
    this.applyReplay();
    this.timeline?.setTime(t1);
    if (t1 >= this.trace.duration) {
      this.stopPlay();
      return;
    }
    this.replay.raf = requestAnimationFrame(this.tick);
  };
}

/** Turns a module of App methods (`function f(this: App, …)`) into the methods it adds to App. */
type Methods<M> = { [K in keyof M]: M[K] extends (this: App, ...args: infer A) => infer R ? (...args: A) => R : never };

// The App's larger areas live in their own files; their functions become App methods here.
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- the methods Object.assign below adds
export interface App
  extends Methods<typeof details>,
    Methods<typeof replay>,
    Methods<typeof heatpanel>,
    Methods<typeof tooltip>,
    Methods<typeof hookpanel>,
    Methods<typeof folderview>,
    Methods<typeof history> {}
Object.assign(App.prototype, details, replay, heatpanel, tooltip, hookpanel, folderview, history);
// every change of view keeps the view it leaves (history.ts)
installHistory(App.prototype);

const app = new App();
(window as unknown as { codeGraph: App }).codeGraph = app;
if (window.__CODE_GRAPH_DEMO__) {
  const d = window.__CODE_GRAPH_DEMO__;
  setTimeout(() => app.loadDemo(d.graph, d.settings, d.trace), 0);
}
