import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import type { WorkflowHandle } from '@temporalio/client';
import { PROVIDER_WAIT_MINUTES } from '../../../../../packages/contracts/temporal';
import { publishingResume } from './index';
import { providerWaitMs } from './repairWait';

// The clock skips ahead while a workflow sleeps, so these run the real half hour.
jest.setTimeout(120000);
const ref = { projectId: 'test-project', jobId: 'provider-wait' };
const PATCH = 'publishing-provider-wait-v1';
const complete = { state: 'completed' };
const refused = (retryAfterMs = 0) => ({
  state: 'failed',
  code: 'PUBLISHING_TRANSIENT',
  waitForProvider: { provider: 'subsplash', retryAfterMs },
});
let environment: TestWorkflowEnvironment;
beforeAll(async () => {
  environment = await TestWorkflowEnvironment.createTimeSkipping();
});
afterAll(() => environment?.teardown());

const workflows = [
  {
    file: './index',
    type: 'publishingWorkflow',
    step: 'ensurePublishingMedia',
    attention: 'projectPublishingAttention',
  },
  {
    file: './entities',
    type: 'publishingEntityWorkflow',
    step: 'executePublishingEntityActivity',
    attention: 'projectPublishingEntityAttention',
  },
];
async function bundles(file: string) {
  const { code } = await bundleWorkflowCode({ workflowsPath: require.resolve(file) });
  const older = code.replace(new RegExp(`\\(0,\\s*\\w+\\.patched\\)\\(['"]${PATCH}['"]\\)`, 'g'), 'false');
  if (older === code) throw new Error(`${PATCH} is not in the bundle`);
  return { current: { code }, older: { code: older } };
}
async function start(
  workflowBundle: { code: string },
  { type, step, attention }: (typeof workflows)[number],
  provider: jest.Mock,
  use: (handle: WorkflowHandle, activities: Record<string, jest.Mock>) => Promise<void>
) {
  const activities: Record<string, jest.Mock> = {
    beginDurableJob: jest.fn(),
    beginDurableReview: jest.fn(),
    beginDurableCleanup: jest.fn(),
    finishDurableJob: jest.fn(),
    loadPublishingPlan: jest.fn().mockResolvedValue({ action: 'publish', lists: true, needsMedia: true }),
    checkPublishingMediaReady: jest.fn().mockResolvedValue(complete),
    applyPublishingLists: jest.fn().mockResolvedValue(complete),
    commitPublishingProjection: jest.fn().mockResolvedValue(complete),
    reconcilePublishingState: jest.fn().mockResolvedValue(complete),
    releasePublishingAudio: jest.fn().mockResolvedValue({ released: true }),
    compilePublishingCriticalRepairEvidence: jest.fn().mockResolvedValue({ state: 'ready' }),
    savePublishingCreateReviewCheckpoint: jest.fn(),
    cleanupCancelledPublishing: jest.fn().mockResolvedValue({ ...complete, cancelOnly: true }),
    cleanupCancelledPublishingEntity: jest.fn().mockResolvedValue({ ...complete, cancelOnly: true }),
    [attention]: jest.fn(),
    [step]: provider,
  };
  const create = (taskQueue: string, options = {}) =>
    Worker.create({ connection: environment.nativeConnection, taskQueue, activities, ...options });
  const [main, controls] = await Promise.all([create('urm-orchestration', { workflowBundle }), create('urm-controls')]);
  return controls.runUntil(() =>
    main.runUntil(async () => {
      const handle = await environment.client.workflow.start(type, {
        workflowId: 'provider-wait-' + Math.random(),
        taskQueue: 'urm-orchestration',
        args: [ref],
      });
      await use(handle, activities);
      return handle.fetchHistory();
    })
  );
}
type History = Awaited<ReturnType<typeof start>>;
const waits = (history: History) =>
  (history.events ?? [])
    .filter((event) => event.timerStartedEventAttributes)
    .map((event) => Number(event.timerStartedEventAttributes?.startToFireTimeout?.seconds));
const until = async (done: () => boolean | Promise<boolean>) => {
  for (let count = 0; count < 500 && !(await done()); count++) {
    await environment.sleep('10 seconds');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await done()).toBe(true);
};

