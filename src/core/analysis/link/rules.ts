/**
 * What the linker (index.ts) asks of a family of languages: which entities its files make, which files they include or
 * import, and what a name written in them means. Everything else about a link is the same for every language and is in
 * index.ts and draft.ts.
 *
 * A new family of languages: a class with these methods in a file of its own here, listed in index.ts. A language of a
 * family that is here: its files go through the rules of the family; where it differs, its row in shared/langs.ts or a
 * table in the family's file says so.
 */
import type { Confidence, Diagnostic, Entity, FileFacts, RawCall } from '../model';

/** What a written name turned out to mean, and how sure that is. */
export interface Target {
  to: Entity;
  conf: Confidence;
}

export interface FamilyRules {
  /**
   * Adds what its files declare to the draft: namespaces, packages or modules, classes and functions; the files they
   * include or import (`Draft.depend`); names that stand for a class of another file.
   */
  declare(): void;
  /** Adds the files they include or import, and no more than that takes: what partial analysis asks for. */
  dependencies(): void;
  /** The class that a class's base, as written, stands for. */
  base(cls: Entity, written: string, f: FileFacts): Target | undefined;
  /** What a call in `caller` reaches. */
  call(caller: Entity, c: RawCall, f: FileFacts): Target | undefined;
  /** Whether a function or class of its files has this name: a call of it that found none may still be one. */
  has(name: string): boolean;

  /** The entity that a file's code outside functions belongs to: its module. None: such code calls nothing. */
  topLevel?(f: FileFacts): Entity | undefined;
  /** Whether no file but its own sees this entity (C's `static`): a call elsewhere never means it. */
  hidden?(e: Entity): boolean;
  /** Whether the program can start at this entity: `main`, a script. */
  isEntry?(e: Entity): boolean;
  /**
   * Whether what looks like a call is one: C++'s `T x(a)` declares a function where `a` is a type. `unsure`: it is
   * taken for one, but some name in it is not known.
   */
  isCall?(caller: Entity, c: RawCall, f: FileFacts): boolean | 'unsure';
  /** The confidence in a target that needs a look at the whole workspace; undefined: the call is another one after all. */
  confirm?(caller: Entity, c: RawCall, conf: Confidence, f: FileFacts): Confidence | undefined;
  /** The problem with a call that reached nothing, where the language is sure there is one. */
  undeclared?(c: RawCall, f: FileFacts): Diagnostic | undefined;
  /** The problem with a function that cannot run, for one that is called: declared but nowhere defined, a stub. */
  unfinished?(e: Entity): { problem: (caller: string) => Diagnostic; unlessOverridden?: boolean } | undefined;
}
