/** ELK for the tests: its script run here, laying out at once, as in the layout worker (src/webview/layout/worker.ts). */
import * as script from 'elkjs/lib/elk-worker.min.js';
import { elkOf } from '../src/webview/layout/elk';

export const elk = elkOf(script);
