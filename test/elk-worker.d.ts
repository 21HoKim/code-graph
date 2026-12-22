/** ELK's script as the view ships it (scripts/build.mjs), for elk.ts. */
declare module 'elkjs/lib/elk-worker.min.js' {
  export const Worker: import('../src/webview/layout/elk').ElkScript['Worker'];
}
