/**
 * Run & Trace inside VS Code: pick an entry point and compile-check, then have the workspace's thread build it, run it
 * and read what it recorded (core/workspace/runs.ts). The views follow it while it goes on, and what came of it is shown
 * on the circuit: its trace, and what failed in the build or while it ran.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { CONFIG_FILE } from '../core/config';
import { endedBadly, endingOf, type Ending, type ExitInfo } from '../core/runtime/ending';
import type { Hook } from '../core/runtime/hooks';
import type { LiveProc } from '../core/runtime/live';
import type { EntryPoint, RunStage } from '../core/runtime/runner';
import type { Program, Recorded, RunCalls, RunEnd, RunNews } from '../core/workspace/api';
import type { With } from '../shared/calls';
import { ALL_FAMILIES, FAMILIES, type Family } from '../shared/langs';
import { followHooks } from './hooks';
import { CircuitPanel } from './panel';
import { hasConfigFile, options, type Options } from './project';
import { toolSettings, type AnalysisService, type LastTrace } from './service';

let output: vscode.OutputChannel | undefined;
/** The run in progress that the views follow. */
let followed: { runs: RunCalls } | undefined;

/** "Stop": the program (or the Compose project) stops now; what it recorded is shown. */
export function finishRun(): void {
  void followed?.runs.finish();
}

export function lastRunOutput(): vscode.OutputChannel {
  output ??= vscode.window.createOutputChannel('CodeGraph Run');
  return output;
}

/** What the views are told a run does. */
type Task = (state: 'start' | 'progress' | 'done' | 'error', message?: string, of?: { kind?: 'build' | 'run'; done?: number; total?: number }) => void;

interface ToFollow {
  /** What the views call it. */
  label: string;
  /** What it does first. */
  begins: 'build' | 'run';
  /** Its programs run on this machine, not in containers. */
  local: boolean;
  /** Where the editor says how it goes, and in which words. */
  progress: vscode.ProgressOptions;
  words: (s: RunStage) => string;
  start: (hooks: Hook[], w: With<RunNews>) => Promise<RunEnd | undefined>;
  /** Shows what came of it. */
  over: (r: RunEnd, task: Task) => Promise<void>;
}

/**
 * A run from its start until what came of it is shown: the views follow what it does, its log goes to the output. A
 * newer one ends it (`RunCalls`) and is followed in its place: only the log of this one goes on then.
 */
async function follow(runs: RunCalls, { label, begins, local, progress: shown, words, start, over }: ToFollow): Promise<void> {
  const mine = (followed = { runs });
  const task: Task = (state, message, { kind = 'run', done, total } = {}) => {
    if (followed === mine) CircuitPanel.current?.post({ type: 'task', task: kind, state, message, done, total });
  };
  // the one before is not shown any more
  CircuitPanel.endLive();
  void vscode.commands.executeCommand('setContext', 'codeGraph.running', true);
  const out = lastRunOutput();
  out.clear();
  task('start', label, { kind: begins });
  const { hooks, changed, end } = followHooks(runs, local);
  try {
    const r = await vscode.window.withProgress(shown, (progress, token) => {
      token.onCancellationRequested(() => {
        if (followed === mine) void runs.cancel();
      });
      const news = (n: RunNews) => {
        if (n.is === 'log') out.appendLine(n.line);
        else if (n.is === 'pauses') changed(n.state);
        else if (n.is === 'stage') {
          progress.report({ message: words(n) });
          task('progress', n.message, { kind: n.stage === 'build' ? 'build' : 'run', done: n.done, total: n.total });
        } else if (followed === mine) CircuitPanel.publishLive(n.update);
      };
      return start(hooks, { news });
    });
    // (its trace takes the place of what was followed live, once it is there)
    if (followed === mine) CircuitPanel.liveNow = undefined;
    if (r) await over(r, task);
    else task('error', vscode.l10n.t('Cancelled.'));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    out.appendLine(`run failed: ${e instanceof Error ? (e.stack ?? msg) : msg}`);
    task('error', msg);
  } finally {
    end();
    if (followed === mine) {
      followed = undefined;
      CircuitPanel.endLive();
      void vscode.commands.executeCommand('setContext', 'codeGraph.running', false);
    }
  }
}

