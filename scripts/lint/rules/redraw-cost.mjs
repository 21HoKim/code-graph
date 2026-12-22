/**
 * codegraph/redraw-cost — SVG drawn through a layer of its own.
 *
 * Defect: zooming a large view with the mouse wheel stood still for seconds. Every pause of a zoom draws the circuit
 * again at its new scale, and an element with a marker, a filter or a mask is first drawn into a layer as big as its
 * bounds, then blended into the picture: nothing for one wire, 1.4 to 5 seconds for a view of 1,500.
 *
 * Basis: test/ui/view.spec.ts ("a zoom of a large view keeps up with the wheel") and test/ui/perf.mjs measure it;
 * src/webview/render.ts `wireSvg` says how wires are drawn instead.
 *
 * What it reports, in the view (src/webview): `marker-start`, `marker-mid`, `marker-end`, `filter`, `mask` written as
 * an attribute in SVG text, set with `setAttribute`, or set on `style`.
 *
 * Fix: draw the arrowhead or the mark as an element of its own with the same classes; show a state with a stroke or a
 * fill. A glow on the few elements a person or a run picks out belongs in style.css, on that state's class.
 *
 *   wrong:  `<path class="e" d="${d}" marker-end="url(#arrow)"/>`
 *   right:  `<path class="e" d="${d}"/><path class="ah" d="${arrowPath(pts, false)}"/>`
 */

const ATTRIBUTE = /\s(marker-(?:start|mid|end)|filter|mask)=/;
const NAMES = new Set(['marker-start', 'marker-mid', 'marker-end', 'filter', 'mask']);
const STYLES = new Set(['marker', 'markerStart', 'markerMid', 'markerEnd', 'filter', 'mask']);

export default {
  meta: {
    type: 'problem',
    docs: { description: 'No SVG that is drawn through a layer of its own' },
    messages: {
      layer: '`{{name}}` draws the element into a layer of its own first: with a thousand of them, every step of a zoom takes seconds. Draw the mark as an element of its own, or show the state with a stroke or a fill.',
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
        if (c.type !== 'MemberExpression' || c.computed || first?.type !== 'Literal') return;
        if ((c.property.name === 'setAttribute' || c.property.name === 'setProperty') && NAMES.has(first.value)) context.report({ node, messageId: 'layer', data: { name: first.value } });
      },
      AssignmentExpression(node) {
        const l = node.left;
        if (l.type !== 'MemberExpression' || l.computed || !STYLES.has(l.property.name)) return;
        const o = l.object;
        if (o.type === 'MemberExpression' && !o.computed && o.property.name === 'style') context.report({ node, messageId: 'layer', data: { name: l.property.name } });
      },
    };
  },
};
