/**
 * The user's language servers, asked what the analysis had to guess (core/analysis/langserver.ts) through VS Code's own
 * commands: whichever server is installed for the language answers (clangd, Microsoft C/C++, Pylance, Pyright …), so
 * none is required and none is named in the code that asks. The workspace puts the questions, in rounds, and keeps the
 * answers (core/workspace/workspace.ts). Without a server for a language, the user is told once how to get more exact
 * wires; with clangd but no compile_commands.json, once that clangd needs one.
 */
import * as vscode from 'vscode';
import { decodeTokens, typeAt } from '../core/analysis/langserver';
import type { Analysis, EditorCalls } from '../core/workspace/api';
import { ALL_FAMILIES, type Family } from '../shared/langs';

/** What brings a language server for a family's languages: only to tell the user, never to choose one. */
interface Servers {
  /** The extensions. */
  ids: readonly string[];
  /** The one named to a user who has none. */
  suggest: string;
  /** What one of them lacks in this workspace to answer exactly: said once, remembered under `key`. */
  lacks?: { id: string; key: string; missing: (a: Analysis) => boolean; text: () => string };
}

const CLANGD = 'llvm-vs-code-extensions.vscode-clangd';
const SERVERS: Readonly<Record<Family, Servers>> = {
  cc: {
    ids: [CLANGD, 'ms-vscode.cpptools'],
    suggest: 'clangd',
    lacks: {
      id: CLANGD,
      key: 'codeGraph.languageServer.compileDbNotice',
      missing: (a) => !a.compileCommands,
      text: () =>
        vscode.l10n.t('clangd reads C and C++ exactly with a compile_commands.json (CMake: -DCMAKE_EXPORT_COMPILE_COMMANDS=ON; make: bear -- make). Without one, CodeGraph keeps its own reading where clangd has none.'),
    },
  },
  py: { ids: ['ms-python.vscode-pylance', 'detachhead.basedpyright', 'ms-pyright.pyright', 'ms-python.python'], suggest: 'Pylance' },
};
const NOTICE_KEY = 'codeGraph.languageServer.noticeShown';

/** The files of the workspace by their paths in the graph (AnalysisService). */
interface Files {
  abs(rel: string): string | undefined;
  rel(uri: vscode.Uri): string | undefined;
}

export class LanguageServers implements Pick<EditorCalls, 'tokenTypes' | 'definition'> {
  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly files: Files,
  ) {}

  /** The families with a server to be asked; undefined when the user turned that off. */
  get families(): Family[] | undefined {
    return this.enabled ? ALL_FAMILIES.filter((f) => this.installed(f)) : undefined;
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration('codeGraph').get<boolean>('languageServer.enabled', true);
  }

  private installed(family: Family): boolean {
    return SERVERS[family].ids.some((id) => !!vscode.extensions.getExtension(id));
  }

  /** Once: how to get more exact wires without a server, and what an installed one lacks. */
  notices(a: Analysis): void {
    if (!this.enabled) return;
    const missing = a.families.filter((f) => !this.installed(f)).map((f) => SERVERS[f].suggest);
    if (missing.length && a.guesses && !this.ctx.globalState.get<boolean>(NOTICE_KEY)) {
      void this.ctx.globalState.update(NOTICE_KEY, true);
      void vscode.window.showInformationMessage(
        vscode.l10n.t('CodeGraph guessed some wires that a language server can tell exactly. Install {0} for more exact wires (optional).', missing.join(', ')),
      );
    }
    for (const f of a.families) {
      const { lacks } = SERVERS[f];
      if (!lacks || !vscode.extensions.getExtension(lacks.id) || !lacks.missing(a) || this.ctx.workspaceState.get<boolean>(lacks.key)) continue;
      void this.ctx.workspaceState.update(lacks.key, true);
      void vscode.window.showInformationMessage(lacks.text());
    }
  }

  tokenTypes: EditorCalls['tokenTypes'] = async ({ file, at }) => {
    const uri = await this.open(file);
    if (!uri) return undefined;
    const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend | undefined>('vscode.provideDocumentSemanticTokensLegend', uri);
    const said = legend && (await vscode.commands.executeCommand<vscode.SemanticTokens | undefined>('vscode.provideDocumentSemanticTokens', uri));
    if (!said?.data.length) return undefined; // nothing yet (indexing)
    const tokens = decodeTokens(said.data, legend!.tokenTypes);
    return at.map((p) => typeAt(tokens, p));
  };

  definition: EditorCalls['definition'] = async ({ file, at }) => {
    const uri = await this.open(file);
    if (!uri) return undefined;
    const said = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(
      'vscode.executeDefinitionProvider',
      uri,
      new vscode.Position(at.line, at.col),
    );
    const first = said?.[0];
    if (!first) return undefined;
    const target = 'targetUri' in first ? { uri: first.targetUri, range: first.targetSelectionRange ?? first.targetRange } : { uri: first.uri, range: first.range };
    const rel = this.files.rel(target.uri);
    return rel === undefined ? null : { file: rel, line: target.range.start.line + 1 };
  };

  /** A server answers for the files it has open. */
  private async open(file: string): Promise<vscode.Uri | undefined> {
    const abs = this.files.abs(file);
    if (!abs) return undefined;
    const uri = vscode.Uri.file(abs);
    await vscode.workspace.openTextDocument(uri);
    return uri;
  }
}
