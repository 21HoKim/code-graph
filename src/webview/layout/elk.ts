/**
 * ELK (elkjs) without the worker it comes with. Its script hands out a stand-in for that worker, meant for pages that
 * have none; behind it is what takes the messages, and it lays a graph out at once, in place, wherever it runs.
 */
import type { Elk, ElkNode } from './place';

interface Answer {
  data?: ElkNode;
  error?: { message?: string };
}
export interface ElkScript {
  Worker: new () => { dispatcher: { saveDispatch(e: { data: object }): void }; onmessage: (e: { data: Answer }) => void };
}

/** ELK of its script (`elkjs/lib/elk-worker.min.js`), as a function. */
export function elkOf(script: ElkScript): Elk {
  const worker = new script.Worker();
  let answer: Answer = {};
  worker.onmessage = (e) => (answer = e.data);
  const ask = (message: object) => {
    answer = {};
    worker.dispatcher.saveDispatch({ data: { id: 0, ...message } });
    if (answer.error) throw new Error(answer.error.message ?? 'ELK could not lay this out');
    return answer.data;
  };
  ask({ cmd: 'register', algorithms: ['layered', 'rectpacking'] });
  return (graph) => ask({ cmd: 'layout', graph, layoutOptions: {}, options: {} })!;
}
