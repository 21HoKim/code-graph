/**
 * The extension's words in English and Korean (CONTRIBUTING "Contents"): every string in both, with the same
 * placeholders, and the Korean in the formal style (합니다체) throughout.
 *   - package.nls.json, package.nls.ko.json: what package.json shows through `%key%` (commands, settings, views)
 *   - l10n/bundle.l10n.ko.json: the Korean of every `vscode.l10n.t('…')` message of the extension
 *   - src/webview/i18n.ts: the circuit view's strings
 *   - the Korean documents (`*.ko.md`)
 * And the languages CodeGraph reads: a text that names several of them leaves none out.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { ALL_FAMILIES, ALL_LANGS, FAMILIES, familyOf, LANGS } from '../src/shared/langs';
import { table } from '../src/shared/table';
import { LANGUAGES } from '../src/webview/i18n';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const strings = (rel: string): Record<string, string> => table(JSON.parse(read(rel)) as Record<string, string>);

/** The files under a folder of the repository whose names pass `want`, build output and packages left out. */
function filesUnder(rel: string, want: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!['node_modules', 'out', 'out-test', 'dist'].includes(e.name) && !e.name.startsWith('.')) out.push(...filesUnder(child, want));
    } else if (want(e.name)) out.push(child);
  }
  return out;
}

/** The placeholders of a string, in order of name: `{0}`, `{name}`. */
const placeholders = (s: string): string[] => [...s.matchAll(/\{[\w.]+\}/g)].map((m) => m[0]).sort();

/** Keys that are in one table and not in the other. */
function sameKeys(a: Record<string, unknown>, b: Record<string, unknown>, what: string): void {
  const missing = Object.keys(a).filter((k) => !Object.hasOwn(b, k));
  const extra = Object.keys(b).filter((k) => !Object.hasOwn(a, k));
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, what);
}

/** Strings whose Korean has other placeholders than the English. */
function samePlaceholders(pairs: [key: string, en: string, ko: string][], what: string): void {
  const differ = pairs.filter(([, en, ko]) => placeholders(en).join() !== placeholders(ko).join()).map(([k, en, ko]) => `${k}: ${en} / ${ko}`);
  assert.deepEqual(differ, [], what);
}

/**
 * Words in the informal style (해요체): a word ending in 요 before a space, a sign or the end. The honorific
 * imperative (하세요) belongs to the formal style here, and a few nouns end in 요.
 */
const NOUNS_IN_YO = ['필요', '중요', '주요', '개요', '소요', '수요'];

function informal(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![가-힣])[가-힣]*요(?![가-힣])/g)) {
    const w = m[0];
    if (!w.endsWith('세요') && !NOUNS_IN_YO.some((n) => w.endsWith(n))) out.push(w);
  }
  return out;
}

