/**
 * Macros in C and C++ declarations, read past.
 *
 *     class EXPORT Shape { … };           static int __init setup(void) { … }
 *     int total_ GUARDED_BY(mu_);         void add(int n) REQUIRES(mu_) { … }
 *
 * The preprocessor puts an attribute, a keyword or nothing in the place of such a word; a compiler never sees it. A
 * grammar reads the file as it is written: it takes the word for the type or the name, and the class, function or
 * member it stands at is lost, or goes by the macro's name.
 *
 * A declaration has one type and declares one name, so a word more than that is a macro. Which one it is, is decided
 * for each declaration where the parse failed (`macrosOf`): of all ways to pick the type and the name, the one whose
 * other words look like macros, and whose picked ones do not (`macroLike`). Those others become spaces, as
 * newer-syntax.ts does with what a grammar cannot read. A word that does not look like a macro is taken out in one
 * place alone, before a keyword of the type, where no other word can stand (`local int n;`): `int x y;` stays the
 * error it is.
 */
import type { Node } from 'web-tree-sitter';
import { pieces, spaces } from '../../source/lexical';
import type { Edit, Failed, NewerSyntax } from './newer-syntax';

/** The words of a language that a declaration is written with, as far as its grammar reads them. */
interface Words {
  /** Qualifiers, storage classes and attributes: neither the type nor the name. */
  spec: ReadonlySet<string>;
  /** Keywords that are a type or a part of one. */
  types: ReadonlySet<string>;
  /** Keywords that no type and no name can be. */
  others: ReadonlySet<string>;
  /** Names may be `ns::Shape<int>::area`, `~Shape`, `operator==`; a class has access specifiers and its own name for constructors. */
  classes: boolean;
  /** The grammar reads a macro that is given a type, `EXPORT(int) f(void);`. */
  macroTypes: boolean;
}

const list = (s: string): string[] => s.trim().split(/\s+/);

const C_SPEC = list(`
  static extern inline const volatile register typedef restrict thread_local constexpr alignas noreturn
  _Thread_local _Noreturn _Atomic _Alignas __thread __inline __inline__ __forceinline __restrict __restrict__ __extension__
  __attribute__ __attribute __declspec __based asm __asm __asm__
  __cdecl __clrcall __stdcall __fastcall __thiscall __vectorcall`);
const C_TYPES = list(`
  void char short int long float double signed unsigned bool auto _Bool _Complex __complex__ __auto_type
  __int8 __int16 __int32 __int64 __int128 typeof typeof_unqual __typeof __typeof__ _BitInt`);
const C_OTHERS = list('return if else for while do switch case default goto break continue sizeof _Static_assert static_assert _Generic');

const C: Words = { spec: new Set(C_SPEC), types: new Set(C_TYPES), others: new Set(C_OTHERS), classes: false, macroTypes: true };
const CPP: Words = {
  spec: new Set([...C_SPEC, ...list('virtual explicit friend mutable typename consteval constinit noexcept throw')]),
  types: new Set([...C_TYPES, ...list('decltype wchar_t char8_t char16_t char32_t')]),
  others: new Set([...C_OTHERS, ...list('new delete try catch co_return co_yield co_await requires concept using template namespace public protected private')]),
  classes: true,
  macroTypes: false,
};

const TAGS: ReadonlySet<string> = new Set(['struct', 'class', 'union', 'enum']);
const ACCESS: ReadonlySet<string> = new Set(['public', 'protected', 'private']);
/** Words of `spec` and `types` that a group in parentheses belongs to. */
const TAKES_GROUP: ReadonlySet<string> = new Set(
  list('alignas _Alignas _Atomic __attribute__ __attribute __declspec __based asm __asm __asm__ noexcept throw explicit decltype typeof typeof_unqual __typeof __typeof__ _BitInt'),
);

/** A word, bracket, sign or literal of the code, or a preprocessor line as a whole. */
interface Token {
  kind: 'word' | 'mark' | 'literal' | 'line';
  text: string;
  from: number;
  to: number;
}

