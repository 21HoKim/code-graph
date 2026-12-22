/**
 * How much is done for what CodeGraph shows, counted, against scripts/lint/work.json: what became cheap stays cheap.
 *   - reading a program, linking it, opening a run of it (test/host-work.ts): steps, in every language;
 *   - laying a picture out and drawing it (test/work.ts): graphs laid out, steps of a search, shapes drawn, pixels
 *     copied, on a screen made up in Node;
 *   - what is downloaded, unpacked and loaded: the size of every file of the extension.
 *
 * Counts, not times: they are the same on every machine and the same every time, so what starts to do more than it did
 * fails `npm run lint` at once, long before anybody could feel it or a time measured on a shared machine could show it
 * (the times are measured by test/ui/perf.mjs and test/host-perf.mjs).
 *
 * As with the baseline of old findings (baseline.mjs), a count only comes down:
 *   - more than counted, by over a twentieth: fails. Find what is done for nothing, or once for everything there is
 *     instead of for what changed;
 *   - less, by over a tenth: fails too, until `npm run lint -- --lower-work` has lowered the count to it, so that it
 *     cannot creep back up.
 * What has to do more costs more: that count is raised by hand, the reason in the pull request.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The key of the file's note to its reader; every other key is what the counts are of: a picture, a program, a build. */
const NOTE = '$comment';
/** How far a count may be off before it has to be looked at: a change of how something looks moves it a little. */
const ABOVE = 1.05;
const BELOW = 0.9;

/** The counts of `{ of: { what was done: count } }` one by one. */
const rows = (json) => Object.entries(json).flatMap(([of, counts]) => (of === NOTE ? [] : Object.entries(counts).map(([what, count]) => ({ of, what, count }))));
const find = (json, { of, what }) => rows(json).find((r) => r.of === of && r.what === what)?.count;

/**
 * The counts against the file, each as `{ of, what, count, kept }`:
 *   grown  — more than the file has;
 *   shrunk — fewer, or not counted any more (`count` undefined);
 *   fresh  — counted now, and not in the file (`kept` undefined).
 */
export function compareWork(now, json) {
  const all = rows(now).map((r) => ({ ...r, kept: find(json, r) }));
  const gone = rows(json).filter((r) => find(now, r) === undefined);
  return {
    grown: all.filter((r) => r.kept !== undefined && r.count > r.kept * ABOVE),
    shrunk: [...all.filter((r) => r.count < r.kept * BELOW), ...gone.map(({ of, what, count }) => ({ of, what, count: undefined, kept: count }))],
    fresh: all.filter((r) => r.kept === undefined),
  };
}

/** The file with every count lowered to what it is now, new ones added and those not counted any more left out. */
export function loweredWork(json, now) {
  const lower = ([of, counts]) => [of, Object.fromEntries(Object.entries(counts).map(([what, count]) => [what, Math.min(count, find(json, { of, what }) ?? count)]))];
  return Object.fromEntries([[NOTE, json[NOTE]], ...Object.entries(now).map(lower)]);
}

/** The size of every file of a build in `dir`, in kilobytes; of the tracers, which ship as sources, all in one. */
export function sizesOf(dir) {
  const sizes = new Map();
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || /\.(map|txt)$/.test(e.name)) continue;
    const file = path.join(e.parentPath, e.name);
    const name = path.relative(dir, file).split(path.sep).join('/');
    const as = name.startsWith('runtime/') ? 'runtime' : name;
    sizes.set(as, (sizes.get(as) ?? 0) + fs.statSync(file).size);
  }
  return Object.fromEntries([...sizes].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, bytes]) => [name, Math.round(bytes / 100) / 10]));
}
