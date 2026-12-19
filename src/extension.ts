/**
 * CodeGraph — VS Code extension entry point.
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import { CircuitPanel, VIEW_TYPE, verifyMode, viewSettings } from './host/panel';
import { COMPOSE_FILES } from './core/docker/compose';
import { CONFIG_FILE } from './core/config';
import { createConfigCommand, options } from './host/project';
import { clearTraceCommand, finishRun, loadTraceCommand, runComposeCommand, runTraceCommand, splitTraceCommand, stopRun } from './host/run';
import { HOME_VIEW, HomeView } from './host/home';
import { initHooks, removeHooks, resumeRun } from './host/hooks';
import { AnalysisService } from './host/service';
import { onThemeChange } from './host/theme';

let service: AnalysisService | undefined;

export function activate(ctx: vscode.ExtensionContext): void {
  const svc = (service = new AnalysisService(ctx));
  ctx.subscriptions.push(svc);
  initHooks(ctx);
  // a graph linked again with a language server's answers replaces the one shown
  ctx.subscriptions.push(
    svc.servers.onDidRefine((g) => CircuitPanel.current?.post({ type: 'graph', graph: g, settings: viewSettings(), reason: 'update' })),
  );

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
      await p.refresh('update', true);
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
      const g = svc.graph ?? (await svc.analyze());
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const target = await vscode.window.showSaveDialog({
        defaultUri: folder ? vscode.Uri.joinPath(folder, 'code-graph.graph.json') : undefined,
        filters: { JSON: ['json'] },
      });
      if (!target) return;
      await fs.promises.writeFile(target.fsPath, JSON.stringify(g, null, 2));
      void vscode.window.showInformationMessage(vscode.l10n.t('CodeGraph: graph exported to {0}', target.fsPath));
    }),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      deserializeWebviewPanel: async (panel) => CircuitPanel.revive(panel, ctx, svc),
    }),
    // activity bar panel: the main actions and a box to show one folder alone (host/home.ts)
    home,
    vscode.window.registerWebviewViewProvider(HOME_VIEW, home),
  );

  // incremental updates: re-link after saves / file creation / deletion
  let timer: NodeJS.Timeout | undefined;
  const schedule = (uri: vscode.Uri) => {
    if (!svc.isSupported(uri) || !CircuitPanel.current) return;
    const rel = svc.rel(uri);
    if (rel) CircuitPanel.current.noteSaved(rel);
    clearTimeout(timer);
    timer = setTimeout(() => void CircuitPanel.current?.refresh('update'), 400);
  };
  // a source file added or removed can add or remove a folder of the sidebar's list
  const listed = (uri: vscode.Uri) => {
    if (svc.isSupported(uri)) home.foldersChanged();
    schedule(uri);
  };
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{c,h,cc,cpp,cxx,hpp,hh,hxx,py,pyi}');
  ctx.subscriptions.push(
    watcher,
    watcher.onDidCreate(listed),
    watcher.onDidDelete(listed),
    vscode.workspace.onDidSaveTextDocument((d) => schedule(d.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codeGraph.exclude')) home.foldersChanged();
      if (!e.affectsConfiguration('codeGraph') || !CircuitPanel.current) return;
      if (e.affectsConfiguration('codeGraph.exclude') || e.affectsConfiguration('codeGraph.maxFiles') || e.affectsConfiguration('codeGraph.cpp')) {
        void CircuitPanel.current.refresh('update', true);
      } else if (e.affectsConfiguration('codeGraph.verify.editorDiagnostics')) {
        CircuitPanel.current.postEditorDiagnostics();
      } else if (e.affectsConfiguration('codeGraph.verify')) {
        if (verifyMode() !== 'manual') void CircuitPanel.current.verify();
      } else if (svc.graph) {
        CircuitPanel.current.post({ type: 'graph', graph: svc.graph, settings: viewSettings(), reason: 'update' });
      }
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
      if (!p || !svc.graph) return;
      p.post({ type: 'graph', graph: svc.graph, settings: viewSettings(), reason: 'update' });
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

  // status bar shortcut for C/C++/Python editors
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  item.text = '$(circuit-board) CodeGraph';
  item.tooltip = vscode.l10n.t('Show this file in the CodeGraph circuit view');
  item.command = 'codeGraph.showFile';
  const sync = () => {
    const lang = vscode.window.activeTextEditor?.document.languageId;
    if (lang === 'c' || lang === 'cpp' || lang === 'python') item.show();
    else item.hide();
  };
  sync();
  ctx.subscriptions.push(item, vscode.window.onDidChangeActiveTextEditor(sync));
}

export function deactivate(): void {
  stopRun();
  service?.dispose();
  service = undefined;
}