const TOKEN = /[A-Za-z_$][\w$]*|\.?\d[\w.']*|::|->|&&|\S/g;

/** The code of `text` without its comments. */
function tokens({ text, lang }: Failed): Token[] {
  const out: Token[] = [];
  let at = 0; // the end of the last preprocessor line: what stands in it is not code
  for (const p of pieces(text, lang)) {
    if (p.kind === 'comment' || p.to <= at) continue;
    if (p.kind === 'text') {
      out.push({ kind: 'literal', text: '""', from: p.from, to: p.to });
      continue;
    }
    TOKEN.lastIndex = Math.max(p.from, at);
    for (let m = TOKEN.exec(text); m && m.index < p.to; m = TOKEN.exec(text)) {
      const from = m.index;
      if (m[0] === '#' && startsLine(text, from)) {
        at = lineEnd(text, from);
        out.push({ kind: 'line', text: /\w+/.exec(text.slice(from, from + 40))?.[0] ?? '', from, to: at });
        TOKEN.lastIndex = at;
      } else out.push({ kind: /^[A-Za-z_$]/.test(m[0]) ? 'word' : /^\.?\d/.test(m[0]) ? 'literal' : 'mark', text: m[0], from, to: from + m[0].length });
    }
  }
  return out;
}

function startsLine(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i--;
  return i < 0 || text[i] === '\n';
}

/** The end of the preprocessor line at `at`, with the lines a `\` adds to it. */
function lineEnd(text: string, at: number): number {
  for (let i = text.indexOf('\n', at); i >= 0; i = text.indexOf('\n', i + 1)) if (text[i - 1] !== '\\' && text.slice(i - 2, i) !== '\\\r') return i;
  return text.length;
}

const CLOSES: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

/** For each opening bracket the index of the one that closes it, -1 for none; of an #if chain, the first branch's count. */
function closers(toks: readonly Token[]): Int32Array {
  interface Open {
    at: number;
    below: Open | undefined;
  }
  const out = new Int32Array(toks.length).fill(-1);
  const chains: { before: Open | undefined; first?: { after: Open | undefined } }[] = [];
  let top: Open | undefined;
  toks.forEach((t, i) => {
    if (t.kind === 'line') {
      const chain = chains.at(-1);
      if (t.text.startsWith('if')) chains.push({ before: top });
      else if (t.text.startsWith('el') && chain) {
        chain.first ??= { after: top };
        top = chain.before;
      } else if (t.text === 'endif' && chain) {
        if (chain.first) top = chain.first.after;
        chains.pop();
      }
    } else if (t.kind !== 'mark') return;
    else if (t.text === '(' || t.text === '[' || t.text === '{') top = { at: i, below: top };
    else if (t.text in CLOSES) {
      let open = top;
      // a `}` ends what was left open inside its braces; a `)` out of place ends nothing
      while (open && toks[open.at].text !== CLOSES[t.text] && t.text === '}') open = open.below;
      if (!open || toks[open.at].text !== CLOSES[t.text]) return;
      out[open.at] = i;
      top = open.below;
    }
  });
  return out;
}

/** Part of a declaration: tokens `from` up to `to`. */
interface Item {
  kind: 'spec' | 'type' | 'tag' | 'name' | 'pointer' | 'array' | 'group';
  from: number;
  to: number;
  /** Of a name: how much it looks like a macro, 0 for not at all. */
  macro: number;
  /** Of a name: the tokens in the parentheses behind it. */
  args?: readonly [number, number];
  /** Of a name: declared without a type, as constructors, destructors and conversions are. */
  bare?: boolean;
  /** Of a name: ends in template arguments. */
  template?: boolean;
  /** Of a name: made by a macro of several words, `NAME(ztrsv, ZTRSV)(int n)`; the parameters are in the group behind it. */
  made?: boolean;
  /** Of a name or a group: the macro around the parameters behind it (`int f OF((int a));`), its first token and its last. */
  around?: readonly [number, number];
}

/** Where a declaration's items stand. */
interface Where {
  /** The type stands before them: `int a, *b;`. */
  typed?: boolean;
  /** Something must be declared, or may be (`struct s;`, a parameter). */
  name: 'must' | 'may';
  /** Among statements, where a call can stand before a type. */
  code?: boolean;
  parameter?: boolean;
}

/** A way to read the items of a declaration, and what speaks against it. */
interface Reading {
  macros: Item[];
  type?: Item;
  name?: Item;
  cost: number;
}

/** What braces hold: declarations (a file, a namespace), a class's members, enumerators, statements or values. */
interface Scope {
  kind: 'names' | 'class' | 'enum' | 'code';
  /** The token that closes it. */
  end: number;
  /** Of a class: its name. */
  name?: string;
  /** Of a class: `typedef` stands before it, so what follows it is a name it goes by. */
  typedef?: boolean;
}

/** A declaration as far as its `;`, its body or the next preprocessor line. */
interface Head {
  from: number;
  to: number;
  /** What ends it: `;`, `{`, `}`, `#` for a preprocessor line, '' at the end of the file. */
  by: string;
  scope: Scope;
  /** The class it goes on after (`struct {…} __packed name;`). */
  after?: Scope;
}

class Reader {
  /** Tokens of macros, from one up to another. */
  readonly found: [number, number][] = [];
  private readonly toks: readonly Token[];
  private readonly ends: Int32Array;
  private readonly defined: ReadonlyMap<string, number>;

  constructor(
    f: Failed,
    private readonly words: Words,
  ) {
    this.toks = tokens(f);
    this.ends = closers(this.toks);
    this.defined = definedMacros(f.text);
    this.walk(failedSpans(f));
  }

  edits(text: string): Edit[] {
    return this.found.map(([a, b]) => {
      const start = this.toks[a].from;
      const end = this.toks[b - 1].to;
      return { start, end, to: spaces(text.slice(start, end)) };
    });
  }

  /** Each declaration of the file in turn; those at a place where the parse failed are read. */
  private walk(failed: readonly (readonly [number, number])[]): void {
    const { toks, ends } = this;
    const scopes: Scope[] = [{ kind: 'names', end: toks.length }];
    let after: Scope | undefined;
    let from = 0;
    let span = 0;
    for (let i = 0; i <= toks.length; i++) {
      const t = i < toks.length ? toks[i] : undefined;
      if (t?.kind === 'mark' && (t.text === '(' || t.text === '[')) {
        if (ends[i] < 0) from = i + 1;
        else i = ends[i];
        continue;
      }
      const by = !t ? '' : t.kind === 'line' ? '#' : t.kind === 'mark' ? t.text : undefined;
      if (by !== '' && by !== '#' && by !== ';' && by !== '{' && by !== '}') continue;
      const head: Head = { from, to: i, by, scope: scopes.at(-1)!, after };
      if (from < i) {
        while (span < failed.length && failed[span][1] <= toks[from].from) span++;
        if (span < failed.length && failed[span][0] < (t ?? toks[i - 1]).to) this.read(head);
      }
      after = undefined;
      if (by === '{' && ends[i] > 0) scopes.push({ ...this.scopeOf(head), end: ends[i] });
      while (scopes.length > 1 && scopes.at(-1)!.end <= i) {
        const s = scopes.pop()!;
        if (s.kind === 'class' || s.kind === 'enum') after = s;
      }
      from = i + 1;
    }
  }

  /** What the braces after `h` hold. */
  private scopeOf(h: Head): Omit<Scope, 'end'> {
    if (h.scope.kind === 'code') return { kind: 'code' };
    let typedef = false;
    for (let i = h.from; i < h.to; i++) {
      const t = this.toks[i];
      if (t.text === 'typedef') typedef = true;
      else if (t.text === '=' || t.text === '(') break;
      else if (this.words.classes && t.text === 'template' && this.toks[i + 1]?.text === '<') i = Math.max(i, this.angle(i + 1, h.to));
      else if (this.words.classes && t.text === 'namespace') return { kind: 'names' };
      else if (t.text === 'extern' && this.toks[i + 1]?.kind === 'literal' && i + 2 === h.to) return { kind: 'names' };
      else if (t.text === 'enum') return { kind: 'enum', typedef };
      else if (TAGS.has(t.text)) {
        const { items } = this.items(i + 1, h.to, h.scope);
        const name = this.classMacros(items)?.name;
        // `struct point make(void) {` is a function, `struct {` a class without a name
        return name || !items.length ? { kind: 'class', name: name && this.toks[name.from].text, typedef } : { kind: 'code' };
      }
    }
    return { kind: 'code' };
  }

  private read(h: Head): void {
    if (h.scope.kind === 'enum') {
      for (const [a, b] of this.commas(h.from, h.to)) this.takeAfterFirst(this.items(a, b, h.scope).items);
      return;
    }
    if (h.after) {
      this.declarators(h.from, h, h.after.typedef ? 'must' : 'may');
      return;
    }
    let from = h.from;
    for (;;) {
      const { items, next } = this.items(from, h.to, h.scope);
      const stop = next < h.to ? this.toks[next].text : '';
      const alone = items.length > 0 && items.every((x) => x.macro > 0);
      if (stop && this.words.others.has(stop)) {
        // `QT_BEGIN_NAMESPACE namespace a {`, `Q_OBJECT public:`: nothing but macros can stand before these
        if (alone && h.scope.kind !== 'code' && !LONE_STATEMENT.has(stop)) this.take(items);
        else if (items.length) return;
        if (stop === 'template' && this.toks[next + 1]?.text === '<') from = this.angle(next + 1, h.to) + 1;
        else if (ACCESS.has(stop)) from = this.access(next + 1, h.to);
        else {
          if (stop === 'namespace') this.takeAfterFirst(this.items(next + 1, h.to, h.scope).items);
          return;
        }
        if (from <= next) return;
        continue;
      }
      if (stop === ':' && h.scope.kind === 'class' && items.length === 1 && next === from + 1 && this.section(from)) {
        this.found.push([from, next + 1]); // `Q_SIGNALS:` is an access specifier of its own
        from = next + 1;
        continue;
      }
      if (h.scope.kind !== 'code' && alone && h.by !== ';' && h.by !== '{') {
        this.take(items); // lines of macros up to the end of the file, the class or a preprocessor line
        return;
      }
      this.declaration(items, next, h);
      return;
    }
  }

  /** After `public`: the `:`, with a macro before it left out (`public Q_SLOTS:`); 0 when there is none. */
  private access(i: number, end: number): number {
    const word = this.toks[i];
    if (word?.kind === 'word' && this.toks[i + 1]?.text === ':' && this.section(i)) this.found.push([i++, i]);
    return i < end && this.toks[i].text === ':' ? i + 1 : 0;
  }

  /** `Q_SIGNALS`, and the words Qt writes as if they were keywords. */
  private section(i: number): boolean {
    const { text } = this.toks[i];
    return text === 'signals' || text === 'slots' || this.macroLike(text) > 0;
  }

  private declaration(items: readonly Item[], next: number, h: Head): void {
    const tag = items.findIndex((x) => x.kind === 'tag');
    const stop = next < h.to ? this.toks[next].text : h.by;
    if (h.by === '{' && tag >= 0 && (stop === '{' || stop === ':')) {
      const cls = this.classMacros(items.slice(tag + 1));
      if (cls) {
        this.take([...items.slice(0, tag).filter((x) => x.macro > 0), ...cls.macros]);
        return;
      }
    }
    const code = h.scope.kind === 'code';
    // `struct s;` declares a type alone, `unsigned : 3;` leaves room; what a preprocessor line cuts off goes on behind it
    const nameless = tag >= 0 || stop === ':' || h.by === '#' || h.by === '}' || h.by === '';
    const best = this.macrosOf(items, { name: nameless ? 'may' : 'must', code });
    // nothing but macros: `Q_OBJECT Q_DISABLE_COPY(A);`
    if (!code && h.by === ';' && stop === ';' && items.length > 1 && items.every((x) => x.macro > 0) && (best?.cost ?? Infinity) > MACROS_ALONE) {
      this.take(items);
      return;
    }
    if (!best) {
      // `SYSCALL_DEFINE2(read, int, fd) {`: a macro that writes the function's head, its arguments may be parameters
      if (items.length === 1 && items[0].args && h.by === '{' && !code) this.parameters(items[0].args, h.scope);
      return;
    }
    this.take(best.macros);
    for (const { around } of items) if (around) this.found.push([around[0], around[0] + 2], [around[1], around[1] + 1]); // `OF(` and `)`
    if (best.type?.args) this.typeInMacro(best.type, !!best.name?.args);
    if (best.name?.args) this.parameters(best.name.args, h.scope);
    if (best.name?.kind === 'group') this.around(best.name, h.scope);
    if (stop === ',') this.declarators(next + 1, h, 'must');
  }

  /**
   * A macro in the place of the type: `EXPORT(int) f(void);` is an `int`, `LIST_ENTRY(node) next;` a type of the macro's own.
   * `passed`: the type of a result or a parameter, where the first kind is the common one.
   */
  private typeInMacro(type: Item, passed: boolean): void {
    const [from, to] = type.args!;
    const given = [...this.commas(from, to)];
    const one = given.length === 1 && given[0][0] < given[0][1];
    if (this.words.macroTypes && one) return;
    if (one && !makesType(this.toks[type.from].text) && (passed || this.declares([from, to]))) this.found.push([from - 2, from], [to, to + 1]);
    else this.found.push([from - 1, to + 1]);
  }

  /** The parentheses around a name: `int (CALLBACK *fn)(int);`, a calling convention before the `*`; `int (area)(T *a);`, where they say nothing. */
  private around({ from, to }: Item, scope: Scope): void {
    if (to - from === 3) {
      if (this.toks[from + 1].kind === 'word') this.found.push([from, from + 1], [to - 1, to]); // (`void (*)(int)` has no name)
      return;
    }
    const { items } = this.items(from + 1, to - 1, scope);
    const pointer = items.findIndex((x) => x.kind === 'pointer');
    if (pointer > 0 && items.slice(0, pointer).every((x) => x.macro > 0 || x.kind === 'spec')) this.take(items.slice(0, pointer).filter((x) => x.macro > 0));
  }

  /** `a GUARDED_BY(mu), *b;`: names declared one after the other, the type before them. */
  private declarators(from: number, h: Head, name: 'must' | 'may'): void {
    for (const [a, b] of this.commas(from, h.to)) {
      const best = this.macrosOf(this.items(a, b, h.scope).items, { typed: true, name, code: h.scope.kind === 'code' });
      if (best) this.take(best.macros);
      if (best?.name?.kind === 'group') this.around(best.name, h.scope);
    }
  }

  private parameters([from, to]: readonly [number, number], scope: Scope): void {
    for (const [a, b] of this.commas(from, to)) {
      const best = this.macrosOf(this.items(a, b, scope).items, { name: 'may', parameter: true });
      if (best) this.take(best.macros);
      if (best?.type?.args) this.typeInMacro(best.type, true);
      if (best?.name?.kind === 'group') this.around(best.name, scope);
    }
  }

  private take(items: readonly Item[]): void {
    for (const x of items) this.found.push([x.from, x.to]);
  }

  /** `A DEPRECATED = 1`, `namespace std VISIBLE {`: one name, macros after it. */
  private takeAfterFirst(items: readonly Item[]): void {
    const rest = items.slice(1);
    if (items[0]?.kind === 'name' && rest.every((x) => x.macro > 0 || x.kind === 'spec')) this.take(rest.filter((x) => x.kind === 'name'));
  }

  /** The words between `class` and the body or the base classes: one is the name, the one that looks least like a macro. */
  private classMacros(items: readonly Item[]): { name: Item; macros: Item[] } | undefined {
    const names = items.filter((x) => x.kind === 'name');
    if (names.length === 0 || items.some((x) => x.kind !== 'name' && x.kind !== 'spec')) return undefined;
    let name: Item | undefined;
    for (const x of names) if (!x.args && (!name || x.macro <= name.macro)) name = x; // of equals the last: macros stand in front
    const macros = names.filter((x) => x !== name);
    return name && macros.every((x) => x.macro > 0) ? { name, macros } : undefined;
  }

  /**
   * The items that are macros, by the best way to pick the declaration's type and name; undefined when there is none.
   */
  private macrosOf(items: readonly Item[], o: Where): Reading | undefined {
    const firstType = items.findIndex((x) => x.kind === 'type');
    const tag = items.findIndex((x) => x.kind === 'tag');
    let best: Reading | undefined;
    for (let t = -1; t < items.length; t++) {
      if (o.typed ? t >= 0 : firstType >= 0 ? t !== firstType : tag >= 0 && t <= tag) continue;
      if (t >= 0 && firstType < 0 && items[t].kind !== 'name') continue;
      for (let d = t + 1; d <= items.length; d++) {
        const name = d < items.length ? items[d] : undefined;
        if (name && name.kind !== 'name' && name.kind !== 'group') continue;
        if (t < 0 && !o.typed && !name?.bare) continue;
        if (!name && o.name === 'must') continue;
        const cost = this.cost(items, t, d, o) + (name ? 0 : NAMELESS);
        if (cost < (best?.cost ?? Infinity)) best = { macros: items.filter((x, i) => x.kind === 'name' && i !== t && i !== d), type: items[t], name, cost };
      }
    }
    return best;
  }

  /** How badly `items` read with item `t` as the type and `d` as the name; Infinity when they cannot be read so. */
  private cost(items: readonly Item[], t: number, d: number, { typed, code, parameter }: Where): number {
    let cost = 0;
    let called = false; // the name has a parameter list
    let plain = false; // one of the macros does not look like one
    const keyword = items.findIndex((x) => x.kind === 'type' || x.kind === 'tag');
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (i === t) {
        // `EXPORT_API(int) f(void)`: a macro given the type; `TAILQ_HEAD(, node) all`: one that makes a type of what it is given
        if (x.args) cost += code || d === items.length ? Infinity : this.declares(x.args) || x.args[1] - x.args[0] === 1 ? 1 : VALUES;
        cost += x.macro;
      } else if (i === d) {
        called = !!x.args || x.kind === 'group';
        if (x.kind === 'group') {
          // `int (*fn)(int)`, `int (area)(int)`
          if (items[i + 1]?.kind !== 'group' || [...this.commas(x.from + 1, x.to - 1)].length !== 1) return Infinity;
        } else if (x.template && !x.args) return Infinity;
        else if (!parameter || !this.aroundName(x)) cost += x.macro + (x.args && !x.bare && x.args[0] < x.args[1] && !this.declares(x.args) ? VALUES : 0);
      } else if (x.kind === 'pointer') {
        if (i < t || i > d) return Infinity;
      } else if (x.kind === 'type') {
        if (i > d) return Infinity;
      } else if (x.kind === 'array') {
        if (i < d && d < items.length) return Infinity;
      } else if (x.kind === 'group') {
        if (i !== d + 1 || !(items[d].kind === 'group' || items[d].made)) return Infinity;
      } else if (x.kind === 'name') {
        if (!x.macro) {
          // `local int n;`: a name before the type's keyword can only be a macro, whatever it looks like; two are a
          // declaration without its `;` (`count_t n  int area(int w);`)
          if (plain || typed || code || parameter || x.args || x.template || i >= keyword) return Infinity;
          plain = true;
          cost += PLAIN;
        }
        cost += FEWER;
        if (!x.args) continue;
        const declares = this.declares(x.args);
        if (i < d && (code || (declares && t >= 0 && i > t))) return Infinity;
        if (x.args[0] === x.args[1]) cost += called || i < t ? 0 : 1;
        else if (declares) cost += PARAMETERS;
      }
    }
    return cost;
  }

  /** `UNUSED(argc)` in `int UNUSED(argc)`: a macro around the name of a parameter, which the extractor takes out of it. */
  private aroundName({ macro, args }: Item): boolean {
    return macro > 0 && !!args && args[1] - args[0] === 1 && this.toks[args[0]].kind === 'word';
  }

  /** What stands in the parentheses declares parameters: `(void)`, `(const Shape &s)`, `(size_t n)`; `(mu_)`, `(1, 2)` do not. */
  private declares([from, to]: readonly [number, number]): boolean {
    for (const [a, b] of this.commas(from, to)) {
      const { items, next } = this.items(a, b, OUTSIDE);
      if (items.some((x) => x.kind === 'type' || x.kind === 'tag' || (x.kind === 'spec' && this.toks[x.from].text === 'const'))) return true;
      const first = items.findIndex((x) => x.kind === 'name');
      if (first < 0) continue;
      const then = items[first + 1];
      if (then && first === 0 && (then.kind === 'name' || (then.kind === 'pointer' && next === b))) return true;
      if (items.length === 1 && next === b && TYPE_NAME.test(this.toks[items[0].to - 1].text)) return true;
    }
    return false;
  }

  /** `from` up to `to`, split at its commas. */
  private *commas(from: number, to: number): Generator<[number, number]> {
    let start = from;
    for (let i = from; i < to; i++) {
      const { text } = this.toks[i];
      if (text === ',') {
        yield [start, i];
        start = i + 1;
      } else if ((text === '(' || text === '[' || text === '{') && this.ends[i] > 0) i = this.ends[i];
      else if (text === '<' && this.words.classes) i = Math.max(i, this.angle(i, to));
    }
    if (start < to) yield [start, to];
  }

  /** The parts of a declaration from token `i` on, as far as they can be parts of one; `next` is the token after them. */
  private items(i: number, end: number, scope: Scope): { items: Item[]; next: number } {
    const { toks, ends, words } = this;
    const items: Item[] = [];
    while (i < end) {
      const { kind, text } = toks[i];
      const from = i;
      if (text === '(' || text === '[') {
        if (ends[i] < 0 || ends[i] >= end) break;
        i = ends[i] + 1;
        const last = items.at(-1);
        if (text === '[') items.push({ kind: toks[from + 1].text === '[' ? 'spec' : 'array', from, to: i, macro: 0 });
        else {
          if (last?.args) {
            if ([...this.commas(...last.args)].length > 1) last.made = last.bare = true;
            else items.push(nameApart(last));
          }
          items.push({ kind: 'group', from, to: i, macro: 0 });
        }
      } else if (text === '*' || text === '&' || text === '&&') items.push({ kind: 'pointer', from, to: ++i, macro: 0 });
      else if (kind === 'literal' && toks[i - 1]?.text === 'extern') i++;
      else if ((kind !== 'word' && text !== '::' && text !== '~') || words.others.has(text)) break;
      else if (words.spec.has(text) || words.types.has(text) || (items.at(-1)?.kind === 'name' && words.classes && (text === 'final' || text === 'override'))) {
        i++;
        if (TAKES_GROUP.has(text) && toks[i]?.text === '(' && ends[i] > 0 && ends[i] < end) i = ends[i] + 1;
        items.push({ kind: words.types.has(text) ? 'type' : 'spec', from, to: i, macro: 0 });
      } else if (TAGS.has(text) && (words.classes || text !== 'class')) {
        i++;
        if (text === 'enum' && (toks[i]?.text === 'class' || toks[i]?.text === 'struct')) i++;
        items.push({ kind: 'tag', from, to: i, macro: 0 });
      } else {
        const x = this.name(i, end, scope);
        if (!x) break;
        items.push(x);
        i = x.to;
        this.parametersInMacro(items);
      }
    }
    return { items, next: i };
  }

  /** `int f OF((int a));`, `int (*fn) PARAMS((int a));`: the last item is a macro that is given the parameter list of the one before. */
  private parametersInMacro(items: Item[]): void {
    const [f, macro] = items.slice(-2);
    if (!macro?.args || (f.kind !== 'name' && f.kind !== 'group')) return;
    const [open, close] = [macro.args[0], macro.args[1] - 1];
    if (this.toks[open].text !== '(' || this.ends[open] !== close || !this.declares([open + 1, close])) return;
    const around = [macro.from, macro.to - 1] as const;
    if (f.kind === 'name' && !f.args) Object.assign(f, { args: [open + 1, close], to: macro.to, around });
    else if (f.kind === 'group' || this.toks[f.args![0]].text === '*') {
      if (f.kind === 'name') items.splice(-1, 0, nameApart(f));
      items.push({ kind: 'group', from: open, to: close + 1, macro: 0, around });
    } else return;
    items.splice(items.indexOf(macro), 1);
  }

  /** The name at token `i`, with the parentheses behind it; undefined when it is none. */
  private name(i: number, end: number, scope: Scope): Item | undefined {
    const { toks, ends, words } = this;
    const from = i;
    let bare = false;
    let template = false;
    let last = '';
    if (words.classes && toks[i].text === '::') i++;
    for (; ; i++) {
      if (i >= end) return undefined;
      const { kind, text } = toks[i];
      template = false;
      if (words.classes && text === '~' && toks[i + 1]?.kind === 'word') {
        bare = true;
        i += 2;
        break;
      }
      if (words.classes && text === 'operator') {
        const sign = i + 1;
        i = toks[sign]?.text === '(' ? ends[sign] + 1 : sign;
        while (i < end && toks[i].text !== '(') i++;
        // `operator bool()`: a conversion's type is its name
        bare = toks[sign]?.kind === 'word' && toks[sign].text !== 'new' && toks[sign].text !== 'delete';
        break;
      }
      if (kind !== 'word') return undefined;
      bare = last === text;
      last = text;
      i++;
      if (!words.classes) break;
      if (toks[i]?.text === '<') {
        const close = this.angle(i, end);
        if (close > 0) {
          template = true;
          i = close + 1;
        }
      }
      if (i >= end || toks[i].text !== '::') break;
      if (toks[i + 1]?.text === '*') return { kind: 'pointer', from, to: i + 2, macro: 0 }; // `int Shape::*`
    }
    const args = i < end && toks[i].text === '(' && ends[i] > 0 && ends[i] < end ? ([i + 1, ends[i]] as const) : undefined;
    bare ||= !!scope.name && last === scope.name && !!args;
    return { kind: 'name', from, to: args ? args[1] + 1 : i, macro: i === from + 1 ? this.macroLike(toks[from].text) : 0, args, bare, template };
  }

  /** The `>` that closes the `<` at token `i`; -1 when none does before `end`. */
  private angle(i: number, end: number): number {
    let depth = 0;
    for (let k = i; k < end; k++) {
      const { text } = this.toks[k];
      if (text === '(' || text === '[' || text === '{') {
        if (this.ends[k] < 0) return -1;
        k = this.ends[k];
      } else if (text === '<') depth++;
      else if (text === '>' && --depth === 0) return k;
    }
    return -1;
  }

  /** How much a word looks like a macro that stands for an attribute, a keyword or nothing; 0: not at all. */
  private macroLike(word: string): number {
    const known = this.defined.get(word);
    if (known !== undefined) return known;
    if (KNOWN_MACROS.has(word) || ANNOTATION.test(word)) return 3;
    // (one or two capitals are a template parameter's name)
    if (/^_*[A-Z][A-Z\d_]*$/.test(word)) return ATTRIBUTE_WORD.test(word) ? 3 : word.length > 2 ? 1 : 0;
    return word.startsWith('__') && !TYPE_NAME.test(word) ? 2 : 0;
  }
}

