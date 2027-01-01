/** The workspace's own thread: what the extension asks (api.ts) is done here, and its own thread stays free for the editor. */
import { parentPort, workerData } from 'node:worker_threads';
import { talk } from '../../shared/calls';
import type { HostCalls, WorkspaceCalls } from './api';
import { Workspace, type WorkspaceParts } from './workspace';

talk<HostCalls, WorkspaceCalls>(parentPort!, (host) => new Workspace(host.editor, workerData as WorkspaceParts, (pid) => host.running(pid)));
