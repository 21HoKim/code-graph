/**
 * codegraph/name-table — a plain object used as a table of names read from data.
 *
 * Defect: `{}` already answers some names. Looking up `constructor`, `toString` or `hasOwnProperty` finds
 * Object.prototype's members, `'constructor' in t` is true, and writing `t['__proto__'] = row` sets the object's
 * prototype instead of storing a row (JSON.stringify then leaves it out). Names of functions, members, imports,
 * Compose services and variables come from the user's code and files, so any of them can be one of these.
 *
 * Basis: src/shared/table.ts; docs/ARCHITECTURE.md "Tables keyed by names from the code".
 *
 * What it reports: a variable or class field made from an object literal and then used under a key that is not
 * written in the code (`t[name]`, `name in t`; not `t.name` or `t['name']`):
 * - typed with string keys (`Record<string, T>`, `{ [k: string]: T }`): written, read, deleted or tested with `in`
 * - not typed, in TypeScript: tested with `in` (TypeScript lets only the table's own keys index it, not `in`)
 * - not typed, in JavaScript: written, deleted or tested with `in` (reads of constant tables are left alone)
 *
 * Fix: make the table with `table()` and read it with `lookup()` (src/shared/table.ts), or use a Map.
 *
 *   wrong:  const byName: Record<string, Fn> = {};  byName[fn.name] = fn;
 *   right:  const byName = table<Fn>();             byName[fn.name] = fn;  …  lookup(byName, name)
 *   right:  const byName = new Map<string, Fn>();   byName.set(fn.name, fn);
 */

/** Keys written in the code: `t['name']`, `` t[`name`] ``, `t[0]`. */
const staticKey = (k) => k.type === 'Literal' || (k.type === 'TemplateLiteral' && k.expressions.length === 0);

/** What a declared type says about the keys: 'string' (any name), 'closed' (a union, a type of its own), or none. */
function keysOf(annotation) {
  const t = annotation?.typeAnnotation;
  if (!t) return undefined;
  if (t.type === 'TSTypeReference' && t.typeName.type === 'Identifier' && t.typeName.name === 'Record') {
    const k = (t.typeArguments ?? t.typeParameters)?.params[0];
    return k?.type === 'TSStringKeyword' ? 'string' : 'closed';
  }
  if (t.type === 'TSTypeLiteral') {
    const sig = t.members.find((m) => m.type === 'TSIndexSignature');
    return sig?.parameters[0]?.typeAnnotation?.typeAnnotation.type === 'TSStringKeyword' ? 'string' : 'closed';
  }
  return 'closed';
}

/** The use of `m` (`t[k]`): 'write', 'delete', or 'read'. */
function useOf(m) {
  const p = m.parent;
  if ((p.type === 'AssignmentExpression' && p.left === m) || (p.type === 'UpdateExpression' && p.argument === m)) return 'write';
  if (p.type === 'UnaryExpression' && p.operator === 'delete') return 'delete';
  return 'read';
}

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Tables of names read from data are made with table() and read with lookup() (src/shared/table.ts)' },
    messages: {
      table:
        "'{{name}}' is a plain object {{what}} under a name read from data: it answers 'constructor', 'toString' and '__proto__' with Object.prototype's members. Make it with table() and read it with lookup() (src/shared/table.ts), or use a Map.",
    },
  },
  create(context) {
    const ts = /\.[cm]?tsx?$/.test(context.filename);
    /** `t[k]` (or `k in t`) on a table: reported unless the key is written in the code. */
    const check = (node, key, name, keys, use) => {
      if (staticKey(key)) return;
      if (keys === undefined && use !== 'in' && (ts || use === 'read')) return;
      const what = { write: 'written', delete: 'deleted from', read: 'read', in: 'tested with `in`' }[use];
      context.report({ node, messageId: 'table', data: { name, what } });
    };
    const uses = (ref, name, keys) => {
      const p = ref.parent;
      if (p?.type === 'MemberExpression' && p.object === ref && p.computed) check(p, p.property, name, keys, useOf(p));
      else if (p?.type === 'BinaryExpression' && p.operator === 'in' && p.right === ref) check(p, p.left, name, keys, 'in');
    };
    return {
      VariableDeclarator(node) {
        if (node.init?.type !== 'ObjectExpression' || node.id.type !== 'Identifier') return;
        const keys = keysOf(node.id.typeAnnotation);
        if (keys === 'closed') return;
        for (const v of context.sourceCode.getDeclaredVariables(node)) for (const r of v.references) uses(r.identifier, v.name, keys);
      },
      // a class field made from an object literal, used as `this.field[k]` in the class
      PropertyDefinition(node) {
        if (node.value?.type !== 'ObjectExpression' || node.computed || node.key.type !== 'Identifier') return;
        const keys = keysOf(node.typeAnnotation);
        if (keys === 'closed') return;
        const field = node.key.name;
        const visit = (n) => {
          if (!n || typeof n.type !== 'string') return;
          if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'ThisExpression' && n.property.name === field) uses(n, `this.${field}`, keys);
          for (const k of Object.keys(n)) {
            if (k === 'parent') continue;
            const c = n[k];
            if (Array.isArray(c)) c.forEach(visit);
            else if (c && typeof c.type === 'string') visit(c);
          }
        };
        visit(node.parent);
      },
    };
  },
};
