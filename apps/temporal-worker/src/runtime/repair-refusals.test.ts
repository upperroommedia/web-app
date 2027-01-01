import { repairWaitMs } from '../workflows/publishing/repairWait';
import { reportWorkerFailure } from './observability';
import { reportLongRefusal } from './repair-refusals';

jest.mock('./observability', () => ({ reportWorkerFailure: jest.fn() }));
const report = jest.mocked(reportWorkerFailure);
let error: jest.SpyInstance;
beforeEach(() => {
  report.mockReset();
  error = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** Which refused reads in a row are reported, waiting between them as the workflows do. */
function reported(reads: number, retryAfterMs: number): number[] {
  const found: number[] = [];
  for (let refusals = 0, waitedMs = 0; refusals < reads; ) {
    report.mockClear();
    reportLongRefusal('job', retryAfterMs, refusals ? { refusals, waitedMs } : undefined);
    refusals++;
    if (report.mock.calls.length) found.push(refusals);
    waitedMs += repairWaitMs(retryAfterMs, refusals);
  }
  return found;
}

test.each([
  ['no requested wait: the tenth read, after about half an hour, then hourly', 0, [10, 22, 34]],
  ['ten minutes: the third read, then hourly', 600_000, [3, 9, 15, 21, 27, 33]],
  ['an hour: at once, then every read', 3_600_000, Array.from({ length: 36 }, (_, i) => i + 1)],
])('a repair that stays refused is reported: %s', (_name, retryAfterMs, expected) => {
  expect(reported(36, retryAfterMs)).toEqual(expected);
});

test('the report names the job and what was refused', () => {
  reportLongRefusal('job', 0, { refusals: 9, waitedMs: 1_510_000 });
  expect(error.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { event: 'publishing_repair_stalled', severity: 'ERROR', jobId: 'job', refusedReads: 10, waitedMs: 1_510_000 },
  ]);
  expect(report).toHaveBeenCalledWith('PUBLISHING_REPAIR_STALLED');
});

test('a failing report never reaches the repair', () => {
  report.mockImplementation(() => {
    throw new Error('reporting is down');
  });
  expect(() => reportLongRefusal('job', 3_600_000)).not.toThrow();
  expect(report).toHaveBeenCalled();
});
