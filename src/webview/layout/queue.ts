/**
 * Sheets to be laid out, a few milliseconds of one at a time: the one that is waited for before those laid out ahead of
 * being asked for. Whoever runs it (worker.ts, or the page where no worker can: layouts.ts) hears new asks in between.
 */
import { layOut } from './layout';
import { PlacesKept } from './places';
import type { Laid, Sheet, Standing } from './sheet';

/** What the page tells whoever lays out: another sheet, which one is waited for now, or that one is not needed any more. */
export type Ask = { t: 'lay'; id: number; sheet: Sheet; standing?: Standing } | { t: 'first'; id: number } | { t: 'drop'; id: number };
/** And hears back: a sheet laid out, or why it could not be. */
export type Answer = { id: number; laid: Laid } | { id: number; error: string };

/** How long it goes on without giving way (ms). */
const SLICE_MS = 8;

export class LayoutQueue {
  private jobs: { id: number; slices: Generator<void, Laid> }[] = [];
  private first?: number;
  private running = false;
  private readonly places = new PlacesKept();

  constructor(
    private readonly answer: (a: Answer) => void,
    /** Goes on once whatever else is due has been seen to. */
    private readonly giveWay: (goOn: () => void) => void,
  ) {}

  tell(m: Ask): void {
    if (m.t === 'lay') this.jobs.push({ id: m.id, slices: layOut(m.sheet, m.standing, this.places) });
    else if (m.t === 'first') this.first = m.id;
    else this.jobs = this.jobs.filter((j) => j.id !== m.id);
    if (this.running || !this.jobs.length) return;
    this.running = true;
    this.giveWay(this.run);
  }

  private run = (): void => {
    const until = performance.now() + SLICE_MS;
    while (this.jobs.length && performance.now() < until) {
      const job = this.jobs.find((j) => j.id === this.first) ?? this.jobs[0];
      const done = (a: Answer) => {
        this.jobs = this.jobs.filter((j) => j !== job);
        this.answer(a);
      };
      try {
        const step = job.slices.next();
        if (step.done) done({ id: job.id, laid: step.value });
      } catch (err) {
        done({ id: job.id, error: String((err as Error)?.message ?? err) });
      }
    }
    this.running = this.jobs.length > 0;
    if (this.running) this.giveWay(this.run);
  };
}
