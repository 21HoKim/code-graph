/**
 * What changed since a git version, function by function: every changed source file is parsed as the base
 * version has it, linked with the rest of the workspace, and its functions, classes, modules and file-level code
 * compared with today's. Comments and layout do not count, nor does a function moved to another file unchanged.
 * Files are compared as saved on disk (the analysis reads the same).
 *
 * The result is a `ChangeSet` (`impact.ts`); how far it reaches is worked out from it by `computeImpact`.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { AnalysisSession } from './analyze';
import type { ChangeSet, ChangedEntity, ChangedFile } from './impact';
import { fileKind, LANGS } from '../../shared/langs';
import type { CodeGraph, Entity, FileFacts, Lang } from './model';
import { isUnder } from './partial';
import type { ParsePool } from './pool';

export interface ChangesInput {
  /** Workspace folder; may be a folder inside the repository. */
  root: string;
  /** What the graph puts before this folder's paths (`app/` for a folder named app in a workspace of several). */
  prefix?: string;
  session: AnalysisSession;
  pool: ParsePool;
  /** Today's graph, from `session`. */
  graph: CodeGraph;
  /** Commit, branch or tag to compare with (default: HEAD, the last commit). */
  base?: string;
  /** Compare with where the current branch left `base` (`git merge-base HEAD base`): what this branch changes. */
  mergeBase?: boolean;
  git?: string;
}

/** Changes of the workspace against `base`, entity by entity. Throws when the folder is not in a git work tree. */
export async function readChanges(o: ChangesInput): Promise<ChangeSet> {
  const git = (args: string[]) => run(o.git ?? 'git', args, o.root);
  if ((await git(['rev-parse', '--is-inside-work-tree'])).trim() !== 'true') throw new Error('not inside a git work tree');
  const asked = o.base?.trim() || 'HEAD';
  let sha: string;
  let label = asked;
  try {
    sha = o.mergeBase ? (await git(['merge-base', 'HEAD', asked])).trim() : (await git(['rev-parse', '--verify', '--quiet', `${asked}^{commit}`])).trim();
  } catch {
    throw new Error(asked === 'HEAD' ? 'the repository has no commit yet' : `no commit "${asked}" in this repository`);
  }
  if (o.mergeBase) label = `${asked} (merge base ${sha.slice(0, 7)})`;

  const pre = o.prefix ?? '';
  const files = await changedFiles(git, sha, pre);
  // part of the workspace analyzed (core/analysis/partial.ts): the files known by their path alone are not compared
  const inWorkspace = new Set(o.graph.files.filter((f) => f.partial !== 'skipped').map((f) => f.path));
  const part = o.graph.partial;
  const wasRead = (p: string) => !part || part.paths.some((q) => isUnder(p, q));
  const relevant = files.filter((f) => fileKind(f.path) && (f.status === 'deleted' ? wasRead(f.path) : inWorkspace.has(f.path)));
  const local = (rel: string) => rel.slice(pre.length);

  // the base version of every changed file it had, parsed as if it were in the workspace today
  const baseText = new Map<string, string>();
  for (const f of relevant) {
    const old = f.status === 'renamed' ? f.from! : f.path;
    if (f.status === 'added') continue;
    const text = await git(['show', `${sha}:./${local(old)}`]).catch(() => undefined);
    if (text !== undefined) baseText.set(old, text);
  }
  const parsed = await o.pool.parse([...baseText].map(([rel, text]) => ({ abs: path.join(o.root, local(rel)), rel, text })));
  const replace = new Map<string, FileFacts | null>();
  for (const f of relevant) if (f.status === 'added' || f.status === 'renamed') replace.set(f.path, null);
  for (const facts of parsed) replace.set(facts.path, facts);
  const before = o.session.linkWith(replace);

  const nowText = (rel: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(o.root, local(rel)), 'utf8');
    } catch {
      return undefined;
    }
  };
  return {
    base: asked,
    label,
    files: relevant,
    changes: compare(before, o.graph, relevant, (rel) => baseText.get(rel), nowText),
  };
}

/**
 * `git diff --name-status` against the base commit plus untracked files, paths relative to the workspace folder with
 * `pre` in front (what the graph puts before the folder's paths, `ChangesInput.prefix`).
 */
