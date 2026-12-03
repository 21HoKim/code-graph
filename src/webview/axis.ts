/**
 * The time axis of the swimlanes (replay timeline and live lanes), kept at the top of the lanes in view: lanes
 * scrolled down pass under it, so the time and the playhead's grip stay where the pointer expects them, as in an
 * editor's ruler.
 */

/** Height of the axis band, px: lanes start below it. */
export const AXIS_H = 14;

export interface AxisTick {
  x: number;
  label: string;
}

/** Paints the band at `top` (the lanes' scroll offset), over whatever lane is under it. */
export function drawAxis(c: CanvasRenderingContext2D, top: number, width: number, ticks: AxisTick[], bg: string, ink: string, line: string): void {
  c.save();
  c.globalAlpha = 1;
  c.fillStyle = bg;
  c.fillRect(0, top, width, AXIS_H);
  c.fillStyle = line;
  c.fillRect(0, top + AXIS_H - 1, width, 1);
  c.fillStyle = ink;
  for (const tk of ticks) {
    c.fillRect(tk.x, top + AXIS_H - 4, 1, 4);
    c.fillText(tk.label, tk.x + 3, top + 9);
  }
  c.restore();
}

/** The band's colours, read from the theme once per paint. */
export function axisColors(el: Element): { bg: string; ink: string; line: string } {
  const cs = getComputedStyle(document.body);
  return {
    bg: getComputedStyle(el).backgroundColor || cs.getPropertyValue('--cc-panel').trim() || '#1b1f26',
    ink: cs.getPropertyValue('--cc-muted').trim() || '#888',
    line: cs.getPropertyValue('--cc-border').trim() || '#333',
  };
}
