/**
 * The languages CodeGraph reads, a row each: what the rest of the code has to know to treat a language's files,
 * symbols and runs by its rules. Code asks the row of the thing at hand (a file's language, a function's) and never
 * compares a language's name, so a language added here is right everywhere at once, and what it needs beyond its row
 * the compiler names, table by table (`Record<Lang, …>`, `Record<Family, …>`).
 *
 * Languages whose code calls each other's as its own form a family (C and C++): names are looked up inside it, one
 * tracer records it and one checker checks it.
 *
 * Adding a language: docs/ARCHITECTURE.md § 10. No imports: the extension host, the workers and the webview use it.
 */

/** What a file is to its language: code of its own, code its sources include, or declarations alone. */
export type Role = 'source' | 'header' | 'stub';

export interface FamilyTraits {
  /** The family as its people write it. */
  readonly name: string;
  /**
   * How a trace tells its functions: `numbered` by the table the instrumenter made of the sources, or `named` by
   * records of the trace itself (file, line, name), where the runtime meets them.
   */
  readonly functions: 'numbered' | 'named';
  /** Its programs are built before they run: by the project's own build where CodeGraph reads it, or by `run.build`. */
  readonly built: boolean;
  /** What a compile check counts: translation units, or files. */
  readonly checks: 'units' | 'files';
  /** Text values in a trace: `bare`, or `written` as the language writes them (`'abc'`, `b'abc'`). */
  readonly text: 'bare' | 'written';
  /** A native debugger (LLDB, GDB) can attach to a stopped thread; elsewhere the stop shows the local variables itself. */
  readonly native: boolean;
}

const FAMILY_TABLE = {
  cc: { name: 'C/C++', built: true, checks: 'units', functions: 'numbered', text: 'bare', native: true },
  py: { name: 'Python', built: false, checks: 'files', functions: 'named', text: 'written', native: false },
} as const satisfies Record<string, FamilyTraits>;

export type Family = keyof typeof FAMILY_TABLE;

/** How a language writes its declarations. */
export interface Writing {
  /** A parameter with its type: `int port`, `port: int`. */
  readonly param: (name: string | undefined, type: string | undefined) => string;
  /** A class's member on a line of its own. */
  readonly member: (name: string | undefined, type: string | undefined) => string;
  /** A function's head, each of its `params` on a line of its own. */
  readonly function: (name: string, params: readonly string[], returns: string | undefined) => string;
}

export interface LangTraits {
  /** The language as its people write it. */
  readonly name: string;
  readonly family: Family;
  /**
   * The endings of its files (lower case, without the dot) by what such a file is. The view calls all files of one
   * list by the first (`hpp` for a `.hxx` too).
   */
  readonly files: Readonly<Partial<Record<Role, readonly string[]>>>;
  /**
   * For an ending a row above has too (`.h`): what only this language writes. A file holding none of it is read as
   * the language above, whose files this one reads as well.
   */
  readonly tells?: RegExp;
  /** VS Code's names for the language. */
  readonly editor: readonly string[];
  /** What stands between the parts of a qualified name. */
  readonly separator: '::' | '.';
  /** The object a method runs on; none in a language whose types have no methods. */
  readonly receiver?: {
    readonly name: string;
    /** Its name in a method that runs on the type itself (`@classmethod`). */
    readonly ofType?: string;
    /** Its type, for a method of `cls`. */
    readonly type: (cls: string) => string;
    /** The method has it as its first parameter (`self`), so a trace has it among the arguments. */
    readonly param: boolean;
  };
  /** Arguments a call names or unpacks. */
  readonly args: {
    /** An argument given by its parameter's name (`timeout=2`), the name captured: renaming a parameter then breaks calls. */
    readonly named?: RegExp;
    /** What starts an argument that stands for any number of them (`*rest`). */
    readonly spread?: string;
  };
  readonly returns: {
    /** The type that says nothing comes back. */
    readonly nothing: string;
    /** A function with no return type written may give something back all the same: its `return` statements tell. */
    readonly untyped: boolean;
  };
  readonly writes: Writing;
  /** `#if` picks between branches before the code is read, so all of them read together may be no code at all. */
  readonly conditional: boolean;
  /** Macros can stand for any piece of code: what looks like a syntax error may be none. */
  readonly macros: boolean;
  /**
   * Where the symbols grouping puts a function or class that is in no namespace, type or module: in its file, or in
   * one group for the whole program. None in a language whose files are modules: everything is in one.
   */
  readonly ungrouped?: 'file' | 'program';
  /** A namespace or class can be written in several files, so that grouping by symbols shows more than by files. */
  readonly acrossFiles: boolean;
  /** What a folder and a file are called in code of this language alone. */
  readonly levels?: { readonly dir: 'package'; readonly file: 'module' };
}

