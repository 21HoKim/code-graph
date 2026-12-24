/**
 * codegraph/file-ending — a file taken for one of a language by its ending.
 *
 * Defect: `/\.(c|cc|cpp|h|py)$/` written beside the table of languages leaves some out. Files ending in `.c++`,
 * `.ipp` and `.inl` were analyzed but not watched for changes, since the watcher had a list of its own; and a
 * language added later is in none of these lists.
 *
 * Basis: src/shared/langs.ts, which has every ending and what a file with it is; docs/ARCHITECTURE.md § 10 "Adding a
 * language".
 *
 * What it reports, of the endings in src/shared/langs.ts:
 * - a regular expression that finds files by one (`/\.pyi?$/`)
 * - a text that is one, or a pattern of file names with one (`'.py'`, `'*.{c,h}'`), or a file that means something to
 *   one language (`__init__.py`)
 * A file named after a language or family (`link/python.ts`, `net-cpp.ts`) is about it, and may name its files.
 *
 * Fix: `roleOf(path)` (source, header or stub), `languageOf(path)`, `fileKind(path)`, or SOURCE_ENDINGS for a pattern.
 *
 *   wrong:  if (/\.(h|hpp)$/.test(file)) headers.push(file);
 *   right:  if (roleOf(file) === 'header') headers.push(file);
 */
import { aboutOne, ENDINGS, literally } from '../langs.mjs';

const ANY = ENDINGS.map(literally).join('|');
/** `.py`, `*.py`, `**` + `/*.{c,h}`, `/__init__.py`: an ending with nothing that makes it one certain file. */
const PATTERN = new RegExp(String.raw`^(?:.*[*/])?(?:\*|__\w+__)?\.(?:${ANY}|\{[^}]*(?<=[{,])(?:${ANY})(?=[,}])[^}]*\})$`);
/** Where an ending may stand in the text a regular expression reads. */
const AROUND = [(s) => s, (s) => `/d/${s}`, (s) => `"${s}"`, (s) => `${s}:1`, (s) => ` ${s} `];

/** Whether a regular expression tells a language's files from others by their ending. */
function findsEnding(source, flags) {
  let re;
  try {
    re = new RegExp(source, flags.replace(/[gy]/g, ''));
  } catch {
    return undefined; // a syntax newer than this Node
  }
  const found = (name) => AROUND.some((put) => re.test(put(name)));
  // any ending will do (`q.q`), or the letters count and not the dot before them
  if (found('q.q')) return undefined;
  return ENDINGS.find((e) => (found(`q.${e}`) && !found(`q${e}`)) || (found(`__init__.${e}`) && !found(`__init__${e}`)));
}

export default {
  meta: {
    type: 'problem',
    docs: { description: "What language a file is of, and what it is to it, is asked of src/shared/langs.ts, not read from its name's ending" },
    messages: {
      ending:
        "Files of a language told by their ending ('.{{ending}}'): other endings, and any language added later, are left out. Ask src/shared/langs.ts: roleOf, languageOf, fileKind, or SOURCE_ENDINGS for a pattern.",
    },
  },
  create(context) {
    if (aboutOne(context.filename)) return {};
    return {
      Literal(node) {
        const ending = node.regex
          ? findsEnding(node.regex.pattern, node.regex.flags)
          : typeof node.value === 'string' && PATTERN.test(node.value)
            ? node.value.slice(node.value.lastIndexOf('.') + 1)
            : undefined;
        if (ending !== undefined) context.report({ node, messageId: 'ending', data: { ending } });
      },
    };
  },
};
