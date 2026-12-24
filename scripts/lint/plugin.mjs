/**
 * This repository's own lint rules, an Oxlint JS plugin (.oxlintrc.json `jsPlugins`). Each rule is one file in
 * rules/, its header saying the defect it prevents, where the rule comes from, how to fix what it reports, and a
 * wrong and a right example. A new rule: a file in rules/, a line here, a line in .oxlintrc.json `rules`, and its
 * cases in test/lint/<rule>.ts, which test/lint-rules.test.ts checks.
 */
import fileEnding from './rules/file-ending.mjs';
import langBranch from './rules/lang-branch.mjs';
import nameTable from './rules/name-table.mjs';
import rawHtml from './rules/raw-html.mjs';
import redrawCost from './rules/redraw-cost.mjs';
import regexTime from './rules/regex-time.mjs';
import timedStop from './rules/timed-stop.mjs';

export default {
  meta: { name: 'codegraph' },
  rules: {
    'file-ending': fileEnding,
    'lang-branch': langBranch,
    'name-table': nameTable,
    'raw-html': rawHtml,
    'redraw-cost': redrawCost,
    'regex-time': regexTime,
    'timed-stop': timedStop,
  },
};