describe.each(workflows)('$type', (workflow) => {
  let bundle: Awaited<ReturnType<typeof bundles>>;
  beforeAll(async () => {
    bundle = await bundles(workflow.file);
  });

  test('waits out an outage by itself, then runs the step once more and finishes', async () => {
    const provider = jest.fn().mockResolvedValue(complete);
    for (let count = 0; count < 8; count++) provider.mockResolvedValueOnce(refused());
    const history = await start(bundle.current, workflow, provider, async (handle, activities) => {
      await handle.result();
      expect(activities[workflow.attention]).not.toHaveBeenCalled();
    });
    expect(waits(history)).toEqual([5, 10, 20, 40, 80, 160, 300, 300]);
    expect(provider).toHaveBeenCalledTimes(9);
    await Worker.runReplayHistory({ workflowBundle: bundle.current }, history);
  });

  test('asks for a person after the time limit, and a retry then starts cleanly', async () => {
    let down = true;
    const provider = jest.fn(async () => (down ? refused() : complete)) as jest.Mock;
    let calls = 0;
    const history = await start(bundle.current, workflow, provider, async (handle, activities) => {
      await until(() => activities[workflow.attention].mock.calls.length > 0);
      calls = provider.mock.calls.length;
      if (workflow.type === 'publishingWorkflow')
        expect(activities[workflow.attention]).toHaveBeenCalledWith(
          ref,
          'subsplash-media',
          'PUBLISHING_RETRY_EXHAUSTED',
          undefined
        );
      down = false;
      await handle.signal(publishingResume);
      await handle.result();
      expect(activities[workflow.attention]).toHaveBeenCalledTimes(1);
    });
    const beforeReview = waits(history).slice(0, calls - 1);
    const total = beforeReview.reduce((sum, seconds) => sum + seconds, 0);
    expect(Math.abs(total - PROVIDER_WAIT_MINUTES * 60)).toBeLessThan(10);
    expect(provider).toHaveBeenCalledTimes(calls + 1);
    await Worker.runReplayHistory({ workflowBundle: bundle.current }, history);
  });

  test('can be cancelled while it waits', async () => {
    const provider = jest.fn().mockResolvedValue(refused(600_000));
    const history = await start(bundle.current, workflow, provider, async (handle, activities) => {
      let waiting = false;
      for (let count = 0; count < 500 && !waiting; count++) {
        waiting = waits(await handle.fetchHistory()).length > 0;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      const { cleanupCancelledPublishing: job, cleanupCancelledPublishingEntity: entity } = activities;
      expect(job.mock.calls.length + entity.mock.calls.length).toBe(1);
      expect(activities[workflow.attention]).not.toHaveBeenCalled();
    });
    expect(waits(history)).toEqual([600]);
    expect((history.events ?? []).filter((event) => event.timerFiredEventAttributes)).toEqual([]);
    expect(provider).toHaveBeenCalledTimes(1);
    await Worker.runReplayHistory({ workflowBundle: bundle.current }, history);
  });

  test('other failures keep the short retry, and histories from before this wait still replay', async () => {
    const other = { state: 'failed', code: 'PUBLISHING_TRANSIENT' };
    const run = (code: { code: string }, outcome: object) =>
      start(code, workflow, jest.fn().mockResolvedValueOnce(outcome).mockResolvedValue(complete), async (handle) => {
        await handle.result();
      });
    expect(waits(await run(bundle.current, other))).toEqual([1]);
    const older = await run(bundle.older, refused());
    expect(waits(older)).toEqual([1]);
    await Worker.runReplayHistory({ workflowBundle: bundle.current }, older);
  });
});

test('the wait never asks sooner than the provider wants, nor past the time limit', () => {
  expect([0, 1, 5, 6, 40].map((earlier) => providerWaitMs(0, earlier, 1_800_000))).toEqual([
    5_000, 10_000, 160_000, 300_000, 300_000,
  ]);
  expect(providerWaitMs(90_000, 0, 1_800_000)).toBe(90_000);
  expect(providerWaitMs(0, 9, 120_000)).toBe(120_000);
  expect(providerWaitMs(180_000, 0, 120_000)).toBeUndefined();
  expect(providerWaitMs(0, 0, 0)).toBeUndefined();
});
