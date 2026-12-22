/**
 * How a run or one of its processes ended, in the run's panels: the flag of its ending (see core/runtime/ending.ts), and
 * the words for an exception.
 */
import type { Ending } from '../core/runtime/ending';
import type { TraceException } from '../core/runtime/trace';
import { esc } from './render';

type Tr = (
  key: 'exitCode' | 'endedBy' | 'stoppedByYou' | 'stopped' | 'timedOut' | 'exitOk' | 'procEnded',
  vars?: Record<string, string | number>,
) => string;

/** How it ended, in words. */
export function endingText(end: Ending, t: Tr): string {
  switch (end.kind) {
    case 'crash':
      return `✕ ${end.detail ?? ''}`;
    case 'failed':
      return end.bySignal ? t('endedBy', { sig: end.detail ?? '' }) : t('exitCode', { n: end.detail ?? '' });
    case 'stopped':
      return t(end.byYou ? 'stoppedByYou' : 'stopped');
    case 'timedOut':
      return t('timedOut');
    case 'ok':
      return t('exitOk');
    case 'unknown':
      return t('procEnded');
  }
}

/** `good`: an ending without trouble is marked as good (green); an ending not known shows nothing. */
export function endingFlag(end: Ending, t: Tr, good = false): string {
  const text = esc(endingText(end, t));
  switch (end.kind) {
    case 'crash':
    case 'failed':
      return `<span class="flag bad">${text}</span>`;
    case 'stopped':
      return `<span class="flag warn">■ ${text}</span>`;
    case 'timedOut':
      return `<span class="flag warn">⏱ ${text}</span>`;
    case 'ok':
      return `<span class="flag${good ? ' good' : ''}">${good ? '✓ ' : ''}${text}</span>`;
    case 'unknown':
      return '';
  }
}

/** An exception's type, or the general word where the runtime could not tell (see TraceException). */
export const exceptionType = (x: TraceException, t: (key: 'someException') => string): string => x.type || t('someException');

/** Its type and message, as HTML. */
export function exceptionHtml(x: TraceException, t: (key: 'someException') => string): string {
  return `<b>${esc(exceptionType(x, t))}</b>${x.msg ? `: ${esc(x.msg)}` : ''}`;
}
