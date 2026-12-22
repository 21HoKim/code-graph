/**
 * Hooks in VS Code: kept with the workspace, set from the circuit, followed by the run in progress
 * (core/runtime/pauses.ts). A stopped thread is shown on the circuit; it goes on from there (resume, one step) or
 * a debugger attaches to its process (native programs on this machine).
 */
import * as vscode from 'vscode';
import type { CodeGraph } from '../core/analysis/model';
import { newHookId, type Hook } from '../core/runtime/hooks';
import { PauseSession, type Pause, type PauseState } from '../core/runtime/pauses';
import { ALL_FAMILIES, FAMILIES, familyOf, type Family } from '../shared/langs';
import type { RunPauses } from '../shared/protocol';

const KEY = 'codeGraph.hooks';

export interface HooksNow {
  hooks: Hook[];
  /** The run in progress follows them (null: no run). */
  pauses: RunPauses | null;
}

let ctx: vscode.ExtensionContext | undefined;
let session: PauseSession | undefined;
let local = true;
let state: PauseState | null = null;
const changed = new vscode.EventEmitter<HooksNow>();

/** Views listen: the hooks or the stopped threads changed. */
export const onHooksChanged = changed.event;

export function initHooks(c: vscode.ExtensionContext): void {
  ctx = c;
}

export function hooksNow(): HooksNow {
  return { hooks: hooks(), pauses: state && { ...state, local } };
}

function hooks(): Hook[] {
  return ctx?.workspaceState.get<Hook[]>(KEY, []) ?? [];
}

function publish(): void {
  changed.fire(hooksNow());
  void vscode.commands.executeCommand('setContext', 'codeGraph.paused', !!state?.paused.length);
}

/** Adds a hook, or changes the one with its id. */
export async function setHook(h: Omit<Hook, 'id'> & { id?: string }): Promise<void> {
  const all = hooks();
  const id = h.id && all.some((x) => x.id === h.id) ? h.id : newHookId(all);
  const hook: Hook = { id, fn: h.fn, ...(h.from ? { from: h.from } : {}), ...(h.when?.trim() ? { when: h.when.trim() } : {}), ...(h.off ? { off: true } : {}) };
  const next = all.some((x) => x.id === id) ? all.map((x) => (x.id === id ? hook : x)) : [...all, hook];
  await save(next);
}

export async function removeHooks(ids?: string[]): Promise<void> {
  await save(ids ? hooks().filter((h) => !ids.includes(h.id)) : []);
}

async function save(next: Hook[]): Promise<void> {
  await ctx?.workspaceState.update(KEY, next);
  session?.setHooks(next);
  publish();
}

/**
 * A run starts: it follows the workspace's hooks. `onRun`: on this machine (a debugger can attach), not in containers.
 * `mapFile`: the files a container's programs name, as the workspace names them.
 */
export function startPauses(graph: CodeGraph, onRun: boolean, mapFile?: (hello: Record<string, unknown>) => ((f: string) => string) | undefined): PauseSession {
  session?.end();
  local = onRun;
  let shown = 0;
  session = new PauseSession({
    graph,
    hooks: hooks(),
    mapFile,
    onChange: (s) => {
      state = s;
      // a new stop: bring the circuit forward
      const n = s.paused.filter((p) => p.why !== 'hold').length;
      if (n > shown) void vscode.commands.executeCommand('codeGraph.open');
      shown = n;
      publish();
    },
  });
  state = session.state();
  publish();
  return session;
}

export function endPauses(s: PauseSession | undefined): void {
  if (!s || s !== session) return;
  session = undefined;
  state = null;
  publish();
}

export function resumeRun(): void {
  session?.resume();
}

export function stepRun(key: string): void {
  session?.step(key);
}

/** An extension whose debugger attaches to a running process, and what it is started with. */
interface Debugger {
  id: string;
  name: string;
  config: (p: Pause) => { type: string } & Record<string, unknown>;
}

/** The debuggers for each family's programs, the first one installed taking the process; none where a stop shows all there is. */
const DEBUGGERS: Readonly<Record<Family, readonly Debugger[]>> = {
  cc: [
    { id: 'vadimcn.vscode-lldb', name: 'CodeLLDB', config: (p) => ({ type: 'lldb', pid: p.pid }) },
    {
      id: 'ms-vscode.cpptools',
      name: 'C/C++',
      // it needs the program's file to attach (its launch.json reference: `program`, required)
      config: (p) => ({ type: 'cppdbg', processId: String(p.pid), ...(p.exe ? { program: p.exe } : {}), MIMode: process.platform === 'darwin' ? 'lldb' : 'gdb' }),
    },
  ],
  py: [],
};

/**
 * A debugger attaches to the process of a stopped thread. In the debugger, continue (or detach) before resuming in
 * CodeGraph: a process held by a debugger reads no hooks.
 */
export async function debugPause(key: string): Promise<void> {
  const p = state?.paused.find((x) => x.key === key);
  if (!p) return;
  const family = p.lang && familyOf(p.lang);
  const debuggers = family ? DEBUGGERS[family] : [];
  if (!debuggers.length || !local || p.proc) {
    void vscode.window.showInformationMessage(
      debuggers.length
        ? vscode.l10n.t('A debugger attaches to programs on this machine only, not inside containers.')
        : vscode.l10n.t(
            'A stopped {0} thread shows its local variables on the circuit; a debugger attaches to {1} programs.',
            family ? FAMILIES[family].name : '?',
            ALL_FAMILIES.filter((f) => FAMILIES[f].native).map((f) => FAMILIES[f].name).join(', '),
          ),
    );
    return;
  }
  const debug = debuggers.find((d) => vscode.extensions.getExtension(d.id));
  if (!debug) {
    const names = debuggers.map((d) => d.name);
    const pick = await vscode.window.showInformationMessage(vscode.l10n.t('Attaching a debugger needs one of these extensions: {0}', names.join(', ')), ...names);
    const chosen = debuggers.find((d) => d.name === pick);
    if (chosen) await vscode.commands.executeCommand('workbench.extensions.search', chosen.id);
    return;
  }
  const name = vscode.l10n.t('CodeGraph: thread {0} stopped', p.thread);
  const ok = await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], { request: 'attach', name, ...debug.config(p) });
  if (ok) void vscode.window.showInformationMessage(vscode.l10n.t('In the debugger, continue or detach before resuming in CodeGraph: a process held by a debugger cannot go on.'));
}
