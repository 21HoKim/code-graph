/** The flag that says how a run or one of its processes ended (see core/runtime/ending.ts), in the run's panels. */
import type { Ending } from '../core/runtime/ending';
import { esc } from './render';

type Tr = (key: 'stoppedByYou' | 'stopped' | 'exitCode' | 'exitOk', vars?: Record<string, string | number>) => string;

/** `good`: an ending without trouble is marked as good (green); an ending not known shows nothing. */
export function endingFlag(end: Ending, t: Tr, good = false): string {
  switch (end.kind) {
    case 'crash':
      return `<span class="flag bad">✕ ${esc(end.detail ?? '')}</span>`;
    case 'failed':
      return `<span class="flag bad">${esc(t('exitCode', { n: end.detail ?? '' }))}</span>`;
    case 'stopped':
      return `<span class="flag warn">${end.byYou ? `■ ${esc(t('stoppedByYou'))}` : `⏱ ${esc(t('stopped'))}`}</span>`;
    case 'timedOut':
      return `<span class="flag warn">⏱ ${esc(t('stopped'))}</span>`;
    case 'ok':
      return `<span class="flag${good ? ' good' : ''}">${good ? '✓ ' : ''}${esc(t('exitOk'))}</span>`;
    case 'unknown':
      return '';
  }
}
