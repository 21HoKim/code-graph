// How the circuit view looks, compared with the base branch: the same scenarios are shot on a page built from the
// base and on one built from the pull request (same data, same browser, same machine), then compared pixel by
// pixel. No stored reference images, so fonts or GPUs of other machines never cause a difference.
//
//   node test/ui/visual.mjs shoot <page.html> <dir>                 screenshots of every scenario + manifest.json
//   node test/ui/visual.mjs compare <before-dir> <after-dir> <report-dir> [--allow]
//
// compare writes report-dir/index.html (before, after, difference) and summary.md, and exits 1 when anything looks
// different or no longer works — unless --allow (CI passes it when the pull request has the `ui-change` label).
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { BROWSER, clickOn, openDemo, relayout, SAMPLE, steady } from './demo.mjs';

/** What is shot. Each runs on a fresh page; `run` brings the view to the state to compare. */
export const SCENARIOS = [
  { name: 'cpp-start', sample: SAMPLE.cpp },
  { name: 'cpp-folder-level', sample: SAMPLE.cpp, run: (p) => level(p, 'dir') },
  { name: 'cpp-file-level', sample: SAMPLE.cpp, run: (p) => level(p, 'file') },
  { name: 'cpp-class-level', sample: SAMPLE.cpp, run: (p) => level(p, 'class') },
  { name: 'cpp-function-level', sample: SAMPLE.cpp, run: (p) => level(p, 'function') },
  { name: 'cpp-network', sample: SAMPLE.cpp, run: (p) => relayout(p, () => p.click('[data-style="network"]')) },
  {
    name: 'cpp-class-opened',
    sample: SAMPLE.cpp,
    run: async (p) => {
      await level(p, 'class');
      await relayout(p, () => clickOn(p, 'Router', { double: true }));
      await p.keyboard.press('Escape');
    },
  },
  { name: 'cpp-details', sample: SAMPLE.cpp, run: (p) => clickOn(p, 'main') },
  { name: 'cpp-legend-folded', sample: SAMPLE.cpp, run: (p) => p.click('.legend .lg-head') },
  {
    name: 'cpp-replay-middle',
    sample: SAMPLE.cpp,
    run: async (p) => {
      const box = await p.locator('.tl-over').boundingBox();
      await p.mouse.click(box.x + box.width * 0.5, box.y + box.height - 6);
    },
  },
  {
    name: 'cpp-what-if-removed',
    sample: SAMPLE.cpp,
    run: async (p) => {
      await level(p, 'function');
      await clickOn(p, 'route');
      await p.click('.details [data-act=whatif]');
    },
  },
  {
    name: 'cpp-heat',
    sample: SAMPLE.cpp,
    run: async (p) => {
      await level(p, 'function');
      await p.click('[data-role=heat]');
    },
  },
  { name: 'python-outside', sample: SAMPLE.outside, run: (p) => level(p, 'function') },
  {
    name: 'cpp-pins',
    sample: SAMPLE.cpp,
    run: async (p) => {
      await level(p, 'function');
      await pinsOn(p, 'route');
    },
  },
  {
    name: 'python-pins-replay',
    sample: SAMPLE.python,
    run: async (p) => {
      await level(p, 'function');
      await pinsOn(p, 'process_frame');
      const box = await p.locator('.tl-over').boundingBox();
      await p.mouse.click(box.x + box.width * 0.6, box.y + box.height - 6);
    },
  },
  { name: 'python-start', sample: SAMPLE.python },
  { name: 'c-start', sample: SAMPLE.c },
  { name: 'broken-cpp', sample: SAMPLE.brokenCpp },
  { name: 'broken-python', sample: SAMPLE.brokenPython },
];

/** Pins on a function block (P), the view zoomed in on it so its rows can be read. */
async function pinsOn(page, name) {
  await clickOn(page, name);
  await relayout(page, () => page.keyboard.press('p'));
  await page.keyboard.press('Escape');
  await page.evaluate((label) => {
    const app = window.codeGraph;
    const n = [...app.proj.nodes.values()].find((x) => x.t.label === label);
    const b = app.layout.boxes.get(n.id);
    const r = document.querySelector('.stage').getBoundingClientRect();
    app.vp.set(r.width / 2 - (b.x + b.w / 2) * 1.4, r.height / 2 - (b.y + b.h / 2) * 1.4, 1.4);
  }, name);
}

async function level(page, l) {
  const b = page.locator(`[data-level="${l}"]`);
  if (await b.evaluate((x) => x.classList.contains('on'))) return;
  await relayout(page, () => b.click());
}

