/**
 * C and C++: every translation unit with `cc/c++ -fsyntax-only`. Flags from compile_commands.json when the project has
 * one, otherwise a default standard, the include paths CodeGraph discovered and the folders the build files ask for, a
 * header still not found looked up on this machine (buildflags.ts).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LANGS, langsOf, ofFamily, roleOf, type LangOf } from '../../../shared/langs';
import { commandDefines, configurationGuard, type ConfigurationGuard } from '../../analysis/preproc';
import { digestOf } from '../../digest';
import { PROCESSES, several } from '../../several';
import { buildFileFlags, compileFindingHeaders, missingHeaders, packagesIn, placesOf, readBuildFiles, type BuildFile, type DerivedFlags, type Searches } from '../buildflags';
import type { CompileCommand } from '../compiledb';
import { COMPILED_AS, DIAG, diagFlags, parseCompilerOutput, placeElsewhere, syntaxOnly } from '../compiler';
import { Compilers, filesNamed, type Command, type CompilerRan } from '../compilercalls';
import type { Check, Checker, Checking, FileOf } from './checker';

export const ccChecker: Checker<'cc', Own> = {
  units: (files) => files.filter((f) => roleOf(f.abs) === 'source'),
  async begin(units, c) {
    const checking = new UnitsChecking(c);
    await checking.begin(units, (await c.compileCommands?.()) ?? []);
    return checking;
  },
};

type Unit = FileOf<'cc'>;

/** What is remembered of a unit, where there is anything. */
interface Own {
  /** So many problems in files outside the workspace are not shown. */
  ignored?: number;
  /** Headers were looked for in folders that CodeGraph's own command does not search; those found, and where. */
  sought?: true;
  found?: string[];
  /** It stops at an `#error` that asks for a define: what it was checked with instead, where there is such a thing. */
  guarded?: string;
}

/** The command that a unit is checked with. */
interface UnitCommand extends Command {
  /** It is the project's own, not CodeGraph's. */
  known: boolean;
  /** `Compilers.others`; undefined when its compiler cannot be started. */
  others?: string;
}

/** A compiler that did not come to its end by itself may do so the next time. */
const ENDED = /internal compiler error|signal terminated program/;

/** What the compiler said, its two outputs together. */
const said = (r: CompilerRan): string => r.stderr + '\n' + r.stdout;

/** Checks units one at a time with what they share: the build's commands and flags, the texts read for them. */
class UnitsChecking implements Checking<'cc', Own> {
  private readonly compilers: Compilers;
  private readonly commands = new Map<Unit, UnitCommand>();
  /** Why some of them cannot be checked. */
  private readonly without = new Set<string>();
  private readonly texts = new Map<string, string | undefined>();
  /** What the build files say, as far as somebody asked. */
  private readonly build: { files?: BuildFile[]; macros?: ReadonlySet<string>; packages?: string[] } = {};
  /** The flags they ask for, for files that the build's commands do not cover. */
  private derived: DerivedFlags = { flags: [], from: [] };
  private readonly searches: Searches = new Map();
  /** Where compilers write what they read, for a moment. */
  private lists?: string;
  private n = 0;

  constructor(private readonly c: Check<'cc', Own>) {
    this.compilers = new Compilers(c, c.answers);
  }

  /** What each unit is checked with; `commands`: those of the project's own build. */
  async begin(units: readonly Unit[], commands: readonly CompileCommand[]): Promise<void> {
    const { c } = this;
    const own = new Map(commands.map((x) => [path.normalize(x.file), x]));
    const lacking = new Set<LangOf<'cc'>>();
    const others: Unit[] = [];
    const folders = new Map<string, boolean>();
    /** A command that ran in a folder that is gone tells nothing any more. */
    const canRun = ({ args, directory }: CompileCommand): boolean => {
      let there = folders.get(directory);
      if (there === undefined) folders.set(directory, (there = fs.existsSync(directory)));
      return there && args.length > 0;
    };
    for (const f of units) {
      const known = own.get(path.normalize(f.abs));
      if (known && canRun(known)) this.commands.set(f, { known: true, cmd: known.args[0], args: [...syntaxOnly(known.args), ...(c.extraFlags ?? [])], cwd: known.directory });
      else if (c.toolchain[COMPILED_AS[f.lang].compiler]) others.push(f);
      else lacking.add(f.lang);
    }
    if (others.length) this.derived = await buildFileFlags(c.root, { files: this.buildFiles });
    for (const f of others) this.commands.set(f, this.commandFor(f));
    const names = langsOf('cc').flatMap((l) => (lacking.has(l) ? LANGS[l].name : []));
    if (names.length) this.without.add(`no ${names.join(' or ')} compiler found (set codeGraph.verify.cc / cxx)`);
    for (const command of this.commands.values()) {
      const why = await this.compilers.missing(command);
      if (why === undefined) command.others = await this.compilers.others(command);
      else this.without.add(`${path.basename(command.cmd)}: ${why}`);
    }
  }

