/**
 * How a traced program ended, decided in one place for every language and every way of running it (on this machine,
 * in a container): ended normally, failed (an exit code, a signal), crashed (a fault, an uncaught exception), or was
 * stopped.
 *
 * A stop is a request to end: the signals in `STOP_SIGNALS`, a Compose service's own `stop_signal`, and the SIGKILL
 * that follows when the program did not end in time after CodeGraph stopped it. Each runtime (runtime/c/cg_trace.c,
 * runtime/python/cg_tracer.py) records the stop signal it received. A crash stays one whoever stopped the run.
 *
 * The signal that ended a program is known from its runner on this machine, and as an exit code of 128 + its number
 * from a container: `endSignal` reads both, so the ending is the same for both. That includes a fault no runtime
 * recorded, in code that calls neither (a C extension of Python), and a SIGKILL from the system (out of memory).
 *
 * Pure: used by the extension host, the CLI and the webview.
 */

/** Signals that ask a program to end. The runtimes handle the same ones (keep them in step). */
export const STOP_SIGNALS: readonly string[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** Signals of a fault: the program itself went wrong. The C/C++ runtime records the same ones (keep them in step). */
export const FAULT_SIGNALS: readonly string[] = ['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGTRAP'];

/** Linux signal numbers (containers run Linux; exit code 128 + n). */
const LINUX_SIGNALS: readonly string[] = [
  '', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV',
  'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGSTKFLT', 'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU',
  'SIGURG', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGIO', 'SIGPWR', 'SIGSYS',
];

/** The exit codes of Windows that stand for a signal: a fault (`cgt_fault_signal` in cg_trace.c names the same ones), Ctrl+C. */
const WINDOWS_CODES: ReadonlyMap<number, string> = new Map([
  [0xc0000005, 'SIGSEGV'], // access violation
  [0xc0000006, 'SIGSEGV'], // a page that could not be read in
  [0xc000008c, 'SIGSEGV'], // array bounds exceeded
  [0xc00000fd, 'SIGSEGV'], // stack overflow
  [0x80000001, 'SIGSEGV'], // guard page
  [0x80000002, 'SIGSEGV'], // misaligned access
  [0xc000001d, 'SIGILL'], // illegal instruction
  [0xc0000096, 'SIGILL'], // privileged instruction
  [0x80000003, 'SIGTRAP'], // breakpoint
  [0xc000008d, 'SIGFPE'], // floating point: denormal operand
  [0xc000008e, 'SIGFPE'], // … division by zero
  [0xc000008f, 'SIGFPE'], // … inexact result
  [0xc0000090, 'SIGFPE'], // … invalid operation
  [0xc0000091, 'SIGFPE'], // … overflow
  [0xc0000092, 'SIGFPE'], // … stack check
  [0xc0000093, 'SIGFPE'], // … underflow
  [0xc0000094, 'SIGFPE'], // integer division by zero
  [0xc0000095, 'SIGFPE'], // integer overflow
  [0xc0000374, 'SIGABRT'], // heap corruption
  [0xc0000409, 'SIGABRT'], // fail fast: a broken stack, abort() of the newer C library
  [0xc000013a, 'SIGINT'], // Ctrl+C
]);

/** A signal as Compose, Docker or a runtime may write it (`SIGTERM`, `TERM`, `15`), as `SIGTERM`; undefined if unknown. */
export function signalName(s: string | number | null | undefined): string | undefined {
  if (s === null || s === undefined || s === '') return undefined;
  const t = String(s).trim().toUpperCase();
  if (/^\d+$/.test(t)) return LINUX_SIGNALS[Number(t)] || undefined;
  const name = t.startsWith('SIG') ? t : 'SIG' + t;
  return LINUX_SIGNALS.includes(name) ? name : undefined;
}

/** The signal an exit code reports: 128 + n from a shell or a container, -n from a process runner, Windows' own codes. */
export function exitSignal(code: number | null | undefined): string | undefined {
  if (code === null || code === undefined) return undefined;
  if (code > 128 && code < 128 + LINUX_SIGNALS.length) return LINUX_SIGNALS[code - 128];
  if (code < 0 && -code < LINUX_SIGNALS.length) return LINUX_SIGNALS[-code];
  return WINDOWS_CODES.get(code >>> 0); // the same 32 bits, whether read as signed or not
}

/** Whether `sig` asks the program to end: one of `STOP_SIGNALS` or of `extra` (a service's `stop_signal`). */
export function isStopSignal(sig: string | undefined, extra: readonly (string | undefined)[] = []): boolean {
  const n = signalName(sig);
  return !!n && (STOP_SIGNALS.includes(n) || extra.some((x) => signalName(x) === n));
}

/** What a run's `exit` holds (see RunTrace.exit). */
export interface ExitInfo {
  code: number | null;
  /** The signal that ended the process, as its runner saw it. */
  signal?: string;
  /** Ended at the time limit. */
  timedOut?: boolean;
  /** Ended by the user (Stop). */
  stopped?: boolean;
  /** What a runtime recorded: the fault it caught (`SIGSEGV`), the type of the uncaught exception that ended a Python
   *  program; `process: SIGSEGV` in a run of several processes. */
  crash?: string;
  /** The stop signal the runtime received, or the service's own `stop_signal`. */
  stopSignal?: string;
}

export type EndingKind = 'crash' | 'failed' | 'stopped' | 'timedOut' | 'ok' | 'unknown';

/** How a run (or one of its processes) ended; `detail` is the crash, the exit code or the signal that ended it. */
export interface Ending {
  kind: EndingKind;
  detail?: string;
  /** For `failed`: `detail` is a signal, no exit code. */
  bySignal?: boolean;
  /** For `stopped`: the user pressed Stop (otherwise the program was asked to end from outside). */
  byYou?: boolean;
}

/** The signal that ended it: as its runner saw it (one Linux does not have under the name it gave), or as its exit code says. */
const endSignal = (e: ExitInfo): string | undefined => signalName(e.signal) ?? (e.signal || exitSignal(e.code));

/**
 * Whether an exit is the end of a stop: CodeGraph stopped it (Stop, time limit) and it ended by itself, by a stop
 * signal or by the SIGKILL that follows one; or it ended by a stop signal from outside.
 */
export function endedByStop(e: ExitInfo): boolean {
  const sig = endSignal(e);
  if (isStopSignal(sig, [e.stopSignal])) return true;
  if (e.stopped || e.timedOut) return sig ? sig === 'SIGKILL' : !e.code;
  return !sig && !!e.stopSignal && e.code === null && !e.crash;
}

/** The signal named by a crash as recorded: `SIGSEGV`, `node-a: SIGSEGV` for a process of a merged run; none for an exception. */
function crashSignal(crash: string): string | undefined {
  return /(?:^|: )(SIG[A-Z0-9]+)$/.exec(crash)?.[1];
}

export function endingOf(e: ExitInfo): Ending {
  if (e.crash && !isStopSignal(crashSignal(e.crash), [e.stopSignal])) return { kind: 'crash', detail: e.crash };
  // a stop signal recorded as the crash (an older trace): a stop
  if (e.crash && !e.stopped && !e.timedOut) return { kind: 'stopped' };
  if (endedByStop(e)) return e.stopped ? { kind: 'stopped', byYou: true } : e.timedOut ? { kind: 'timedOut' } : { kind: 'stopped' };
  const sig = endSignal(e);
  if (sig) return FAULT_SIGNALS.includes(sig) ? { kind: 'crash', detail: sig } : { kind: 'failed', detail: sig, bySignal: true };
  if (e.code) return { kind: 'failed', detail: String(e.code) };
  if (e.code === 0) return { kind: 'ok' };
  return { kind: 'unknown' };
}

/** A run that did not end well: a crash or a failure. */
export function endedBadly(e: ExitInfo): boolean {
  const k = endingOf(e).kind;
  return k === 'crash' || k === 'failed';
}
