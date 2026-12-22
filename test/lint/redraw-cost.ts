// Cases of codegraph/redraw-cost (scripts/lint/rules/redraw-cost.mjs)
declare const el: SVGPathElement;
declare const d: string;
declare const rows: { filter: (f: (r: string) => boolean) => string[]; mask: number };

export const wire = `<path class="e" d="${d}" marker-end="url(#arrow)"/>`; // reported
export const glow = '<rect filter="url(#glow)"/>'; // reported
el.setAttribute('mask', 'url(#holes)'); // reported
el.style.setProperty('marker-start', 'none'); // reported
el.style.markerEnd = 'url(#arrow)'; // reported
el.style.filter = 'blur(2px)'; // reported

export const apart = `<path class="e" d="${d}"/><path class="ah" d="${d}"/>`;
export const clipped = '<g clip-path="url(#cover)"></g>';
export const text = 'filter the list by name';
export const query = '?filter=a';
el.setAttribute('stroke-width', '2');
el.style.stroke = 'red';
rows.mask = 3;
export const some = rows.filter((r) => r !== '');
