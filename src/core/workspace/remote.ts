/**
 * The workspace on its own thread (thread.ts), for the extension: it starts when it is first asked for something. Should
 * it end, out of memory with a very large workspace, what it was asked fails, a program it runs is ended, the editor goes
 * on, and the next thing asked starts it anew.
 */
import { Worker } from 'node:worker_threads';
import { talk, type Line } from '../../shared/calls';
import { abandon } from '../runtime/program';
import type { EditorCalls, HostCalls, WorkspaceCalls } from './api';
import type { WorkspaceParts } from './workspace';

export class RemoteWorkspace {
  private running?: { worker: Worker; line: Line<WorkspaceCalls> };
  private closed = false;

  /** `ended`: it is gone with all it had read. */
  constructor(
    private readonly editor: EditorCalls,
    private readonly script: string,
    private readonly parts: WorkspaceParts,
    private readonly ended: (why: Error) => void,
  ) {}

  get calls(): WorkspaceCalls {
    if (!this.running) {
      if (this.closed) throw new Error('the workspace was closed');
      this.running = this.start();
    }
    return this.running.line.theirs;
  }

  /** Ends it, once what the next session can use of it is written: it is not started again. */
  async close(): Promise<void> {
    this.closed = true;
    const { running } = this;
    if (!running) return;
    await running.line.theirs.close().catch(() => undefined);
    await running.worker.terminate();
  }

  private start(): { worker: Worker; line: Line<WorkspaceCalls> } {
    const worker = new Worker(this.script, { workerData: this.parts });
    let program: number | undefined;
    const running = async (pid: number | undefined) => {
      program = pid;
    };
    const line = talk<WorkspaceCalls, HostCalls>(worker, () => ({ editor: this.editor, running }));
    // (a thread that is ended, alone or with its process, has no say in it any more)
    const abandoned = () => program !== undefined && abandon(program);
    process.once('exit', abandoned);
    const gone = (why: Error) => {
      process.removeListener('exit', abandoned);
      abandoned();
      program = undefined;
      line.hangUp(why);
      if (this.closed || this.running?.worker !== worker) return;
      this.running = undefined;
      this.ended(why);
    };
    worker.on('error', gone);
    worker.on('exit', () => gone(new Error('the thread of the workspace ended')));
    return { worker, line };
  }
}