/** The trace there is from now on: the circuit shows it, process views their part; the palette offers a view per process. */
async function setTrace(svc: AnalysisService, last: LastTrace | undefined): Promise<void> {
  svc.lastTrace = last;
  void vscode.commands.executeCommand('setContext', 'codeGraph.multiProcess', !!last?.recorded.processes.length);
  await CircuitPanel.publishTrace();
}

/** After a run CodeGraph could not set up by itself: offer `.codegraph.json` (create or open) and the log. */
async function offerConfig(root: string, message: string, also?: { label: string; command: string }): Promise<void> {
  const exists = await hasConfigFile(root);
  const act = exists ? vscode.l10n.t('Open {0}', CONFIG_FILE) : vscode.l10n.t('Create {0}', CONFIG_FILE);
  const out = vscode.l10n.t('Show output');
  const pick = await vscode.window.showWarningMessage(message, ...(also ? [also.label] : []), act, out);
  if (pick === act) await vscode.commands.executeCommand('codeGraph.createConfig');
  else if (pick === out) lastRunOutput().show(true);
  else if (also && pick === also.label) await vscode.commands.executeCommand(also.command);
}

/** What CodeGraph can start of each family (core/runtime/runners/), for a workspace that has none. */
const ENTRY: Readonly<Record<Family, () => string>> = {
  cc: () => vscode.l10n.t('a C or C++ main()'),
  py: () => vscode.l10n.t('a Python file with if __name__ == "__main__"'),
};

async function pickEntry(ctx: vscode.ExtensionContext, svc: AnalysisService, entries: EntryPoint[], want: string): Promise<EntryPoint | undefined> {
  if (want) {
    const hit = entries.find((e) => e.file === want || e.label === want || e.module === want || e.file.endsWith('/' + want));
    if (hit) return hit;
    void vscode.window.showWarningMessage(vscode.l10n.t('run entry "{0}" is not an entry point; pick one.', want));
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  const rel = active && svc.isSupported(active) ? svc.rel(active) : undefined;
  const mine = rel ? entries.find((e) => e.file === rel) : undefined;
  if (mine) return mine;
  if (entries.length === 1) return entries[0];
  const last = ctx.workspaceState.get<string>('codeGraph.lastEntry');
  const items = entries.map((e) => ({ label: e.label, description: FAMILIES[e.family].name, entry: e }));
  items.sort((a, b) => (a.entry.label === last ? -1 : b.entry.label === last ? 1 : 0));
  const pick = await vscode.window.showQuickPick(items, { title: vscode.l10n.t('CodeGraph: what should run?'), placeHolder: vscode.l10n.t('Entry point') });
  if (pick) await ctx.workspaceState.update('codeGraph.lastEntry', pick.entry.label);
  return pick?.entry;
}

/**
 * The program as the project builds it (make / CMake) when the entry file goes into one; several
 * (e.g. node-a and node-b from one main.cpp with different -D) → ask. null = cancelled.
 */
async function pickProgram(ctx: vscode.ExtensionContext, runs: RunCalls, entry: EntryPoint, o: Options): Promise<Program | undefined | null> {
  if (!FAMILIES[entry.family].built || !o.useBuildSystem || o.customBuild) return undefined;
  const programs = await runs.programs(entry.file);
  if (!programs.length) return undefined;
  const want = o.target;
  if (want) {
    const hit = programs.find((p) => p.name === want);
    if (hit) return hit;
    void vscode.window.showWarningMessage(vscode.l10n.t('run target "{0}" is not built from {1}; pick one.', want, entry.file));
  }
  if (programs.length === 1) return programs[0];
  const last = ctx.workspaceState.get<string>('codeGraph.lastTarget');
  const items = programs.map((p) => ({ label: p.name, description: `${p.from} · ${p.folder}`, detail: p.options.join(' ') || undefined, program: p }));
  items.sort((a, b) => (a.label === last ? -1 : b.label === last ? 1 : 0));
  const pick = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('CodeGraph: which program?'),
    placeHolder: vscode.l10n.t('{0} is built into {1} programs', entry.file, programs.length),
  });
  if (!pick) return null;
  await ctx.workspaceState.update('codeGraph.lastTarget', pick.label);
  return pick.program;
}

