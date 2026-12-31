import { Firestore } from '@google-cloud/firestore';
import { ApplicationFailure } from '@temporalio/common';
import { safeActivities } from './safe-activities';
import { reportWorkerFailure } from './observability';

jest.mock('./observability', () => ({ reportWorkerFailure: jest.fn() }));
jest.mock('@temporalio/activity', () => ({
  Context: {
    current: () => ({
      cancellationSignal: { aborted: false },
      info: { attempt: 1, retryPolicy: { maximumAttempts: 5 } },
    }),
  },
}));
const fail = (error: unknown) =>
  safeActivities({
    run: async () => {
      throw error;
    },
  })
    .run()
    .catch((failure: ApplicationFailure) => failure) as unknown as Promise<ApplicationFailure>;
let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.mocked(reportWorkerFailure).mockClear();
});
afterEach(() => warn.mockRestore());

test('data that Firestore refuses is reported once and never retried', async () => {
  const refused = () => {
    try {
      new Firestore({ projectId: 'test' }).batch().set(new Firestore().doc('private/path'), { mode: undefined });
    } catch (error) {
      return error;
    }
  };
  for (const [error, errorCode] of [
    [refused(), undefined],
    [Object.assign(new Error('private/path is too large'), { code: 3 }), 3],
  ] as const) {
    expect(await fail(error)).toMatchObject({ type: 'OPERATION_INVALID', nonRetryable: true });
    const line = warn.mock.calls.pop()![0];
    expect(JSON.parse(line)).toEqual({
      event: 'temporal_activity_failed',
      activity: 'run',
      attempt: 1,
      type: 'OPERATION_INVALID',
      errorName: 'Error',
      ...(errorCode ? { errorCode } : {}),
    });
    expect(line).not.toContain('private');
  }
  expect(reportWorkerFailure).toHaveBeenCalledTimes(2);
});
test.each([
  Object.assign(new Error('contention'), { code: 10 }),
  Object.assign(new Error('The referenced transaction has expired or is no longer valid.'), { code: 3 }),
  new Error('socket closed'),
])('%s stays retryable', async (error) => {
  expect(await fail(error)).toMatchObject({ type: 'ACTIVITY_UNAVAILABLE', nonRetryable: false });
  expect(warn).not.toHaveBeenCalled();
  expect(reportWorkerFailure).not.toHaveBeenCalled();
});
