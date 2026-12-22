/**
 * codegraph/raw-html — HTML put together as text.
 *
 * Defect: the view writes the names of the user's code, paths and values into the page. Put into HTML text as they
 * are, `vector<int>` or `a < b && c > d` turn into tags or broken markup and disappear from the view, and a value a
 * program printed could add elements of its own.
 *
 * Basis: the webview draws text from the user's workspace and runs (docs/ARCHITECTURE.md, the view).
 *
 * What it reports: writing `innerHTML` or `outerHTML`, `insertAdjacentHTML`, `document.write` and `writeln`.
 *
 * Fix: build elements and set their `textContent`, or, where HTML text is needed, put every value through the one
 * escaping helper.
 *
 *   wrong:  row.innerHTML = `<b>${fn.name}</b>`;
 *   right:  const b = document.createElement('b'); b.textContent = fn.name; row.replaceChildren(b);
 *
 * The places written before the rule are counted in scripts/lint/baseline.json until they go through one helper.
 */

const HTML_PROPS = new Set(['innerHTML', 'outerHTML']);

export default {
  meta: {
    type: 'problem',
    docs: { description: 'No HTML written as text' },
    messages: { html: 'HTML written as text: names and values from the workspace would be read as markup. Build elements and set textContent, or escape every value with the one helper.' },
  },
  create(context) {
    return {
      AssignmentExpression(node) {
        const l = node.left;
        if (l.type === 'MemberExpression' && !l.computed && HTML_PROPS.has(l.property.name)) context.report({ node, messageId: 'html' });
      },
      CallExpression(node) {
        const c = node.callee;
        if (c.type !== 'MemberExpression' || c.computed) return;
        const name = c.property.name;
        const doc = c.object.type === 'Identifier' && c.object.name === 'document';
        if (name === 'insertAdjacentHTML' || (doc && (name === 'write' || name === 'writeln'))) context.report({ node, messageId: 'html' });
      },
    };
  },
};
