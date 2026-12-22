/**
 * How much work the view does, counted (test/work.ts), against scripts/lint/work.json: what became cheap stays cheap.
 *
 * Counts, not times: graphs laid out, steps of a search, shapes drawn, pixels copied, on a screen made up in Node. They
 * are the same on every machine and the same every time, so a view that starts to do more than it did fails `npm run
 * lint` at once, long before anybody could feel it or a time measured on a shared machine could show it
 * (test/ui/perf.mjs measures the times).
 *
 * As with the baseline of old findings (baseline.mjs), a count only comes down:
 *   - more than counted, by over a twentieth: fails. Find what is drawn for nothing, or once for everything there is
 *     instead of for what changed;
 *   - less, by over a tenth: fails too, until `npm run lint -- --lower-work` has lowered the count to it, so that it
 *     cannot creep back up.
 * A picture that has to show more costs more to draw: that count is raised by hand, the reason in the pull request.
 */

/** The key of the file's note to its reader; every other key is a picture the counts are of. */
const NOTE = '$comment';
/** How far a count may be off before it has to be looked at: a change of how something looks moves it a little. */
const ABOVE = 1.05;
const BELOW = 0.9;

/** The counts of `{ picture: { what was done: count } }` one by one. */
const rows = (json) => Object.entries(json).flatMap(([picture, counts]) => (picture === NOTE ? [] : Object.entries(counts).map(([what, count]) => ({ picture, what, count }))));
const find = (json, { picture, what }) => rows(json).find((r) => r.picture === picture && r.what === what)?.count;

/**
 * The counts against the file, each as `{ picture, what, count, kept }`:
 *   grown  — more than the file has;
 *   shrunk — fewer, or not counted any more (`count` undefined);
 *   fresh  — counted now, and not in the file (`kept` undefined).
 */
export function compareWork(now, json) {
  const all = rows(now).map((r) => ({ ...r, kept: find(json, r) }));
  const gone = rows(json).filter((r) => find(now, r) === undefined);
  return {
    grown: all.filter((r) => r.kept !== undefined && r.count > r.kept * ABOVE),
    shrunk: [...all.filter((r) => r.count < r.kept * BELOW), ...gone.map(({ picture, what, count }) => ({ picture, what, count: undefined, kept: count }))],
    fresh: all.filter((r) => r.kept === undefined),
  };
}

/** The file with every count lowered to what it is now, new ones added and those not counted any more left out. */
export function loweredWork(json, now) {
  const lower = ([picture, counts]) => [picture, Object.fromEntries(Object.entries(counts).map(([what, count]) => [what, Math.min(count, find(json, { picture, what }) ?? count)]))];
  return Object.fromEntries([[NOTE, json[NOTE]], ...Object.entries(now).map(lower)]);
}
