/**
 * The extension's words in English and Korean (CONTRIBUTING "Contents"): every string in both, with the same
 * placeholders, and the Korean in the formal style (합니다체) throughout.
 *   - package.nls.json, package.nls.ko.json: what package.json shows through `%key%` (commands, settings, views)
 *   - l10n/bundle.l10n.ko.json: the Korean of every `vscode.l10n.t('…')` message of the extension
 *   - src/webview/i18n.ts: the circuit view's strings
 *   - the Korean documents (`*.ko.md`)
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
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
