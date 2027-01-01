// Cases of codegraph/timed-stop (test/lint-rules.test.ts). A line the rule must report ends in the marker below;
// every other line is one it must leave alone.
import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export async function stops(program: ChildProcess, client: Promise<void>): Promise<void> {
  setTimeout(() => program.kill('SIGTERM'), 4000); // reported
  setTimeout(() => {
    if (program.exitCode === null) program.kill(); // reported
  }, 100);
  await sleep(500);
  program.kill('SIGINT'); // reported
}

export async function onWhatItDid(program: ChildProcess, client: Promise<void>, pauses: { resume(): void }): Promise<void> {
  program.stdout?.once('data', () => program.kill('SIGTERM'));
  setTimeout(() => pauses.resume(), 700);
  await client;
  program.kill('SIGTERM');
}
