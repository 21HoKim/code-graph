/**
 * What the speed checks share (test/ui/perf.mjs for the view, test/host-perf.mjs for the rest): the same thing
 * measured on the base branch and on the pull request, taking turns on one machine, and what they say about it. No
 * stored numbers, so a slower or faster machine never causes a difference; something slower than its base does.
 */
import fs from 'node:fs';
import path from 'node:path';

const sorted = (xs) => [...xs].sort((a, b) => a - b);
/** What one side's runs say: the middle one, or, of work that is the same every time, the least disturbed one. */
const MIDDLE = (xs) => sorted(xs)[Math.floor(xs.length / 2)];
export const LEAST = (xs) => sorted(xs)[0];

/** How many rounds of runs both sides take at most before something is said to be slower than its base. */
export const ROUNDS = 4;

const MARKS = { ok: '✓', new: 'new', slower: '✗ slower', broken: '✗ failed', over: '✗ over its limit' };
const shown = (v, unit) => (v === undefined ? '–' : `${Math.round(v)}${unit}`);

/**
 * One measurement judged, from what was measured `before` (on the base) and `after`: slower when it passed
 * before × `ratio` + `slack`, over when it passed `most`, whatever the base does. One the base cannot do (older code)
 * is reported, not compared.
 */
export function judge({ name, unit, before, after, ratio, slack, most, says = MIDDLE, errors = [] }) {
  const b = says(before);
  const a = says(after);
  const limit = b === undefined ? undefined : b * ratio + slack;
  const status = a === undefined ? 'broken' : a > (most ?? Infinity) ? 'over' : b === undefined ? 'new' : a > limit ? 'slower' : 'ok';
  return { name, unit, before: b, after: a, limit, most, status, errors };
}

/**
 * What `judged` says once `measure` has taken a round of runs on both sides. The same work can take a third longer from
 * one run to the next, so what looks slower is measured again: it is slower only if it still is with all the rounds.
 */
export async function settled(measure, judged) {
  for (let round = 1; ; round++) {
    await measure();
    const results = judged();
    if (round < ROUNDS && results.some((r) => r.status === 'slower')) continue;
    for (const { status, name, unit, before, after } of results) console.log(`${status.padEnd(7)} ${name}: ${shown(before, unit)} → ${shown(after, unit)}`);
    return results;
  }
}

/** Writes `<name>.md` and `<name>.json` to the report's folder; the exit code: 1 when something got slower and is not allowed to, or is over its limit. */
export function report(dir, name, { title, how, results, allow }) {
  const over = results.filter((r) => r.status === 'over');
  const bad = results.filter((r) => r.status === 'slower' || r.status === 'broken');
  const verdict = bad.length
    ? `${bad.length} slower or failing${allow ? ', allowed by the `perf-change` label.' : '. If it is intended, add the `perf-change` label.'}`
    : `Nothing ${over.length ? 'else ' : ''}got slower.`;
  const rows = results.map((r) => `| ${r.name} | ${shown(r.before, r.unit)} | ${shown(r.after, r.unit)} | ${MARKS[r.status]} |`);
  const lines = [`## ${title}, compared with the base branch`, '', how, '', '| Scenario | Base | This branch | |', '|---|---:|---:|---|', ...rows, '', verdict];
  for (const r of over) lines.push('', `${r.name}: over its limit of ${r.most}${r.unit}, which no label lifts.`);
  for (const r of results) if (r.errors.length) lines.push('', `${r.name}: ${r.errors[0]}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(results, null, 2));
  return over.length || (bad.length && !allow) ? 1 : 0;
}
