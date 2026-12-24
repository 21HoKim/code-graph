/**
 * CodeGraph — VS Code extension entry point.
 */
import * as vscode from 'vscode';
import { CircuitPanel, VIEW_TYPE, verifyMode } from './host/panel';
import { COMPOSE_FILES } from './core/docker/compose';
import { CONFIG_FILE } from './core/config';
import { createConfigCommand, options } from './host/project';
import { clearTraceCommand, finishRun, loadTraceCommand, runComposeCommand, runTraceCommand, splitTraceCommand, stopRun } from './host/run';
import { HOME_VIEW, HomeView } from './host/home';
import { initHooks, removeHooks, resumeRun } from './host/hooks';
import { AnalysisService, SOURCE_GLOB } from './host/service';
import { onThemeChange } from './host/theme';
import { EDITOR_LANGUAGES } from './shared/langs';

let service: AnalysisService | undefined;

/** How long the view waits after a save (all files saved together are one change), and after files came or went. */
const SAVED_MS = 50;
const SETTLED_MS = 400;

export function activate(ctx: vscode.ExtensionContext): void {
  const svc = (service = new AnalysisService(ctx));
  ctx.subscriptions.push(svc);
  initHooks(ctx);
  // a graph linked again with a language server's answers replaces the one shown
  ctx.subscriptions.push(svc.onDidRefine(() => void CircuitPanel.current?.postGraph()));

  const activeRel = (uri?: vscode.Uri): string | undefined => {
    const u = uri ?? vscode.window.activeTextEditor?.document.uri;
    return u && svc.isSupported(u) ? svc.rel(u) : undefined;
  };

  const home = new HomeView(ctx, svc, (rel) => CircuitPanel.show(ctx, svc).showFolder(rel));
  ctx.subscriptions.push(
    vscode.commands.registerCommand('codeGraph.open', () => CircuitPanel.show(ctx, svc)),
    vscode.commands.registerCommand('codeGraph.showFile', async (uri?: vscode.Uri) => {
      const rel = activeRel(uri);
      const p = CircuitPanel.show(ctx, svc);
      if (rel) await p.showFile(rel);
    }),
    // a workspace with more source files than codeGraph.maxFiles is analyzed a folder at a time (core/analysis/partial.ts)
    vscode.commands.registerCommand('codeGraph.analyzeFolder', async (uri?: vscode.Uri) => {
      // the explorer gives the folder; from the command palette, the folder of the file being edited
      const editing = vscode.window.activeTextEditor?.document.uri;
      const target = uri ?? (editing && editing.scheme === 'file' ? vscode.Uri.joinPath(editing, '..') : undefined);
      const rel = target?.scheme === 'file' ? svc.rel(target) : undefined;
      if (rel === undefined) return;
      const p = CircuitPanel.show(ctx, svc);
      await p.analyzePath(rel, true);
    }),
    // one folder drawn alone, as if it were the workspace (webview/folderscope.ts)
    vscode.commands.registerCommand('codeGraph.showFolder', (uri?: vscode.Uri) => {
      // the explorer gives the folder; from the command palette, the folder of the file being edited
      const editing = vscode.window.activeTextEditor?.document.uri;
      const target = uri ?? (editing && editing.scheme === 'file' ? vscode.Uri.joinPath(editing, '..') : undefined);
      const rel = target?.scheme === 'file' ? svc.rel(target) : undefined;
      if (rel === undefined) return;
      CircuitPanel.show(ctx, svc).showFolder(rel);
    }),
    vscode.commands.registerCommand('codeGraph.reanalyze', async () => {
      const p = CircuitPanel.show(ctx, svc);
      await p.refresh(true);
    }),
    vscode.commands.registerCommand('codeGraph.verify', async () => {
      const p = CircuitPanel.show(ctx, svc);
      await p.verify();
    }),
    vscode.commands.registerCommand('codeGraph.changeImpact', async () => {
      const p = CircuitPanel.show(ctx, svc);
      await p.showChanges(true);
    }),
    vscode.commands.registerCommand('codeGraph.runTrace', () => runTraceCommand(ctx, svc)),
    vscode.commands.registerCommand('codeGraph.runCompose', () => runComposeCommand(ctx, svc)),
    vscode.commands.registerCommand('codeGraph.createConfig', () => createConfigCommand(svc)),
    vscode.commands.registerCommand('codeGraph.stopRun', () => finishRun()),
    vscode.commands.registerCommand('codeGraph.resumeRun', () => resumeRun()),
    vscode.commands.registerCommand('codeGraph.removeHooks', () => removeHooks()),
    vscode.commands.registerCommand('codeGraph.splitTrace', (proc?: string) => splitTraceCommand(ctx, svc, typeof proc === 'string' ? proc : undefined)),
    vscode.commands.registerCommand('codeGraph.loadTrace', () => loadTraceCommand(ctx, svc)),
    vscode.commands.registerCommand('codeGraph.clearTrace', () => clearTraceCommand(svc)),
    vscode.commands.registerCommand('codeGraph.exportGraph', async () => {
      await svc.analyzed();
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const target = await vscode.window.showSaveDialog({
        defaultUri: folder ? vscode.Uri.joinPath(folder, 'code-graph.graph.json') : undefined,
        filters: { JSON: ['json'] },
      });
      if (!target) return;
      await svc.exportTo(target.fsPath);
      void vscode.window.showInformationMessage(vscode.l10n.t('CodeGraph: graph exported to {0}', target.fsPath));
    }),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      deserializeWebviewPanel: async (panel) => CircuitPanel.revive(panel, ctx, svc),
    }),
    // activity bar panel: the main actions and a box to show one folder alone (host/home.ts)
    home,
    vscode.window.registerWebviewViewProvider(HOME_VIEW, home),
  );

  // the view follows the files: a save at once, files that come and go when they have settled (a branch checked out)
  let timer: NodeJS.Timeout | undefined;
  const refreshIn = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void CircuitPanel.current?.refresh(), ms);
  };
  ctx.subscriptions.push({ dispose: () => clearTimeout(timer) });
  const saved = (uri: vscode.Uri) => {
    const rel = svc.isSupported(uri) ? svc.rel(uri) : undefined;
    if (rel === undefined) return;
    svc.saved(rel);
    refreshIn(SAVED_MS);
  };
  const listed = (uri: vscode.Uri) => {
    const rel = svc.isSupported(uri) ? svc.rel(uri) : undefined;
    if (rel === undefined) return;
    svc.listed(rel);
    // it can add or remove a folder of the sidebar's list
    home.foldersChanged();
    refreshIn(SETTLED_MS);
  };
  const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
  ctx.subscriptions.push(
    watcher,
    watcher.onDidCreate(listed),
    watcher.onDidDelete(listed),
    vscode.workspace.onDidSaveTextDocument((d) => saved(d.uri)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      home.foldersChanged();
      refreshIn(SETTLED_MS);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codeGraph.exclude')) {
        svc.filesChanged();
        home.foldersChanged();
      }
      if (!e.affectsConfiguration('codeGraph') || !CircuitPanel.current) return;
      if (e.affectsConfiguration('codeGraph.exclude') || e.affectsConfiguration('codeGraph.maxFiles') || e.affectsConfiguration('codeGraph.cpp')) {
        void CircuitPanel.current.refresh(true);
      } else if (e.affectsConfiguration('codeGraph.verify.editorDiagnostics')) {
        CircuitPanel.current.postEditorDiagnostics();
      } else if (e.affectsConfiguration('codeGraph.verify')) {
        if (verifyMode() !== 'manual') void CircuitPanel.current.verify();
      } else if (svc.analysis) void CircuitPanel.current.postGraph();
    }),
  );

  // build files: the programs make / CMake build (flags, libraries) are read again when they change;
  // a compose file shows "Run with Docker Compose" in the CodeGraph sidebar
  const hasCompose = () => {
    const on = options(svc.root).compose.files.length > 0;
    void vscode.commands.executeCommand('setContext', 'codeGraph.hasCompose', on);
    home.setCompose(on);
  };
  hasCompose();
  const buildFiles = vscode.workspace.createFileSystemWatcher('**/{Makefile,makefile,GNUmakefile,*.mk,CMakeLists.txt,compile_commands.json,link.txt}');
  const folder = vscode.workspace.workspaceFolders?.[0];
  const composeFiles = vscode.workspace.createFileSystemWatcher(
    folder ? new vscode.RelativePattern(folder, `{${[...COMPOSE_FILES, CONFIG_FILE].join(',')}}`) : '**/compose.never',
  );
  const rebuild = () => svc.invalidateBuildInfo();
  ctx.subscriptions.push(
    buildFiles,
    buildFiles.onDidChange(rebuild),
    buildFiles.onDidCreate(rebuild),
    buildFiles.onDidDelete(rebuild),
    composeFiles,
    composeFiles.onDidCreate(hasCompose),
    composeFiles.onDidChange(hasCompose),
    composeFiles.onDidDelete(hasCompose),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codeGraph.run.compose.file')) hasCompose();
    }),
  );

  // the source preview's syntax colours follow the editor's theme
  ctx.subscriptions.push(
    onThemeChange(() => {
      void import('./core/source/highlight').then((h) => h.forgetThemes());
      for (const p of [CircuitPanel.current, ...CircuitPanel.scoped.values()]) p?.post({ type: 'peekReset' });
    }),
  );

  // language-server errors (opt-in) join the overlay
  let diagTimer: NodeJS.Timeout | undefined;
  ctx.subscriptions.push(
    vscode.languages.onDidChangeDiagnostics(() => {
      if (!CircuitPanel.current || vscode.workspace.getConfiguration('codeGraph.verify').get<string>('editorDiagnostics', 'off') !== 'errors') return;
      clearTimeout(diagTimer);
      diagTimer = setTimeout(() => CircuitPanel.current?.postEditorDiagnostics(), 600);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      const p = CircuitPanel.current;
      if (!p || !svc.analysis) return;
      void p.postGraph();
      if (verifyMode() !== 'manual') void p.verify();
    }),
  );

  // "you are here": pulse the block under the editor cursor
  let cursorTimer: NodeJS.Timeout | undefined;
  ctx.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      const p = CircuitPanel.current;
      if (!p?.visible || !vscode.workspace.getConfiguration('codeGraph').get<boolean>('followCursor', true)) return;
      const rel = activeRel(e.textEditor.document.uri);
      if (!rel) return;
      clearTimeout(cursorTimer);
      cursorTimer = setTimeout(() => p.post({ type: 'cursor', file: rel, line: e.selections[0].active.line + 1 }), 150);
    }),
  );

  // status bar shortcut while a source file is edited
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  item.text = '$(circuit-board) CodeGraph';
  item.tooltip = vscode.l10n.t('Show this file in the CodeGraph circuit view');
  item.command = 'codeGraph.showFile';
  const sync = () => {
    if (EDITOR_LANGUAGES.has(vscode.window.activeTextEditor?.document.languageId ?? '')) item.show();
    else item.hide();
  };
  sync();
  ctx.subscriptions.push(item, vscode.window.onDidChangeActiveTextEditor(sync));
}

/** (The editor waits for it, a few seconds at most.) */
export async function deactivate(): Promise<void> {
  stopRun();
  await service?.close();
  service = undefined;
}
