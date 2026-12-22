/**
 * C and C++: every translation unit with `cc/c++ -fsyntax-only`. Flags from compile_commands.json when the project has
 * one, otherwise a default standard, the include paths CodeGraph discovered and the folders the build files ask for, a
 * header still not found looked up on this machine (buildflags.ts).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LANGS, roleOf, type LangOf } from '../../../shared/langs';
import { commandDefines, configurationGuard, type ConfigurationGuard } from '../../analysis/preproc';
import { run } from '../../exec';
import { buildFileFlags, compileFindingHeaders, packagesIn, readBuildFiles, type BuildFile } from '../buildflags';
import { COMPILED_AS, DIAG, diagFlags, parseCompilerOutput, placeElsewhere, syntaxOnly } from '../compiler';
import type { Check, Checker, FileOf } from './checker';

export const ccChecker: Checker<'cc'> = {
  units: (files) => files.filter((f) => roleOf(f.abs) === 'source'),
  steps: (units) => units.length,
  async check(units, c) {
    const checked = new UnitCheck(units, c);
    const queue = [...units];
    const workers = Math.max(1, Math.min(c.concurrency ?? Math.max(1, os.cpus().length), 8));
    await Promise.all(
      Array.from({ length: Math.min(workers, queue.length) }, async () => {
        while (queue.length && !c.signal?.aborted) {
          await checked.one(queue.shift()!);
          c.step();
        }
      }),
    );
    checked.notes();
    return checked.done || undefined;
  },
};

type Unit = FileOf<'cc'>;
type Ran = Awaited<ReturnType<typeof run>>;

/** What the compiler said, its two outputs together. */
const said = (r: Ran): string => r.stderr + '\n' + r.stdout;

/** Checks units one at a time with what they share: the build's commands and flags, the texts read for them. */
class UnitCheck {
  /** Units checked so far. */
  done = 0;
  private commands: Map<string, { directory: string; args: string[] }>;
  /** Defines the build files mention: which configuration to check first when the build's own are unknown (see guardsIn). */
  private hints: Set<string>;
  /** For files the build's commands do not cover: the flags its build files ask for, and the packages they name. */
  private derived: { flags: string[]; from: string[] };
  private packages: string[];
  private foundHeaders = new Set<string>();
  private texts = new Map<string, string | undefined>();
  private ignored = 0;

  constructor(units: Unit[], private c: Check) {
    this.commands = new Map((c.compileCommands ?? []).map((x) => [path.normalize(x.file), x]));
    const without = (Object.keys(COMPILED_AS) as LangOf<'cc'>[]).filter((l) => !c.toolchain[COMPILED_AS[l].compiler] && units.some((f) => f.lang === l));
    if (without.length && !this.commands.size) {
      c.note(`no ${without.map((l) => LANGS[l].name).join(' or ')} compiler found (set codeGraph.verify.cc / cxx)`);
    }
    const files = readBuildFiles(c.root);
    this.hints = buildFileMacros(c.root, undefined, files);
    const unexact = units.some((f) => !this.commandOf(f));
    this.derived = unexact ? buildFileFlags(c.root, { files }) : { flags: [], from: [] };
    this.packages = unexact ? files.flatMap((b) => packagesIn(b.text)) : [];
  }

  private commandOf(f: Unit): { directory: string; args: string[] } | undefined {
    const known = this.commands.get(path.normalize(f.abs));
    return known?.args.length ? known : undefined;
  }

