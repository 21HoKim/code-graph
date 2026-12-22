/**
 * The documents (`*.md`) and the forms for issues and pull requests (.github/):
 *   - a link to a file of the repository, or to a heading, leads somewhere
 *   - a document and its Korean version (`*.ko.md`) have the same sections, tables and commands, so that a change of one
 *     that is not in the other shows
 *   - the issue forms offer every language CodeGraph reads
 * The words of the Korean documents are checked in strings.test.ts.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { ALL_LANGS, LANGS } from '../src/shared/langs';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const FORMS = '.github/ISSUE_TEMPLATE';

/** The documents of the repository, by their path from its root. */
function documents(rel = ''): string[] {
  return fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }).flatMap((e) => {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (!e.isDirectory()) return e.name.endsWith('.md') ? [child] : [];
    return ['node_modules', 'out', 'out-test', 'dist', '.git'].includes(e.name) ? [] : documents(child);
  });
}

/** A document taken apart: its text without the code blocks, and each block's lines, a comment at the end left out. */
function parts(text: string): { prose: string[]; code: string[] } {
  const prose: string[] = [];
  const code: string[] = [];
  let fence = '';
  for (const line of text.split('\n')) {
    const mark = /^ *(`{3,})/.exec(line)?.[1] ?? '';
    if (fence) {
      if (mark.length >= fence.length && line.trim() === mark) fence = '';
      else code.push(line.trimEnd());
    } else if (mark) fence = mark;
    else prose.push(line);
  }
  return { prose, code };
}

/** The anchors GitHub gives a document's headings: small letters, no signs, a dash for each space, numbered when repeated. */
function anchors(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of parts(text).prose) {
    const title = /^#+ (.+)$/.exec(line)?.[1];
    if (!title) continue;
    const slug = title
      .replace(/\[([^[\]]*)\]\([^()]*\)/g, '$1')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-');
    let name = slug;
    for (let n = 1; out.has(name); n++) name = `${slug}-${n}`;
    out.add(name);
  }
  return out;
}

/** What is wrong with a link written in the document `from`; undefined when it leads somewhere, or out of the repository. */
function broken(from: string, target: string): string | undefined {
  // the forms are shown outside the repository's files, so they link to it by its address
  const inside = target.replace(/^https:\/\/github\.com\/21HoKim\/code-graph\/blob\/main\//, '/');
  if (/^[a-z][a-z+.-]*:/i.test(inside)) return undefined;
  const [file, anchor] = inside.split('#');
  const at = !file ? from : file.startsWith('/') ? file.slice(1) : path.posix.join(path.posix.dirname(from), decodeURIComponent(file));
  if (!fs.existsSync(path.join(ROOT, at))) return `${from}: ${target} (no such file)`;
  if (anchor && at.endsWith('.md') && !anchors(read(at)).has(decodeURIComponent(anchor))) return `${from}: ${target} (no such heading)`;
  return undefined;
}

/** The links of a document: `[text](target)`, `src="target"`, `href="target"`, outside code. */
function links(text: string): string[] {
  const prose = parts(text).prose.join('\n').replace(/`[^`\n]*`/g, '');
  return [...prose.matchAll(/\]\(([^()\s]+)\)|\b(?:src|href)="([^"]+)"/g)].map((m) => m[1] ?? m[2]);
}

describe('the documents', () => {
  const all = documents();

  it('link to files and headings that are there', () => {
    assert.ok(all.includes('README.md') && all.includes('CONTRIBUTING.ko.md'), all.join(', '));
    assert.deepEqual(all.flatMap((f) => links(read(f)).flatMap((l) => broken(f, l) ?? [])), []);
  });

  it('tells a link that leads nowhere', () => {
    assert.ok(broken('README.md', 'docs/NOTHING.md'));
    assert.ok(broken('README.md', 'CONTRIBUTING.md#nothing'));
    assert.equal(broken('docs/GUIDE.md', '../CONTRIBUTING.md#issues'), undefined);
    assert.deepEqual([...anchors('# A & B\n## `x.json`\n## 실행 & 추적\n```\n# no heading\n```\n# A & B')], ['a--b', 'xjson', '실행--추적', 'a--b-1']);
  });

  it('CONTRIBUTING.md and CONTRIBUTING.ko.md: the same sections, tables, lists and commands', () => {
    /** Headings, table rows and list items by their depth, in order: `## `, `| `, `  - `. */
    const outline = (text: string) => parts(text).prose.flatMap((l) => /^(?:#+ |\| | *- |\d+\. )/.exec(l)?.[0] ?? []);
    /** The commands of the code blocks, without the comments, which are translated. */
    const commands = (text: string) =>
      parts(text)
        .code.map((l) => l.replace(/(?:^|(?<!\s)\s+)# .*/, ''))
        .filter((l) => /^ *(?:\.\/|\(cd|[A-Z_]+=|id=|(?:npm|npx|node|git|gh|code) )/.test(l));
    const [en, ko] = ['CONTRIBUTING.md', 'CONTRIBUTING.ko.md'].map(read);
    assert.ok(commands(en).length > 20, 'the commands found');
    assert.deepEqual(outline(ko), outline(en));
    assert.deepEqual(commands(ko), commands(en));
  });
});

describe('the forms for issues and pull requests', () => {
  const forms = fs.readdirSync(path.join(ROOT, FORMS)).map((f) => `${FORMS}/${f}`);

  it('link to files and headings that are there', () => {
    const urls = (text: string) => [...text.matchAll(/https:\/\/github\.com\/21HoKim\/code-graph\/blob\/main\/[^\s)]+/g)].map((m) => m[0]);
    assert.ok(forms.flatMap((f) => urls(read(f))).length > 0, 'links found');
    assert.deepEqual(forms.flatMap((f) => urls(read(f)).flatMap((l) => broken(f, l) ?? [])), []);
  });

  it('offer every language CodeGraph reads', () => {
    const names = ALL_LANGS.map((l) => LANGS[l].name);
    const asking = forms.filter((f) => read(f).includes('Language of the code'));
    assert.ok(asking.length > 0, 'a form that asks for the language');
    for (const f of asking) {
      const [, field] = read(f).split('Language of the code');
      const options = /\n {6}options:\n((?: {8}- .+\n)+)/.exec(field)?.[1] ?? '';
      assert.deepEqual([...options.matchAll(/- (.+)/g)].map((m) => m[1]).sort(), [...names].sort(), f);
    }
  });
});
