/**
 * Asks the user's language servers what the analysis had to guess (core/analysis/langserver.ts), through VS Code's own
 * commands: whichever server is installed for the language answers (clangd, Microsoft C/C++, Pylance, Pyright …), so
 * none is required and none is named in the code that asks.
 *
 * After each analysis the questions are put to the servers and the workspace is linked again with the answers. The
 * first round is waited for, a short while (FIRST_ROUND_MS), so that the view opens on its final picture rather than
 * redrawing it a moment later; a server still indexing has nothing to say yet, so the questions are put again in the
 * background a few times, further apart each time, and the graph is sent again when they are answered. The answers
 * are kept for the next session (`RefineHost.keepAnswers`), for files that have not changed since: once a server has
 * answered, the view opens on the final picture at once. Without a server for a language, the user is told once how
 * to get more exact wires; with clangd but no compile_commands.json, once that clangd needs one.
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import { askInRounds, decodeTokens, typeAt, type LanguageOracle, type Position } from '../core/analysis/langserver';
import type { CodeGraph } from '../core/analysis/model';
import { loadCompileCommands } from '../core/verify/compiledb';
import { familyOf, type Family } from '../shared/langs';

/** What brings a language server for a family's languages: only to tell the user, never to choose one. */
interface Servers {
  /** The extensions. */
  ids: readonly string[];
  /** The one named to a user who has none. */
  suggest: string;
  /** What one of them lacks in this workspace to answer exactly: said once, remembered under `key`. */
  lacks?: { id: string; key: string; missing: (root: string) => boolean; text: () => string };
}

const CLANGD = 'llvm-vs-code-extensions.vscode-clangd';
const SERVERS: Readonly<Record<Family, Servers>> = {
  cc: {
    ids: [CLANGD, 'ms-vscode.cpptools'],
    suggest: 'clangd',
    lacks: {
      id: CLANGD,
      key: 'codeGraph.languageServer.compileDbNotice',
      missing: (root) => !loadCompileCommands(root),
      text: () =>
        vscode.l10n.t('clangd reads C and C++ exactly with a compile_commands.json (CMake: -DCMAKE_EXPORT_COMPILE_COMMANDS=ON; make: bear -- make). Without one, CodeGraph keeps its own reading where clangd has none.'),
    },
  },
  py: { ids: ['ms-python.vscode-pylance', 'detachhead.basedpyright', 'ms-pyright.pyright', 'ms-python.python'], suggest: 'Pylance' },
};
const NOTICE_KEY = 'codeGraph.languageServer.noticeShown';
/** Rounds of asking after an analysis, and the wait before each: a server may still be indexing. */
const ROUNDS_MS = [0, 3000, 10000, 30000];
/** How long an analysis waits for the first round's answers before the graph is shown without them. */
export const FIRST_ROUND_MS = 2000;

/** How the extension reaches the workspace and the analysis (implemented by AnalysisService). */
export interface RefineHost {
  readonly root: string;
  abs(rel: string): string | undefined;
  rel(uri: vscode.Uri): string | undefined;
  /** Link again with the answers so far; undefined when an analysis is running (it will use them). */
  relink(): CodeGraph | undefined;
  readonly answers: import('../core/analysis/langserver').AnswerBook;
  /** New answers came: keep them for the next session. */
  keepAnswers(): void;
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

  /**
   * After an analysis: put its questions to the servers (a newer analysis cancels this one). Resolves once the first
   * round is over or `waitMs` has passed (core/analysis/langserver.ts `askInRounds`): with the graph linked again
   * with that round's answers when there were some in time, for the caller to show, else undefined. Answers that come
   * later are sent (`onDidRefine`).
   */
  refine(g: CodeGraph, waitMs = 0): Promise<CodeGraph | undefined> {
    this.cancel?.abort();
    if (!vscode.workspace.getConfiguration('codeGraph').get<boolean>('languageServer.enabled', true)) return Promise.resolve(undefined);
    this.notices(g);
    const questions = (g.questions ?? []).filter((q) => this.installed(familyOf(q.lang)));
    if (!questions.length) return Promise.resolve(undefined);
    const cancel = (this.cancel = new AbortController());
    const oracle = new VsCodeOracle(this.host);
    return askInRounds(questions, oracle, this.host.answers, (file, line) => oracle.lineText(file, line), {
      signal: cancel.signal,
      waitsMs: ROUNDS_MS,
      firstMs: waitMs,
      relink: () => {
        this.host.keepAnswers();
        return this.host.relink();
      },
      refined: (linked) => this.refined.fire(linked),
      log: (line) => this.host.log.appendLine(`language server: ${line}`),
    });
  }

  private installed(family: Family): boolean {
    return SERVERS[family].ids.some((id) => !!vscode.extensions.getExtension(id));
  }

  /** Once: how to get more exact wires without a server, and what an installed one lacks. */
  private notices(g: CodeGraph): void {
    const families = [...new Set(g.files.map((f) => familyOf(f.lang)))];
    const missing = families.filter((f) => !this.installed(f)).map((f) => SERVERS[f].suggest);
    if (missing.length && (g.questions?.length ?? 0) > 0 && !this.ctx.globalState.get<boolean>(NOTICE_KEY)) {
      void this.ctx.globalState.update(NOTICE_KEY, true);
      void vscode.window.showInformationMessage(
        vscode.l10n.t('CodeGraph guessed some wires that a language server can tell exactly. Install {0} for more exact wires (optional).', missing.join(', ')),
      );
    }
    for (const f of families) {
      const { lacks } = SERVERS[f];
      if (!lacks || !vscode.extensions.getExtension(lacks.id) || !lacks.missing(this.host.root) || this.ctx.workspaceState.get<boolean>(lacks.key)) continue;
      void this.ctx.workspaceState.update(lacks.key, true);
      void vscode.window.showInformationMessage(lacks.text());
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
