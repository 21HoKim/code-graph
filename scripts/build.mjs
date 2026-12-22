// Build: extension host (node/cjs), parse worker, CLI, webview (browser/iife) + WASM/ELK assets.
//   node scripts/build.mjs [--production] [--watch] [--tests] [--out DIR]      DIR: instead of dist
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const prod = args.has('--production');
const watch = args.has('--watch');
const tests = args.has('--tests');
const dist = args.has('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'dist';
const to = (...file) => path.join(dist, ...file);

function clean() {
  fs.rmSync(dist, { recursive: true, force: true });
  if (tests) fs.rmSync('out-test', { recursive: true, force: true });
}

function copyAssets() {
  fs.mkdirSync(to('wasm'), { recursive: true });
  fs.mkdirSync(to('webview'), { recursive: true });
  const copies = [
    ['node_modules/web-tree-sitter/web-tree-sitter.wasm', to('wasm', 'web-tree-sitter.wasm')],
    ['node_modules/tree-sitter-c/tree-sitter-c.wasm', to('wasm', 'tree-sitter-c.wasm')],
    ['node_modules/tree-sitter-cpp/tree-sitter-cpp.wasm', to('wasm', 'tree-sitter-cpp.wasm')],
    ['node_modules/tree-sitter-python/tree-sitter-python.wasm', to('wasm', 'tree-sitter-python.wasm')],
    // Oniguruma regex engine for the TextMate grammars of the source preview's syntax colours
    ['node_modules/shiki/dist/onig.wasm', to('wasm', 'onig.wasm')],
    ['node_modules/elkjs/lib/elk-worker.min.js', to('webview', 'elk-worker.js')],
  ];
  for (const [from, copy] of copies) fs.copyFileSync(from, copy);
  // runtime tracers (Run & Trace) ship as source: python tracer + C/C++ runtime compiled into the traced build
  // (not the lint's config, runtime/c/.clang-tidy, which the user's own clangd would read next to the runtime)
  fs.cpSync('runtime', to('runtime'), { recursive: true, filter: (f) => !/__pycache__|\.pyc$|\.clang-tidy$/.test(f) });
}

const common = { bundle: true, sourcemap: !prod, minify: prod, logLevel: 'warning', target: 'es2022', legalComments: 'linked' };
// web-tree-sitter's ESM build relies on import.meta.url; bundle its CJS build for Node targets.
const node = { platform: 'node', format: 'cjs', alias: { 'web-tree-sitter': './node_modules/web-tree-sitter/web-tree-sitter.cjs' } };
/**
 * `import source from './x?worker'`: x bundled on its own (a web worker's code) and imported as its source text, so
 * the webview starts the worker from a blob without another file to serve (see src/webview/worker.d.ts).
 */
const inlineWorker = {
  name: 'inline-worker',
  setup(build) {
    build.onResolve({ filter: /\?worker$/ }, (a) => ({ path: path.resolve(a.resolveDir, a.path.replace(/\?worker$/, '')), namespace: 'inline-worker' }));
    build.onLoad({ filter: /.*/, namespace: 'inline-worker' }, async (a) => {
      const file = ['', '.ts', '.js'].map((x) => a.path + x).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
      const r = await esbuild.build({ entryPoints: [file], bundle: true, write: false, metafile: true, format: 'iife', platform: 'browser', target: common.target, minify: prod, logLevel: 'warning' });
      return { contents: r.outputFiles[0].text, loader: 'text', watchFiles: Object.keys(r.metafile.inputs).map((f) => path.resolve(f)) };
    });
  },
};
const builds = [
  { ...common, ...node, entryPoints: ['src/extension.ts'], outfile: to('extension.js'), external: ['vscode'] },
  { ...common, ...node, entryPoints: ['src/core/analysis/parseWorker.ts'], outfile: to('parseWorker.js') },
  { ...common, ...node, entryPoints: ['src/cli.ts'], outfile: to('cli.js') },
  { ...common, entryPoints: { main: 'src/webview/main.ts' }, outdir: to('webview'), platform: 'browser', format: 'iife', plugins: [inlineWorker] },
  // the sidebar's page (src/host/home.ts)
  { ...common, entryPoints: { home: 'src/webview/home.ts' }, outdir: to('webview'), platform: 'browser', format: 'iife' },
];
if (tests) {
  const entries = fs.readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => path.join('test', f));
  builds.push({ ...common, ...node, sourcemap: true, entryPoints: entries, outdir: 'out-test' });
}

if (!watch) clean();
copyAssets();
if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  console.log('watching…');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  console.log(`built ${builds.length} bundles${prod ? ' (production)' : ''}`);
}
