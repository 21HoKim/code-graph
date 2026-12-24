/** Helpers shared by the view's modules: the VS Code webview API, small DOM and text helpers, the theme's wire colours. */
import type { Endpoint, RelationKind } from '../core/analysis/model';
import type { WebviewMessage } from '../shared/protocol';
import type { FlowPalette } from './flow';
import { t } from './i18n';

export interface VsApi {
  postMessage(m: WebviewMessage): void;
  getState(): unknown;
  setState(s: unknown): void;
}
declare function acquireVsCodeApi(): VsApi;

export const api: VsApi =
  typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : {
        postMessage: () => undefined,
        getState: () => {
          try {
            return JSON.parse(localStorage.getItem('code-graph-state') ?? 'null') as unknown;
          } catch {
            return undefined;
          }
        },
        setState: (s) => {
          try {
            localStorage.setItem('code-graph-state', JSON.stringify(s));
          } catch {
            /* storage unavailable */
          }
        },
      };

export const KIND_ICON: Record<RelationKind, string> = { call: '→', spawn: '⚡', instantiate: '✚', inherit: '△', include: '#', import: '⇣', net: '⇄' };

/** What the program does with an endpoint: connects there, serves there, reads or writes the file. */
export function epRoleText(ep: Endpoint): string {
  if (ep.role === 'file') return t(ep.access === 'w' ? 'epFileW' : ep.access === 'rw' ? 'epFileRW' : 'epFileR');
  return t(ep.role === 'server' ? 'epServer' : 'epClient');
}

export function readPalette(): FlowPalette {
  const cs = getComputedStyle(document.body);
  const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  return {
    call: v('--cc-call', '#36d6ff'),
    spawn: v('--cc-spawn', '#ff9f43'),
    instantiate: v('--cc-instantiate', '#3ddc97'),
    inherit: v('--cc-inherit', '#c792ea'),
    include: v('--cc-include', '#7d8a9c'),
    ret: v('--cc-ret', '#ffb347'),
    broken: v('--cc-broken', '#ff4d5e'),
    net: v('--cc-net', '#7ee0a6'),
  };
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, html = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (html) el.innerHTML = html;
  return el;
}
