/**
 * The workspace on its own thread (thread.ts), for the extension: it starts when it is first asked for something. Should
 * it end, out of memory with a very large workspace, what it was asked fails, the editor goes on, and the next thing
 * asked starts it anew.
 */
import { Worker } from 'node:worker_threads';
import { talk, type Line } from '../../shared/calls';
import type { EditorCalls, WorkspaceCalls } from './api';
import type { WorkspaceParts } from './workspace';

export class RemoteWorkspace {
  private running?: { worker: Worker; line: Line<WorkspaceCalls> };

  /** `ended`: it is gone with all it had read. */
  constructor(
    private readonly editor: EditorCalls,
    private readonly script: string,
    private readonly parts: WorkspaceParts,
    private readonly ended: (why: Error) => void,
  ) {}

  get calls(): WorkspaceCalls {
    this.running ??= this.start();
    return this.running.line.theirs;
  }

  dispose(): void {
    void this.running?.worker.terminate();
  }

  private start(): { worker: Worker; line: Line<WorkspaceCalls> } {
    const worker = new Worker(this.script, { workerData: this.parts });
    const line = talk<WorkspaceCalls, EditorCalls>(worker, () => this.editor);
    const gone = (why: Error) => {
      if (this.running?.worker !== worker) return;
      this.running = undefined;
      line.hangUp(why);
      this.ended(why);
    };
    worker.on('error', gone);
    worker.on('exit', () => gone(new Error('the thread of the workspace ended')));
    return { worker, line };
  }
}
