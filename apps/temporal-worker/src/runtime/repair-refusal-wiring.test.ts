import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { repairPublishingCritical } from '../../../../functions/src/temporal/publishing/criticalRepair';
import { createRuntimeActivities } from './activities';
import { reportWorkerFailure } from './observability';

const mockLoadJob = jest.fn();
jest.mock('./observability', () => ({ ...jest.requireActual('./observability'), reportWorkerFailure: jest.fn() }));
jest.mock('./sandbox-list-stop-handoff', () => ({
  ...jest.requireActual('./sandbox-list-stop-handoff'),
  readSandboxListStopHandoff: jest.fn(async () => undefined),
}));
jest.mock('./critical-repair', () => ({
  createCriticalRepairAuthority: () => ({ loadCertificate: jest.fn(async () => ({ operations: [] })) }),
}));
jest.mock('./execution', () => ({
  ActivityExecutionContext: class {
    bindStore = jest.fn();
    current = jest.fn();
    currentStepIds = jest.fn(() => []);
    run = (_name: unknown, _args: unknown, _steps: unknown, run: () => unknown) => run();
    withRepairSteps = (_ref: unknown, _steps: unknown, run: () => unknown) => run();
  },
}));
jest.mock('@temporalio/activity', () => ({
  ...jest.requireActual('@temporalio/activity'),
  Context: {
    current: () => ({ info: { attempt: 1 }, cancellationSignal: new AbortController().signal, heartbeat: jest.fn() }),
  },
}));
jest.mock('@upperroom/orchestration/job-store', () => ({
  ...jest.requireActual('@upperroom/orchestration/job-store'),
  createDurableJobStore: () => ({ loadJob: mockLoadJob, project: jest.fn(), recordStep: jest.fn() }),
}));
jest.mock('../../../../functions/src/temporal/publishing/criticalRepairStepAuthority', () => ({
  readAuthoritativeCriticalRepairStepIds: jest.fn(async () => []),
}));
jest.mock('../../../../functions/src/temporal/publishing/criticalRepair', () => ({
  ...jest.requireActual('../../../../functions/src/temporal/publishing/criticalRepair'),
  repairPublishingCritical: jest.fn(),
}));

const refusal = { response: { status: 429, headers: {} }, config: { method: 'get' } };
const ref = { projectId: 'test-project', jobId: 'refused' };
let repair: (...args: unknown[]) => Promise<unknown>;
beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(reportWorkerFailure).mockReset();
  const { queues } = createRuntimeActivities(firebaseAdmin.app().options.projectId!, ['urm-orchestration']);
  repair = (queues['urm-orchestration'] as any).repairPublishingCritical;
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['the first refusal', undefined, 0],
  ['the tenth in a row, after 25 minutes', { refusals: 9, waitedMs: 1_510_000 }, 1],
])('the repair reports itself when its reads stay refused: %s', async (_name, refused, reports) => {
  jest.mocked(repairPublishingCritical).mockRejectedValue(refusal);
  await expect(repair(ref, 'c'.repeat(64), refused)).resolves.toEqual({
    state: 'blocked',
    code: 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING',
    retryAfterMs: 0,
  });
  expect(jest.mocked(reportWorkerFailure).mock.calls).toEqual(Array(reports).fill(['PUBLISHING_REPAIR_STALLED']));
});

test('any other failure is thrown, not reported as a refusal', async () => {
  jest.mocked(repairPublishingCritical).mockRejectedValue(new Error('something else'));
  await expect(repair(ref, 'c'.repeat(64), { refusals: 9, waitedMs: 1_510_000 })).rejects.toThrow();
  expect(reportWorkerFailure).not.toHaveBeenCalled();
});
