/**
 * Asks the user's language servers what the analysis had to guess (core/analysis/langserver.ts), through VS Code's own
 * commands: whichever server is installed for the language answers (clangd, Microsoft C/C++, Pylance, Pyright …), so
 * none is required and none is named in the code that asks.
 *
 * After each analysis the graph is shown as the syntax read it; the questions are then put to the servers in the
 * background and the workspace is linked again with the answers. A server still indexing has nothing to say yet: the
 * questions are put again a few times, further apart each time. Without a server for a language, the user is told
 * once how to get more exact wires; with clangd but no compile_commands.json, once that clangd needs one.
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import { askAll, decodeTokens, typeAt, type LanguageOracle, type Position, type Question } from '../core/analysis/langserver';
import type { CodeGraph, Lang } from '../core/analysis/model';
import { loadCompileCommands } from '../core/verify/verify';

/** Extensions that bring a language server for each language: only to tell the user, never to choose one. */
const SERVERS: Record<'cpp' | 'python', { ids: string[]; suggest: string }> = {
  cpp: { ids: ['llvm-vs-code-extensions.vscode-clangd', 'ms-vscode.cpptools'], suggest: 'clangd' },
  python: { ids: ['ms-python.vscode-pylance', 'detachhead.basedpyright', 'ms-pyright.pyright', 'ms-python.python'], suggest: 'Pylance' },
};
const CLANGD = 'llvm-vs-code-extensions.vscode-clangd';
const NOTICE_KEY = 'codeGraph.languageServer.noticeShown';
const COMPILE_DB_KEY = 'codeGraph.languageServer.compileDbNotice';
/** Rounds of asking after an analysis, and the wait before each: a server may still be indexing. */
const ROUNDS_MS = [0, 3000, 10000, 30000];

/** How the extension reaches the workspace and the analysis (implemented by AnalysisService). */
export interface RefineHost {
  readonly root: string;
  abs(rel: string): string | undefined;
  rel(uri: vscode.Uri): string | undefined;
  /** Link again with the answers so far; undefined when an analysis is running (it will use them). */
  relink(): CodeGraph | undefined;
  readonly answers: import('../core/analysis/langserver').AnswerBook;
  readonly log: vscode.OutputChannel;
}

export class LanguageServers implements vscode.Disposable {
  private cancel?: AbortController;
  private readonly refined = new vscode.EventEmitter<CodeGraph>();
  /** A graph linked again with a language server's answers. */
  readonly onDidRefine = this.refined.event;

  constructor(
    private ctx: vscode.ExtensionContext,
    private host: RefineHost,
  ) {}

  dispose(): void {
    this.cancel?.abort();
    this.refined.dispose();
  }

  /** After an analysis: put its questions to the servers in the background (a newer analysis cancels this one). */
  refine(g: CodeGraph): void {
    this.cancel?.abort();
    if (!vscode.workspace.getConfiguration('codeGraph').get<boolean>('languageServer.enabled', true)) return;
    this.notices(g);
    const questions = (g.questions ?? []).filter((q) => this.installed(q.lang));
    if (!questions.length) return;
    const cancel = (this.cancel = new AbortController());
    void this.rounds(questions, cancel.signal).catch((e: unknown) => this.host.log.appendLine(`language server: ${String(e)}`));
  }

