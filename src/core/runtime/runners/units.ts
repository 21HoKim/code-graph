/**
 * The units of a C or C++ program, compiled for Run & Trace: from their copies with probes (tracedsources.ts), each by its
 * command in the project's own build or, where that is not known, by one of CodeGraph's. Of a program that was built before
 * only those are compiled that something has changed for (buildcache.ts).
 */
import * as path from 'path';
import { LANGS, ofFamily, type LangOf } from '../../../shared/langs';
import type { SourceFile } from '../../analysis/analyze';
import type { Diagnostic } from '../../analysis/model';
import { inside, namedByTools, relativeTo } from '../../paths';
import { PROCESSES, several } from '../../several';
import { buildFileFlags, compileFindingHeaders, packagesIn, readBuildFiles, type Searches } from '../../verify/buildflags';
import type { CompileCommand } from '../../verify/compiledb';
import { COMPILED_AS, diagFlags, parseCompilerOutput, placeElsewhere, withoutOutputs } from '../../verify/compiler';
import type { CompilerRan } from '../../verify/compilercalls';
import { BuildCache, type Compiler, type Made } from '../buildcache';
import type { RunInput } from '../runner';
import type { TracedSources } from '../tracedsources';

/** A source of the workspace, or the command for another one that the program's build compiles (generated, or elsewhere). */
export type Unit = string | CompileCommand;

type CcFile = SourceFile & { lang: LangOf<'cc'> };

/** What is said of a unit when it is compiled, and again each time its object is used. */
interface Compiled {
  /** Headers that CodeGraph's own command does not find by itself, and where they are. */
  found: string[];
  /** It is compiled without probes: with them it does not compile. */
  plain: boolean;
}

const TIMEOUT_MS = 180_000;

export class Units {
  /** What the user should know of how they were built. */
  readonly notes = new Set<string>();
  /** Why they were not. */
  readonly diagnostics: Diagnostic[] = [];
  /** What the compilers said then. */
  log = '';
  /** Their objects. In the order they were asked for: they are linked in it, and C++ makes the objects outside of functions in the order they are linked in. */
  private readonly all = new Map<Unit, Made<unknown> | undefined>();
  private readonly files: ReadonlyMap<string, CcFile>;
  /** The commands of the project's own build, by their sources. */
  private readonly commands = new Map<string, CompileCommand>();
  private readonly cache: BuildCache;
  /** For units without a command of their own: the flags that the build files ask for (buildflags.ts), and the packages they name. */
  private derived?: { flags: string[]; packages: string[] };
  private readonly searches: Searches = new Map();
  /** A file that a compiler names → its graph path: a copy stands for its file. */
  private readonly relOf: (abs: string) => string | undefined;

  constructor(
    private readonly o: RunInput,
    private readonly sources: TracedSources,
  ) {
    this.files = new Map(ofFamily(o.files, 'cc').map((f) => [f.rel, f]));
    for (const c of [...(o.compileCommands ?? []), ...(o.target?.units ?? [])]) if (c.args.length) this.commands.set(path.resolve(c.directory, c.file), c);
    const [copy, original] = [relativeTo(sources.root), relativeTo(o.root)];
    this.relOf = namedByTools([...o.files, ...o.files.map(({ rel }) => ({ abs: sources.copyOf(rel), rel }))], (abs) => copy(abs) ?? original(abs));
    this.cache = new BuildCache([sources.folder], { timeoutMs: TIMEOUT_MS, signal: o.signal, settled: sources.root });
  }

  /** The program has these too. */
  add(units: readonly Unit[]): void {
    for (const u of units) if (!this.all.has(u)) this.all.set(u, undefined);
  }

  has(rel: string): boolean {
    return this.all.has(rel);
  }

  /** The languages of those that are the workspace's. */
  langs(): LangOf<'cc'>[] {
    return [...new Set([...this.all.keys()].flatMap((u) => (typeof u === 'string' ? this.files.get(u)!.lang : [])))];
  }

  objects(): string[] {
    return [...this.all.values()].flatMap((made) => made?.file ?? []);
  }

  /** For the log. */
  summary(): string {
    const kept = [...this.all.values()].filter((made) => made?.kept).length;
    return `${this.all.size - kept} of ${this.all.size} sources compiled${kept ? ', the others are as they were' : ''} · probes in ${this.sources.summary()}`;
  }

