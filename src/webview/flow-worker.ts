/**
 * The flow layer's charges drawn in a web worker, on the OffscreenCanvas the page hands over (flow.ts): drawing them
 * and handing every frame to the compositor take nothing from the page's thread, so hovering, panning and opening
 * blocks stay as quick with charges flowing as without. Messages: FlowMessage (flow-engine.ts).
 */
import { FlowEngine, handle, type FlowMessage } from './flow-engine';

interface WorkerScope {
  onmessage: ((e: MessageEvent<FlowMessage>) => void) | null;
  postMessage(m: unknown, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;
let engine: FlowEngine | undefined;

scope.onmessage = (e) => {
  const m = e.data;
  if (m.t === 'init') engine = new FlowEngine(m.canvas, m.palette, m.frameMs);
  if (!engine || (m.t !== 'pixels' && m.t !== 'frames')) {
    if (engine) handle(engine, m);
    return;
  }
  const answer = handle(engine, m);
  const transfer = m.t === 'pixels' ? [(answer as { data: Uint8ClampedArray }).data.buffer as ArrayBuffer] : [];
  scope.postMessage({ id: m.id, answer }, transfer);
};
