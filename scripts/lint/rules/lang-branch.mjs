/**
 * codegraph/lang-branch — a decision by the name of a language.
 *
 * Defect: `lang === 'python' ? a : b` decides for every other language at once. C and C++ land on the same side
 * without anyone choosing it, and a language added later falls in silently, with no compiler error to show where it
 * needs a decision of its own. So do a list of languages (`['c', 'cpp'].includes(lang)`), a language taken when none
 * is given (`lang ?? 'cpp'`), a type made of some of them (`'c' | 'cpp'`) and a call told whose rules to use
 * (`closing(text, 'cpp')`).
 *
 * Basis: the project's rule that a feature or fix for one language is made for all of them (CONTRIBUTING
 * "Contents", "Every language"); docs/ARCHITECTURE.md § 10 "Adding a language".
 *
 * What it reports, of the names in src/shared/langs.ts (languages and families):
 * - one compared with something, looked for in something (`.includes`, `.has` …), or in a list or Set of them alone
 * - one as what holds where nothing is said (`?? 'cpp'`, `= 'cpp'`), or as the outcome of a condition
 * - one handed to a function (not a folder's name in a path, nor a setting's), or written as somebody's language
 *   (`{ lang: 'cpp' }`)
 * - a type of some of them
 * A name of one or two letters means much else ('c' is a key and a kind of record in a trace), so it counts only
 * beside something called `lang…` or `…family`. A file named after a language or family (`link/python.ts`) is about
 * it, and may write its name; it may not decide by one either. Nor may the tests, which try one language or another
 * on purpose (`{ "only": "branches" }`: what is compared with a name, or looked for among some).
 *
 * Fix: ask the language's row (`LANGS[lang].separator`) or its family's (`FAMILIES[family].built`); where it takes
 * more than a trait, a table the compiler makes complete (`Record<Lang, …>`, `Record<Family, …>`), or a `switch` with
 * a case per language (typescript/switch-exhaustiveness-check then names a missing one). Code about one family alone
 * says so with `LangOf<'cc'>` and `ofFamily(files, 'cc')`, which this rule leaves alone.
 *
 *   wrong:  const ext = lang === 'python' ? '.py' : '.c';
 *   right:  const EXT: Record<Lang, string> = { c: '.c', cpp: '.cpp', python: '.py' };  …  EXT[lang]
 */
import { aboutOne, NAMES } from '../langs.mjs';

const SHORT = 2;
/** The two ways to say that code is about one family. */
const SINGLED_OUT = { type: 'LangOf', call: 'ofFamily' };
const TESTS = new Set(['has', 'includes', 'indexOf', 'lastIndexOf']);