  async one(f: Unit): Promise<void> {
    const { c } = this;
    const as = COMPILED_AS[f.lang];
    const known = this.commandOf(f);
    let cmd: string | undefined;
    let args: string[];
    let cwd = c.root;
    if (known) {
      cmd = known.args[0];
      args = [...syntaxOnly(known.args), ...(c.extraFlags ?? [])];
      cwd = known.directory;
    } else {
      cmd = c.toolchain[as.compiler];
      args = [
        '-fsyntax-only',
        as.std,
        ...diagFlags(c.toolchain[`${as.compiler}Kind`]),
        ...(c.extraFlags ?? []),
        ...c.includePaths.map((d) => '-I' + path.join(c.root, d)),
        ...this.derived.flags,
        '-I' + path.dirname(f.abs),
        f.abs,
      ];
    }
    if (!cmd) return;
    const compiler = cmd;
    const compile = (flags: string[]) => run(compiler, flags, { cwd, timeoutMs: c.timeoutMs, signal: c.signal });
    let r = await compile(args);
    if (r.error) {
      c.note(`${path.basename(compiler)}: ${r.error}`);
      return;
    }
    if (!known && r.code !== 0 && !r.timedOut) {
      // a header not found with CodeGraph's own command may be in a folder the real build adds: find it and check again
      const rec = await compileFindingHeaders(
        async (extra) => {
          const again = await compile([...args, ...extra]);
          return again.error || again.timedOut ? undefined : { result: again, output: said(again) };
        },
        { compiler, lang: as.x, args, cwd, prefer: this.packages },
        { result: r, output: said(r) },
      );
      if (rec?.flags.length) {
        r = rec.result;
        args = [...args, ...rec.flags];
        for (const h of rec.found) this.foundHeaders.add(h);
      }
    }
    this.done++;
    if (r.timedOut) {
      c.report(f.rel, [{ file: f.rel, line: 1, severity: 'warning', source: 'compiler', message: `compile check timed out after ${Math.round(c.timeoutMs / 1000)} s` }]);
      return;
    }
    const read = (x: Ran) => parseCompilerOutput(said(x), cwd, c.root, 'compiler', c.relOf);
    let parsed = read(r);
    let guards = guardsIn(said(r), cwd, args, this.hints, this.texts);
    if (guards.length) {
      // the file stops with #error unless the build defines a configuration, and the build's defines are unknown
      // here: check it as the first configuration that gets past every guard. Each round tries the next set of a
      // guard still firing, and the first of a guard that only shows once another is past (nested, or in a header)
      const chosen = new Map<string, { hit: GuardHit; at: number }>();
      const first = guards;
      let picked: string[] | undefined;
      for (let round = 0; round < 8 && guards.length; round++) {
        let stuck = false;
        for (const g of guards) {
          const was = chosen.get(g.key);
          const at = was ? was.at + 1 : 0;
          if (at >= g.guard.sets.length) stuck = true;
          chosen.set(g.key, { hit: g, at });
        }
        if (stuck) break;
        const flags = defineFlags([...chosen.values()].map((x) => x.hit.guard.sets[x.at]));
        const again = await compile([...flags, ...args]);
        if (again.error || again.timedOut) break;
        guards = guardsIn(said(again), cwd, args, this.hints, this.texts);
        if (!guards.length) {
          r = again;
          parsed = read(again);
          picked = flags;
        }
      }
      const where = (g: GuardHit) => `${c.relOf(g.abs) ?? path.basename(g.abs)}:${g.line}`;
      const options = (g: GuardHit) => g.guard.sets.slice(0, 4).map((s) => s.map((d) => '-D' + d).join(' ')).join(' or ');
      if (picked) {
        c.note(`${f.rel}: checked with ${picked.join(' ')} — the #error at ${first.map(where).join(', ')} picks a configuration by defines, and the build's are unknown (set codeGraph.verify.extraFlags to check another)`);
      } else {
        for (const g of first) {
          const d = parsed.diags.find((x) => x.severity === 'error' && x.line === g.line && x.file === c.relOf(g.abs));
          if (d) d.message += ` (a configuration chosen by defines, e.g. ${options(g)}: add it to codeGraph.verify.extraFlags, or give the project a compile_commands.json)`;
        }
      }
    }
    // errors in a library's headers, on the line that includes them
    const placed = placeElsewhere(parsed.elsewhere, { exact: !!known });
    const mine = [...parsed.diags, ...placed];
    this.ignored += parsed.elsewhere.length - placed.length;
    if (r.code !== 0 && !mine.some((d) => d.severity === 'error') && !placed.length) {
      // failed only because of headers outside the workspace (or an unknown flag)
      const first = (r.stderr.split('\n').find((l) => /error/.test(l)) ?? r.stderr.split('\n')[0] ?? '').trim();
      mine.push({ file: f.rel, line: 1, severity: 'error', source: 'compiler', message: first.slice(0, 300) || `${path.basename(compiler)} exited with ${r.code}` });
    }
    c.report(f.rel, mine);
  }

  /** What all the units together have to say. */
  notes(): void {
    if (this.ignored) this.c.note(`${this.ignored} diagnostics in files outside the workspace were ignored`);
    if (this.derived.from.length) this.c.note(`flags from the build files for files without a build command: ${this.derived.from.join(', ')}`);
    if (this.foundHeaders.size) this.c.note(`headers found in folders the build adds: ${[...this.foundHeaders].join(', ')}`);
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
function guardsIn(output: string, cwd: string, args: string[], hints: Set<string>, texts: Map<string, string | undefined>): GuardHit[] {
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
    const known = (set: string[]) => set.every((d) => hints.has(d.split('=')[0]));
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
export function buildFileMacros(root: string, depth = 3, files: BuildFile[] = readBuildFiles(root, depth)): Set<string> {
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
