/**
 * The CodeGraph sidebar (activity bar panel): the main actions, and a box to show one folder of the workspace alone
 * in the circuit view. Its page is src/webview/home.ts; this side lists the folders holding source code and runs
 * what the page asks for.
 */
import * as vscode from 'vscode';
import { sourceFolders } from '../core/analysis/folders';
import type { HomeAction, HomeHostMessage, HomeMessage, HomeState } from '../shared/protocol';
import type { AnalysisService } from './service';

export const HOME_VIEW = 'codeGraph.home';

/** What each sidebar action runs: the page can ask for nothing else. */
const ACTIONS: Record<HomeAction, () => Thenable<unknown>> = {
  open: () => vscode.commands.executeCommand('codeGraph.open'),
  verify: () => vscode.commands.executeCommand('codeGraph.verify'),
  runTrace: () => vscode.commands.executeCommand('codeGraph.runTrace'),
  runCompose: () => vscode.commands.executeCommand('codeGraph.runCompose'),
  settings: () => vscode.commands.executeCommand('workbench.action.openSettings', 'codeGraph'),
  guide: () => vscode.env.openExternal(vscode.Uri.parse(guideUrl())),
  trust: () => vscode.commands.executeCommand('workbench.trust.manage'),
};

function guideUrl(): string {
  const ko = vscode.env.language.toLowerCase().startsWith('ko');
  return `https://github.com/21HoKim/code-graph/blob/main/docs/GUIDE${ko ? '.ko' : ''}.md`;
}

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

export class HomeView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private compose = false;
  private folders: HomeState['folders'] = null;
  private listing?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private disposables: vscode.Disposable[] = [];

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly service: AnalysisService,
    /** Show a folder alone in the circuit view ('' = the whole workspace). */
    private readonly showFolder: (path: string) => void,
  ) {
    this.disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(() => this.post()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview');
    view.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    view.webview.html = this.html(view.webview, dist);
    view.webview.onDidReceiveMessage((m: HomeMessage) => void this.onMessage(m), undefined, this.disposables);
    // folders created or deleted while the sidebar was hidden
    view.onDidChangeVisibility(() => view.visible && this.foldersChanged(), undefined, this.disposables);
  }

  /** Whether the workspace has a Compose file (Run & Trace with Docker Compose is offered then). */
  setCompose(on: boolean): void {
    if (this.compose === on) return;
    this.compose = on;
    this.post();
  }

  /** Source files were added or removed, or the excluded folders changed: list the folders again (debounced). */
  foldersChanged(): void {
    if (!this.view) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.list(), 500);
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }

  private list(): Promise<void> {
    this.listing ??= this.service
      .sourcePaths()
      .then((paths) => {
        this.folders = sourceFolders(paths);
      })
      .catch((e: unknown) => {
        this.service.log.appendLine(`sidebar: listing folders failed: ${e instanceof Error ? e.message : String(e)}`);
        this.folders = [];
      })
      .finally(() => {
        this.listing = undefined;
        this.post();
      });
    return this.listing;
  }

  private post(m?: HomeHostMessage): void {
    if (!this.view) return;
    const state: HomeHostMessage = {
      type: 'state',
      lang: vscode.env.language,
      trusted: vscode.workspace.isTrusted,
      compose: this.compose,
      folders: this.folders,
    };
    void this.view.webview.postMessage(m ?? state);
  }

  private async onMessage(m: HomeMessage): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.post();
        if (!this.folders) void this.list();
        break;
      case 'action':
        if (Object.prototype.hasOwnProperty.call(ACTIONS, m.action)) await ACTIONS[m.action]();
        break;
      case 'showFolder':
        if (typeof m.path === 'string') this.showFolder(m.path);
        break;
      case 'browse': {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: root });
        if (!picked?.[0]) return;
        this.post({ type: 'picked', path: this.service.rel(picked[0]) });
        break;
      }
    }
  }

  private html(w: vscode.Webview, dist: vscode.Uri): string {
    const js = w.asWebviewUri(vscode.Uri.joinPath(dist, 'home.js'));
    const css = w.asWebviewUri(vscode.Uri.joinPath(dist, 'home.css'));
    const n = nonce();
    const csp = [`default-src 'none'`, `style-src ${w.cspSource}`, `script-src 'nonce-${n}'`].join('; ');
    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>CodeGraph</title>
</head>
<body data-lang="${vscode.env.language}">
<div id="home"></div>
<script nonce="${n}" src="${js}"></script>
</body>
</html>`;
  }
}
