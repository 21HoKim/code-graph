/**
 * Change impact: what changed since a git version, entity by entity (changes.ts), and how far it reaches
 * (impact.ts) — in every language, on small throwaway repositories.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AnalysisSession, walk } from '../src/core/analysis/analyze';
import { normalize, readChanges } from '../src/core/analysis/changes';
import { computeImpact, impactChain, whatIfRemoved, type ChangeSet, type Impact } from '../src/core/analysis/impact';
import type { CodeGraph } from '../src/core/analysis/model';
import { ParsePool } from '../src/core/analysis/pool';

const WASM = path.join(__dirname, '..', 'dist', 'wasm');

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8' });
}

/** A repository with `files` committed. */
function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-impact-'));
  write(dir, files);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

/** Writes files (null: deletes the file). */
function write(dir: string, files: Record<string, string | null>): void {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    if (text === null) fs.rmSync(p, { force: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
  }
}

async function changes(dir: string, o: { base?: string; mergeBase?: boolean } = {}): Promise<{ graph: CodeGraph; cs: ChangeSet; imp: Impact }> {
  const pool = new ParsePool(WASM, undefined, 0);
  const session = new AnalysisSession(dir, pool);
  const graph = await session.analyze(walk(dir).files);
  const cs = await readChanges({ root: dir, session, pool, graph, ...o });
  pool.dispose();
  return { graph, cs, imp: computeImpact(graph, cs) };
}

const kinds = (cs: ChangeSet) => Object.fromEntries(cs.changes.map((c) => [c.qname, c.kind]));
const reach = (imp: Impact, g: CodeGraph) =>
  Object.fromEntries([...imp.reached].map(([id, r]) => [g.entities.find((e) => e.id === id)?.qname ?? id, `${r.level} ${r.dist}`]));

describe('change impact', () => {
  it('C++: a rewritten body reaches every caller up to main; comments and layout do not count', async () => {
    const dir = repo({
      'proto.hpp': '#pragma once\nint parse(const char* s);\nint checksum(int a);\n',
      'proto.cpp': '#include "proto.hpp"\nint parse(const char* s) { return s[0]; }\nint checksum(int a) { return a * 31; }\n',
      'router.cpp':
        '#include "proto.hpp"\nint route(const char* s) { return parse(s) + checksum(1); }\nint dispatch(const char* s) { return route(s); }\nint main() { return dispatch("x"); }\n',
    });
    write(dir, {
      'proto.cpp':
        '#include "proto.hpp"\nint parse(const char* s) { return s[1]; }\n// the checksum of one value\nint checksum(int   a)\n{\n  return a * 31;  /* prime */\n}\n',
    });
    const { graph, cs, imp } = await changes(dir);
    assert.deepEqual(kinds(cs), { parse: 'body' });
    assert.deepEqual(reach(imp, graph), { route: 'behavior 1', dispatch: 'behavior 2', main: 'behavior 3' });
    assert.deepEqual(imp.entries, ['cc:main']);
    assert.deepEqual(
      impactChain(imp, graph, 'cc:main').map((s) => s.node),
      ['cc:main', 'cc:dispatch', 'cc:route', 'cc:parse'],
    );
  });

  it('C++: a new signature cuts the callers left as they were; a caller changed with it is taken as adapted', async () => {
    const dir = repo({
      'scale.hpp': '#pragma once\nint scale(int v);\n',
      'scale.cpp': '#include "scale.hpp"\nint scale(int v) { return v * 2; }\n',
      'use.cpp':
        '#include "scale.hpp"\nint twice() { return scale(2); }\nint thrice() { return scale(3); }\nint total() { return twice() + thrice(); }\nint main() { return total(); }\n',
    });
    write(dir, {
      'scale.hpp': '#pragma once\nint scale(int v, int factor);\n',
      'scale.cpp': '#include "scale.hpp"\nint scale(int v, int factor) { return v * factor; }\n',
      'use.cpp':
        '#include "scale.hpp"\nint twice() { return scale(2); }\nint thrice() { return scale(3, 3); }\nint total() { return twice() + thrice(); }\nint main() { return total(); }\n',
    });
    const { graph, cs, imp } = await changes(dir);
    const sig = cs.changes.find((c) => c.qname === 'scale')!;
    assert.equal(sig.kind, 'signature');
    assert.equal(sig.before, 'scale(int) → int');
    assert.equal(sig.after, 'scale(int, int) → int');
    assert.equal(kinds(cs).thrice, 'body');
    const r = reach(imp, graph);
    assert.equal(r.twice, 'cut 1');
    assert.equal(r.total, 'risk 2');
    assert.equal(r.main, 'risk 3');
    assert.equal(r.thrice, undefined, 'changed itself');
    const cutWires = graph.relations.filter((x) => imp.cut.has(x.id)).map((x) => `${x.from} → ${x.to}`);
    assert.deepEqual(cutWires, ['cc:twice → cc:scale']);
  });

  it('C++: a removed function cuts its callers, as the base version had them; overrides of a removed method too', async () => {
    const dir = repo({
      'shape.hpp':
        '#pragma once\nstruct Shape { virtual double area() const; virtual double scale(double k) const; };\nstruct Square : Shape { double area() const override; double scale(double k) const override; };\n',
      'shape.cpp':
        '#include "shape.hpp"\ndouble Shape::area() const { return 0; }\ndouble Shape::scale(double k) const { return k; }\ndouble Square::area() const { return 1; }\ndouble Square::scale(double k) const { return k * k; }\n',
      'main.cpp': '#include "shape.hpp"\ndouble report(const Shape& s) { return s.area(); }\nint main() { Square q; return (int)report(q); }\n',
    });
    write(dir, {
      'shape.hpp': '#pragma once\nstruct Shape { virtual double area() const; };\nstruct Square : Shape { double area() const override; double scale(double k) const; };\n',
      'shape.cpp': '#include "shape.hpp"\ndouble Shape::area() const { return 0; }\ndouble Square::area() const { return 1; }\ndouble Square::scale(double k) const { return k * k; }\n',
    });
    const { graph, cs, imp } = await changes(dir);
    assert.equal(kinds(cs)['Shape::scale'], 'removed');
    assert.equal(reach(imp, graph)['Square::scale'], 'cut 1', 'no longer overrides anything');
  });

  it('C: removed, re-signed and rewritten functions; a changed macro in a header reaches the files including it', async () => {
    const dir = repo({
      'util.h': '#ifndef UTIL_H\n#define UTIL_H\n#define LIMIT 8\nint clamp(int v);\nint wrap(int v);\nint spare(int v);\n#endif\n',
      'util.c': '#include "util.h"\nint clamp(int v) { return v > LIMIT ? LIMIT : v; }\nint wrap(int v) { return v % LIMIT; }\nint spare(int v) { return v; }\n',
      'main.c': '#include "util.h"\nint step(int v) { return clamp(v) + wrap(v) + spare(v); }\nint main(void) { return step(3); }\n',
    });
    write(dir, {
      'util.h': '#ifndef UTIL_H\n#define UTIL_H\n#define LIMIT 16\nint clamp(int v, int hi);\nint wrap(int v);\n#endif\n',
      'util.c': '#include "util.h"\nint clamp(int v, int hi) { return v > hi ? hi : v; }\nint wrap(int v) { return (v + 1) % LIMIT; }\n',
    });
    const { graph, cs, imp } = await changes(dir);
    const k = kinds(cs);
    assert.equal(k.clamp, 'signature');
    assert.equal(k.wrap, 'body');
    assert.equal(k.spare, 'removed');
    assert.equal(k['util.h'], 'body', 'the macro');
    const r = reach(imp, graph);
    assert.equal(r.step, 'cut 1');
    assert.equal(r.main, 'risk 2');
    assert.ok(imp.reached.has('f:main.c') && imp.reached.has('f:util.c'), 'files including the header');
    assert.deepEqual(cs.changes.find((c) => c.qname === 'spare')!.callers, ['cc:step'], 'from the base version');
  });

  it('Python: signature, body, removal, docstrings and module code', async () => {
    const dir = repo({
      'app/__init__.py': '',
      'app/conf.py': 'RETRIES = 3\n\ndef limit(n):\n    """How many."""\n    return min(n, RETRIES)\n\ndef unused():\n    return 0\n',
      'app/work.py':
        'from .conf import limit, unused\n\ndef job(n):\n    return limit(n) + unused()\n\ndef batch():\n    return [job(i) for i in range(3)]\n',
      'main.py': 'from app.work import batch\n\nif __name__ == "__main__":\n    print(batch())\n',
    });
    write(dir, {
      'app/conf.py': 'RETRIES = 5\n\ndef limit(n, cap=10):\n    """How many, at most cap."""\n    return min(n, RETRIES, cap)\n',
    });
    const { graph, cs, imp } = await changes(dir);
    const k = kinds(cs);
    assert.equal(k['app.conf.limit'], 'signature');
    assert.equal(k['app.conf.unused'], 'removed');
    assert.equal(k['app.conf'], 'body', 'RETRIES');
    const r = reach(imp, graph);
    assert.equal(r['app.work.job'], 'cut 1');
    assert.equal(r['app.work.batch'], 'risk 2');
    assert.ok(imp.reached.has('f:app/work.py'), 'the module importing it');

    // only the docstring and comments: nothing
    git(dir, 'commit', '-qam', 'next');
    write(dir, { 'app/conf.py': 'RETRIES = 5  # tries\n\ndef limit(n, cap=10):\n    """At most cap, and never more than RETRIES."""\n    return min(n,   RETRIES, cap)\n' });
    assert.deepEqual((await changes(dir)).cs.changes, []);
  });

  it('Python: a renamed file with the same code is no change; a branch is compared with where it left main', async () => {
    const dir = repo({ 'a.py': 'def f():\n    return 1\n\ndef g():\n    return f()\n' });
    git(dir, 'checkout', '-qb', 'topic');
    git(dir, 'mv', 'a.py', 'b.py');
    git(dir, 'commit', '-qm', 'rename');
    write(dir, { 'b.py': 'def f():\n    return 2\n\ndef g():\n    return f()\n', 'c.py': 'from b import g\n\ndef h():\n    return g()\n' });
    git(dir, 'add', 'b.py');
    git(dir, 'commit', '-qm', 'change');
    const { graph, cs, imp } = await changes(dir, { base: 'main', mergeBase: true });
    assert.match(cs.label, /^main \(merge base [0-9a-f]{7}\)$/);
    // b.g: renamed with its file, same code; c.py: not committed, still new
    assert.deepEqual(kinds(cs), { 'b.f': 'body', c: 'added', 'c.h': 'added' });
    assert.equal(reach(imp, graph)['b.g'], 'behavior 1');
  });

  it('part of a workspace analyzed: the files known by their path alone are not compared', async () => {
    const dir = repo({
      'app/run.py': 'from lib.util import helper\n\ndef run():\n    return helper()\n',
      'lib/__init__.py': '',
      'lib/util.py': 'def helper():\n    return 1\n',
      'other/c.py': 'def c():\n    return 0\n',
      'other/d.py': 'def d():\n    return 0\n',
    });
    write(dir, {
      'app/run.py': 'from lib.util import helper\n\ndef run():\n    return helper() + 1\n',
      'lib/util.py': 'def helper(n=1):\n    return n\n',
      'other/c.py': 'def c(x):\n    return x\n',
      'other/d.py': null,
    });
    const pool = new ParsePool(WASM, undefined, 0);
    const session = new AnalysisSession(dir, pool);
    const graph = await session.analyzePartial(walk(dir).files, ['app'], 10);
    const cs = await readChanges({ root: dir, session, pool, graph });
    pool.dispose();
    // the analyzed file and the one it imports (read for it) are compared; nothing of other/ was read
    assert.deepEqual(cs.files.map((f) => f.path).sort(), ['app/run.py', 'lib/util.py']);
    assert.deepEqual(kinds(cs), { 'run.run': 'body', 'lib.util.helper': 'signature' });
  });

  it('a folder of a workspace of several: the changed paths with the folder in front, renames too', async () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-impact-multi-'));
    // the repository is the workspace's folder `app`; the graph names its files `app/…`
    const dir = path.join(top, 'app');
    write(dir, { 'util.py': 'def helper():\n    return 1\n', 'old.py': 'def kept():\n    return 0\n', 'gone.py': 'def gone():\n    return 0\n' });
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'mv', 'old.py', 'moved.py');
    write(dir, { 'util.py': 'def helper(n):\n    return n\n', 'gone.py': null, 'fresh.py': 'def fresh():\n    return 2\n' });
    const pool = new ParsePool(WASM, undefined, 0);
    const session = new AnalysisSession(top, pool);
    const graph = await session.analyze(walk(top).files);
    const cs = await readChanges({ root: dir, prefix: 'app/', session, pool, graph });
    pool.dispose();
    assert.deepEqual(
      cs.files.map((f) => `${f.status} ${f.path}${f.from ? ` from ${f.from}` : ''}`).sort(),
      ['added app/fresh.py', 'deleted app/gone.py', 'modified app/util.py', 'renamed app/moved.py from app/old.py'],
    );
    // the moved file is the same code under its new name: nothing of it changed
    assert.deepEqual(kinds(cs), { fresh: 'added', 'fresh.fresh': 'added', gone: 'removed', 'gone.gone': 'removed', 'util.helper': 'signature' });
  });

  it('what if a block were removed: its users cut, a class with its methods', async () => {
    const dir = repo({
      'q.hpp': '#pragma once\nstruct Queue { void push(int v); int pop(); };\n',
      'q.cpp': '#include "q.hpp"\nvoid Queue::push(int v) {}\nint Queue::pop() { return 0; }\n',
      'main.cpp': '#include "q.hpp"\nint drain(Queue& q) { return q.pop(); }\nint main() { Queue q; q.push(1); return drain(q); }\n',
    });
    const { graph } = await changes(dir);
    const cls = graph.entities.find((e) => e.qname === 'Queue')!;
    const cs = whatIfRemoved(graph, cls.id);
    assert.ok(cs.whatIf);
    assert.deepEqual(cs.changes.map((c) => c.qname).sort(), ['Queue', 'Queue::pop', 'Queue::push']);
    const r = reach(computeImpact(graph, cs), graph);
    assert.equal(r.drain, 'cut 1');
    assert.equal(r.main, 'cut 1');
  });

  it('comments and layout never count; string literals and Python indentation always do', () => {
    assert.equal(normalize('int f( int a ) { /* x */ return a+1; } // y', 'cpp'), normalize('int f(int a)\n{\n  return a + 1;\n}', 'cpp'));
    assert.notEqual(normalize('puts("a  b");', 'c'), normalize('puts("a b");', 'c'));
    assert.notEqual(normalize('puts("a//b");', 'c'), normalize('puts("a");', 'c'));
    const body = (s: string) => normalize(`def f(x):\n${s}`, 'python', 'def');
    assert.equal(body('    """Doc."""\n    return x  # same\n'), body('    return x\n'));
    assert.notEqual(body('    if x:\n        x += 1\n    return x\n'), body('    if x:\n        x += 1\n        return x\n'), 'indentation');
    assert.notEqual(body('    log(\n        "a"\n    )\n'), body('    log(\n        "b"\n    )\n'), 'a string inside a call is code');
    // spaces at the end of a line never count, however many (a long run took quadratic time with /\s+$/)
    assert.equal(body(`    return x${' '.repeat(100_000)}\t\n`), body('    return x\n'));
  });
});
