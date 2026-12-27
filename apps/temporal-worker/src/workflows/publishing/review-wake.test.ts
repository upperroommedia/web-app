const mockCompile = jest.fn();
const mockCondition = jest.fn();
const mockPatch = jest.fn();
const mockRotate = jest.fn();
const mockInfo = { targetWorkerDeploymentVersionChanged: false, continueAsNewSuggested: false };
jest.mock('@temporalio/workflow', () => ({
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