  /** CodeGraph's own command, for a file that the project's build has none for. */
  private commandFor(f: Unit): UnitCommand {
    const { c } = this;
    const { compiler, std } = COMPILED_AS[f.lang];
    const args = [
      '-fsyntax-only',
      std,
      ...diagFlags(c.toolchain[`${compiler}Kind`]),
      ...(c.extraFlags ?? []),
      ...c.includePaths.map((d) => '-I' + path.join(c.root, d)),
      ...this.derived.flags,
      '-I' + path.dirname(f.abs),
      f.abs,
    ];
    return { known: false, cmd: c.toolchain[compiler]!, args, cwd: c.root };
  }

  private get buildFiles(): BuildFile[] {
    return (this.build.files ??= readBuildFiles(this.c.root));
  }

  /** The packages that the build files name: a missing header is looked for in these first. */
  private get packages(): string[] {
    return (this.build.packages ??= this.buildFiles.flatMap((b) => packagesIn(b.text)));
  }

  /** Macros the build files mention: which configuration to check first when the build's own is unknown (see guardsIn). */
  private get macros(): ReadonlySet<string> {
    return (this.build.macros ??= buildFileMacros(this.buildFiles));
  }

  as(f: Unit, { guarded, sought }: Own = {}): string | undefined {
    const command = this.commands.get(f);
    if (!command?.others) return undefined;
    const { cmd, args, cwd, others } = command;
    return digestOf([f.abs, cmd, args, cwd, others, this.c.timeoutMs, guarded === undefined ? [] : [...this.macros], sought ? this.packages : []]);
  }

