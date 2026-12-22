/**
 * The flow layer's charges drawn in a web worker (offpage.ts): drawing them and handing every frame to the compositor
 * take nothing from the page's thread, so hovering, panning and opening blocks stay as quick with charges flowing as
 * without.
 */
import { FlowEngine, handle, type FlowMessage } from './flow-engine';
import { serve } from './offpage';

/** At most as often as this (ms): 60 frames a second, or the display's own rate when that is lower. */
const FRAME_MS = 1000 / 60;

serve<FlowMessage>(([canvas]) => {
  const engine = new FlowEngine(canvas, FRAME_MS);
  return (m) => handle(engine, m);
});
