import { TestWorkflowEnvironment } from '@temporalio/testing';
import { ApplicationFailure } from '@temporalio/common';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import { repairWaitMs } from './repairWait';

// Runs the workflows as they were before each patch, by turning that patch off in
// the bundle, then replays those histories with the current code.
jest.setTimeout(180000);
const ref = { projectId: 'test-project', jobId: 'older-history' };
const fastTimers = { workflowModules: [require.resolve('./fastTimers.testFixture')] };
let environment: TestWorkflowEnvironment;
beforeAll(async () => {
  environment = await TestWorkflowEnvironment.createLocal();
});
afterAll(() => environment?.teardown());

async function bundles(file: string, patch: string, workflowInterceptorModules: string[] = []) {
  const { code } = await bundleWorkflowCode({ workflowsPath: require.resolve(file), workflowInterceptorModules });
  const older = code.replace(new RegExp(`\\(0,\\s*\\w+\\.patched\\)\\(['"]${patch}['"]\\)`, 'g'), 'false');
  if (older === code) throw new Error(`${patch} is not in the bundle`);
  return { current: { code }, older: { code: older } };
}
async function start(
  workflowBundle: { code: string },
  workflowType: string,
  args: unknown[],
  activities: Record<string, jest.Mock>,
  finish: (handle: Awaited<ReturnType<typeof environment.client.workflow.start>>) => Promise<unknown>
) {
  const create = (taskQueue: string, options = {}) =>
    Worker.create({ connection: environment.nativeConnection, taskQueue, activities, ...options });
  const [workflows, controls] = await Promise.all([
    create('urm-orchestration', { workflowBundle }),
    create('urm-controls'),
  ]);
  return controls.runUntil(() =>
    workflows.runUntil(async () => {
      const handle = await environment.client.workflow.start(workflowType, {
        workflowId: 'older-' + Math.random(),
        taskQueue: 'urm-orchestration',
        args,
      });
      await finish(handle);
      return handle.fetchHistory();
    })
  );
}
type History = Awaited<ReturnType<typeof start>>;
const timers = (history: History) =>
  (history.events ?? [])
    .filter((event) => event.timerStartedEventAttributes)
    .map((event) => Number(event.timerStartedEventAttributes?.startToFireTimeout?.seconds));
const patchMarkers = (history: History, patch: string) =>
  (history.events ?? []).filter((event) =>
    Object.values(event.markerRecordedEventAttributes?.details ?? {}).some((detail) =>
      detail.payloads?.some((payload) => Buffer.from(payload.data ?? []).includes(patch))
    )
  ).length;

test.each([
  ['./index', 'publishingWorkflow'],
  ['./entities', 'publishingEntityWorkflow'],
])(
  '%s applies the next repair write after five seconds, and still replays its half-minute waits',
  async (file, type) => {
    const patch = 'publishing-repair-write-wait-v1';
    const pending = { state: 'blocked', code: 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING' };
    const { current, older } = await bundles(file, patch);
    let refused: unknown[] = [];
    const run = async (bundle: { code: string }, ...results: object[]) => {
      const repairPublishingCritical = jest.fn().mockResolvedValueOnce(pending).mockResolvedValue({
        state: 'completed',
        mode: 'partial_stop',
        contentPreserved: true,
        providerEffects: 'partial',
      });
      for (const result of results) repairPublishingCritical.mockResolvedValueOnce({ ...pending, ...result });
      const history = await start(
        bundle,
        type,
        [ref, { criticalRepairCertificateId: 'f'.repeat(64) }],
        { repairPublishingCritical, beginDurableCriticalRepair: jest.fn(), finishDurableJob: jest.fn() },
        (handle) => expect(handle.result()).rejects.toThrow()
      );
      expect(repairPublishingCritical).toHaveBeenCalledTimes(2 + results.length);
      refused = repairPublishingCritical.mock.calls.map(([, , value]) => value);
      return history;
    };
    const [before, after] = [await run(older), await run(current)];
    expect(timers(before)).toEqual([30]);
    expect(timers(after)).toEqual([5]);
    expect([patchMarkers(before, patch), patchMarkers(after, patch)]).toEqual([0, 1]);
    await Worker.runReplayHistory({ workflowBundle: current }, before);
    await Worker.runReplayHistory({ workflowBundle: current }, after);
    // Refused reads wait as the provider asked, or longer; a committed write ends the slowdown.
    const paused = await run(current, { retryAfterMs: 12_000 }, { retryAfterMs: 0 }, {});
    expect(timers(paused)).toEqual([5, 12, 20, 5]);
    // The repair learns how long it has been refused, so that it can report it.
    expect(refused).toEqual([
      undefined,
      undefined,
      { refusals: 1, waitedMs: 12_000 },
      { refusals: 2, waitedMs: 32_000 },
      undefined,
    ]);
    // Histories written before the repair was told still replay.
    const code = current.code.replace(/,\s*\{\s*refusals,\s*waitedMs,?\s*\}\s*\)/g, ')');
    expect(code).not.toBe(current.code);
    const untold = await run({ code }, { retryAfterMs: 12_000 }, {});
    expect(refused).toEqual([undefined, undefined, undefined, undefined]);
    await Worker.runReplayHistory({ workflowBundle: current }, untold);
    await Worker.runReplayHistory({ workflowBundle: current }, paused);
  }
);

test('the wait grows with refusals in a row, up to five minutes or what the provider asked', () => {
  expect([1, 2, 3, 7, 50].map((refusals) => repairWaitMs(0, refusals))).toEqual([10e3, 20e3, 40e3, 300e3, 300e3]);
  expect(repairWaitMs(900_000, 1)).toBe(900_000);
  expect(repairWaitMs(1e12, 1)).toBe(3_600_000);
  expect(repairWaitMs(undefined, 0)).toBe(5_000);
});

