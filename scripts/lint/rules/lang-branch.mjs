/**
 * codegraph/lang-branch — a branch on one language.
 *
 * Defect: `lang === 'python' ? a : b` decides for every other language at once. C and C++ land on the same side
 * without anyone choosing it, and a language added later falls in silently, with no compiler error to show where
 * it needs a decision of its own.
 *
 * Basis: the project's rule that a feature or fix for one language is made for all of them (CONTRIBUTING
 * "Contents", "Every language"); docs/ARCHITECTURE.md §10 "Adding a language".
 *
 * What it reports: `===`, `!==`, `==` or `!=` between `lang` (a variable or a `.lang` property) and one of the
 * language names ('c', 'cpp', 'python').
 *
 * Fix: a table with a row per language, which the compiler makes complete (`Record<Lang, …>`), or a `switch` with
 * a case per language and no `default` (typescript/switch-exhaustiveness-check then names a missing one).
 *
 *   wrong:  const ext = lang === 'python' ? '.py' : '.c';
 *   right:  const EXT: Record<Lang, string> = { c: '.c', cpp: '.cpp', python: '.py' };  …  EXT[lang]
 *
 * The places written before the rule are counted in scripts/lint/baseline.json until they are rewritten.
 */

/** The languages of `Lang` (src/core/analysis/model.ts): a language added there is added here (ARCHITECTURE § 10). */
const LANGS = new Set(['c', 'cpp', 'python']);

const isLang = (n) => (n.type === 'Identifier' && n.name === 'lang') || (n.type === 'MemberExpression' && !n.computed && n.property.name === 'lang');
const langName = (n) => (n.type === 'Literal' && typeof n.value === 'string' && LANGS.has(n.value) ? n.value : undefined);

export default {
  meta: {
    type: 'problem',
    docs: { description: 'A decision per language, not a branch on one of them' },
    messages: {
      branch:
        "A branch on one language ('{{lang}}'): every other language, and any added later, takes the other side unasked. Use a table with a row per language (Record<Lang, …>) or a switch with a case for each.",
    },
  },
  create(context) {
    return {
      BinaryExpression(node) {
        if (!['===', '!==', '==', '!='].includes(node.operator)) return;
        const lang = isLang(node.left) ? langName(node.right) : isLang(node.right) ? langName(node.left) : undefined;
        if (lang) context.report({ node, messageId: 'branch', data: { lang } });
      },
    };
  },
};
