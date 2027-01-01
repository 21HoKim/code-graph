/**
 * The places in the code that can hold a handle (a socket, a connection, an open file), each as one key across the
 * workspace: a parameter, a local, a member of a class, a variable of a file or module, what a function returns.
 */
import type { SockRef } from '../model';
import type { Program, Site } from './program';

export type PlaceKind = 'param' | 'local' | 'member' | 'global' | 'result';

const LETTER: Readonly<Record<PlaceKind, string>> = { param: 'P', local: 'L', member: 'M', global: 'G', result: 'R' };
const KIND = new Map(Object.entries(LETTER).map(([kind, letter]) => [letter, kind as PlaceKind]));

export interface Place {
  kind: PlaceKind;
  /** The function, the class (a member) or the file (a global) it belongs to. */
  owner: string;
  /** A parameter's number, a name; a member's path. */
  name: string;
}

export function place(kind: PlaceKind, owner: string, name: string | number = ''): string {
  return `${LETTER[kind]}|${owner}|${name}`;
}

export function readPlace(key: string): Place {
  const end = key.lastIndexOf('|');
  return { kind: KIND.get(key[0])!, owner: key.slice(2, end), name: key.slice(end + 1) };
}

/** The place that code names in a function. */
export function placeOf(program: Program, r: SockRef, at: Pick<Site, 'f' | 'fn'>): string | undefined {
  if (r.param !== undefined) return place('param', at.fn.id, r.param);
  if (r.local !== undefined) return place('local', at.fn.id, r.local);
  if (r.returned) return place('result', at.fn.id);
  if (r.global !== undefined) return place('global', at.f.path, r.global);
  if (r.self?.length) {
    const cls = program.classOf(at.fn);
    return cls ? place('member', cls.id, r.self.join('.')) : place('global', at.f.path, r.self.join('.'));
  }
  return undefined;
}
