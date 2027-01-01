/**
 * What the calls of a run passed and gave back, for the view. A run records hundreds of thousands of calls and the view
 * shows the values of a few at a time, so it is sent those of each call as one text (`ShownRun`), read when the call is
 * looked at. Whoever looks at them asks `Values`, whether they are in texts or, in a run from a file, in records.
 */
import type { ArgVal, Run, RunTrace, Val } from './trace';

/** A run for the view: for each call the JSON of its values (`Written`), '' where none was recorded. */
export interface ShownRun extends Run {
  values: string[];
}

export type RunWithValues = ShownRun | RunTrace;

export interface CallValues {
  args?: ArgVal[];
  ret?: Val;
  /** The object it ran on. */
  self?: string;
}

type Written = [args: ArgVal[] | null, ret?: Val | null, self?: string];

function written({ args, ret, self }: CallValues): string {
  if (!args && !ret && !self) return '';
  const all: Written = self ? [args ?? null, ret ?? null, self] : ret ? [args ?? null, ret] : [args!];
  return JSON.stringify(all);
}

function read(text: string): CallValues {
  if (!text) return {};
  const [args, ret, self] = JSON.parse(text) as Written;
  return { args: args ?? undefined, ret: ret ?? undefined, self };
}

export function shownRun({ args, rets, selfs, ...run }: RunTrace): ShownRun {
  return { ...run, values: run.spans.t.map((_, i) => written({ args: args[i], ret: rets[i], self: selfs[i] })) };
}

/** The run again as it was read, with its values in records. */
export function recordedRun({ values, ...run }: ShownRun): RunTrace {
  const out: RunTrace = { ...run, args: {}, rets: {}, selfs: {} };
  values.forEach((text, i) => {
    const { args, ret, self } = read(text);
    if (args) out.args[i] = args;
    if (ret) out.rets[i] = ret;
    if (self) out.selfs[i] = self;
  });
  return out;
}

export class Values {
  constructor(private readonly run: RunWithValues) {}

  /** Those of a call (its span). */
  of(call: number): CallValues {
    const { run } = this;
    return 'values' in run ? read(run.values[call]) : { args: run.args[call], ret: run.rets[call], self: run.selfs[call] };
  }

  /** The calls that may have had an object, by its id: no other one has. */
  naming(id: string): number[] {
    const { run } = this;
    const calls = run.spans.t.map((_, i) => i);
    if (!('values' in run)) return calls;
    const said = JSON.stringify(id);
    return calls.filter((i) => run.values[i].includes(said));
  }
}