/** What went wrong, in red on the circuit. */
function postProblems({ buildDiagnostics, runtimeDiagnostics }: Pick<RunEnd, 'buildDiagnostics' | 'runtimeDiagnostics'>): void {
  CircuitPanel.current?.post({ type: 'diagnostics', set: 'build', diagnostics: buildDiagnostics });
  CircuitPanel.current?.post({ type: 'diagnostics', set: 'runtime', diagnostics: runtimeDiagnostics });
}

/** Shows a finished run: build/runtime problems in red, the trace on the circuit, a one-line summary. */
async function showRun(svc: AnalysisService, label: string, r: RunEnd, task: Task, also?: { label: string; command: string }): Promise<void> {
  const out = lastRunOutput();
  for (const n of r.notes) out.appendLine('note: ' + n);
  postProblems(r);
  if (!r.recorded) {
    const n = r.buildDiagnostics.filter((d) => d.severity === 'error').length;
    const msg = n ? vscode.l10n.t('Build failed: {0} error(s), shown in red.', n) : (r.notes[r.notes.length - 1] ?? vscode.l10n.t('Run failed.'));
    task('error', msg, { kind: 'build' });
    out.show(true);
    void offerConfig(svc.root, `${msg} ${vscode.l10n.t('If your setup is unusual, tell CodeGraph how to build and run it in {0}.', CONFIG_FILE)}`, also);
    return;
  }
  await setTrace(svc, { recorded: r.recorded, notes: r.notes, problems: r.runtimeDiagnostics });
  task('done');
  const { threads, calls, processes } = r.recorded;
  const failed = r.runtimeDiagnostics.length;
  const summary = processes.length
    ? vscode.l10n.t('{0}: {1} processes, {2} threads, {3} calls traced', label, processes.length, threads, calls)
    : vscode.l10n.t('{0}: {1} threads, {2} calls traced', label, threads, calls);
  const split = vscode.l10n.t('A view per process');
  if (processes.length) {
    // every process on one timeline; one circuit per process is a click away
    const msg = failed ? `${summary} — ${vscode.l10n.t('{0} runtime failure(s), shown in red.', failed)}` : summary;
    void (failed ? vscode.window.showWarningMessage(msg, split) : vscode.window.showInformationMessage(msg, split)).then((pick) => {
      if (pick === split) void vscode.commands.executeCommand('codeGraph.splitTrace');
    });
  } else if (failed) void vscode.window.showWarningMessage(`${summary} — ${vscode.l10n.t('{0} runtime failure(s), shown in red.', failed)}`);
  else void vscode.window.setStatusBarMessage(`$(pulse) ${summary}`, 6000);
}

/** A program run here that exited badly in a workspace with a compose file: it may need its peers. */
function offerCompose(svc: AnalysisService, label: string, exit: ExitInfo): void {
  if (options(svc.root).compose.files.length === 0) return;
  if (!endedBadly(exit)) return;
  const go = vscode.l10n.t('Run & Trace with Docker Compose');
  void vscode.window
    .showInformationMessage(vscode.l10n.t('{0} ran on this machine. If it needs its peers or its container, run the Compose project traced: every container on one timeline.', label), go)
    .then((pick) => {
      if (pick === go) void vscode.commands.executeCommand('codeGraph.runCompose');
    });
}

/**
 * A circuit view per process (container) of the current trace, on the same clock: the user picks which from a
 * list (several at once), or `only` opens that one. Never all at once — a run can have many.
 */
export async function splitTraceCommand(ctx: vscode.ExtensionContext, svc: AnalysisService, only?: string): Promise<void> {
  // while a run is followed live, its processes; otherwise those of the current trace
  const { liveNow } = CircuitPanel;
  const live = liveNow?.procs && liveNow.procs.length > 1 ? liveNow.procs : undefined;
  const processes = svc.lastTrace?.recorded.processes ?? [];
  if (!live && !processes.length) {
    void vscode.window.showInformationMessage(
      vscode.l10n.t('The current trace has one process. A program that starts others, a run with Docker Compose and several trace files loaded at once have a view for each.'),
    );
    return;
  }
  let names = only ? [only] : undefined;
  if (!names) {
    const items = live ? liveItems(live) : processItems(processes);
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('Open a view per process'),
      placeHolder: vscode.l10n.t('Pick the processes to open: each gets its own circuit, replaying on the same clock'),
      canPickMany: true,
      matchOnDescription: true,
    });
    if (!picked?.length) return;
    names = picked.map((p) => p.name);
  }
  // next to the circuit view, one column each
  const base = CircuitPanel.current?.panel.viewColumn ?? vscode.ViewColumn.One;
  names.forEach((name, i) => CircuitPanel.showScoped(ctx, svc, name, Math.min(vscode.ViewColumn.Nine, base + 1 + i)));
}