  /** Compiles those that are not yet, as many at a time as there are processors: false when one cannot be, or the run was cancelled. */
  async compile(): Promise<boolean> {
    const { signal, onStage } = this.o;
    const due = [...this.all].flatMap(([u, made]) => (made ? [] : [u]));
    // the copies are made from now on, one unit's after the other's, while compilers read those that are there
    const copies = new Map(due.map((u) => [u, typeof u === 'string' ? this.sources.add([u]) : undefined]));
    if (due.some((u) => typeof u === 'string' && !this.commands.has(path.resolve(this.files.get(u)!.abs)))) this.derived ??= await this.fromBuildFiles();
    let done = 0;
    let ok = true;
    const compile = async (u: Unit) => {
      await copies.get(u);
      const made = await (typeof u === 'string' ? this.traced(this.files.get(u)!) : this.untraced(u));
      this.all.set(u, made);
      ok &&= made !== undefined;
      done++;
      if (!made?.kept) onStage?.('build', typeof u === 'string' ? u : path.basename(u.file), done, due.length);
    };
    await several(due, PROCESSES, compile, () => !signal?.aborted);
    return ok && !signal?.aborted;
  }

  // ---------------------------------------------------------------- one of them

  private async traced(file: CcFile): Promise<Made<Compiled> | undefined> {
    const { sources } = this;
    const { compiler } = COMPILED_AS[file.lang];
    const own = this.commands.get(path.resolve(file.abs));
    const cmd = own ? own.args[0] : this.o.toolchain[compiler];
    if (!cmd) {
      this.notes.add(`no ${LANGS[file.lang].name} compiler found (set codeGraph.verify.${compiler})`);
      return undefined;
    }
    const by = { file, own, cmd, cwd: own?.directory ?? this.o.root };
    const made = await this.cache.make<Compiled>({ ...by, what: file.rel, args: this.args(by, true), also: (read) => sources.namesakes(read) }, async (call) => {
      const { r, found } = await this.attempt(async (args) => {
        for (;;) {
          const { ready } = sources;
          const came = await call(args);
          const missed = sources.missed(came.read, ready);
          if (!missed.length) return came;
          await sources.add(missed);
        }
      }, by, true);
      if (r.code === 0) return { said: { found, plain: false } };
      if (r.error || this.o.signal?.aborted) return undefined;
      // never let a probe break the build: this unit as it is (it just won't be traced)
      const problems = this.problemsIn(r, by.cwd);
      const plain = await this.attempt(call, by, false);
      // (once more the next time, when there was nothing wrong with it: a compiler that was ended, say)
      if (plain.r.code === 0) return { said: { found: plain.found, plain: true }, keep: problems.length > 0 };
      const all = [...this.problemsIn(plain.r, by.cwd), ...problems];
      this.diagnostics.push(...(all.length ? all : [{ file: file.rel, line: 1, severity: 'error' as const, source: 'compiler' as const, message: firstLine(plain.r).slice(0, 300) || 'compile failed' }]));
      return undefined;
    });
    if (!made) return undefined;
    sources.found(made.read);
    if (made.said.found.length) this.o.log?.(`build: ${file.rel}: ${made.said.found.join(', ')}`);
    if (made.said.plain) this.notes.add(`${file.rel}: built without probes (the instrumented copy did not compile)`);
    return made;
  }

  /** Compiles a unit; a header that CodeGraph's own command does not find may be in a folder that the real build adds, so it is looked for. */
  private async attempt(call: Compiler, by: Unlike, traced: boolean): Promise<{ r: CompilerRan; found: string[] }> {
    const { file, own, cmd, cwd } = by;
    const args = this.args(by, traced);
    let r = await call(args);
    let found: string[] = [];
    if (r.code && !own) {
      const again = await compileFindingHeaders(
        async (extra) => {
          const result = await call([...args, ...extra]);
          return result.error ? undefined : { result, output: outputOf(result) };
        },
        { compiler: cmd, lang: COMPILED_AS[file.lang].x, args, cwd, prefer: this.derived?.packages, searches: this.searches },
        { result: r, output: outputOf(r) },
      );
      if (again?.flags.length) ({ result: r, found } = again);
    }
    if (r.error) this.notes.add(`${path.basename(cmd)}: ${r.error}`);
    if (r.code !== 0) this.log += `$ ${cmd} ${args.join(' ')}\n${r.stderr}\n`;
    return { r, found };
  }

