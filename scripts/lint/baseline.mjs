/**
 * The lint baseline (scripts/lint/baseline.json): findings older than their rule, counted per rule and file.
 *
 * A rule is turned on for new code at once, while what it finds in old code is fixed later, folder by folder. So
 * `npm run lint` fails
 *   - when a file has more findings of a rule than the baseline counts: the new ones are to be fixed;
 *   - when it has fewer: the count comes down with them (`npm run lint -- --lower-baseline`), so that what was fixed
 *     cannot come back unnoticed.
 * Lowering is the only change made to a count. Nothing raises one: a new finding is fixed, or, where the rule is wrong
 * about that line, excused on the line with the reason (`// oxlint-disable-next-line <rule> -- <reason>`). A rule
 * that is new to the repository can start with a baseline of what it finds (`--baseline-rule <rule>`), once: a rule
 * the baseline already has is refused.
 *
 * ESLint calls this bulk suppressions; Oxlint has none yet. A finding here is `{ rule, file, line, column, message }`,
 * the rule as .oxlintrc.json writes it (`typescript/no-unsafe-argument`), the file relative to the repository with
 * forward slashes.
 */

/** The key of the baseline file's note to its reader; every other key is a rule. */
const NOTE = '$comment';

const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

/** Findings counted per rule and file. */
export function countFindings(findings) {
  const out = new Map();
  for (const f of findings) {
    const files = out.get(f.rule) ?? new Map();
    files.set(f.file, (files.get(f.file) ?? 0) + 1);
    out.set(f.rule, files);
  }
  return out;
}

/** The counts in a baseline file's object (`{ rule: { file: count } }`), per rule and file. */
export function baselineCounts(json) {
  const out = new Map();
  for (const [rule, files] of Object.entries(json)) if (rule !== NOTE) out.set(rule, new Map(Object.entries(files)));
  return out;
}

/** A baseline file's object from counts per rule and file, rules and files in order. */
function baselineJson(note, counts) {
  const rules = [...counts]
    .map(([rule, files]) => [rule, Object.fromEntries([...files].filter(([, n]) => n > 0).sort(byName))])
    .filter(([, files]) => Object.keys(files).length > 0)
    .sort(byName);
  return Object.fromEntries([[NOTE, note], ...rules]);
}

/**
 * The findings against the baseline:
 *   grown  — `{ rule, file, count, allowed, findings }` for each file with more findings of a rule than allowed
 *            (`allowed` 0 where the baseline has none), with all of them, since which ones are new cannot be told;
 *   shrunk — `{ rule, file, count, allowed }` for each file with fewer than the baseline counts.
 */
export function compare(findings, json) {
  const now = countFindings(findings);
  const base = baselineCounts(json);
  const grown = [];
  const shrunk = [];
  for (const [rule, files] of now) {
    for (const [file, count] of files) {
      const allowed = base.get(rule)?.get(file) ?? 0;
      if (count > allowed) grown.push({ rule, file, count, allowed, findings: findings.filter((f) => f.rule === rule && f.file === file) });
    }
  }
  for (const [rule, files] of base) {
    for (const [file, allowed] of files) {
      const count = now.get(rule)?.get(file) ?? 0;
      if (count < allowed) shrunk.push({ rule, file, count, allowed });
    }
  }
  return { grown, shrunk };
}

/** The baseline with every count lowered to what is found now: none raised, none added. */
export function lowered(json, findings) {
  const now = countFindings(findings);
  const counts = new Map();
  for (const [rule, files] of baselineCounts(json)) {
    counts.set(rule, new Map([...files].map(([file, allowed]) => [file, Math.min(allowed, now.get(rule)?.get(file) ?? 0)])));
  }
  return baselineJson(json[NOTE], counts);
}

/** The baseline with a rule it does not have yet, counted from what it finds now; undefined if it has the rule. */
export function withRule(json, findings, rule) {
  const counts = baselineCounts(json);
  if (counts.has(rule)) return undefined;
  counts.set(rule, countFindings(findings).get(rule) ?? new Map());
  return baselineJson(json[NOTE], counts);
}
