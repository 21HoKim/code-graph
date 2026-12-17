/**
 * How a traced program ended, decided in one place for every language and every way of running it (on this machine,
 * in a container): ended normally, failed with an exit code, crashed on a fault, or was stopped.
 *
 * A stop is a request to end: the signals in `STOP_SIGNALS`, a Compose service's own `stop_signal`, and the SIGKILL
 * that follows when the program did not end in time after CodeGraph stopped it. Each runtime (runtime/c/cg_trace.c,
 * runtime/python/cg_tracer.py) records the stop signal it received; containers report it as an exit code of 128 + the
 * signal's number. Faults (SIGSEGV, SIGABRT …) are crashes whoever stopped the run.
 *
 * Pure: used by the extension host, the CLI and the webview.
 */

/** Signals that ask a program to end. The runtimes handle the same ones (keep them in step). */
export const STOP_SIGNALS: readonly string[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** Linux signal numbers (containers run Linux; exit code 128 + n). */
const LINUX_SIGNALS: readonly string[] = [
  '', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV',
  'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGSTKFLT', 'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU',
  'SIGURG', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGIO', 'SIGPWR', 'SIGSYS',
];

/** A signal as Compose, Docker or a runtime may write it (`SIGTERM`, `TERM`, `15`), as `SIGTERM`; undefined if unknown. */
export function signalName(s: string | number | null | undefined): string | undefined {
  if (s === null || s === undefined || s === '') return undefined;
  const t = String(s).trim().toUpperCase();
  if (/^\d+$/.test(t)) return LINUX_SIGNALS[Number(t)] || undefined;
  const name = t.startsWith('SIG') ? t : 'SIG' + t;
  return LINUX_SIGNALS.includes(name) ? name : undefined;
}

/** The signal an exit code reports: 128 + n from a shell or a container, -n from a process runner. */
export function exitSignal(code: number | null | undefined): string | undefined {
  if (code === null || code === undefined) return undefined;
  if (code > 128 && code < 128 + LINUX_SIGNALS.length) return LINUX_SIGNALS[code - 128];
  if (code < 0 && -code < LINUX_SIGNALS.length) return LINUX_SIGNALS[-code];
  return undefined;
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
  /** A fault the runtime caught (`SIGSEGV`), or `process: SIGSEGV` in a run of several processes. */
  crash?: string;
  /** The stop signal the runtime received, or the service's own `stop_signal`. */
  stopSignal?: string;
}

export type EndingKind = 'crash' | 'failed' | 'stopped' | 'timedOut' | 'ok' | 'unknown';

/** How a run (or one of its processes) ended; `detail` is the crash or the exit code. */
export interface Ending {
  kind: EndingKind;
  detail?: string;
  /** For `stopped`: the user pressed Stop (otherwise the program was asked to end from outside). */
  byYou?: boolean;
}

/**
 * Whether an exit is the end of a stop: CodeGraph stopped it (Stop, time limit) and it ended by a signal or an exit
 * code standing for a stop signal or the SIGKILL that follows one; or it ended by a stop signal from outside.
 */
export function endedByStop(e: ExitInfo): boolean {
  const sig = signalName(e.signal) ?? exitSignal(e.code);
  const extra = [e.stopSignal];
  if (e.stopped || e.timedOut) return e.code === null || e.code === 0 || isStopSignal(sig, extra) || sig === 'SIGKILL';
  return isStopSignal(sig, extra) || (!!e.stopSignal && e.code === null && !e.crash);
}

/** The signal named by a crash as recorded (`SIGSEGV`, or `node-a: SIGSEGV` for a process of a merged run). */
function crashSignal(crash: string): string {
  return crash.slice(crash.lastIndexOf(':') + 1).trim();
}

export function endingOf(e: ExitInfo): Ending {
  if (e.crash && !isStopSignal(crashSignal(e.crash), [e.stopSignal])) return { kind: 'crash', detail: e.crash };
  // a stop signal recorded as the crash (an older trace): a stop
  if (e.crash && !e.stopped && !e.timedOut) return { kind: 'stopped' };
  if (endedByStop(e)) return e.stopped ? { kind: 'stopped', byYou: true } : e.timedOut ? { kind: 'timedOut' } : { kind: 'stopped' };
  if (e.code) return { kind: 'failed', detail: String(e.code) };
  if (e.code === 0) return { kind: 'ok' };
  return { kind: 'unknown' };
}

/** A run that did not end well: a crash or a failing exit code. */
export function endedBadly(e: ExitInfo): boolean {
  const k = endingOf(e).kind;
  return k === 'crash' || k === 'failed';
}