describe('strings in English and Korean', () => {
  it('package.json: every %key% in package.nls.json, and each of them in Korean', () => {
    const en = strings('package.nls.json');
    const ko = strings('package.nls.ko.json');
    const used = table<true>();
    for (const m of read('package.json').matchAll(/"%([^"%]+)%"/g)) used[m[1]] = true;
    sameKeys(used, en, 'package.json %key% ↔ package.nls.json');
    sameKeys(en, ko, 'package.nls.json ↔ package.nls.ko.json');
    samePlaceholders(Object.keys(en).map((k) => [k, en[k], ko[k]]), 'placeholders');
  });

  it("the extension's messages (vscode.l10n.t): each of them in Korean, with its placeholders", () => {
    const messages = table<string>();
    const notLiteral: string[] = [];
    for (const f of filesUnder('src', (n) => n.endsWith('.ts'))) {
      const text = read(f);
      for (const m of text.matchAll(/\bl10n\.t\(\s*('(?:\\.|[^\\'])*')?/g)) {
        if (m[1]) messages[m[1].slice(1, -1).replace(/\\(.)/g, '$1')] = f;
        else notLiteral.push(`${f}:${text.slice(0, m.index).split('\n').length}`);
      }
    }
    assert.deepEqual(notLiteral, [], "a message is written as a '…' literal, so that it can be found and translated");
    const ko = strings('l10n/bundle.l10n.ko.json');
    sameKeys(messages, ko, 'vscode.l10n.t messages ↔ l10n/bundle.l10n.ko.json');
    samePlaceholders(Object.keys(ko).map((k) => [k, k, ko[k]]), 'placeholders');
  });

  it("the circuit view's strings (src/webview/i18n.ts): the same placeholders in Korean", () => {
    const { en, ko } = LANGUAGES;
    sameKeys(en, ko, 'i18n.ts en ↔ ko');
    samePlaceholders(
      (Object.keys(en) as (keyof typeof en)[]).map((k) => [k, en[k], ko[k]]),
      'placeholders',
    );
  });

  it('Korean in the formal style (합니다체) everywhere', () => {
    const texts: [string, string][] = [
      ['package.nls.ko.json', Object.values(strings('package.nls.ko.json')).join('\n')],
      ['l10n/bundle.l10n.ko.json', Object.values(strings('l10n/bundle.l10n.ko.json')).join('\n')],
      ['src/webview/i18n.ts (ko)', Object.values(LANGUAGES.ko).join('\n')],
      ...filesUnder('', (n) => n.endsWith('.ko.md')).map((f): [string, string] => [f, read(f)]),
    ];
    assert.ok(texts.length > 4, 'the Korean documents found');
    const found = texts.flatMap(([f, text]) => informal(text).map((w) => `${f}: ${w}`));
    assert.deepEqual(found, [], 'written in 해요체: the formal 합니다체 instead (~합니다, ~입니다, ~하세요)');
  });

  it('tells the informal style from the formal one', () => {
    assert.deepEqual(informal('실행해요. 없어요! 같아요 블록이에요 함수예요 하네요 할까요? 할게요 고쳐요'), ['실행해요', '없어요', '같아요', '블록이에요', '함수예요', '하네요', '할까요', '할게요', '고쳐요']);
    assert.deepEqual(informal('실행합니다. 확인하세요. 필요 없음, 불필요. 주요 경로, 요약, 소요 시간, 하시기 바랍니다'), []);
  });
});

describe('the languages CodeGraph reads, in its texts', () => {
  /** `C` in `C, C++`, not in `Ctrl+C`: a name with nothing of a longer word around it. */
  const has = (text: string, name: string): boolean => new RegExp(`(?<![\\w+#])${name.replace(/[+#]/g, '\\$&')}(?![\\w+#])`).test(text);
  /** The families a text names, each by one of its languages or by its own name. */
  const families = (text: string) => ALL_FAMILIES.filter((f) => [FAMILIES[f].name, ...ALL_LANGS.filter((l) => familyOf(l) === f).map((l) => LANGS[l].name)].some((n) => has(text, n)));

  /** The paragraphs of a document; a heading, a list item and a table's row are one each. */
  function paragraphs(text: string): string[] {
    const out: string[] = [];
    let open = false;
    for (const line of text.split(/\r?\n/)) {
      if (open && line.trim() && !/^ *(?:[-|]|#+|\d+\.) /.test(line)) out[out.length - 1] += `\n${line}`;
      else if (line.trim()) out.push(line);
      open = !!line.trim();
    }
    return out;
  }

  /** Every text a user meets before running anything, and where it is: strings one by one, documents by the paragraph. */
  function texts(): [string, string][] {
    const out: [string, string][] = [];
    for (const f of ['package.nls.json', 'package.nls.ko.json']) for (const [k, v] of Object.entries(strings(f))) out.push([`${f} ${k}`, v]);
    for (const [k, v] of Object.entries(strings('l10n/bundle.l10n.ko.json'))) out.push(['vscode.l10n.t', k], ['l10n/bundle.l10n.ko.json', v]);
    for (const [lang, s] of Object.entries(LANGUAGES)) for (const [k, v] of Object.entries(s)) out.push([`src/webview/i18n.ts ${lang} ${k}`, v]);
    for (const m of read('schemas/codegraph.schema.json').matchAll(/"(?:markdownD|d)escription": "((?:[^"\\]|\\.)*)"/g)) out.push(['schemas/codegraph.schema.json', m[1]]);
    for (const f of ['README.md', 'README.ko.md', 'examples/README.md', 'examples/README.ko.md']) for (const p of paragraphs(read(f))) out.push([f, p]);
    return out;
  }

  // (with two families there is nothing to leave out: the test speaks from the third on)
  it('a text about more than one family of languages names them all', () => {
    const some = texts().filter(([, text]) => ![0, 1, ALL_FAMILIES.length].includes(families(text).length));
    assert.deepEqual(some.map(([where, text]) => `${where}: ${text}`), [], 'the languages it leaves out');
    // the ones a new language has to be written into are found: the description in the Marketplace, the README's first lines
    const all = new Set(texts().filter(([, text]) => families(text).length === ALL_FAMILIES.length).map(([where]) => where));
    for (const where of ['package.nls.json description', 'package.nls.ko.json description', 'README.md', 'README.ko.md']) assert.ok(all.has(where), where);
  });

  it('every language has its row in the table of what works, and its badge', () => {
    for (const f of ['README.md', 'README.ko.md']) {
      const text = read(f);
      // `C++`, `Python 3.8+`
      const badges = [...text.matchAll(/ alt="([^"]+)"/g)].map((m) => m[1]);
      for (const lang of ALL_LANGS) {
        const { name } = LANGS[lang];
        assert.ok(text.includes(`| **${name}**`), `${f}: a row for ${name}`);
        assert.ok(badges.some((b) => b === name || b.startsWith(`${name} `)), `${f}: a badge for ${name}`);
      }
    }
  });
});
