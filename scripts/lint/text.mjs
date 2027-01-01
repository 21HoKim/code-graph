/**
 * Two checks of `npm run lint` that read the files as text (scripts/lint/run.mjs):
 *
 *   excuses   a lint finding is excused with the rule and the reason, whatever the language (CONTRIBUTING.md, "Lint")
 *   private   no path of somebody's home folder, and none of the words you keep to yourself
 *
 * Your own words, the names of a private project for example: one a line in `.git/private-words`, which is never
 * committed. The checks before a push (scripts/checks.mjs) look for them in the commit messages too, with the form of
 * the titles.
 */

/** How each tool is told to pass over a line, and what must follow it. */
const EXCUSES = [
  { sign: /#\s*noqa\b/, whole: /#\s*noqa: [A-Z]+\d+(?:, ?[A-Z]+\d+)* - \S/, write: '# noqa: <code> - <reason>' },
  { sign: /#\s*novermin\b/, whole: /#\s*novermin - \S/, write: '# novermin - <reason>' },
  { sign: /\/[/*]\s*(?:ox|es)lint-disable/, whole: /(?:ox|es)lint-disable(?:-next)?-line [\w@/<>-]+(?:, ?[\w@/-]+)* -- \S/, write: '// oxlint-disable-next-line <rule> -- <reason>' },
  { sign: /\/[/*]\s*@ts-(?:ignore|nocheck|expect-error)/, whole: /@ts-expect-error:? \S/, write: '// @ts-expect-error <reason>' },
  { sign: /\/[/*]\s*NOLINT(?!END)/, whole: /NOLINT(?:NEXTLINE|BEGIN)?\([\w.,<>-]+\): \S/, write: '// NOLINT(<check>): <reason>' },
  { sign: /#\s*zizmor: ignore/, whole: /#\s*zizmor: ignore\[[\w,<>-]+\] \S/, write: '# zizmor: ignore[<audit>] <reason>' },
  { sign: /#\s*shellcheck disable/, whole: /#\s*shellcheck disable=[\w,]+ # \S/, write: '# shellcheck disable=<code> # <reason>' },
];

/** The names a made-up home folder has in examples and tests, and the runners' own. */
const MADE_UP = new Set(['me', 'you', 'user', 'dev', 'ada', 'runner', 'name']);
const HOME = /(?:(?<![\w.])\/(?:home|Users)\/|[A-Z]:[\\/]+Users[\\/]+)([\w.-]+)/g;

const lines = (text) => text.split(/\r?\n/);

/** The excuses in a file that do not say which rule or why: `{ line, message }`. */
export function bareExcuses(file, text) {
  if (file.endsWith('.md')) return []; // they are written about there
  return lines(text).flatMap((l, i) =>
    EXCUSES.filter((k) => k.sign.test(l) && !k.whole.test(l)).map((k) => ({ line: i + 1, message: `an excuse names the rule and the reason: ${k.write}` })),
  );
}

/** What of a text is not for the public: `{ line, message }`. The words themselves are not repeated: CI's log is public. */
export function privateIn(text, words = []) {
  const own = words.map((w) => w.toLowerCase());
  return lines(text).flatMap((l, i) => {
    const found = [];
    if ([...l.matchAll(HOME)].some((m) => !MADE_UP.has(m[1].toLowerCase()))) found.push({ line: i + 1, message: "a path in somebody's home folder: a made-up one instead (/home/me/…)" });
    const low = l.toLowerCase();
    const at = own.findIndex((w) => low.includes(w));
    if (at >= 0) found.push({ line: i + 1, message: `word ${at + 1} of your .git/private-words` });
    return found;
  });
}

/** What is wrong with the title of a commit, or undefined: `Area: what is true now` (CONTRIBUTING.md, "Commits and titles"). */
export function titleProblem(title) {
  if (/^(?:Merge|Revert) /.test(title)) return undefined;
  if (/^(?:feat|fix|docs?|chore|refactor|tests?|ci|perf|style|build)(?:\([^)]*\))?!?: /.test(title)) return 'the area instead of a prefix: "Python: …", "Circuit view: …"';
  if (!/^[A-Z][^:]*: \S/.test(title)) return 'the area, a colon, what is true now: "Python: a call through an import alias gets its wire"';
  return undefined;
}

/** The words of `.git/private-words`: one a line, `#` starts a note. */
export const wordsOf = (text) => lines(text).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
