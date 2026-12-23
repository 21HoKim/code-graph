/** The workspace's own thread: what the extension asks (api.ts) is done here, and its own thread stays free for the editor. */
import { parentPort, workerData } from 'node:worker_threads';
import { talk } from '../../shared/calls';
import type { EditorCalls, WorkspaceCalls } from './api';
import { Workspace, type WorkspaceParts } from './workspace';

talk<EditorCalls, WorkspaceCalls>(parentPort!, (editor) => new Workspace(editor, workerData as WorkspaceParts));