const lines = (params: readonly string[], last: string): string => (params.length ? `\n    ${params.join(',\n    ')}${last}\n` : '');

/** The type first: `int port`, `int open(int port)`. */
const TYPE_FIRST: Writing = {
  param: (name, type) => [type, name].filter(Boolean).join(' '),
  member: (name, type) => [type, name].filter(Boolean).join(' ') + ';',
  function: (name, params, returns) => `${returns ? returns + ' ' : ''}${name}(${lines(params, '')})`,
};

const pyVariable = (name: string | undefined, type: string | undefined): string => `${name ?? ''}${type ? ': ' + type : ''}`;

const TABLE = {
  c: {
    name: 'C',
    family: 'cc',
    files: { source: ['c'], header: ['h'] },
    editor: ['c'],
    separator: '::',
    args: {},
    returns: { nothing: 'void', untyped: false },
    writes: TYPE_FIRST,
    conditional: true,
    macros: true,
    ungrouped: 'file',
    acrossFiles: false,
  },
  cpp: {
    name: 'C++',
    family: 'cc',
    files: { source: ['cpp', 'cc', 'cxx', 'c++'], header: ['hpp', 'hh', 'hxx', 'h++', 'ipp', 'inl', 'h'] },
    tells: /\b(class|namespace|template\s*<|public:|private:|protected:|virtual|constexpr|nullptr|typename)\b|::/,
    editor: ['cpp'],
    separator: '::',
    receiver: { name: 'this', type: (cls) => `${cls}*`, param: false },
    args: {},
    returns: { nothing: 'void', untyped: false },
    writes: TYPE_FIRST,
    conditional: true,
    macros: true,
    ungrouped: 'program',
    acrossFiles: true,
  },
  python: {
    name: 'Python',
    family: 'py',
    files: { source: ['py'], stub: ['pyi'] },
    editor: ['python'],
    separator: '.',
    receiver: { name: 'self', ofType: 'cls', type: (cls) => cls, param: true },
    args: { named: /^([A-Za-z_]\w*)\s*=(?!=)\s*/, spread: '*' },
    returns: { nothing: 'None', untyped: true },
    writes: {
      param: pyVariable,
      member: pyVariable,
      function: (name, params, returns) => `def ${name}(${lines(params, ',')})${returns ? ' -> ' + returns : ''}`,
    },
    conditional: false,
    macros: false,
    acrossFiles: false,
    levels: { dir: 'package', file: 'module' },
  },
} as const satisfies Record<string, LangTraits>;

export type Lang = keyof typeof TABLE;
/** The languages of one family: `LangOf<'cc'>` is C and C++. */
export type LangOf<F extends Family> = { [L in Lang]: (typeof TABLE)[L]['family'] extends F ? L : never }[Lang];

export const LANGS: Readonly<Record<Lang, LangTraits>> = TABLE;
export const FAMILIES: Readonly<Record<Family, FamilyTraits>> = FAMILY_TABLE;

