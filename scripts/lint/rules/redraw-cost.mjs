/**
 * codegraph/redraw-cost — drawing that takes a layer of its own, or waits for what is drawn.
 *
 * Defect: zooming a large view with the mouse wheel stood still for seconds. An element of SVG with a marker, a filter
 * or a mask, and a shape on a canvas with a shadow or a filter, is first drawn into a layer as big as its bounds, then
 * blended into the picture: nothing for one wire, 1.4 to 5 seconds for a view of 1,500. Reading a canvas back waits
 * for all that is drawn on it, and a browser that sees it done often draws that canvas without the graphics card.
 *
 * Basis: test/ui/view.spec.ts ("a large view keeps up …") and test/ui/perf.mjs measure it; src/webview/scene/wires.ts
 * says how the wires and their arrowheads are drawn instead.
 *
 * What it reports, in the view (src/webview):
 *   - `marker-start`, `marker-mid`, `marker-end`, `filter`, `mask` written as an attribute in SVG text, set with
 *     `setAttribute`, or set on `style`;
 *   - `shadowBlur` or `filter` set on a canvas's context, and `getImageData`.
 *
 * Fix: draw the arrowhead or the mark as a shape of its own; show a state with a stroke or a fill. A glow on the few
 * things a person or a run picks out is excused on its line, saying that they are few.
 *
 *   wrong:  `for (const w of wires) { ctx.shadowBlur = 8; ctx.stroke(w); }`
 *   right:  `for (const w of wires) all.addPath(w); ctx.lineWidth = 3; ctx.stroke(all);`
 */

const ATTRIBUTE = /\s(marker-(?:start|mid|end)|filter|mask)=/;
const NAMES = new Set(['marker-start', 'marker-mid', 'marker-end', 'filter', 'mask']);
const STYLES = new Set(['marker', 'markerStart', 'markerMid', 'markerEnd', 'filter', 'mask']);
/** Of a canvas's context: what every shape drawn after it goes through. */
const CONTEXT = new Set(['shadowBlur', 'filter']);
/** What turns one off. */
const OFF = new Set([0, 'none', '']);

export default {
  meta: {
    type: 'problem',
    docs: { description: 'No drawing through a layer of its own, none that waits for what is drawn' },
    messages: {
      layer: '`{{name}}` draws into a layer of its own first: with a thousand of them, every step of a zoom takes seconds. Draw the mark as a shape of its own, or show the state with a stroke or a fill.',
      read: '`getImageData` waits for all that is drawn, and makes the browser draw this canvas without the graphics card. Keep what the picture is made of as data, and ask that.',
    },
  },
  create(context) {
    const inText = (node, text) => {
      const m = ATTRIBUTE.exec(text);
      if (m) context.report({ node, messageId: 'layer', data: { name: m[1] } });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string') inText(node, node.value);
      },
      TemplateElement(node) {
        inText(node, node.value.raw);
      },
      CallExpression(node) {
        const c = node.callee;
        const [first] = node.arguments;
        if (c.type !== 'MemberExpression' || c.computed) return;
        if (c.property.name === 'getImageData') context.report({ node, messageId: 'read' });
        if (first?.type !== 'Literal') return;
        if ((c.property.name === 'setAttribute' || c.property.name === 'setProperty') && NAMES.has(first.value)) context.report({ node, messageId: 'layer', data: { name: first.value } });
      },
      AssignmentExpression(node) {
        const l = node.left;
        if (l.type !== 'MemberExpression' || l.computed) return;
        const o = l.object;
        const onStyle = o.type === 'MemberExpression' && !o.computed && o.property.name === 'style';
        if (!(onStyle ? STYLES : CONTEXT).has(l.property.name) || (node.right.type === 'Literal' && OFF.has(node.right.value))) return;
        context.report({ node, messageId: 'layer', data: { name: l.property.name } });
      },
    };
  },
};
