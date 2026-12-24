/** One of several things of one name, for a place it is written at (core/analysis/link/namesakes.ts, paths.ts). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Entity, Loc } from '../src/core/analysis/model';
import { Namesakes } from '../src/core/analysis/link/namesakes';
import { dirOf, Nearest, stemOf } from '../src/core/analysis/link/paths';

const at = (file: string): Loc => ({ file, line: 1, endLine: 1 });
const entity = (id: number, qname: string, def?: string, decl?: string, params = 0): Entity => ({
  id: `cc:${id}`,
  kind: 'function',
  name: qname.split('::').pop()!,
  qname,
  lang: 'cpp',
  ...(def ? { def: at(def) } : {}),
  ...(decl ? { decl: at(decl) } : {}),
  params: Array.from({ length: params }, (_, i) => ({ name: `p${i}` })),
});

describe('one of several things of one name', () => {
  it('the nearest: of the file, then of its header or source, then of a file it includes, then of its folder, then the first', () => {
    const all = ['z/other.cpp', 'net/log.cpp', 'net/peer.h', 'lib/util.h', 'net/peer.cpp'].map((f, i) => entity(i, 'send', f));
    const nearest = (from: string, known: string[], of = all) => new Namesakes(of).nearest(from, new Set(known)).def!.file;
    assert.equal(nearest('net/peer.cpp', ['net/peer.h', 'lib/util.h']), 'net/peer.cpp');
    assert.equal(nearest('src/peer.cpp', ['lib/util.h']), 'net/peer.h', 'a file of its name, the first of two');
    assert.equal(nearest('net/main.cpp', ['lib/util.h']), 'lib/util.h');
    assert.equal(nearest('net/main.cpp', []), 'net/log.cpp');
    assert.equal(nearest('main.cpp', []), 'z/other.cpp');
  });

  it('a name of many is looked up, and found as if it had been searched for', () => {
    // few folders and names of files, so that much is nearly as near
    let seed = 1;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const path = () => `${['', 'net/', 'net/tcp/', 'app/'][next(4)]}${['peer', 'main', 'util', `f${next(30)}`][next(4)]}.${['h', 'cpp'][next(2)]}`;
    /** Every one compared: what `nearest` says it does. */
    const searched = (all: readonly Entity[], from: string, known: ReadonlySet<string>): Entity => {
      const points = (e: Entity): number => {
        const [def, decl] = [e.def?.file ?? e.decl!.file, e.decl?.file];
        const some = (is: (f: string) => boolean) => is(def) || (decl !== undefined && is(decl));
        return (some((f) => f === from) ? 8 : 0) + (some((f) => stemOf(f) === stemOf(from)) ? 4 : 0) + (some((f) => known.has(f)) ? 3 : 0) + (dirOf(def) === dirOf(from) ? 1 : 0);
      };
      return all.reduce((best, e) => (points(e) > points(best) ? e : best));
    };
    for (let round = 0; round < 500; round++) {
      const all = Array.from({ length: 1 + next(60) }, (_, i) => (next(3) ? entity(i, 'send', path(), next(2) ? path() : undefined, next(3)) : entity(i, 'send', undefined, path(), next(3))));
      const named = new Namesakes(all);
      // a file includes the same whenever it is asked for
      const includes = new Map<string, Set<string>>();
      for (let k = 0; k < 20; k++) {
        const from = path();
        const known = includes.get(from) ?? new Set(Array.from({ length: next(6) }, path));
        includes.set(from, known);
        assert.equal(named.nearest(from, known).id, searched(all, from, known).id, `${from}, which includes ${[...known].join(', ')}`);
        const args = next(5);
        const taking = all.filter((e) => e.params!.length === args);
        assert.deepEqual(named.taking(args).all, taking.length ? taking : all);
      }
    }
  });

  it('one of the files of a name: that whose path begins most like the one that includes or imports it, the first of equals', () => {
    const files = ['b/util.h', 'app/one/util.h', 'app/two/util.h', 'app/two/deep/util.h', 'a/util.h'];
    const near = new Nearest(files, (p) => p);
    assert.equal(near.to('app/two/main.c'), 'app/two/util.h');
    assert.equal(near.to('app/two/deep/main.c'), 'app/two/deep/util.h');
    assert.equal(near.to('app/three/main.c'), 'app/two/util.h', '`app/t` in common');
    assert.equal(near.to('main.c'), 'b/util.h', 'nothing in common: the first');
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const path = () => Array.from({ length: next(4) }, () => ['a', 'ab', 'b', 'net', 'n'][next(5)] + '/').join('') + 'util.h';
    const inCommon = (a: string, b: string): number => (a && a[0] === b[0] ? 1 + inCommon(a.slice(1), b.slice(1)) : 0);
    for (let round = 0; round < 500; round++) {
      const all = Array.from({ length: 1 + next(30) }, path).map((p, i) => ({ p, i }));
      const looked = new Nearest(all, (x) => x.p);
      for (let k = 0; k < 10; k++) {
        const from = path();
        assert.equal(looked.to(from).i, all.reduce((best, x) => (inCommon(x.p, from) > inCommon(best.p, from) ? x : best)).i, from);
      }
    }
  });

  it('those a written name can mean, and those of some files, one added later among them', () => {
    const named = new Namesakes(['Router', 'net::Router', 'app::net::Router', 'subnet::Router'].map((q, i) => entity(i, q, `${i}.cpp`, i % 2 ? 'all.h' : undefined)));
    const found = (list: readonly Entity[]) => list.map((e) => e.qname);
    assert.deepEqual(found(named.under('net::Router').all), ['net::Router', 'app::net::Router']);
    assert.deepEqual(found(named.within(new Set(['3.cpp', 'all.h', '0.cpp', 'none.cpp', 'no.h']))), ['Router', 'net::Router', 'subnet::Router']);
    named.add(entity(9, 'lib::net::Router', 'all.h'));
    assert.deepEqual(found(named.under('net::Router').all), ['net::Router', 'app::net::Router', 'lib::net::Router']);
    assert.deepEqual(found(named.within(new Set(['all.h']))), ['net::Router', 'subnet::Router', 'lib::net::Router']);
  });
});