  private async rounds(questions: Question[], signal: AbortSignal): Promise<void> {
    const oracle = new VsCodeOracle(this.host);
    for (const wait of ROUNDS_MS) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      if (signal.aborted) return;
      const open = questions.filter((q) => !this.host.answers.isDone(q));
      if (!open.length) return;
      await oracle.load(open.map((q) => q.file));
      if (signal.aborted) return;
      const added = await askAll(open, oracle, this.host.answers, (file, line) => oracle.lineText(file, line), { signal });
      if (signal.aborted) return;
      this.host.log.appendLine(`language server: ${added} of ${open.length} guesses answered`);
      if (added) {
        const g = this.host.relink();
        if (g) this.refined.fire(g);
      }
    }
  }

  private installed(lang: Lang): boolean {
    return SERVERS[lang === 'python' ? 'python' : 'cpp'].ids.some((id) => !!vscode.extensions.getExtension(id));
  }

  /** Once: how to get more exact wires without a server; clangd without a compilation database. */
  private notices(g: CodeGraph): void {
    const langs = new Set(g.files.map((f) => (f.lang === 'python' ? 'python' : 'cpp')));
    const missing = [...langs].filter((l) => !this.installed(l as Lang)).map((l) => SERVERS[l as 'cpp' | 'python'].suggest);
    if (missing.length && (g.questions?.length ?? 0) > 0 && !this.ctx.globalState.get<boolean>(NOTICE_KEY)) {
      void this.ctx.globalState.update(NOTICE_KEY, true);
      void vscode.window.showInformationMessage(
        vscode.l10n.t('CodeGraph guessed some wires that a language server can tell exactly. Install {0} for more exact wires (optional).', missing.join(', ')),
      );
    }
    if (langs.has('cpp') && vscode.extensions.getExtension(CLANGD) && !loadCompileCommands(this.host.root) && !this.ctx.workspaceState.get<boolean>(COMPILE_DB_KEY)) {
      void this.ctx.workspaceState.update(COMPILE_DB_KEY, true);
      void vscode.window.showInformationMessage(
        vscode.l10n.t('clangd reads C and C++ exactly with a compile_commands.json (CMake: -DCMAKE_EXPORT_COMPILE_COMMANDS=ON; make: bear -- make). Without one, CodeGraph keeps its own reading where clangd has none.'),
      );
    }
  }
}

/** The questions put to whichever language server VS Code has for the file. */
class VsCodeOracle implements LanguageOracle {
  private lines = new Map<string, string[] | undefined>();
  private tokens = new Map<string, ReturnType<typeof decodeTokens> | undefined>();

  constructor(private host: RefineHost) {}

  /** Reads the files not read yet, side by side, without holding up the extension host: `lineText` answers from them. */
  async load(files: Iterable<string>): Promise<void> {
    const todo = [...new Set(files)].filter((f) => !this.lines.has(f));
    const texts = await Promise.all(
      todo.map(async (f) => {
        const abs = this.host.abs(f);
        return abs ? fs.promises.readFile(abs, 'utf8').then((t) => t.split(/\r?\n/), () => undefined) : undefined;
      }),
    );
    todo.forEach((f, i) => this.lines.set(f, texts[i]));
  }

  lineText(file: string, line: number): string | undefined {
    return this.lines.get(file)?.[line - 1];
  }

  async tokenTypes(file: string, at: readonly Position[]): Promise<(string | undefined)[] | undefined> {
    const uri = this.uri(file);
    if (!uri) return undefined;
    if (!this.tokens.has(file)) {
      await vscode.workspace.openTextDocument(uri); // a server answers for the files it has open
      const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend | undefined>('vscode.provideDocumentSemanticTokensLegend', uri);
      const toks = legend && (await vscode.commands.executeCommand<vscode.SemanticTokens | undefined>('vscode.provideDocumentSemanticTokens', uri));
      this.tokens.set(file, toks && legend ? decodeTokens(toks.data, legend.tokenTypes) : undefined);
    }
    const toks = this.tokens.get(file);
    if (!toks?.length) {
      this.tokens.delete(file); // nothing yet (indexing): ask again next round
      return undefined;
    }
    return at.map((p) => typeAt(toks, p));
  }

  async definition(file: string, at: Position): Promise<{ file: string; line: number } | null | undefined> {
    const uri = this.uri(file);
    if (!uri) return undefined;
    await vscode.workspace.openTextDocument(uri);
    const res = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(
      'vscode.executeDefinitionProvider',
      uri,
      new vscode.Position(at.line, at.col),
    );
    const first = res?.[0];
    if (!first) return undefined;
    const target = 'targetUri' in first ? { uri: first.targetUri, range: first.targetSelectionRange ?? first.targetRange } : { uri: first.uri, range: first.range };
    const rel = target.uri.scheme === 'file' ? this.host.rel(target.uri) : undefined;
    return rel === undefined ? null : { file: rel, line: target.range.start.line + 1 };
  }

  private uri(file: string): vscode.Uri | undefined {
    const abs = this.host.abs(file);
    return abs ? vscode.Uri.file(abs) : undefined;
  }
}