/** The processes of a run followed live: threads and calls so far, running or ended. */
function liveItems(procs: LiveProc[]): (vscode.QuickPickItem & { name: string })[] {
  return procs.map((p) => ({
    name: p.name,
    label: p.name,
    description: vscode.l10n.t('{0} threads · {1} calls', p.threads, p.calls),
    detail: p.ended ? `$(check) ${vscode.l10n.t('ended')}` : `$(pulse) ${vscode.l10n.t('running')}`,
    picked: CircuitPanel.isScopedOpen(p.name),
  }));
}

/** One line per process of a trace: threads, calls and how it ended; the ones already open come ticked. */
function processItems(processes: Recorded['processes']): (vscode.QuickPickItem & { name: string })[] {
  return processes.map((p) => ({
    name: p.name,
    label: p.name,
    description: vscode.l10n.t('{0} threads · {1} calls', p.threads, p.calls),
    detail: endingDetail(endingOf(p.exit)),
    picked: CircuitPanel.isScopedOpen(p.name),
  }));
}

function endingDetail(end: Ending): string {
  switch (end.kind) {
    case 'crash':
      return `$(error) ${end.detail}`;
    case 'failed':
      return `$(warning) ${end.bySignal ? vscode.l10n.t('ended by {0}', end.detail ?? '') : vscode.l10n.t('exit code {0}', end.detail ?? '')}`;
    case 'stopped':
    case 'timedOut':
      return `$(debug-stop) ${vscode.l10n.t('stopped')}`;
    case 'ok':
      return `$(check) ${vscode.l10n.t('ended normally')}`;
    case 'unknown':
      return `$(check) ${vscode.l10n.t('ended')}`;
  }
}

export async function runTraceCommand(ctx: vscode.ExtensionContext, svc: AnalysisService): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage(vscode.l10n.t('Run & Trace is disabled in untrusted workspaces.'));
    return;
  }
  const panel = CircuitPanel.show(ctx, svc);
  const runs = await svc.runs();
  const entries = await runs.entries();
  if (!entries.length) {
    void vscode.window.showInformationMessage(vscode.l10n.t('No entry point found: {0}', ALL_FAMILIES.map((f) => ENTRY[f]()).join(', ')));
    return;
  }
  const o = options(svc.root);
  const entry = await pickEntry(ctx, svc, entries, o.entry);
  if (!entry) return;

  // compile check first: a program that does not compile cannot run
  await panel.verify();
  const errs = (svc.verified?.diagnostics ?? []).filter((d) => d.severity === 'error');
  if (errs.length) {
    const runAnyway = vscode.l10n.t('Run anyway');
    const show = vscode.l10n.t('Show problems');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('The compile check found {0} error(s), shown in red on the circuit. Run anyway?', errs.length),
      runAnyway,
      show,
    );
    if (choice === show) panel.post({ type: 'showProblems' });
    if (choice !== runAnyway) return;
  }

  const program = await pickProgram(ctx, runs, entry, o);
  if (program === null) return;
  const { built } = FAMILIES[entry.family];
  const label = o.customBuild && built ? `${entry.label} · ${o.customBuild.program}` : program ? `${entry.label} · ${program.name}` : entry.label;
  const { args, cwd, env, buildFlags, linkFlags, customBuild, timeoutMs, maxEvents, values, io } = o;
  const asBuilt = vscode.workspace.getConfiguration('codeGraph').get<boolean>('verify.useCompileCommands', true);
  await follow(runs, {
    label,
    begins: built ? 'build' : 'run',
    local: true,
    progress: { location: vscode.ProgressLocation.Window, title: 'CodeGraph', cancellable: false },
    words: ({ stage, message, done, total }) => `${stage}${message ? ': ' + message : ''}${total ? ` ${done}/${total}` : ''}`,
    start: (hooks, w) =>
      runs.run({ entry, args, cwd, env, buildFlags, linkFlags, customBuild, timeoutMs, maxEvents, values, io, tools: toolSettings(), asBuilt, program, hooks }, w),
    over: async (r, task) => {
      if (r.output) {
        const out = lastRunOutput();
        out.appendLine('--- program output ---');
        out.append(r.output);
      }
      // a networked program may only work next to its peers: the Compose run is one click away
      const compose = o.compose.files.length ? { label: vscode.l10n.t('Run & Trace with Docker Compose'), command: 'codeGraph.runCompose' } : undefined;
      await showRun(svc, label, r, task, compose);
      if (r.recorded && !r.recorded.exit.stopped) offerCompose(svc, label, r.recorded.exit);
    },
  });
}