  private async untraced(own: CompileCommand): Promise<Made<null> | undefined> {
    const src = path.resolve(own.directory, own.file);
    const [cmd] = own.args;
    const args = fromCompileCommand(own, src, this.o.root);
    return this.cache.make<null>({ what: src, cmd, args, cwd: own.directory, also: (read) => this.sources.namesakes(read) }, async (call) => {
      const r = await call();
      if (r.code === 0) return { said: null };
      this.log += `$ ${cmd} ${args.join(' ')}\n${r.stderr}\n`;
      this.notes.add(`${path.basename(src)} (outside the workspace) did not compile: ${r.error ?? firstLine(r)}`);
      return undefined;
    });
  }

  /** The command of a unit, for its copy or for the file itself, without what it makes. */
  private args({ file, own }: Unlike, traced: boolean): string[] {
    const { root, toolchain, includePaths, runtimeDir, buildFlags } = this.o;
    const { compiler, std } = COMPILED_AS[file.lang];
    const src = traced ? this.sources.copyOf(file.rel) : file.abs;
    const args = own
      ? fromCompileCommand(own, src, root, traced ? this.sources.root : undefined)
      : [
          '-c',
          src,
          std,
          '-g',
          '-O0',
          ...diagFlags(toolchain[`${compiler}Kind`]),
          ...includePaths.flatMap((d) => [...(traced ? ['-I' + path.join(this.sources.root, d)] : []), '-I' + path.join(root, d)]),
          ...(this.derived?.flags ?? []),
          '-iquote',
          path.dirname(file.abs),
        ];
    return [...args, ...(traced ? ['-include', path.join(runtimeDir, 'c', 'cg_trace.h')] : []), ...buildFlags];
  }

  private async fromBuildFiles(): Promise<{ flags: string[]; packages: string[] }> {
    const { root, log } = this.o;
    const files = readBuildFiles(root);
    const { flags, from } = await buildFileFlags(root, { files });
    if (from.length) log?.(`build: flags from the build files: ${from.join(', ')}`);
    return { flags, packages: files.flatMap((b) => packagesIn(b.text)) };
  }

  /** What a compiler said, at the files of the workspace it says it of. */
  private problemsIn(r: CompilerRan, cwd: string): Diagnostic[] {
    const { diags, elsewhere } = parseCompilerOutput(outputOf(r), cwd, this.o.root, 'compiler', this.relOf);
    // a library header's error on the line that includes it; a build that stops is an error either way
    return [...diags, ...placeElsewhere(elsewhere, { exact: true })];
  }
}

/** What the units of a program differ in. */
interface Unlike {
  file: CcFile;
  /** Its command in the project's own build. */
  own?: CompileCommand;
  cmd: string;
  cwd: string;
}

const outputOf = (r: CompilerRan): string => `${r.stderr}\n${r.stdout}`;
const firstLine = (r: CompilerRan): string => r.stderr.trim().split('\n')[0] ?? '';

/** A command of the project's build for the copy of its source, or for the source itself: with the same flags, but for what it makes. */
function fromCompileCommand(entry: CompileCommand, src: string, root: string, copies?: string): string[] {
  const out: string[] = [];
  const file = path.resolve(entry.directory, entry.file);
  /** A folder of the workspace is looked through in the copies first. */
  const include = (flag: string, dir: string) => {
    const abs = path.resolve(entry.directory, dir);
    const rel = copies === undefined ? undefined : inside(root, abs);
    if (rel !== undefined) out.push(flag + path.join(copies!, rel));
    out.push(flag + abs);
  };
  const args = withoutOutputs(entry.args);
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (x === '-I' || x === '-iquote') include(x, args[++i] ?? '');
    else if (x.startsWith('-I')) include('-I', x.slice(2));
    else if (path.resolve(entry.directory, x) !== file) out.push(x);
  }
  return [...out, '-c', src, '-iquote', path.dirname(file)];
}
