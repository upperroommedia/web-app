import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/common';
import { bundlesWorkflow, requestBundleRegeneration } from './index';

test('bundle coordinator routes authoritative metadata to controls and closes after idle', async () => {
  const environment = await TestWorkflowEnvironment.createTimeSkipping();
  const initial = { projectId: 'test-project', jobId: 'initial' },
    latest = { projectId: 'test-project', jobId: 'latest' };
  const regenerateBundle = jest.fn().mockResolvedValue({ state: 'completed' });
  const resolveLatestBundleJob = jest.fn().mockImplementation(async (ref) => ref);
  try {
    const provider = await Worker.create({
      connection: environment.nativeConnection,
      taskQueue: 'urm-orchestration',
      workflowsPath: require.resolve('./index'),
      activities: { regenerateBundle },
    });
    const controls = await Worker.create({
      connection: environment.nativeConnection,
      taskQueue: 'urm-controls',
      activities: { resolveLatestBundleJob, beginDurableJob: async () => {}, finishDurableJob: async () => {} },
    });
    await provider.runUntil(() =>
      controls.runUntil(async () => {
        const handle = await environment.client.workflow.start(bundlesWorkflow, {
          workflowId: 'bundle-controls-test',
          taskQueue: 'urm-orchestration',
          args: [initial],
        });
        await handle.signal(requestBundleRegeneration, latest);
        await handle.signal(requestBundleRegeneration, latest);
        await handle.signal(requestBundleRegeneration, { projectId: 'another-project', jobId: 'foreign' });
        await handle.result();
        expect(regenerateBundle.mock.calls.filter(([ref]) => ref.jobId === 'latest')).toHaveLength(1);
        expect(regenerateBundle.mock.calls.every(([ref]) => ref.projectId === 'test-project')).toBe(true);
        expect(resolveLatestBundleJob).toHaveBeenCalled();
        await Worker.runReplayHistory({ workflowsPath: require.resolve('./index') }, await handle.fetchHistory());
      })
    );
  } finally {
    await environment.teardown();
  }
}, 120000);

test('a newer accepted signal survives supersession between resolution and begin, then replays', async () => {
  const environment = await TestWorkflowEnvironment.createTimeSkipping();
  const first = { projectId: 'urm-app-staging', jobId: 'first' };
  const latest = { ...first, jobId: 'latest' };
  const workflowId = 'bundle-new-signal-during-begin';
  const regenerateBundle = jest.fn().mockResolvedValue(undefined);
  const finishDurableJob = jest.fn().mockResolvedValue(undefined);
  const beginDurableJob = jest.fn(async (candidate: typeof first) => {
    if (candidate.jobId !== first.jobId) return;
    const handle = environment.client.workflow.getHandle(workflowId);
    await handle.signal(requestBundleRegeneration, latest);
    await handle.signal(requestBundleRegeneration, latest);
    throw ApplicationFailure.nonRetryable('Superseded', 'STALE_GENERATION');
  });
  try {
    const workflowBundle = await bundleWorkflowCode({ workflowsPath: require.resolve('./index') });
    const provider = await Worker.create({
      connection: environment.nativeConnection,
      taskQueue: 'urm-orchestration',
      workflowBundle,
      activities: {
        resolveLatestBundleJob: async (input: typeof first) => input,
        beginDurableJob,
        regenerateBundle,
        finishDurableJob,
      },
    });
    // A failed predecessor must still report its failure on dedicated controls.
    const controls = await Worker.create({
      connection: environment.nativeConnection,
      taskQueue: 'urm-controls',
      activities: { finishDurableJob },
    });
    await controls.runUntil(() =>
      provider.runUntil(async () => {
        const handle = await environment.client.workflow.start(bundlesWorkflow, {
          workflowId,
          taskQueue: 'urm-orchestration',
          args: [first],
          workflowExecutionTimeout: '5 minutes',
        });
        await handle.result();
        expect(beginDurableJob.mock.calls).toEqual([[first], [latest]]);
        expect(regenerateBundle.mock.calls).toEqual([[latest]]);
        expect(finishDurableJob.mock.calls).toEqual([
          [first, 'failed'],
          [latest, 'succeeded'],
        ]);
        await Worker.runReplayHistory({ workflowBundle }, await handle.fetchHistory());
      })
    );
  } finally {
    await environment.teardown();
  }
}, 120000);
