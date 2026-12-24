/**
 * codegraph/regex-time — a regular expression whose time can grow faster than its input.
 *
 * Defect: JavaScript's regular expressions backtrack. When two parts of an expression can match the same character
 * (`\s+` and `.*` both take a space), a match that fails tries every way of sharing a run of it between them; and an
 * expression with no anchor is tried again from every character of a run (`\s+x` on a line of spaces), each try
 * scanning the rest of the run. Either way a long run takes time that grows with the square of its length, or
 * faster. The analyzer and the compile check read the user's files and the output of compilers and programs, whose
 * lines can be any length: a `.env` line of 10 000 spaces took 141 s to read before this rule.
 *
 * Basis: scslre, the analysis that eslint-plugin-regexp's no-super-linear-backtracking and no-super-linear-move use.
 * It names the parts and a character they share. Expressions built while the code runs (`new RegExp(name)`) are not
 * checked.
 *
 * What it reports: a regular expression literal, or `RegExp('…')` / `new RegExp('…')` with the pattern written as a
 * string, that some input makes take more than linear time; once per expression, naming the parts and the character.
 *
 * Fix: no two parts able to take the same character, and no start retried along the same run:
 * - two parts next to each other that share characters: the second one starting with a character the first cannot
 *   take — `\s+(.*)$` → `\s+(\S.*|)$`, `[^:]+?\s*:` → `[^:\s](?:[^:]*[^:\s])?\s*:`
 * - a run before something (`\/+$`, `\s+([&*])`): matched from its first character only, with a lookbehind —
 *   `(?<!\/)\/+$`, `(?<!\s)\s+([&*])` — or `\b` before a word
 * - "from here to the end" (`\(.*$`): `.*` with the `s` flag and no `$` — `\(.*` with flags `s`, which takes line
 *   breaks too
 * - or a string method instead: `trimEnd()`, `slice(m[0].length).trim()`
 *
 *   wrong:  const m = /^(\w+)\s*=\s*(.*?)\s*$/.exec(line);             value = m[2]
 *   right:  const m = /^(\w+)\s*=/.exec(line);                          value = line.slice(m[0].length).trim()
 */
import { analyse } from 'scslre';

/** A character as the message shows it: `" "`, `"\t"`, `"a"`. */
const shown = (c) => JSON.stringify(c);

/** What a report says, in the words of the message. */
function describe(r) {
  const time = r.exponential ? 'exponentially' : 'with the square of its length or faster';
  if (r.type === 'Trade') return { messageId: 'trade', data: { a: r.startQuant.raw, b: r.endQuant.raw, c: shown(r.character.pick), time } };
  if (r.type === 'Self') return { messageId: 'self', data: { a: r.quant.raw, b: r.parentQuant.raw, c: shown(r.character.pick), time } };
  return { messageId: 'move', data: { a: r.quant.raw, c: shown(r.character.pick) } };
}

/** A string written in the code: a literal or a template without `${}`. */
function written(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked ?? undefined;
  return undefined;
}

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Regular expressions take time linear in their input' },
    messages: {
      trade:
        '`{{a}}` and `{{b}}` can both take {{c}}: an input with a long run of it that fails to match takes time growing {{time}}. Make the second part start with a character the first cannot take, or use a string method (scripts/lint/rules/regex-time.mjs).',
      self: '`{{a}}` inside `{{b}}` can take a run of {{c}} in many ways: an input that fails to match takes time growing {{time}}. Let each repetition start with a character the one before cannot take (scripts/lint/rules/regex-time.mjs).',
      move: '`{{a}}` can start at every {{c}} of a long run and scan the rest of the run each time, so the time grows with the square of its length. Match the run from its first character only (a lookbehind such as `(?<!\\s)`, or `\\b`), anchor it, end with `.*` under the `s` flag instead of `.*$`, or use a string method (scripts/lint/rules/regex-time.mjs).',
    },
  },
  create(context) {
    const check = (node, source, flags) => {
      let result;
      try {
        result = analyse({ source, flags });
      } catch {
        return; // syntax scslre does not read: nothing said about it
      }
      const first = result.reports[0];
      if (first) context.report({ node, ...describe(first) });
    };
    const constructed = (node) => {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'RegExp') return;
      const [pattern, flags] = node.arguments;
      const source = written(pattern);
      const f = flags === undefined ? '' : written(flags);
      if (source !== undefined && f !== undefined) check(node, source, f);
    };
    return {
      Literal(node) {
        if (node.regex) check(node, node.regex.pattern, node.regex.flags);
      },
      NewExpression: constructed,
      CallExpression: constructed,
    };
  },
};
