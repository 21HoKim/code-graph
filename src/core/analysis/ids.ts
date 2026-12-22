/**
 * Ids of a graph's entities. An id is the same in every analysis of the same code, so what is remembered by it (a hook,
 * a hidden block, what changed since a git version) is found again. It starts with the family of languages the entity
 * belongs to, so two families never share one.
 *
 * A name that means something in its file only has the file's path in its id. Ids are made here and follow a renamed
 * file here (`movedId`); no other place takes one apart: what an id stands for is in its entity.
 */
import type { Family } from '../../shared/langs';

/** Something known by its qualified name in the whole program: `cc:net::Router::route`. */
export const nameId = (family: Family, name: string): string => `${family}:${name}`;

/** A namespace: `cc:ns:net`. */
export const namespaceId = (family: Family, name: string): string => `${family}:ns:${name}`;

/** A name or id that only its file sees, or the one of several (`nth`) that is in that file: `cc:work@src/a.c`. */
export const inFile = (name: string, path: string, nth = 0): string => `${name}@${path}${nth ? '#' + nth : ''}`;

/** A folder that is a package: `py:pkg:app/net`. */
export const packageId = (family: Family, dir: string): string => `${family}:pkg:${dir}`;

/** A file that is a module: `py:mod:app/net/router.py`. */
export const moduleId = (family: Family, path: string): string => `${family}:mod:${path}`;

/** Something in a file that is a module, by its key there: `py:app/net/router.py:Router.route`. */
export const memberId = (family: Family, path: string, key: string): string => `${family}:${path}:${key}`;

/** What can stand after a path in the forms above. */
const AFTER_PATH: ReadonlySet<string | undefined> = new Set([undefined, ':', '@', '(', '#']);

/** The id once the file `from` is called `to`: an id without that file stays as it is. */
export function movedId(id: string, from: string, to: string): string {
  let out = '';
  let done = 0;
  for (let at = id.indexOf(from); at > 0; at = id.indexOf(from, at + 1)) {
    if (at < done || (id[at - 1] !== ':' && id[at - 1] !== '@') || !AFTER_PATH.has(id[at + from.length])) continue;
    out += id.slice(done, at) + to;
    done = at + from.length;
  }
  return out + id.slice(done);
}