async function shoot(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch(BROWSER);
  const manifest = Object.create(null); // scenario name → result, written as manifest.json
  try {
    for (const s of SCENARIOS) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
      const errors = [];
      try {
        await openDemo(page, { file, sample: s.sample, errors });
        if (s.run) await s.run(page);
        await steady(page);
        await page.screenshot({ path: path.join(dir, `${s.name}.png`) });
        manifest[s.name] = errors.length ? { ok: false, error: errors.join('\n') } : { ok: true };
      } catch (e) {
        manifest[s.name] = { ok: false, error: String(e?.message ?? e).split('\n')[0] };
      } finally {
        await page.close();
      }
      console.log(`${manifest[s.name].ok ? '✓' : '✗'} ${s.name}${manifest[s.name].ok ? '' : ' — ' + manifest[s.name].error}`);
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

function readPng(file) {
  return PNG.sync.read(fs.readFileSync(file));
}

/** Compares two shot folders; returns the rows of the report. */
function compare(beforeDir, afterDir, reportDir) {
  const before = JSON.parse(fs.readFileSync(path.join(beforeDir, 'manifest.json'), 'utf8'));
  const after = JSON.parse(fs.readFileSync(path.join(afterDir, 'manifest.json'), 'utf8'));
  fs.mkdirSync(path.join(reportDir, 'img'), { recursive: true });
  const rows = [];
  for (const name of Object.keys(after)) {
    const b = before[name];
    const a = after[name];
    const row = { name, status: 'same', note: '', pixels: 0 };
    if (!a.ok) Object.assign(row, { status: 'broken', note: `does not work any more: ${a.error}` });
    else if (!b || !b.ok) Object.assign(row, { status: 'new', note: b ? `the base could not show it (${b.error})` : 'new scenario' });
    else {
      const pa = readPng(path.join(afterDir, `${name}.png`));
      const pb = readPng(path.join(beforeDir, `${name}.png`));
      if (pa.width !== pb.width || pa.height !== pb.height) Object.assign(row, { status: 'changed', note: 'different size' });
      else {
        const diff = new PNG({ width: pa.width, height: pa.height });
        const n = pixelmatch(pb.data, pa.data, diff.data, pa.width, pa.height, { threshold: 0.1 });
        if (n > 0) {
          Object.assign(row, { status: 'changed', pixels: n, note: `${n} pixels differ (${((100 * n) / (pa.width * pa.height)).toFixed(2)}%)` });
          fs.writeFileSync(path.join(reportDir, 'img', `${name}.diff.png`), PNG.sync.write(diff));
        }
      }
    }
    for (const [dir, tag] of [
      [beforeDir, 'before'],
      [afterDir, 'after'],
    ]) {
      const src = path.join(dir, `${name}.png`);
      if (row.status !== 'same' && fs.existsSync(src)) fs.copyFileSync(src, path.join(reportDir, 'img', `${name}.${tag}.png`));
    }
    rows.push(row);
  }
  for (const name of Object.keys(before)) if (!(name in after)) rows.push({ name, status: 'removed', note: 'scenario removed', pixels: 0 });
  return rows;
}

function report(rows, reportDir, allowed) {
  const failing = rows.filter((r) => r.status === 'changed' || r.status === 'broken' || r.status === 'removed');
  const icon = { same: '✅', new: '🆕', changed: '🖼️', broken: '❌', removed: '➖' };
  const verdict = !failing.length
    ? 'The view looks the same as on the base branch.'
    : allowed
      ? `${failing.length} scenario(s) look different — accepted by the \`ui-change\` label. Check the pictures in the report.`
      : `${failing.length} scenario(s) look different from the base branch. If that is intended, add the \`ui-change\` label to the pull request.`;
  const md = [
    '### Circuit view compared with the base branch',
    '',
    verdict,
    '',
    '| | scenario | |',
    '|---|---|---|',
    ...rows.map((r) => `| ${icon[r.status]} | ${r.name} | ${r.note} |`),
    '',
    'Pictures (before · after · difference): the `visual-report` artifact of this run.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(reportDir, 'summary.md'), md);
  const img = (name, tag) => (fs.existsSync(path.join(reportDir, 'img', `${name}.${tag}.png`)) ? `<img src="img/${name}.${tag}.png" loading="lazy">` : '<span>—</span>');
  const html = `<!DOCTYPE html><meta charset="utf-8"><title>CodeGraph — view compared with the base branch</title>
<style>body{font:14px system-ui;margin:24px;background:#1e1e1e;color:#ddd}h2{margin-top:32px}img{width:100%;border:1px solid #444}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.cap{color:#999;font-size:12px}</style>
<h1>Circuit view compared with the base branch</h1><p>${verdict.replace(/`/g, '')}</p>
${rows
  .map(
    (r) => `<h2>${icon[r.status]} ${r.name}</h2><p>${r.note || 'same'}</p>` +
      (r.status === 'same' ? '' : `<div class="grid"><div><div class="cap">before (base)</div>${img(r.name, 'before')}</div><div><div class="cap">after (pull request)</div>${img(r.name, 'after')}</div><div><div class="cap">difference</div>${img(r.name, 'diff')}</div></div>`),
  )
  .join('\n')}`;
  fs.writeFileSync(path.join(reportDir, 'index.html'), html);
  console.log(md);
  return failing.length && !allowed ? 1 : 0;
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'shoot' && rest.length >= 2) await shoot(path.resolve(rest[0]), path.resolve(rest[1]));
else if (cmd === 'compare' && rest.length >= 3) {
  const reportDir = path.resolve(rest[2]);
  const rows = compare(path.resolve(rest[0]), path.resolve(rest[1]), reportDir);
  process.exitCode = report(rows, reportDir, rest.includes('--allow'));
} else {
  console.error('usage: node visual.mjs shoot <page.html> <dir> | compare <before-dir> <after-dir> <report-dir> [--allow]');
  process.exitCode = 2;
}