test.each([
  ['./index', 'publishingWorkflow'],
  ['./entities', 'publishingEntityWorkflow'],
])('%s: a new approval ends the wait after a refused read, and older histories still replay', async (file, type) => {
  const patch = 'publishing-repair-refusal-wake-v1';
  const { current, older } = await bundles(file, patch);
  const run = async (bundle: { code: string }, retryAfterMs: number, approval?: string) => {
    const repairPublishingCritical = jest
      .fn()
      .mockResolvedValueOnce({
        state: 'blocked',
        code: 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING',
        retryAfterMs,
      })
      .mockResolvedValue({
        state: 'completed',
        mode: 'partial_stop',
        contentPreserved: true,
        providerEffects: 'partial',
      });
    const history = await start(
      bundle,
      type,
      [ref, { criticalRepairCertificateId: 'e'.repeat(64) }],
      { repairPublishingCritical, beginDurableCriticalRepair: jest.fn(), finishDurableJob: jest.fn() },
      async (handle) => {
        if (approval) {
          const deadline = Date.now() + 30_000;
          while (!timers(await handle.fetchHistory()).length && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          await handle.signal('publishingCriticalRepair', { certificateId: approval });
        }
        await expect(handle.result()).rejects.toThrow();
      }
    );
    return { history, certificates: repairPublishingCritical.mock.calls.map(([, id]) => id) };
  };
  const before = await run(older, 11_000);
  const after = await run(current, 3_600_000, 'f'.repeat(64));
  // An hour is waited in parts, so that a new worker release is noticed too.
  expect([timers(before.history), timers(after.history)]).toEqual([[11], [300]]);
  expect(after.certificates).toEqual(['e'.repeat(64), 'f'.repeat(64)]);
  expect([patchMarkers(before.history, patch), patchMarkers(after.history, patch)]).toEqual([0, 1]);
  for (const { history } of [before, after]) await Worker.runReplayHistory({ workflowBundle: current }, history);
});

test('a refused review check waits for evidence, and still replays histories that retried it', async () => {
  const patch = 'publishing-review-invalid-v1';
  const { current, older } = await bundles('./index', patch, fastTimers.workflowModules);
  const run = async (bundle: { code: string }, checks: number) => {
    const compilePublishingCriticalRepairEvidence = jest.fn(async () => {
      throw ApplicationFailure.nonRetryable('refused', 'OPERATION_INVALID');
    });
    const history = await start(
      bundle,
      'publishingWorkflow',
      [ref, { reviewOnly: { step: 'lists' } }],
      {
        compilePublishingCriticalRepairEvidence,
        beginDurableReview: jest.fn(),
        beginDurableCleanup: jest.fn(),
        finishDurableJob: jest.fn(),
        cleanupCancelledPublishing: jest.fn().mockResolvedValue({ state: 'completed', cancelOnly: true }),
        releasePublishingAudio: jest.fn().mockResolvedValue({ released: true }),
      },
      async (handle) => {
        const deadline = Date.now() + 30_000;
        const waiting = async () =>
          compilePublishingCriticalRepairEvidence.mock.calls.length < checks ||
          (bundle === current && !timers(await handle.fetchHistory()).length);
        while ((await waiting()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        await handle.cancel();
        await expect(handle.result()).rejects.toThrow();
      }
    );
    return { history, checks: compilePublishingCriticalRepairEvidence.mock.calls.length };
  };
  const before = await run(older, 3);
  expect(before.checks).toBeGreaterThanOrEqual(3);
  const after = await run(current, 1);
  expect([after.checks, timers(after.history)]).toEqual([1, [3600]]);
  expect([patchMarkers(before.history, patch), patchMarkers(after.history, patch)]).toEqual([0, 1]);
  for (const { history } of [before, after]) await Worker.runReplayHistory({ workflowBundle: current }, history);
});

test('a review check that never advances slows down and reports itself, and still replays older histories', async () => {
  const patch = 'publishing-review-stalled-v1';
  const { current, older } = await bundles('./index', patch, fastTimers.workflowModules);
  const run = async (bundle: { code: string }, checks: number) => {
    const compilePublishingCriticalRepairEvidence = jest.fn().mockResolvedValue({ state: 'pending' });
    const history = await start(
      bundle,
      'publishingWorkflow',
      [ref, { reviewOnly: { step: 'lists' } }],
      {
        compilePublishingCriticalRepairEvidence,
        beginDurableReview: jest.fn(),
        beginDurableCleanup: jest.fn(),
        finishDurableJob: jest.fn(),
        cleanupCancelledPublishing: jest.fn().mockResolvedValue({ state: 'completed', cancelOnly: true }),
        releasePublishingAudio: jest.fn().mockResolvedValue({ released: true }),
      },
      async (handle) => {
        const deadline = Date.now() + 30000;
        const waiting = async () =>
          compilePublishingCriticalRepairEvidence.mock.calls.length < checks ||
          (bundle === current && !timers(await handle.fetchHistory()).length);
        while ((await waiting()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        await handle.cancel();
        await expect(handle.result()).rejects.toThrow();
      }
    );
    return { history, calls: compilePublishingCriticalRepairEvidence.mock.calls.length };
  };
  const before = await run(older, 15);
  expect(before.calls).toBeGreaterThanOrEqual(15);
  const after = await run(current, 10);
  expect(after.calls).toBe(10);
  expect(timers(after.history)).toEqual([300]);
  for (const { history } of [before, after]) await Worker.runReplayHistory({ workflowBundle: current }, history);
});