  async check(due: readonly Unit[]): Promise<void> {
    try {
      this.lists = fs.mkdtempSync(path.join(os.tmpdir(), 'code-graph-check-'));
    } catch {
      /* there is no room for them: what was read is not known then */
    }
    try {
      await several(due, PROCESSES, (f) => this.one(f), () => this.c.wanted());
    } finally {
      // (a compiler's driver that was ended leaves behind what it had started, which may still write its list)
      if (this.lists) await fs.promises.rm(this.lists, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    }
  }

  private async one(f: Unit): Promise<void> {
    const { c, compilers } = this;
    const { known, cmd, cwd, ...command } = this.commands.get(f)!;
    let { args } = command;
    const list = this.lists && path.join(this.lists, `${this.n++}.d`);
    const began = Date.now();
    const read = new Set<string>([f.abs]);
    const missed = new Set<string>();
    const own: Own = {};
    const compile = async (withArgs: readonly string[]) => {
      const came = await compilers.call({ cmd, args: withArgs, cwd }, list);
      for (const file of came.read) read.add(file);
      return came;
    };
    let r = await compile(args);
    if (r.error) {
      c.note(`${path.basename(cmd)}: ${r.error}`);
      return;
    }
    let missing = missingHeaders(said(r), cwd);
    let searched: string[] = [];
    if (!known && missing.length) {
      // a header not found with CodeGraph's own command may be in a folder the real build adds: find it and check again
      const rec = await compileFindingHeaders(
        async (extra) => {
          const again = await compile([...args, ...extra]);
          return again.error || again.timedOut ? undefined : { result: again, output: said(again) };
        },
        { compiler: cmd, lang: COMPILED_AS[f.lang].x, args, cwd, prefer: this.packages, searches: this.searches },
        { result: r, output: said(r) },
      );
      if (rec) {
        r = rec.result;
        args = [...args, ...rec.flags];
        ({ missing, searched } = rec);
        own.sought = true;
        if (rec.found.length) own.found = rec.found;
      }
    }
    const looking = { compiler: cmd, lang: COMPILED_AS[f.lang].x, args, cwd };
    // it stopped before it had said what it read
    const others = r.read.length ? [] : await this.readBy({ cmd, args, cwd }, list);
    for (const place of new Set([...(await placesOf(missing, looking)), ...searched, ...others])) (fs.existsSync(place) ? read : missed).add(place);
    for (const file of filesNamed({ cmd, args, cwd })) read.add(file);

    const parsed = (x: CompilerRan) => parseCompilerOutput(said(x), cwd, c.root, 'compiler', c.relOf);
    let { diags, elsewhere } = parsed(r);
    const guards = r.timedOut ? [] : guardsIn(said(r), cwd, args, this.macros, this.texts);
    if (guards.length) {
      const past = await this.pastGuards(guards, args, cwd, compile);
      const where = (g: GuardHit) => `${c.relOf(g.abs) ?? path.basename(g.abs)}:${g.line}`;
      const options = (g: GuardHit) => g.guard.sets.slice(0, 4).map((s) => s.map((d) => '-D' + d).join(' ')).join(' or ');
      own.guarded = '';
      if (past) {
        r = past.r;
        ({ diags, elsewhere } = parsed(r));
        own.guarded = `${f.rel}: checked with ${past.flags.join(' ')} — the #error at ${guards.map(where).join(', ')} picks a configuration by defines, and the build's are unknown (set codeGraph.verify.extraFlags to check another)`;
      } else {
        for (const g of guards) {
          const d = diags.find((x) => x.severity === 'error' && x.line === g.line && x.file === c.relOf(g.abs));
          if (d) d.message += ` (a configuration chosen by defines, e.g. ${options(g)}: add it to codeGraph.verify.extraFlags, or give the project a compile_commands.json)`;
        }
      }
    }
    // (what an ended compiler said is not all there is to say)
    if (c.signal.aborted) return;
    if (r.timedOut) {
      diags = [{ file: f.rel, line: 1, severity: 'warning', source: 'compiler', message: `compile check timed out after ${Math.round(c.timeoutMs / 1000)} s` }];
      elsewhere = [];
    }
    // errors in a library's headers, on the line that includes them
    const placed = placeElsewhere(elsewhere, { exact: known });
    const problems = [...diags, ...placed];
    if (elsewhere.length > placed.length) own.ignored = elsewhere.length - placed.length;
    if (r.code !== 0 && !problems.some((d) => d.severity === 'error') && !placed.length && !r.timedOut) {
      // failed only because of headers outside the workspace (or an unknown flag)
      const first = (r.stderr.split('\n').find((l) => /error/.test(l)) ?? r.stderr.split('\n')[0] ?? '').trim();
      problems.push({ file: f.rel, line: 1, severity: 'error', source: 'compiler', message: first.slice(0, 300) || `${path.basename(cmd)} exited with ${r.code}` });
    }
    c.found(f, { problems, began, read, missed, unsure: !r.timedOut && (r.code === null || ENDED.test(r.stderr)), own });
  }

  /** The files a command reads, when the compiler did not say so: those it would read, or else any of the workspace's. */
  private async readBy(command: Command, list: string | undefined): Promise<string[]> {
    const files = list ? await this.compilers.wouldRead(command, list) : [];
    return files.length ? files : ofFamily(this.c.files, 'cc').map((f) => f.abs);
  }

  /**
   * A file stops with #error unless the build defines a configuration, and the build's defines are unknown here: it is
   * checked as the first configuration that gets past every guard. Each round tries the next set of a guard still
   * firing, and the first of a guard that only shows once another is past (nested, or in a header).
   */
  private async pastGuards(first: GuardHit[], args: readonly string[], cwd: string, compile: (args: readonly string[]) => Promise<CompilerRan>): Promise<{ r: CompilerRan; flags: string[] } | undefined> {
    const chosen = new Map<string, { hit: GuardHit; at: number }>();
    let guards = first;
    for (let round = 0; round < 8; round++) {
      for (const g of guards) {
        const at = (chosen.get(g.key)?.at ?? -1) + 1;
        if (at >= g.guard.sets.length) return undefined;
        chosen.set(g.key, { hit: g, at });
      }
      const flags = defineFlags([...chosen.values()].map((x) => x.hit.guard.sets[x.at]));
      const r = await compile([...flags, ...args]);
      if (r.error || r.timedOut) return undefined;
      guards = guardsIn(said(r), cwd, args, this.macros, this.texts);
      if (!guards.length) return { r, flags };
    }
    return undefined;
  }

  notes(own: readonly Own[]): string[] {
    const { from } = this.derived;
    const ignored = own.reduce((n, o) => n + (o.ignored ?? 0), 0);
    const found = new Set(own.flatMap((o) => o.found ?? []));
    return [
      ...this.without,
      ...own.flatMap((o) => o.guarded || []),
      ...(ignored ? [`${ignored} diagnostics in files outside the workspace were ignored`] : []),
      ...(from.length ? [`flags from the build files for files without a build command: ${from.join(', ')}`] : []),
      ...(found.size ? [`headers found in folders the build adds: ${[...found].join(', ')}`] : []),
    ];
  }
}

/** An `#error` that fires only because of which macros are defined (see configurationGuard), where it is. */
interface GuardHit {
  key: string;
  abs: string;
  line: number;
  guard: ConfigurationGuard;
}

/**
 * The configuration guards among a check's errors (`#else #error "define A or B"`), in workspace headers and
 * outside alike, whose macros the command leaves alone. Other errors are left out: they stay as they are, in
 * whichever configuration is checked. Defines the build files mention go first.
 */
function guardsIn(output: string, cwd: string, args: readonly string[], macros: ReadonlySet<string>, texts: Map<string, string | undefined>): GuardHit[] {
  const given = commandDefines(args);
  const out: GuardHit[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = DIAG.exec(raw.trim());
    if (!m || m[4] === 'warning') continue;
    const abs = path.resolve(cwd, m[1]);
    const line = Number(m[2]);
    const key = `${abs}:${line}`;
    if (out.some((g) => g.key === key)) continue;
    if (!texts.has(abs)) {
      try {
        texts.set(abs, fs.readFileSync(abs, 'utf8'));
      } catch {
        texts.set(abs, undefined);
      }
    }
    const text = texts.get(abs);
    // not a guard, or the build already chose a configuration and its #error is meant
    const guard = text === undefined ? undefined : configurationGuard(text, line - 1, given);
    if (!guard) continue;
    const known = (set: string[]) => set.every((d) => macros.has(d.split('=')[0]));
    guard.sets.sort((a, b) => +known(b) - +known(a));
    out.push({ key, abs, line, guard });
  }
  return out;
}

const CMAKE_WORDS = new Set(['PRIVATE', 'PUBLIC', 'INTERFACE']);

/**
 * Macros the project's build files define somewhere (`-DNODE_A`, `add_compile_definitions(NODE_A)`,
 * `target_compile_definitions(app PRIVATE NODE=2)`, `<PreprocessorDefinitions>`): which configuration to check first
 * when the build's own command is unknown (a CMake project not configured yet, a build inside a Dockerfile).
 */
export function buildFileMacros(files: readonly BuildFile[]): Set<string> {
  const out = new Set<string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/(?:^|[\s"'=(,;])[-/]D\s*([A-Za-z_]\w*)/g)) out.add(m[1]);
    for (const m of text.matchAll(/(target_)?(?:compile_definitions|add_definitions|PreprocessorDefinitions>|defines\s*[=:(])\s*\(?([^)<\]]*)/gi)) {
      // target_compile_definitions(<target> PRIVATE …): the target is not a macro
      const words = [...m[2].matchAll(/(?:^|[\s;,"'(]|-D)([A-Za-z_]\w*)/g)].map((w) => w[1]).slice(m[1] ? 1 : 0);
      for (const w of words) if (!CMAKE_WORDS.has(w)) out.add(w);
    }
  }
  return out;
}

/** `-D` flags for the defines chosen, a later value of a macro replacing an earlier one. */
function defineFlags(sets: string[][]): string[] {
  const byName = new Map<string, string>();
  for (const d of sets.flat()) byName.set(d.split('=')[0], d);
  return [...byName.values()].map((d) => '-D' + d);
}
