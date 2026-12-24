/**
 * What is kept of a workspace for the next session: files in a folder the editor has for that. One is written beside
 * the one before and then takes its place, so that a session that ends meanwhile leaves the old one whole. Whoever
 * reads one checks what it says: it may be of another version, or damaged.
 */
import * as fs from 'fs';
import * as path from 'path';

export class Store {
  /** The writing under way, and what waits to be written after it: the newest of each name. */
  private writing?: Promise<void>;
  private readonly next = new Map<string, unknown>();

  /** Without a folder nothing is kept. */
  constructor(private readonly folder: string | undefined) {}

  /** What was kept under this name; undefined when there is none, or it cannot be read. */
  async read(name: string): Promise<unknown> {
    if (!this.folder) return undefined;
    try {
      return JSON.parse(await fs.promises.readFile(this.file(name), 'utf8')) as unknown;
    } catch {
      return undefined;
    }
  }

  /**
   * Keeps `value`, as it is when its turn comes, under this name; over once all that waits is written. That it cannot
   * be is no failure: it is worked out anew.
   */
  write(name: string, value: unknown): Promise<void> {
    if (!this.folder) return Promise.resolve();
    this.next.set(name, value);
    return (this.writing ??= this.writeAll(this.folder));
  }

  private async writeAll(folder: string): Promise<void> {
    try {
      await fs.promises.mkdir(folder, { recursive: true });
      for (const [name, value] of this.next) {
        this.next.delete(name);
        const file = this.file(name);
        await fs.promises.writeFile(`${file}.new`, JSON.stringify(value));
        await fs.promises.rename(`${file}.new`, file);
      }
    } catch {
      // no room, or not allowed to
    } finally {
      this.writing = undefined;
    }
  }

  private file(name: string): string {
    return path.join(this.folder!, `${name}.json`);
  }
}
