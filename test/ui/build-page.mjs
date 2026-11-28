// Builds a demo page from a checkout of CodeGraph (its own dist/ and scripts/build-demo.mjs) with the data this
// checkout's `npm run demo` wrote to out/. The screenshot comparison builds the base branch and the pull request
// this way, so both draw exactly the same graphs and runs and only the view's code differs.
//
//   node test/ui/build-page.mjs <checkout> <out.html> [lang]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATASETS, ROOT } from './demo.mjs';

const [checkout, out, lang = 'en'] = process.argv.slice(2);
if (!checkout || !out) {
  console.error('usage: node test/ui/build-page.mjs <checkout> <out.html> [lang]');
  process.exit(2);
}
const site = path.resolve(checkout);
const args = DATASETS.map((d) => {
  const graph = path.join(ROOT, d.graph);
  if (!fs.existsSync(graph)) throw new Error(`${d.graph} is missing: run \`npm run demo\` first`);
  return [graph, d.label, d.run ? path.join(ROOT, d.run) : ''].filter(Boolean).join(':');
});
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
execFileSync(process.execPath, [path.join(site, 'scripts', 'build-demo.mjs'), path.resolve(out), lang, ...args], { cwd: site, stdio: 'inherit' });