/** `Shape (*make)(int)`: the first parentheses hold the name, they are not the parameters of `Shape`. */
function nameApart(type: Item): Item {
  const from = type.args![0] - 1;
  const group: Item = { kind: 'group', from, to: type.to, macro: 0 };
  type.to = from;
  type.args = undefined;
  return group;
}

/** Parentheses are read the same whatever scope they stand in. */
const OUTSIDE: Scope = { kind: 'names', end: 0 };

// What the ways to read a declaration are weighed with; what a picked word looks like (`macroLike`, 0 to 4) counts too.
/** Of two ways with the same words, the one that takes fewer for macros. */
const FEWER = 0.1;
/** A macro that is written as any other name. */
const PLAIN = 1;
/** A parameter list, or a type, that holds values, as `GUARDED_BY(mu_)` does. */
const VALUES = 2;
/** Nothing declared: `struct s;`, a parameter without a name. More than what a type in capitals costs (`HANDLE file`). */
const NAMELESS = 2;
/** A macro given what looks like parameters. */
const PARAMETERS = 3;
/** Every word of a declaration a macro. */
const MACROS_ALONE = 5;

/** Statements that a call without a `;` before them is a statement of its own to. */
const LONE_STATEMENT: ReadonlySet<string> = new Set(['static_assert', '_Static_assert', 'requires', 'concept']);