/** Every language and every family, in the order of the tables. */
export const ALL_LANGS = Object.keys(TABLE) as readonly Lang[];
export const ALL_FAMILIES = Object.keys(FAMILY_TABLE) as readonly Family[];

/** A language as a record from outside (a trace, a program's message) names it; undefined for any other text. */
export function langNamed(name: unknown): Lang | undefined {
  return ALL_LANGS.find((l) => l === name);
}

export const familyOf = (lang: Lang): Family => LANGS[lang].family;

/** The languages of a family, in the order of the table. */
export function langsOf<F extends Family>(family: F): LangOf<F>[] {
  return ALL_LANGS.filter((l): l is LangOf<F> => LANGS[l].family === family);
}

/** What holds for all languages of a language's family. */
export const familyTraits = (lang: Lang): FamilyTraits => FAMILIES[LANGS[lang].family];

/** Whether code of `a` can call code of `b` by its name. */
export const sameFamily = (a: Lang, b: Lang): boolean => LANGS[a].family === LANGS[b].family;

/** The items of one family's languages, each known to be of one of them. */
export function ofFamily<T extends { lang: Lang }, F extends Family>(items: readonly T[], family: F): (T & { lang: LangOf<F> })[] {
  return items.filter((x): x is T & { lang: LangOf<F> } => LANGS[x.lang].family === family);
}

/** The languages in a sentence of the interface's language: `C, C++ or Python`, `C, C++ 또는 Python`. */
export function languageNames(locale = 'en'): string {
  // (British English writes no comma before the `or`, as the other texts)
  const list = new Intl.ListFormat(locale.toLowerCase().startsWith('ko') ? 'ko' : 'en-GB', { type: 'disjunction' });
  return list.format(ALL_LANGS.map((l) => LANGS[l].name));
}

// ---------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------

export interface FileKind {
  role: Role;
  /** What the view calls such a file: the first ending of its list. */
  tag: string;
  /** The languages whose files end so, in the order of the table. */
  langs: readonly Lang[];
}

const ENDINGS: ReadonlyMap<string, FileKind> = (() => {
  const out = new Map<string, { role: Role; tag: string; langs: Lang[] }>();
  for (const lang of ALL_LANGS) {
    for (const [role, endings] of Object.entries(LANGS[lang].files) as [Role, readonly string[]][]) {
      for (const e of endings) {
        const known = out.get(e);
        if (known) known.langs.push(lang);
        else out.set(e, { role, tag: endings[0], langs: [lang] });
      }
    }
  }
  return out;
})();

/** What a file is by the ending of its name, the longest one a language lists; undefined: no source file. */
export function fileKind(path: string): FileKind | undefined {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase();
  // a name that starts with a dot has no ending there (`.c` is a hidden file, not C)
  for (let i = name.indexOf('.', 1); i > 0; i = name.indexOf('.', i + 1)) {
    const kind = ENDINGS.get(name.slice(i + 1));
    if (kind) return kind;
  }
  return undefined;
}

/** What a file is to its language; undefined: no source file. */
export const roleOf = (path: string): Role | undefined => fileKind(path)?.role;

/**
 * The language a file is written in, by its name and, where several languages share its ending, by its text. Without
 * the text: the last of them, which reads what the others write.
 */
export function languageOf(path: string, text?: string): Lang | undefined {
  const langs = fileKind(path)?.langs;
  if (!langs) return undefined;
  if (text === undefined || langs.length === 1) return langs[langs.length - 1];
  return langs.findLast((l) => LANGS[l].tells?.test(text)) ?? langs[0];
}

/** VS Code's names for every language here. */
export const EDITOR_LANGUAGES: ReadonlySet<string> = new Set(ALL_LANGS.flatMap((l) => LANGS[l].editor));

/** Every ending of a source file, for the globs of the file search and the watcher (`{c,h,cpp,…}`). */
export const SOURCE_ENDINGS: readonly string[] = [...ENDINGS.keys()];