/**
 * Run & Trace with Docker Compose: the workspace's compose project, its services' own builds traced
 * inside their containers, every container on one timeline.
 */
export async function runComposeCommand(ctx: vscode.ExtensionContext, svc: AnalysisService): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage(vscode.l10n.t('Run & Trace is disabled in untrusted workspaces.'));
    return;
  }
  const o = options(svc.root);
  const { files, ...compose } = o.compose;
  if (!files.length) {
    void offerConfig(svc.root, vscode.l10n.t('No compose file in the workspace (compose.yaml, docker-compose.yml): name yours in {0}.', CONFIG_FILE));
    return;
  }
  CircuitPanel.show(ctx, svc);
  const runs = await svc.runs();
  const label = path.relative(svc.root, files[0]) || path.basename(files[0]);
  const { maxEvents, values, io } = o;
  lastRunOutput().show(true); // image builds and in-container builds take a while: show what happens
  await follow(runs, {
    label,
    begins: 'build',
    local: false,
    progress: { location: vscode.ProgressLocation.Notification, title: 'CodeGraph · Docker Compose', cancellable: true },
    words: ({ stage, message }) => message ?? stage,
    start: (hooks, w) => runs.compose({ composeFiles: files, ...compose, config: o.config.compose, maxEvents, values, io, hooks }, w),
    over: async (r, task) => {
      await showRun(svc, label, r, task);
      if (r.recorded && r.needsConfig) void offerConfig(svc.root, vscode.l10n.t('Some services were not traced ({0}). Tell CodeGraph about them in {1}.', r.notes[0] ?? '', CONFIG_FILE));
    },
  });
}

/**
 * Open a trace written by the tracers (.jsonl) or by `code-graph trace` (.json). Several files (e.g. one
 * per container or machine) are merged onto one timeline, one process each.
 */
export async function loadTraceCommand(ctx: vscode.ExtensionContext, svc: AnalysisService): Promise<void> {
  const pick = await vscode.window.showOpenDialog({
    canSelectMany: true,
    filters: { [vscode.l10n.t('Trace')]: ['jsonl', 'json'] },
    title: vscode.l10n.t('Open CodeGraph traces (several: one timeline, one process each)'),
  });
  if (!pick?.length) return;
  CircuitPanel.show(ctx, svc);
  const runs = await svc.runs();
  let r: RunEnd;
  try {
    r = await runs.open(pick.map((uri) => uri.fsPath));
  } catch (e) {
    void vscode.window.showErrorMessage(vscode.l10n.t('Not a CodeGraph trace: {0}', e instanceof Error ? e.message : String(e)));
    return;
  }
  const problems = r.runtimeDiagnostics;
  CircuitPanel.current?.post({ type: 'diagnostics', set: 'runtime', diagnostics: problems });
  if (r.recorded) await setTrace(svc, { recorded: r.recorded, notes: r.notes, problems });
}

export async function clearTraceCommand(svc: AnalysisService): Promise<void> {
  const had = svc.lastTrace;
  await setTrace(svc, undefined);
  postProblems({ buildDiagnostics: [], runtimeDiagnostics: [] });
  if (had) await (await svc.runs()).clear();
}
