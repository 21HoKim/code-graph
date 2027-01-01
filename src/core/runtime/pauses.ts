/**
 * A run's hooks from the viewer's side: writes the control file the runtimes read (hooks.ts `controlText`), reads
 * what their threads do from the events files beside it, and says which threads are stopped where, with their
 * arguments, call stacks and (Python) local variables.
 *
 *   ev-<process>.jsonl   one per traced process: {"k":"hello",tok,pid,lang,exe?,path?,svc?,root?} once, then
 *                        {"k":"pause",id,th,tid,name,why,at,fid,hook?,stack,args?,frames?,fns?} and {"k":"go",id,step?}
 *
 * While a hook or a step holds a thread, every process is told to stop (`hold`): their threads stop at their next
 * call or return. Resume lets every stopped thread go; one step lets one thread go to its next call.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CodeGraph } from '../analysis/model';
import { langNamed, type Lang } from '../../shared/langs';
import type { FunctionTable } from './functiontable';
import { controlText, placeHooks, type ControlHook, type Hook } from './hooks';
import { processName, type TraceHeader } from './processes';
import { EntityLocator, numbersFunctions, textOf, type ArgVal } from './trace';

export interface PauseFrame {
  /** The function (entity id, '' when not in the graph) and the line it is at. */
  fn: string;
  line: number;
  vars: ArgVal[];
}

export interface Pause {
  /** `<process>.<pause>`: what resume and step name. */
  key: string;
  /** What its process is called, where the run has several (processes.ts processName). */
  proc?: string;
  pid: number;
  /** The process's program file, its full path, when its runtime says (a debugger attaching is given it). */
  exe?: string;
  /** The OS thread id, when known (a debugger names threads by it). */
  tid?: number;
  /** The runtime's thread number and name. */
  th: number;
  thread: string;
  /** The process's language, as its runtime names it. */
  lang?: Lang;
  /** hook: a hook stopped it · step: one step ended · hold: another thread is stopped. */
  why: 'hook' | 'step' | 'hold';
  hook?: string;
  /** call: its arguments are in · enter: about to call · leave: about to return. */
  at: 'call' | 'enter' | 'leave';
  /** The function (entity id; '' when not in the graph) and its caller. */
  fn: string;
  from?: string;
  /** The thread's calls, outermost first (entity ids). */
  stack: string[];
  args?: ArgVal[];
  /** The workspace's frames, innermost first, with their local variables, where the runtime can read them (Python). */
  frames?: PauseFrame[];
  /** When it was seen (ms since the epoch). */
  since: number;
}

export interface PauseState {
  /** Threads stopped now, in the order they stopped. */
  paused: Pause[];
  /** A thread was let go for one step and has not stopped again. */
  stepping: boolean;
  /** Hooks no runtime of this run can stop at (their function is not built, or their condition does not parse). */
  unplaced: string[];
  /** Stops by a hook or a step so far, and how long threads were stopped (ms). */
  held: { n: number; ms: number };
}

interface Proc {
  tok: string;
  pid: number;
  lang: Lang | undefined;
  exe?: string;
  /** The container it runs in (its service). */
  service?: string;
  hello: TraceHeader;
  map?: (file: string) => string;
  /** The functions its own records name: number → entity. */
  told: Map<number, string>;
}

interface EvFile {
  offset: number;
  rest: string;
  /** Its process (from its hello record: one process writes each file). */
  tok?: string;
}

export interface PauseOptions {
  graph: CodeGraph;
  hooks: readonly Hook[];
  /** The functions of a program built with probes, which names them by number (`setFunctions` when they are known later). */
  functions?: FunctionTable;
  /** The files a process's records name → workspace paths, from its hello record (its root). */
  mapFile?: (hello: Record<string, unknown>) => ((file: string) => string) | undefined;
  /** Whether the run has several processes, or this container has: a stopped thread then says which one it is in. */
  several?: (service?: string) => boolean;
  onChange: (s: PauseState) => void;
  intervalMs?: number;
}

export class PauseSession {
  private hooks: Hook[];
  private functions?: FunctionTable;
  private placed: ControlHook[] = [];
  private unplaced: string[] = [];
  private seq = 0;
  private runs = 0;
  /** Pauses let go and not yet seen going (the runtime has read it once it writes "go"). */
  private go = new Map<string, boolean>();
  private paused = new Map<string, Pause>();
  /** Threads let go for one step: `<process>#<thread>`. */
  private stepping = new Set<string>();
  private procs = new Map<string, Proc>();
  private files = new Map<string, EvFile>();
  private locator: EntityLocator;
  private timer?: NodeJS.Timeout;
  private stoppedAt = 0;
  private held = { n: 0, ms: 0 };
  private last = '';
  /** What the control file says (without its number): the file is written when this is no longer so. */
  private written = '';
  /** The folder shared with the programs (`begin`). */
  private dir = '';

