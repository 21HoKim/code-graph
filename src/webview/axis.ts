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

/** Between two ticks of a run followed live, ms, and the room their labels need, px. */
const STEPS = [250, 1000, 5000, 10_000, 30_000, 60_000, 120_000, 300_000];
const LABEL_W = 72;

/** The time between two ticks where a pixel stands for `perPx` ms: the shortest that leaves the labels room. */
export function axisStep(perPx: number): number {
  return STEPS.find((step) => step / perPx >= LABEL_W) ?? STEPS[STEPS.length - 1];
}

/** Paints the band at the top of the view, over whatever lane is under it. */
export function drawAxis(c: CanvasRenderingContext2D, width: number, ticks: AxisTick[], bg: string, ink: string, line: string): void {
  c.save();
  c.globalAlpha = 1;
  c.fillStyle = bg;
  c.fillRect(0, 0, width, AXIS_H);
  c.fillStyle = line;
  c.fillRect(0, AXIS_H - 1, width, 1);
  c.fillStyle = ink;
  for (const tk of ticks) {
    c.fillRect(tk.x, AXIS_H - 4, 1, 4);
    c.fillText(tk.label, tk.x + 3, 9);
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
