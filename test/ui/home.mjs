// The sidebar page (src/webview/home.ts) outside VS Code: dist/webview/home.js and home.css (built by
// `npm run build` or `npm run demo`) in a page with a stand-in for the webview API. What the page sends is kept on
// `window.sent`; `window.host(m)` delivers a message from the extension side.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './demo.mjs';

/** A few of VS Code's theme colours, enough for the page to look as it does in the side bar (Dark Modern). */
const DARK = `
  --vscode-font-family: -apple-system, 'Segoe UI', system-ui, sans-serif; --vscode-font-size: 13px;
  --vscode-editor-font-family: Consolas, 'Liberation Mono', monospace;
  --vscode-sideBar-background: #181818; --vscode-sideBar-foreground: #cccccc; --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d; --vscode-widget-border: #313131; --vscode-focusBorder: #0078d4;
  --vscode-button-background: #0078d4; --vscode-button-foreground: #ffffff; --vscode-button-hoverBackground: #026ec1;
  --vscode-button-secondaryBackground: #313131; --vscode-button-secondaryForeground: #cccccc; --vscode-button-secondaryHoverBackground: #3c3c3c;
  --vscode-input-background: #313131; --vscode-input-border: #3c3c3c; --vscode-input-foreground: #cccccc; --vscode-input-placeholderForeground: #989898;
  --vscode-list-hoverBackground: #2a2d2e; --vscode-list-activeSelectionBackground: #04395e; --vscode-list-activeSelectionForeground: #ffffff;
  --vscode-badge-background: #616161; --vscode-badge-foreground: #f8f8f8; --vscode-textLink-foreground: #4daafc; --vscode-errorForeground: #f85149;`;

/** Folders of a made-up workspace, as the extension side lists them. */
export const FOLDERS = [
  { path: 'docs', files: 2 },
  { path: 'src', files: 42 },
  { path: 'src/core', files: 18 },
  { path: 'src/core/parse', files: 7 },
  { path: 'src/net', files: 15 },
  { path: 'src/net/http', files: 6 },
  { path: 'src/net/tcp', files: 5 },
  { path: 'src/ui', files: 9 },
  { path: 'tests', files: 12 },
  { path: 'tools', files: 3 },
];

/**
 * @param {import('@playwright/test').Page} page
 * @param {{ lang?: string, trusted?: boolean, compose?: boolean, folders?: typeof FOLDERS | null, errors?: string[] }} opts
 */
export async function openHome(page, { lang = 'en', trusted = true, compose = false, folders = FOLDERS, errors = [] } = {}) {
  const dist = path.join(ROOT, 'dist', 'webview');
  const js = fs.readFileSync(path.join(dist, 'home.js'), 'utf8');
  const css = fs.readFileSync(path.join(dist, 'home.css'), 'utf8');
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  const state = { type: 'state', lang, trusted, compose, folders };
  await page.setContent(`<!DOCTYPE html><html><head><meta charset="UTF-8"><style>:root{${DARK}} html{background:#181818}</style><style>${css}</style></head>
<body data-lang="${lang}"><div id="home"></div>
<script>
  window.sent = [];
  let saved;
  window.acquireVsCodeApi = () => ({
    postMessage: (m) => {
      window.sent.push(m);
      if (m.type === 'ready') setTimeout(() => window.host(${JSON.stringify(state)}));
    },
    getState: () => saved,
    setState: (s) => { saved = s; },
  });
  window.host = (m) => window.postMessage(m, '*');
</script>
<script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`);
  await page.waitForFunction(() => document.querySelector('#home h2'));
  return errors;
}

/** What the page sent, without its first `ready`. @param {import('@playwright/test').Page} page */
export const sent = (page) => page.evaluate(() => /** @type {any} */ (window).sent.filter((m) => m.type !== 'ready'));