/** Words written in small letters that code bases use as attributes: the kernel's, and the ones C and Clang define. */
const KNOWN_MACROS: ReadonlySet<string> = new Set(list('asmlinkage fastcall noinline noinline_for_stack noinstr notrace nokprobe_inline _Nullable _Nonnull _Null_unspecified'));

/** The end of a macro's name that tells an attribute, a keyword or a calling convention from a type in capitals (`HANDLE`). */
const ATTRIBUTE_WORD =
  /(?:API|ABI|EXPORT|IMPORT|EXTERN|PUBLIC|LOCAL|INLINE|CONSTEXPR|CONST|CALL|CALLBACK|CALLTYPE|DECL|DECLSPEC|APIENTRY|NAMESPACE|DEPRECATED|NODISCARD|NORETURN|NOEXCEPT|NOTHROW|UNUSED|(?:^|_)(?:IN|OUT|INOUT|FAR|OPTIONAL|INVOKABLE))(?:_\w+)?$/;

/** `_In_`, `_Out_writes_(n)`, `_Must_inspect_result_`: the annotations of Windows headers. */
const ANNOTATION = /^_[A-Z]\w*_$/;

/** Whether a macro makes a type of the one it is given, by its name: `STACK_OF(X509) *chain`; `EXPORT(int) f(void)` does not. */
export function makesType(macro: string): boolean {
  return macro.endsWith('_OF');
}

