/**
 * The syntax tree of a file as what reads it walks it (the extractors, the instrumenter): tree-sitter's nodes, each
 * made and asked once.
 *
 * tree-sitter's tree is in WebAssembly's memory. Its own `Node` is a new object every time a node is reached and calls
 * into that memory for every property, and a file is gone over a dozen times, so nine tenths of the time to read one
 * went there. Here a node is made when it is first reached, is the same object from then on, and keeps what it was
 * asked.
 *
 * The names and what they answer are tree-sitter's. A node reads from the tree, which has to be alive (`tree.delete`).
 */
import type { Language, Node, Point, Tree } from 'web-tree-sitter';

/** What a grammar says of its symbols and fields, looked up instead of searched for. */
interface Grammar {
  types: readonly string[];
  /** By symbol: whether its nodes are named (`identifier`) or tokens written as they are (`"("`), which hold nothing. */
  named: readonly boolean[];
  tokens: ReadonlySet<string>;
  fields: ReadonlyMap<string, number>;
}

const grammars = new WeakMap<Language, Grammar>();

function grammarOf(language: Language): Grammar {
  let g = grammars.get(language);
  if (!g) {
    const { types, fields } = language;
    const named = types.map((_, symbol) => language.nodeTypeIsNamed(symbol));
    g = {
      types,
      named,
      tokens: new Set(types.filter((_, symbol) => !named[symbol])),
      fields: new Map(fields.flatMap((name, id) => (name ? [[name, id] as const] : []))),
    };
    grammars.set(language, g);
  }
  return g;
}

/** What all nodes of a file share. */
interface File {
  text: string;
  grammar: Grammar;
}

export class SyntaxNode {
  readonly id: number;
  readonly type: string;
  readonly isNamed: boolean;
  readonly startIndex: number;
  readonly startPosition: Point;
  private all?: readonly SyntaxNode[];
  private named?: readonly SyntaxNode[];
  private byField?: Map<string, SyntaxNode | null>;
  private end?: number;
  private written?: string;
  private failed?: boolean;

  constructor(
    private readonly node: Node,
    private readonly file: File,
    readonly parent: SyntaxNode | null,
  ) {
    const { typeId } = node;
    this.id = node.id;
    // what the parser could not read has a symbol of its own, which no grammar lists
    this.type = file.grammar.types[typeId] ?? 'ERROR';
    this.isNamed = file.grammar.named[typeId] ?? true;
    this.startIndex = node.startIndex;
    this.startPosition = node.startPosition;
  }

  get children(): readonly SyntaxNode[] {
    return (this.all ??= this.made(this.node.children, this.named));
  }

  /** Those that are not tokens. Made without the tokens, which are four of ten nodes and seldom asked for. */
  get namedChildren(): readonly SyntaxNode[] {
    return (this.named ??= this.all?.filter((c) => c.isNamed) ?? this.made(this.node.namedChildren));
  }

  /** `known`: those of `nodes` that were made before, in the same order. */
  private made(nodes: readonly (Node | null)[], known: readonly SyntaxNode[] = []): SyntaxNode[] {
    const out: SyntaxNode[] = [];
    let k = 0;
    for (const n of nodes) if (n) out.push(n.id === known[k]?.id ? known[k++] : new SyntaxNode(n, this.file, this));
    return out;
  }

  get childCount(): number {
    return this.children.length;
  }

  child(i: number): SyntaxNode | null {
    return this.children[i] ?? null;
  }

  namedChild(i: number): SyntaxNode | null {
    return this.namedChildren[i] ?? null;
  }

  childForFieldName(name: string): SyntaxNode | null {
    const known = this.byField?.get(name);
    if (known !== undefined) return known;
    const field = this.file.grammar.fields.get(name);
    const found = field === undefined ? null : this.own(this.node.childForFieldId(field));
    (this.byField ??= new Map()).set(name, found);
    return found;
  }

  childrenForFieldName(name: string): SyntaxNode[] {
    const field = this.file.grammar.fields.get(name);
    if (field === undefined) return [];
    return this.node.childrenForFieldId(field).flatMap((n) => this.own(n) ?? []);
  }

  /** This node and everything in it that is of one of `types`, in the order it is written. */
  descendantsOfType(types: string | readonly string[]): SyntaxNode[] {
    const wanted = new Set(typeof types === 'string' ? [types] : types);
    const within = [...wanted].some((type) => this.file.grammar.tokens.has(type)) ? 'children' : 'namedChildren';
    const out: SyntaxNode[] = [];
    const next: SyntaxNode[] = [this];
    for (let n = next.pop(); n; n = next.pop()) {
      if (wanted.has(n.type)) out.push(n);
      const inside = n[within];
      for (let i = inside.length - 1; i >= 0; i--) next.push(inside[i]);
    }
    return out;
  }

  get endIndex(): number {
    return (this.end ??= this.node.endIndex);
  }

  get endPosition(): Point {
    return this.node.endPosition;
  }

  get text(): string {
    return (this.written ??= this.file.text.slice(this.startIndex, this.endIndex));
  }

  get hasError(): boolean {
    return (this.failed ??= this.node.hasError);
  }

  get isError(): boolean {
    return this.node.isError;
  }

  get isMissing(): boolean {
    return this.node.isMissing;
  }

  toString(): string {
    return this.node.toString();
  }

  /** The node here that tree-sitter's is: a child, or one further in, where a grammar hands a child's field up. */
  private own(node: Node | null): SyntaxNode | null {
    if (!node) return null;
    const { id } = node;
    const child = this.namedChildren.find((c) => c.id === id) ?? this.children.find((c) => c.id === id);
    if (child) return child;
    for (let i = this.children.length - 1; i >= 0; i--) {
      const inside = this.children[i].startIndex <= node.startIndex ? this.children[i].own(node) : null;
      if (inside) return inside;
    }
    return null;
  }
}

/** The root of the tree that `text` was parsed into. */
export function rootOf(tree: Tree, text: string): SyntaxNode {
  return new SyntaxNode(tree.rootNode, { text, grammar: grammarOf(tree.language) }, null);
}