  constructor(private o: PauseOptions) {
    this.hooks = [...o.hooks];
    this.functions = o.functions;
    this.locator = EntityLocator.of(o.graph);
    this.place();
  }

  /**
   * Writes the first control file in `dir` and follows the programs. They are told the folder with
   * CODE_GRAPH_CONTROL (in a container, where it is mounted). `mapFile`: as in the constructor, known now. `several`:
   * as there.
   */
  begin(dir: string, now: Pick<PauseOptions, 'mapFile' | 'several'> = {}): void {
    this.dir = dir;
    Object.assign(this.o, now);
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.chmodSync(dir, 0o777); // programs in containers may run as another user
    } catch {
      /* not ours to change */
    }
    this.write();
    this.timer = setInterval(() => this.tick(), this.o.intervalMs ?? 100);
  }

  /** The run is over: the control file goes (a program still running lets every thread go). */
  end(): void {
    if (!this.dir) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.tick();
    if (this.stoppedAt) this.held.ms += Date.now() - this.stoppedAt;
    this.stoppedAt = 0;
    try {
      fs.rmSync(path.join(this.dir, 'control'), { force: true });
    } catch {
      /* gone already */
    }
    this.paused.clear();
    this.stepping.clear();
    this.changed();
  }

  setHooks(hooks: readonly Hook[]): void {
    this.hooks = [...hooks];
    this.place();
    this.write();
    this.changed();
  }

  setFunctions(functions: FunctionTable | undefined): void {
    this.functions = functions;
    this.place();
    this.write();
    this.changed();
  }

  /** Every stopped thread goes on (a step going on ends). */
  resume(): void {
    for (const k of this.paused.keys()) this.go.set(k, false);
    this.runs++;
    this.stepping.clear();
    this.write();
  }

  /** The thread of this pause goes on to its next call; the others stay stopped. */
  step(key: string): void {
    const p = this.paused.get(key);
    if (!p) return;
    this.go.set(key, true);
    this.stepping.add(`${key.slice(0, key.lastIndexOf('.'))}#${p.th}`);
    this.write();
  }

  /** A thread is stopped or stepping: the run's time limit waits. */
  isPaused(): boolean {
    return this.paused.size > 0 || this.stepping.size > 0;
  }

  state(): PauseState {
    return { paused: [...this.paused.values()], stepping: this.stepping.size > 0, unplaced: [...this.unplaced], held: { ...this.held } };
  }

  /** Reads what the programs wrote since the last time, and tells them what they have not been told yet. */
  tick(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((f) => /^ev-.*\.jsonl$/.test(f));
    } catch {
      return;
    }
    let any = false;
    for (const name of names) {
      const file = path.join(this.dir, name);
      const st = this.files.get(file) ?? this.files.set(file, { offset: 0, rest: '' }).get(file)!;
      let text = '';
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const size = fs.fstatSync(fd).size;
          if (size > st.offset) {
            const buf = Buffer.alloc(size - st.offset);
            const n = fs.readSync(fd, buf, 0, buf.length, st.offset);
            st.offset += n;
            text = buf.subarray(0, n).toString('utf8');
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        continue;
      }
      if (!text) continue;
      const lines = (st.rest + text).split('\n');
      st.rest = lines.pop() ?? '';
      for (const l of lines) any = this.record(l, st) || any;
    }
    this.write();
    if (any) this.changed();
  }

  private record(l: string, file: EvFile): boolean {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(l) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (r.k === 'hello') {
      const tok = textOf(r.tok);
      file.tok = tok;
      const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
      this.procs.set(tok, { tok, pid: Number(r.pid ?? 0), lang: langNamed(r.lang), exe: str(r.path), service: str(r.svc), hello: r, map: this.o.mapFile?.(r), told: new Map() });
      return false;
    }
    const proc = file.tok ? this.procs.get(file.tok) : undefined;
    if (!proc) return false;
    const key = `${proc.tok}.${Number(r.id)}`;
    if (r.k === 'go') {
      this.go.delete(key);
      const was = this.paused.delete(key);
      if (!this.paused.size && this.stoppedAt) {
        this.held.ms += Date.now() - this.stoppedAt;
        this.stoppedAt = 0;
      }
      return was;
    }
    if (r.k !== 'pause') return false;
    if (r.fns && typeof r.fns === 'object') {
      for (const [fid, v] of Object.entries(r.fns as Record<string, unknown[]>)) {
        if (proc.told.has(Number(fid)) || !Array.isArray(v)) continue;
        const file = proc.map ? proc.map(textOf(v[0])) : textOf(v[0]);
        proc.told.set(Number(fid), this.locator.locate(file, Number(v[1] ?? 0), textOf(v[2], '?'), typeof v[3] === 'string' ? v[3] : undefined));
      }
    }
    const numbered = numbersFunctions(proc.lang);
    const ent = (fid: unknown): string => (numbered ? this.functions?.entity(Number(fid)) : proc.told.get(Number(fid))) ?? '';
    const stack = Array.isArray(r.stack) ? (r.stack as number[]).map(ent) : [];
    const at = r.at === 'enter' || r.at === 'leave' ? r.at : 'call';
    const fn = ent(r.fid);
    // the caller: the frame below the function (on entering, the function is not on the stack yet)
    const below = at === 'enter' ? stack.at(-1) : stack.at(-2);
    const p: Pause = {
      key,
      proc: this.called(proc),
      pid: proc.pid,
      exe: proc.exe,
      tid: typeof r.tid === 'number' && r.tid > 0 ? r.tid : undefined,
      th: Number(r.th ?? 0),
      thread: textOf(r.name, `thread-${Number(r.th ?? 0)}`),
      lang: proc.lang,
      why: r.why === 'hook' || r.why === 'step' ? r.why : 'hold',
      hook: typeof r.hook === 'string' ? r.hook : undefined,
      at,
      fn,
      from: below || undefined,
      stack: stack.filter(Boolean),
      args: Array.isArray(r.args) ? (r.args as ArgVal[]) : undefined,
      frames: Array.isArray(r.frames)
        ? (r.frames as [number, number, ArgVal[]][]).map(([fid, line, vars]) => ({ fn: ent(fid), line: Number(line ?? 0), vars: Array.isArray(vars) ? vars : [] }))
        : undefined,
      since: Date.now(),
    };
    this.stepping.delete(`${proc.tok}#${p.th}`);
    if (!this.paused.size) this.stoppedAt = Date.now();
    if (p.why !== 'hold') this.held.n++;
    this.paused.set(key, p);
    return true;
  }

  /** A process as the user knows it: undefined for the only one of a run on this machine. */
  private called(p: Proc): string | undefined {
    return this.o.several?.(p.service) ? processName(p.service, p.hello) : p.service;
  }

  private place(): void {
    const p = placeHooks(this.hooks, this.o.graph, this.functions);
    this.placed = p.hooks;
    // a function the instrumenter numbers can only be found once the build's table is known: until then nothing is said of it
    const lang = new Map(this.hooks.map((h) => [h.id, this.o.graph.entities.find((e) => e.id === h.fn)?.lang]));
    this.unplaced = this.functions ? p.unplaced : p.unplaced.filter((id) => !numbersFunctions(lang.get(id)));
  }

  /** Writes the control file, if it does not say how things stand; when that fails, the next `tick` tries again. */
  private write(): void {
    if (!this.dir) return;
    // a pause let go (and not yet seen going) stops nothing: the threads holding for it would stop again at once
    const stopped = [...this.paused].some(([k, p]) => p.why !== 'hold' && this.go.get(k) !== false) || this.stepping.size > 0;
    const go = [...this.go].map(([key, step]) => {
      const i = key.lastIndexOf('.');
      return { tok: key.slice(0, i), id: Number(key.slice(i + 1)), step };
    });
    const body = { hold: stopped, runs: this.runs, go, hooks: this.placed };
    const text = controlText({ seq: 0, ...body });
    if (text === this.written) return;
    const file = path.join(this.dir, 'control');
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, controlText({ seq: this.seq + 1, ...body }));
      fs.chmodSync(tmp, 0o644);
      fs.renameSync(tmp, file);
    } catch {
      return; // the folder went with the run, or a program is reading the file at this moment (Windows)
    }
    this.seq++;
    this.written = text;
  }

  private changed(): void {
    const s = this.state();
    const text = JSON.stringify([s.paused.map((p) => p.key), s.stepping, s.unplaced, s.held.n]);
    if (text === this.last) return;
    this.last = text;
    this.o.onChange(s);
  }
}

/** The run's note on the time its threads were stopped (none when no hook or step stopped one). */
export function heldNote(s: PauseState): string | undefined {
  const { n, ms } = s.held;
  return n ? `stopped by hooks ${n}× (${(ms / 1000).toFixed(1)} s): not counted in any call's time` : undefined;
}

/**
 * Calls `fire` once the program has run `ms` (a run's time limit): time while `paused` says it is stopped does not
 * count. Without `paused`, a plain timer.
 */
export function runningTimer(ms: number, paused: (() => boolean) | undefined, fire: () => void): { clear: () => void } {
  if (!paused) {
    const t = setTimeout(fire, ms);
    return { clear: () => clearTimeout(t) };
  }
  let ran = 0;
  let last = Date.now();
  const step = Math.min(250, ms);
  const t = setInterval(() => {
    const now = Date.now();
    if (!paused()) ran += now - last;
    last = now;
    if (ran >= ms) {
      clearInterval(t);
      fire();
    }
  }, step);
  return { clear: () => clearInterval(t) };
}
