/**
 * Adding a language: the compiler names every table that needs a row for it, and docs/ARCHITECTURE.md § 10 lists those
 * tables. A pretend language goes into the table of languages of a copy of the sources, once in a family of its own
 * and once in each family there is, and what the compiler then finds missing is compared with the document.
 *
 * One more on the compiler's side: a table the document does not explain yet. One more on the document's: a table that
 * is gone, or one that no longer asks for every language and would leave a new one out without a word.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { ALL_FAMILIES, FAMILIES, type Family } from '../src/shared/langs';

const ROOT = path.resolve(__dirname, '..');
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** The tables of the document: `| `NAME` | `file` | each … | … |`, as `file NAME`, by what they have a row for. */
function documented(): Map<string, string[]> {
  const text = fs.readFileSync(path.join(ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  const out = new Map<string, string[]>();
  for (const [, name, file, each] of text.matchAll(/^\| `(\w+)` \| `((?:src|test)\/[\w./-]+)` \| each ([^|]+?) \|/gm)) out.set(each, [...(out.get(each) ?? []), `${file} ${name}`]);
  return out;
}

/** The sources and their tests with a pretend language in the family `family`, one of its own when none is given. */
function withPretend(family?: Family): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-newlang-'));
  dirs.push(dir);
  // (the tests of the lint rules and of the build use the scripts)
  for (const sub of ['src', 'scripts']) fs.cpSync(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'));
  for (const f of fs.readdirSync(path.join(ROOT, 'test'))) if (f.endsWith('.ts')) fs.copyFileSync(path.join(ROOT, 'test', f), path.join(dir, 'test', f));
  fs.copyFileSync(path.join(ROOT, 'tsconfig.json'), path.join(dir, 'tsconfig.json'));
  // (a junction: Windows makes one without a privilege, and other systems make a link of it)
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const file = path.join(dir, 'src', 'shared', 'langs.ts');
  let text = fs.readFileSync(file, 'utf8');
  /** `const NAME = {…}` with one row more, made of its first: whatever a row has to say, the new one says it. */
  const add = (table: string, type: string, row: string) => {
    const start = `const ${table} = {`;
    const end = `} as const satisfies Record<string, ${type}>;`;
    assert.deepEqual([text.split(start).length, text.split(end).length], [2, 2], `${table} in src/shared/langs.ts`);
    const first = /^ *(\w+):/m.exec(text.slice(text.indexOf(start) + start.length))![1];
    text = text.replace(start, `const ${table}_NOW = {`).replace(end, `${end}\nconst ${table} = { ...${table}_NOW, pretend: { ...${table}_NOW.${first}, ${row} } } as const satisfies Record<string, ${type}>;`);
  };
  if (!family) add('FAMILY_TABLE', 'FamilyTraits', "name: 'Pretend'");
  add('TABLE', 'LangTraits', `name: 'Pretend', family: '${family ?? 'pretend'}', files: { source: ['pretend'] }`);
  fs.writeFileSync(file, text);
  return dir;
}

/** The tables the compiler finds no row for the pretend language in, as `file NAME`; any other error as it is written. */
function missing(dir: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(process.execPath, [TSC, '--noEmit', '--pretty', 'false', '-p', '.'], { cwd: dir, maxBuffer: 1 << 26 }, (_error, stdout, stderr) => {
      const found = new Set<string>(stderr.trim() ? [stderr.trim()] : []);
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim() || /^\s/.test(line)) continue; // the rest of the error above
        const m = /^(.+?)\((\d+),(\d+)\): error TS\d+: Property 'pretend' is missing /.exec(line);
        const at = m && fs.readFileSync(path.join(dir, m[1]), 'utf8').split('\n')[Number(m[2]) - 1].slice(Number(m[3]) - 1);
        const name = at && /^(?:this\.)?(\w+)/.exec(at)?.[1];
        found.add(name ? `${m[1].replaceAll('\\', '/')} ${name}` : line);
      }
      resolve([...found].sort());
    });
  });
}

describe('a language added to src/shared/langs.ts', () => {
  const tables = documented();
  const rowsFor = (...each: string[]) => each.flatMap((e) => tables.get(e) ?? []).sort();
  const cases: [string, Family | undefined, string[]][] = [
    ['of a family of its own', undefined, rowsFor('language', 'family')],
    ...ALL_FAMILIES.map((f): [string, Family, string[]] => [`of the family ${FAMILIES[f].name}`, f, rowsFor('language', `${FAMILIES[f].name} language`)]),
  ];
  for (const [what, family, expected] of cases) {
    it(`${what}: the compiler names the tables docs/ARCHITECTURE.md lists`, async () => {
      assert.ok(expected.length, 'the tables of the document');
      assert.deepEqual(await missing(withPretend(family)), expected);
    });
  }

  it('the document knows each family', () => {
    const each = new Set(['language', 'family', ...ALL_FAMILIES.map((f) => `${FAMILIES[f].name} language`)]);
    assert.deepEqual([...tables.keys()].filter((e) => !each.has(e)), []);
  });
});