/** The expression without what only TypeScript or its reader needs around it. */
function bare(node) {
  let n = node;
  while (n && ['ChainExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(n.type)) n = n.expression;
  return n;
}

/** What something is called: `lang` of `f.lang` and `langs[i]`, `langOf` of `langOf(f)`, `lang` of `lang.get(id)`. */
function called(node) {
  const n = bare(node);
  switch (n?.type) {
    case 'Identifier':
      return n.name;
    case 'Literal':
      return typeof n.value === 'string' ? n.value : '';
    case 'MemberExpression':
      return n.computed ? called(n.object) : n.property.name;
    case 'CallExpression': {
      const callee = bare(n.callee);
      return callee?.type === 'MemberExpression' && called(callee) === 'get' ? called(callee.object) : called(callee);
    }
    case 'TSTypeReference':
      return called(n.typeName);
    default:
      return '';
  }
}

const aboutLanguages = (node) => /lang|famil/i.test(called(node));

/** The language or family a text names: a short one only when `where` it stands says that it is one. */
function nameIn(node, where) {
  const n = bare(node);
  const value = n?.type === 'Literal' ? n.value : n?.type === 'TSLiteralType' ? n.literal?.value : undefined;
  if (typeof value !== 'string' || !NAMES.has(value)) return undefined;
  return value.length > SHORT || where ? value : undefined;
}

/** The names of a list that holds nothing else. */
function namesIn(items, where) {
  if (!items.length || !items.every((x) => nameIn(x, true) !== undefined)) return undefined;
  return items.some((x) => nameIn(x, where) !== undefined) ? items.map((x) => nameIn(x, true)).join("', '") : undefined;
}

export default {
  meta: {
    type: 'problem',
    docs: { description: 'What a language needs is asked of its row in a table, not decided by its name' },
    schema: [{ type: 'object', properties: { only: { enum: ['branches'] } }, additionalProperties: false }],
    messages: {
      branch:
        "A decision by the name of a language ('{{names}}'): every other language, and any added later, takes the other side unasked. Ask its row (LANGS[lang], FAMILIES[family]), or a table with a row for each (Record<Lang, …>, Record<Family, …>).",
      some: "Languages by name ('{{names}}'): one added later is left out unasked. Take them from src/shared/langs.ts (ALL_LANGS, ofFamily, LangOf), or make a table with a row for each (Record<Lang, …>).",
      chosen: "The language '{{names}}' written into code that every language runs through: take it from the thing at hand (its file's, its function's), or leave it unknown.",
    },
  },
  create(context) {
    const all = context.options[0]?.only !== 'branches';
    const own = aboutOne(context.filename);
    const report = (node, messageId, names) => {
      if (names !== undefined && !(own && messageId === 'chosen')) context.report({ node, messageId, data: { names } });
    };

    const handed = (node) => {
      const callee = bare(node.callee);
      const of = callee?.type === 'MemberExpression' ? callee.object : undefined;
      // a setting kept under a name (`settings.get('python')`), a folder called so (`path.join(root, 'python')`)
      if (of && (called(of) === 'path' || (called(callee) === 'get' && !aboutLanguages(of)))) return;
      const where = aboutLanguages(callee) || aboutLanguages(of);
      for (const a of node.arguments) report(a, 'chosen', nameIn(a, where));
    };

    const branches = {
      BinaryExpression(node) {
        if (!['===', '!==', '==', '!='].includes(node.operator)) return;
        report(node, 'branch', nameIn(node.right, aboutLanguages(node.left)) ?? nameIn(node.left, aboutLanguages(node.right)));
      },
      CallExpression(node) {
        const callee = bare(node.callee);
        const args = node.arguments;
        if (callee?.type === 'MemberExpression' && TESTS.has(called(callee))) {
          const list = bare(callee.object);
          const among = list?.type === 'ArrayExpression' ? namesIn(list.elements, aboutLanguages(args[0])) : undefined;
          report(node, 'branch', among ?? nameIn(args[0], aboutLanguages(list)));
          return;
        }
        if (all && called(callee) !== SINGLED_OUT.call) handed(node);
      },
    };
    if (!all) return branches;

    const listOf = (node) => {
      const parent = bareParent(node);
      if (parent?.type === 'MemberExpression' && TESTS.has(called(parent))) return; // reported as the test it is part of
      report(node, 'some', namesIn(node.elements, aboutLanguages(target(parent))));
    };
    return {
      ...branches,
      NewExpression: handed,
      ArrayExpression: listOf,
      LogicalExpression(node) {
        if (node.operator !== '&&') report(node.right, 'chosen', nameIn(node.right, aboutLanguages(node.left)));
      },
      AssignmentPattern(node) {
        report(node.right, 'chosen', nameIn(node.right, aboutLanguages(node.left)));
      },
      ConditionalExpression(node) {
        const where = aboutLanguages(target(bareParent(node)));
        for (const side of [node.consequent, node.alternate]) report(side, 'chosen', nameIn(side, where));
      },
      Property(node) {
        if (!node.computed && aboutLanguages(node.key)) report(node.value, 'chosen', nameIn(node.value, true));
      },
      VariableDeclarator(node) {
        if (aboutLanguages(node.id)) report(node.init, 'chosen', nameIn(node.init, true));
      },
      AssignmentExpression(node) {
        if (aboutLanguages(node.left)) report(node.right, 'chosen', nameIn(node.right, true));
      },
      TSUnionType(node) {
        report(node, 'some', namesIn(node.types, false));
      },
      TSTypeReference(node) {
        if (called(node) === SINGLED_OUT.type) return;
        for (const a of node.typeArguments?.params ?? []) report(a, 'some', nameIn(a, false));
      },
    };
  },
};

/** What a value is put into, by name: a variable, a member, a parameter. */
function target(parent) {
  switch (parent?.type) {
    case 'VariableDeclarator':
      return parent.id;
    case 'AssignmentExpression':
    case 'AssignmentPattern':
      return parent.left;
    case 'Property':
      return parent.key;
    case 'NewExpression':
      return target(bareParent(parent));
    default:
      return undefined;
  }
}

/** The nearest node around `node` that does more than its reader or TypeScript needs. */
function bareParent(node) {
  let p = node.parent;
  while (p && ['ChainExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(p.type)) p = p.parent;
  return p;
}