async function changedFiles(git: (args: string[]) => Promise<string>, sha: string, pre: string): Promise<ChangedFile[]> {
  const out: ChangedFile[] = [];
  const parts = (await git(['diff', '--name-status', '-z', '-M', '--relative', '--no-ext-diff', sha, '--'])).split('\0');
  for (let i = 0; i < parts.length - 1; ) {
    const st = parts[i++];
    if (!st) continue;
    if (st[0] === 'R' || st[0] === 'C') {
      const from = pre + parts[i++];
      const to = pre + parts[i++];
      out.push(st[0] === 'R' ? { path: to, status: 'renamed', from } : { path: to, status: 'added' });
    } else {
      const p = pre + parts[i++];
      out.push({ path: p, status: st[0] === 'A' ? 'added' : st[0] === 'D' ? 'deleted' : 'modified' });
    }
  }
  for (const p of (await git(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')) if (p) out.push({ path: pre + p, status: 'added' });
  return out;
}

/** Entities of the changed files, before and now: what was added, removed, re-signed or rewritten. */
export function compare(
  before: CodeGraph,
  now: CodeGraph,
  files: ChangedFile[],
  baseText: (rel: string) => string | undefined,
  nowText: (rel: string) => string | undefined,
): ChangedEntity[] {
  const nowFiles = new Set(files.filter((f) => f.status !== 'deleted').map((f) => f.path));
  const baseFiles = new Set(files.filter((f) => f.status !== 'added').map((f) => (f.status === 'renamed' ? f.from! : f.path)));
  const renamed = files.filter((f) => f.status === 'renamed');
  // an id as it reads after the renames (Python ids and file-local C/C++ names carry their file)
  const later = (id: string) => {
    for (const f of renamed) {
      if (id === `py:mod:${f.from}`) return `py:mod:${f.path}`;
      if (id.startsWith(`py:${f.from}:`)) return `py:${f.path}:` + id.slice(f.from!.length + 4);
      if (id.endsWith('@' + f.from)) return id.slice(0, -f.from!.length) + f.path;
    }
    return id;
  };
  const touched = (e: Entity, set: Set<string>) => [e.def, e.decl].some((l) => l && set.has(l.file));
  const kept = (e: Entity) => e.kind !== 'namespace' || e.sub === 'module';
  const all = new Map(before.entities.filter(kept).map((e) => [later(e.id), e]));
  const was = new Map([...all].filter(([, e]) => touched(e, baseFiles)));
  const is = new Map(now.entities.filter((e) => kept(e) && touched(e, nowFiles)).map((e) => [e.id, e]));
  const textCache = new Map<string, string[] | undefined>();
  // a file the change did not touch reads the same in the base version as today
  const lines = (side: 'b' | 'n', rel: string) => {
    const k = side + rel;
    if (!textCache.has(k)) textCache.set(k, (side === 'b' && baseFiles.has(rel) ? baseText(rel) : nowText(rel))?.replace(/\r\n?/g, '\n').split('\n'));
    return textCache.get(k);
  };
  const nowIds = new Set(now.entities.map((e) => e.id));
  // what functions and classes take of a file (definitions and declarations): compared on their own
  const spans = (g: CodeGraph, file: string) =>
    g.entities
      .flatMap((x) => (x.kind === 'function' || x.kind === 'class' ? [x.def, x.decl] : []))
      .filter((l): l is NonNullable<typeof l> => !!l && l.file === file);
  const out: ChangedEntity[] = [];
  const where = (e: Entity) => e.def ?? e.decl!;

  for (const [id, e] of is) {
    const old = all.get(id);
    if (!old) {
      // a module or file that is only new code shows up through its functions; the module itself is new
      out.push({ id, kind: 'added', qname: e.qname, file: where(e).file, line: where(e).line });
      continue;
    }
    if (e.kind === 'function') {
      const a = signature(old);
      const b = signature(e);
      if (a !== b) {
        out.push({ id, kind: 'signature', qname: e.qname, file: where(e).file, line: where(e).line, before: a, after: b });
        continue;
      }
      if (old.def && e.def && code(lines('b', old.def.file), old.def, old.lang) !== code(lines('n', e.def.file), e.def, e.lang)) {
        out.push({ id, kind: 'body', qname: e.qname, file: e.def.file, line: e.def.line });
      }
    } else if (e.kind === 'class') {
      const a = members(old);
      const b = members(e);
      if (a !== b) out.push({ id, kind: 'body', qname: e.qname, file: where(e).file, line: where(e).line, before: a, after: b });
    } else if (e.def) {
      // a Python module: its code outside functions and classes
      if (old.def && outside(lines('b', old.def.file), spans(before, old.def.file), e.lang) !== outside(lines('n', e.def.file), spans(now, e.def.file), e.lang)) {
        out.push({ id, kind: 'body', qname: e.qname, file: e.def.file, line: 1 });
      }
    }
  }
  for (const [id, e] of was) {
    if (is.has(id) || nowIds.has(id)) continue; // still there (perhaps moved to an unchanged file)
    const callers = [
      ...new Set(before.relations.filter((r) => r.to === e.id && r.kind !== 'include' && r.kind !== 'import').map((r) => later(r.from)).filter((c) => nowIds.has(c))),
    ];
    out.push({ id, kind: 'removed', qname: e.qname, file: where(e).file, line: where(e).line, callers });
  }
  // files that are no module, compared above (C, C++): code outside functions and classes (macros, globals, includes)
  const modules = new Set(now.entities.filter((e) => e.sub === 'module').map((e) => where(e).file));
  for (const f of files) {
    const lang = now.files.find((x) => x.path === f.path)?.lang;
    if (f.status === 'deleted' || f.status === 'added' || !lang || modules.has(f.path)) continue;
    const from = f.status === 'renamed' ? f.from! : f.path;
    if (outside(lines('b', from), spans(before, from), lang) !== outside(lines('n', f.path), spans(now, f.path), lang)) {
      out.push({ id: 'f:' + f.path, kind: 'body', qname: f.path, file: f.path, line: 1 });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** What a caller has to match: parameters (with their names where a call can use them) and the return type. */
function signature(e: Entity): string {
  const { named } = LANGS[e.lang].args;
  const params = (e.params ?? []).map((p) => squash([p.type ?? '', named ? (p.name ?? '') : ''].filter(Boolean).join(' '))).join(', ');
  return `${e.name}(${params})${e.returns ? ' → ' + squash(e.returns) : ''}`;
}

function members(e: Entity): string {
  return (e.fields ?? []).map((f) => squash(`${f.type ?? ''} ${f.name ?? ''}`)).join('; ');
}

function squash(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/ ?([*&,<>()[\]:]) ?/g, '$1').trim();
}

/** The code of a definition without comments and layout (Python: without its docstring). */
function code(lines: string[] | undefined, r: { line: number; endLine: number }, lang: Lang): string {
  return lines ? normalize(lines.slice(r.line - 1, r.endLine).join('\n'), lang, 'def') : '';
}

/** The code of a file outside the given ranges (its functions and classes), without comments and layout. */
function outside(lines: string[] | undefined, spans: { line: number; endLine: number }[], lang: Lang): string {
  if (!lines) return '';
  const skip = new Uint8Array(lines.length + 1);
  for (const s of spans) for (let i = s.line; i <= s.endLine && i <= lines.length; i++) skip[i] = 1;
  return normalize(lines.filter((_, i) => !skip[i + 1]).join('\n'), lang, 'module');
}

// \u0000 and \u0001 mark where `normalize` took a string literal out: characters no source text holds
// oxlint-disable-next-line eslint/no-control-regex -- the marks around a literal taken out
const LIT = /\u0000(\d+)\u0001/g;

/**
 * Code as the compiler reads it: comments gone, whitespace squeezed (C/C++: none around punctuation, one space
 * between words; Python: indentation kept, blank lines gone), string literals exactly as written. Python: the
 * docstring — a string standing alone as the first statement of a module (`doc: 'module'`) or right after a
 * `def`/`class` header (`doc: 'def'`) — gone too.
 */
export function normalize(text: string, lang: Lang, doc: 'def' | 'module' | 'none' = 'none'): string {
  const py = lang === 'python';
  const lits: string[] = [];
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (py ? c === '#' : c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (!py && c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      out += text.slice(i, e < 0 ? n : e).includes('\n') ? '\n' : ' ';
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      const close = py && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + close.length;
      while (j < n && !text.startsWith(close, j) && !(close.length === 1 && text[j] === '\n')) j += text[j] === '\\' ? 2 : 1;
      const end = Math.min(n, j + (text.startsWith(close, j) ? close.length : 0));
      out += `\u0000${lits.push(text.slice(i, end)) - 1}\u0001`;
      i = end;
    } else {
      out += c;
      i++;
    }
  }
  const back = (s: string) => s.replace(LIT, (_, k: string) => lits[Number(k)]);
  // oxlint-disable-next-line eslint/no-control-regex -- the marks around a literal taken out (LIT)
  if (!py) return back(out.replace(/\s+/g, ' ').replace(/ ?([^\w\s\u0000\u0001]) ?/g, '$1').trim());
  const rows = out
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .map((l) => {
      const code = l.trimStart();
      return l.slice(0, l.length - code.length) + code.replace(/[ \t]+/g, ' ');
    });
  // the docstring: where the header ends (a line ending in ":" outside brackets), or the module's first statement
  let at = doc === 'module' ? 0 : -1;
  if (doc === 'def') {
    let depth = 0;
    for (let k = 0; k < rows.length; k++) {
      depth += (rows[k].match(/[([{]/g)?.length ?? 0) - (rows[k].match(/[)\]}]/g)?.length ?? 0);
      if (depth <= 0 && rows[k].endsWith(':')) {
        at = k + 1;
        break;
      }
    }
  }
  // oxlint-disable-next-line eslint/no-control-regex -- the marks around a literal taken out (LIT)
  if (at >= 0 && at < rows.length && /^\s*[rRuUbBfF]{0,2}\u0000\d+\u0001$/.test(rows[at])) rows.splice(at, 1);
  return back(rows.join('\n'));
}

function run(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 64 << 20, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}
