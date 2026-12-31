const mockSleep = jest.fn();
const mockCompile = jest.fn();
const mockCondition = jest.fn();
const mockPatch = jest.fn();
const mockRotate = jest.fn();
const mockInfo = { targetWorkerDeploymentVersionChanged: false, continueAsNewSuggested: false };
jest.mock('@temporalio/workflow', () => ({
  isCancellation: (error: unknown) => error === 'cancel',
  sleep: (delay: string) => mockSleep(delay),
  ActivityCancellationType: { WAIT_CANCELLATION_COMPLETED: 1 },
  proxyActivities: () => ({ compilePublishingCriticalRepairEvidence: mockCompile }),
  patched: (key: string) => mockPatch(key),
  defineSignal: (name: string) => name,
  workflowInfo: () => mockInfo,
  condition: (...args: unknown[]) => mockCondition(...args),
}));
import { awaitPublishingReview } from './review';
const ref = { projectId: 'urm-app-staging', jobId: 'blocked-job' };
beforeEach(() => {
  mockCompile.mockReset().mockResolvedValue({ state: 'unavailable' });
  mockCondition.mockReset();
  mockSleep.mockReset();
  mockPatch.mockReset().mockReturnValue(true);
  mockInfo.targetWorkerDeploymentVersionChanged = false;
  mockRotate.mockReset();
});
test('unchanged evidence backs off, new evidence wakes without granting resume and resets the delay', async () => {
  let evidence = 0,
    resumed = false;
  const hours: number[] = [];
  mockCondition.mockImplementation(async (predicate: () => boolean, delay: number) => {
    expect(predicate()).toBe(false);
    hours.push(delay / 3600000);
    if (hours.length === 7) evidence++;
    if (hours.length === 8) resumed = true;
    expect(predicate()).toBe(hours.length >= 7);
  });
  await awaitPublishingReview(ref, { resumed: () => resumed, evidenceVersion: () => evidence, rotate: mockRotate });
  expect(hours).toEqual([1, 2, 4, 8, 16, 24, 24, 1]);
  expect(mockCompile).toHaveBeenCalledTimes(8);
  expect(mockRotate).not.toHaveBeenCalled();
});
test('a deployment change rotates the waiting checkpoint with no provider operation', async () => {
  mockCondition.mockImplementation(async (predicate: () => boolean) => {
    mockInfo.targetWorkerDeploymentVersionChanged = true;
    expect(predicate()).toBe(true);
  });
  await awaitPublishingReview(ref, { resumed: () => false, evidenceVersion: () => 0, rotate: mockRotate });
  expect(mockRotate).toHaveBeenCalledTimes(1);
  expect(mockCompile).toHaveBeenCalledTimes(1);
});
test('pre-patch histories still schedule the original hourly timer', async () => {
  let resumed = false;
  mockPatch.mockReturnValue(false);
  mockCondition.mockImplementation(async () => {
    resumed = true;
  });
  await awaitPublishingReview(ref, { resumed: () => resumed, evidenceVersion: () => 0, rotate: mockRotate });
  expect(mockCondition).toHaveBeenCalledWith(expect.any(Function), '1 hour');
});

test.each([
  ['urm-app', 'PERMISSION_CHANGED'],
  ['urm-app-staging', 'PERMISSION_CHANGED'],
  ['urm-app', 'OPERATION_INVALID'],
])('permanent refusal waits for evidence without resuming the mutation on %s (%s)', async (projectId, type) => {
  let evidence = 0,
    resumed = false;
  mockCompile.mockRejectedValue({ cause: { type, nonRetryable: true } });
  mockCondition.mockImplementation(async (predicate: () => boolean, delay: number | string) => {
    expect(predicate()).toBe(false);
    expect(delay).toBe(projectId === 'urm-app' ? '1 hour' : 3600000);
    if (evidence === 0) evidence++;
    else resumed = true;
    expect(predicate()).toBe(true);
  });
  await awaitPublishingReview(
    { ...ref, projectId },
    { resumed: () => resumed, evidenceVersion: () => evidence, rotate: mockRotate }
  );
  expect(mockCompile).toHaveBeenCalledTimes(2);
  expect(mockSleep).not.toHaveBeenCalled();
});
test.each([
  [false, true],
  [true, false],
])(
  'older histories and retryable failures retain short retries (patched %s, permanent %s)',
  async (enabled, permanent) => {
    let resumed = false;
    mockPatch.mockReturnValue(enabled);
    mockCompile.mockRejectedValue({ cause: { type: 'PERMISSION_CHANGED', nonRetryable: permanent } });
    mockSleep.mockImplementation(async () => {
      resumed = true;
    });
    await awaitPublishingReview(ref, { resumed: () => resumed, evidenceVersion: () => 0, rotate: mockRotate });
    expect(mockSleep).toHaveBeenCalledWith('30 seconds');
    expect(mockCondition).not.toHaveBeenCalled();
  }
);
test.each(['failing', 'pending without progress'])(
  'checks that keep %s slow down and pass on their count',
  async (kind) => {
    let resumed = false;
    if (kind === 'failing') mockCompile.mockRejectedValue({ cause: { type: 'ACTIVITY_UNAVAILABLE' } });
    else mockCompile.mockResolvedValue({ state: 'pending' });
    mockCondition.mockImplementation(async (predicate: () => boolean) => {
      expect(predicate()).toBe(false);
      resumed = mockCondition.mock.calls.length === 2;
      expect(predicate()).toBe(resumed);
      return resumed;
    });
    await awaitPublishingReview(ref, { resumed: () => resumed, evidenceVersion: () => 0, rotate: mockRotate });
    expect(mockSleep.mock.calls).toEqual(Array(9).fill(['30 seconds']));
    expect(mockCondition.mock.calls.map(([, delay]) => delay)).toEqual(['5 minutes', '5 minutes']);
    expect(mockCompile.mock.calls.map(([, stalled]) => stalled)).toEqual([...Array(10).fill(undefined), 10]);
  }
);