/** `__u32`, `__le16`, `size_t`, `__m128i`: types by their name. */
const TYPE_NAME = /_t$|_list$|^_*(?:u|s|le|be|int|uint|float|m)\d\w*$/;

const DEFINE = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)\b(\([^()\n]*\))?(.*)$/gm;
/** What a macro that stands in a declaration is defined as: nothing, an attribute, a keyword. */
const ATTRIBUTE = /^(?:$|\/[/*]|\[\[|(?:__attribute(?:__)?|__declspec|__pragma|_Pragma|alignas|_Alignas|throw|noexcept)\b|(?:extern|static|inline|__inline|__inline__|__forceinline|const|constexpr|volatile|virtual|explicit|override|final|register|restrict|__restrict|__restrict__|__cdecl|__stdcall|__fastcall|__thiscall|__vectorcall)\b)/;
/** Nothing but the names of other macros. */
const OTHER_MACROS = /^[A-Z_][A-Z\d_]*(?:\s+[A-Z_][A-Z\d_]*)*$/;

/** Each `#define` of a file, with the lines a `\` adds to it. */
function* defines(text: string): Generator<{ name: string; params: boolean; body: string }> {
  for (const m of text.matchAll(DEFINE)) {
    let body = m[3].trim();
    for (let at = m.index + m[0].length; body.endsWith('\\') && at < text.length; ) {
      const end = text.indexOf('\n', at + 1);
      body = `${body.slice(0, -1)} ${text.slice(at, end < 0 ? undefined : end).trim()}`.trim();
      at = end < 0 ? text.length : end;
    }
    yield { name: m[1], params: !!m[2], body };
  }
}

/** The macros the file defines, with how much each looks like one that stands in a declaration. */
function definedMacros(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const { name, params, body } of defines(text)) {
    // defined twice, for two systems: an attribute on one is an attribute
    if (ATTRIBUTE.test(body)) out.set(name, 4);
    else if (!out.has(name) && !OTHER_MACROS.test(body)) out.set(name, params ? 1 : 0);
  }
  return out;
}

/** The macros a file defines as an attribute, a keyword, nothing or other macros, with that; a name can come more than once. */
export function* attributeMacros(text: string): Generator<[name: string, body: string]> {
  for (const { name, body } of defines(text)) if (ATTRIBUTE.test(body) || OTHER_MACROS.test(body)) yield [name, body];
}

/** The text of the lines where the parse failed, in order. */
function failedSpans(f: Failed): [number, number][] {
  return f.rows.map((r) => [f.lineStarts[r], f.lineStarts[r + 1] ?? f.text.length]);
}

/** `class EXPORT Shape {` or `struct EXPORT point {`, read as a function without parameters: no error, and no class. */
const CLASS_HEAD = /\b(?:class|struct|union)\s+[A-Za-z_]\w*\s+[A-Za-z_]\w*\s*\{/;

function classesReadAsFunctions(root: Node, text: string): Node[] {
  if (!CLASS_HEAD.test(text)) return [];
  return root.descendantsOfType('function_definition').filter((n): n is Node => {
    const type = n?.childForFieldName('type');
    return !!type && /^(?:class|struct|union)_specifier$/.test(type.type) && !type.childForFieldName('body') && n!.childForFieldName('declarator')?.type === 'identifier';
  });
}

const NAME_IN_PARENTHESES = /\w[ \t]*\([ \t]*\w+(?:[ \t]*\*[ \t]*\w+)?[ \t]*\)\s*\(/;
const FUNCTION = ['function_declarator', 'abstract_function_declarator'];

/**
 * Functions whose name stands in parentheses, `API int (pop) (stack *s);`, or in a macro, `int NS(pop)(stack *s);`, and
 * parameters like `void (CALLBACK *done)(int)`: read as a function that returns a function, which none can. In C++ also
 * `int (pop)(stack *s);`, read as an expression.
 */
function namesInParentheses(root: Node, text: string): Node[] {
  if (!NAME_IN_PARENTHESES.test(text)) return [];
  const out = root.descendantsOfType(FUNCTION).filter((n): n is Node => FUNCTION.includes(n?.childForFieldName('declarator')?.type ?? ''));
  const visit = (n: Node) => {
    for (const c of n.namedChildren) {
      if (c?.type === 'expression_statement') {
        if (c.namedChild(0)?.childForFieldName('function')?.type === 'call_expression') out.push(c);
      } else if (c?.type === 'namespace_definition' || c?.type === 'linkage_specification' || c?.type === 'declaration_list' || c?.type.startsWith('preproc_if')) visit(c);
    }
  };
  visit(root);
  return out;
}

const BEFORE_ACCESS = /[\w)]\s+(?:public|protected|private)\s*:/;
const ACCESS_LABEL = /\b(?:public|protected|private)(?=\s*:)/g;

/** `Q_OBJECT  public:  Shape(Shape *parent);`: no error when what follows can be the size of a bit field that is named `public`. */
function accessReadAsMembers(root: Node, text: string): Node[] {
  if (!BEFORE_ACCESS.test(text)) return [];
  return Array.from(text.matchAll(ACCESS_LABEL), (m) => root.descendantForIndex(m.index, m.index + m[0].length)).filter((n): n is Node => n?.type === 'field_identifier' && n.parent?.type === 'field_declaration');
}

const macros = (words: Words): NewerSyntax => ({
  name: 'macros in declarations',
  upstream: 'no grammar can read them: what they stand for is known to the preprocessor alone',
  misread: (root, text) => [...classesReadAsFunctions(root, text), ...namesInParentheses(root, text), ...(words.classes ? accessReadAsMembers(root, text) : [])],
  edits: (f) => new Reader(f, words).edits(f.text),
});

export const macrosInC = macros(C);
export const macrosInCpp = macros(CPP);
