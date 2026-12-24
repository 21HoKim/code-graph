/** The picture drawn in a web worker (offpage.ts): drawing it takes nothing from the page's thread. */
import { serve } from '../offpage';
import { Engine } from './engine';
import type { Placed } from './fronts';
import { handle, type SceneMessage } from './messages';

serve<SceneMessage, Placed>((canvases, say) => {
  const engine = new Engine(canvases, say);
  return (m) => handle(engine, m);
});
