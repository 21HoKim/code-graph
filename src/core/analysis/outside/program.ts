/**
 * The linked program as the search for its outside asks about it: who calls whom, which class and which file a function
 * is in, what has a name. Each table is made when it is first asked for, so that a program costs what is looked up in
 * it.
 */
import { push } from '../../../shared/table';
import type { ComposeEnv } from '../../docker/composeenv';
import type { Entity, FileFacts, RawBoundary, Relation } from '../model';

export interface OutsideInput {
  facts: readonly FileFacts[];
  /** The same by path. */
  factsByPath: ReadonlyMap<string, FileFacts>;
  entities: ReadonlyMap<string, Entity>;
  /** An entity's id → what is directly inside it, by name. */
  members: ReadonlyMap<string, ReadonlyMap<string, readonly Entity[]>>;
  /** The entity a function key of a file stands for ('' = the file's own code: a Python module). */
  entityOf: (f: FileFacts, key: string) => Entity | undefined;
  /** Resolved calls, to follow parameters back to their callers and sockets on to their callees. */
  calls: readonly Relation[];
  /** What the workspace's compose services set in the environment (core/docker/composeenv.ts). */
  env?: ComposeEnv;
}

/** A place in the code at the program's edge, in the function it is in. */
export interface Site {
  b: RawBoundary;
  f: FileFacts;
  fn: Entity;
}

/** A call from one function to another, with its place in the order they were linked. */
export interface Calling {
  order: number;
  r: Relation;
}

/** A function's calls, and its own place in the order of first calls. */
interface Called {
  order: number;
  by: Calling[];
}

const NONE: readonly never[] = [];

export class Program {
  private called?: Map<string, Called>;
  private calling?: Map<string, Calling[]>;
  private byName?: Map<string, Entity[]>;
  private callersIn?: Map<string, Entity[]>;
  private constructors = new Map<string, readonly Entity[]>();

  constructor(readonly input: OutsideInput) {}

  entity(id: string): Entity | undefined {
    return this.input.entities.get(id);
  }

  /** Functions and classes of a name, for handlers named by the code. */
  named(name: string): readonly Entity[] {
    if (!this.byName) {
      this.byName = new Map();
      for (const e of this.input.entities.values()) push(this.byName, e.name, e);
    }
    return this.byName.get(name) ?? NONE;
  }

  /** What is directly inside an entity. */
  inside(id: string): Entity[] {
    return [...(this.input.members.get(id)?.values() ?? NONE)].flat();
  }

  /** The innermost class an entity is in. */
  classOf(e: Entity | undefined): Entity | undefined {
    const { entities } = this.input;
    for (let p = e?.parent ? entities.get(e.parent) : undefined; p; p = p.parent ? entities.get(p.parent) : undefined) if (p.kind === 'class') return p;
    return undefined;
  }

  /** The facts of the file an entity is defined in, or else declared in. */
  factsOf(e: Entity): FileFacts | undefined {
    const file = e.def?.file ?? e.decl?.file;
    return file ? this.input.factsByPath.get(file) : undefined;
  }

  /** The calls to a function; for a constructor, those making its class. */
  callsTo(id: string): readonly Calling[] {
    return this.calledFunctions().get(id)?.by ?? NONE;
  }

  /** The place of a function in the order of first calls. */
  orderOf(id: string): number {
    return this.calledFunctions().get(id)?.order ?? -1;
  }

  /** The calls a function makes: plain ones, objects made, threads started. */
  callsBy(id: string): readonly Calling[] {
    return this.callingFunctions().get(id) ?? NONE;
  }

  /** The functions a call reaches: for an object made, its class's constructors. */
  reachedBy(r: Relation): readonly Entity[] {
    if (r.kind === 'instantiate') return this.constructorsOf(r.to);
    const e = this.entity(r.to);
    return e ? [e] : NONE;
  }

  /** The functions whose innermost class this is: its methods, and what is defined inside them. */
  methodsOf(cls: string): Entity[] {
    const out: Entity[] = [];
    const todo = [cls];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      for (const e of this.inside(id)) {
        if (e.kind === 'function') out.push(e);
        if (e.kind !== 'class') todo.push(e.id);
      }
    }
    return out;
  }

  /** The functions of a file that call something. */
  callersOf(path: string): readonly Entity[] {
    if (!this.callersIn) {
      this.callersIn = new Map();
      for (const id of this.callingFunctions().keys()) {
        const e = this.entity(id);
        const file = e && (e.def?.file ?? e.decl?.file);
        if (file) push(this.callersIn, file, e);
      }
    }
    return this.callersIn.get(path) ?? NONE;
  }

  private constructorsOf(cls: string): readonly Entity[] {
    let ctors = this.constructors.get(cls);
    if (!ctors) {
      const c = this.entity(cls);
      ctors = c?.kind === 'class' ? this.inside(cls).filter((e) => e.kind === 'function' && (e.sub === 'ctor' || e.name === '__init__' || e.name === c.name)) : NONE;
      this.constructors.set(cls, ctors);
    }
    return ctors;
  }

  private calledFunctions(): Map<string, Called> {
    return this.called ?? this.linkCalls().called;
  }

  private callingFunctions(): Map<string, Calling[]> {
    return this.calling ?? this.linkCalls().calling;
  }

  private linkCalls(): { called: Map<string, Called>; calling: Map<string, Calling[]> } {
    const called = (this.called = new Map<string, Called>());
    const calling = (this.calling = new Map<string, Calling[]>());
    const reach = (to: string, call: Calling) => {
      const c = called.get(to);
      if (c) c.by.push(call);
      else called.set(to, { order: called.size, by: [call] });
    };
    this.input.calls.forEach((r, order) => {
      if (r.kind !== 'call' && r.kind !== 'spawn' && r.kind !== 'instantiate') return;
      const call = { order, r };
      push(calling, r.from, call);
      if (r.kind !== 'instantiate') reach(r.to, call);
      // `Peer(host)`: its constructor's caller
      else for (const c of this.constructorsOf(r.to)) reach(c.id, { order, r: { ...r, to: c.id } });
    });
    return { called, calling };
  }
}

/** `peer` of `cfg::peer`, `self.peer`, `link->peer`. */
export const lastName = (name: string): string => name.split(/::|\.|->/).pop()!.trim();
