// A `node --test` reporter that turns failed tests into GitHub Actions annotations, so a failure on a runner reads on
// the run's page (and in the pull request) without the log:
//
//   node scripts/test.mjs --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./scripts/gha-annotations.mjs --test-reporter-destination=stdout
//
// GitHub shows at most 10 error annotations of a step, so the first failures get one each (where the test is, its
// error) and one more lists every failed test with the start of its error. A notice lists the tests skipped, with
// why, to tell which checks a runner could not make.
import * as path from 'node:path';

const MAX_EACH = 8;
const MAX_TEXT = 3500;
/** An annotation holds up to 64 KB: the list of every failure stays under it. */
const MAX_LIST = 60000;
const MAX_LIST_ERROR = 700;

const data = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const prop = (s) => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const cut = (s, max = MAX_TEXT) => (s.length > max ? `${s.slice(0, max)}\n…` : s);
const where = (file) => (file ? path.relative(process.cwd(), file).split(path.sep).join('/') : undefined);

/** What went wrong: the assertion or error, with its stack, without the test runner's own wrapping. */
function errorText(error) {
  const e = error?.cause ?? error;
  if (!e) return 'failed';
  if (typeof e !== 'object') return String(e);
  return e.stack || e.message || String(e);
}

export default async function* annotations(source) {
  const failed = [];
  const skipped = [];
  for await (const event of source) {
    if (event.type === 'test:fail') {
      const { name, file, line, details } = event.data;
      // a suite fails when a test in it does: that test is reported itself
      if (details?.error?.failureType === 'subtestsFailed') continue;
      const at = where(file);
      const error = errorText(details?.error);
      const message = error.split('\n').filter((l) => !/^\s+at /.test(l)).join('\n').trim();
      failed.push(`■ ${name}${at ? ` (${at}${line ? `:${line}` : ''})` : ''}\n${cut(message, MAX_LIST_ERROR)}`);
      if (failed.length > MAX_EACH) continue;
      const loc = at ? `file=${prop(at)}${line ? `,line=${line}` : ''},` : '';
      yield `::error ${loc}title=${prop(name)}::${data(cut(error))}\n`;
    } else if (event.type === 'test:pass' && event.data.skip !== undefined) {
      const why = typeof event.data.skip === 'string' ? ` (${event.data.skip})` : '';
      skipped.push(`${event.data.name}${why}`);
    }
  }
  if (failed.length) yield `::error title=${prop(`${failed.length} failed`)}::${data(cut(failed.join('\n'), MAX_LIST))}\n`;
  if (skipped.length) yield `::notice title=${prop(`${skipped.length} skipped`)}::${data(cut(skipped.join('\n')))}\n`;
}
