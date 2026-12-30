import { ApplicationFailure } from '@temporalio/common';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';

test('staging runs routine work and replays without any controls poller', async () => {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: require.resolve('./index') });
  const queue = 'urm-orchestration';
  const done = async () => ({ state: 'completed' });
  const ready = async () => ({ kind: 'ready' });
  const succeed = async () => undefined;
  const workers: Worker[] = [];
  const ref = { projectId: 'urm-app-staging', jobId: 'first' };
  const expected = new Map<string, string>();
  const start = async (taskQueue: string, activities: Record<string, (...args: any[]) => Promise<any>>) => {
    for (const name of Object.keys(activities)) expected.set(name, taskQueue);
    workers.push(
      await Worker.create({
        connection: env.nativeConnection,
        taskQueue,
        activities,
        ...(taskQueue === queue ? { workflowBundle } : {}),
      })
    );
  };
  try {
    await start(queue, {
      registerMediaObserver: succeed,
      readMediaCompletion: async () => ({ kind: 'succeeded' }),
      beginDurableJob: succeed,
      finishDurableJob: succeed,
      resolveLatestBundleJob: async () => ref,
      regenerateBundle: done,
      executePublishingEntityActivity: done,
      loadPublishingPlan: async () => ({
        sermonId: 's1',
        action: 'publish',
        generation: 1,
        lists: true,
        series: true,
        soundcloud: true,
        needsMedia: true,
        needsSoundCloud: true,
      }),
      ensurePublishingMedia: done,
      checkPublishingMediaReady: done,
      ensurePublishingSoundCloud: done,
      checkPublishingSoundCloudReady: done,
      applyPublishingLists: done,
      applyPublishingSeries: done,
      commitPublishingProjection: done,
      releasePublishingAudio: async () => ({ released: true }),
      validateAccountOperation: done,
      applyAccountClaims: done,
      revokeAccountSessions: done,
      createAccountSpeaker: done,
      resolveAccountDocument: done,
      notifyAccountOutcome: done,
    });
    await start('urm-media', {
      prepareMedia: ready,
      acquireMedia: ready,
      mergeMedia: ready,
      publishMedia: ready,
      cleanupMedia: succeed,
      readMediaObservers: async () => [],
    });
    await start('urm-email', { deliverEmail: async () => 'confirmed' });
    await start('urm-search', {
      syncSearchDocument: async () => {
        throw ApplicationFailure.nonRetryable('Superseded', 'STALE_GENERATION');
      },
      finishSearch: succeed,
      searchBackfillPage: async () => ({ jobs: [ref], complete: true }),
      confirmSearchPage: async () => true,
      finishSearchBackfill: succeed,
    });
    await start('urm-images', {
      getImageDisposition: async () => 'continue',
      prepareImage: succeed,
      allocateImage: succeed,
      uploadImageBytes: succeed,
      commitImage: succeed,
      finishImage: succeed,
      deleteImageProviders: succeed,
    });
    const observed = new Set<string>();
    const run = async (type: string, input: unknown = ref) => {
      const handle = await env.client.workflow.start(type, {
        taskQueue: queue,
        args: [input],
        workflowId: 'test-' + type,
        workflowExecutionTimeout: '5 minutes',
      });
      await handle.result();
      const history = await handle.fetchHistory();
      for (const event of history.events ?? []) {
        const info = event.activityTaskScheduledEventAttributes;
        if (!info) continue;
        const name = info.activityType!.name!;
        expect(info.taskQueue?.name).toEqual(expected.get(name));
        observed.add(name);
      }
      await Worker.runReplayHistory({ workflowBundle }, history);
    };
    async function exercise(i = 0): Promise<void> {
      if (i < workers.length) return workers[i].runUntil(() => exercise(i + 1));
      await run('accountsWorkflow');
      await run('publishingEntityWorkflow');
      await run('publishingWorkflow');
      await run('bundlesWorkflow');
      await run('ImageIngest');
      await run('ImageDelete');
      await run('SearchDocument');
      await run('SearchBackfill', { ref });
      await run('emailDeliveryWorkflow');
      await run('AwaitSermonAudio', {
        ref: { ...ref, revision: 1, sermonId: 'first', requestVersion: '0123456789abcdef' },
        mediaTaskQueue: 'urm-media',
        observerTaskQueue: queue,
      });
      await run('SermonAudioCoordinator', {
        initial: { ...ref, revision: 1, sermonId: 'first', requestVersion: '0123456789abcdef' },
        mediaTaskQueue: 'urm-media',
      });
    }
    await exercise();
    expect([...observed].sort()).toEqual([...expected.keys()].sort());
  } finally {
    await env.teardown();
  }
}, 120000);

test('a single staging media worker handles Signal-With-Start, duplicate delivery and idle expiry', async () => {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: require.resolve('./index') });
  const taskQueue = 'urm-media';
  const initial = {
    projectId: 'urm-app-staging',
    jobId: 'first',
    revision: 1,
    sermonId: 'single-pool',
    requestVersion: '0123456789abcdef',
  };
  const workflowId = 'audio:' + initial.projectId + ':' + initial.sermonId;
  const ready = async () => ({ kind: 'ready' });
  const prepareMedia = jest.fn(ready);
  try {
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowBundle,
      activities: {
        prepareMedia,
        acquireMedia: ready,
        mergeMedia: ready,
        publishMedia: ready,
        cleanupMedia: async () => undefined,
        readMediaObservers: async () => [],
      },
    });
    const request = () =>
      env.client.workflow.signalWithStart('SermonAudioCoordinator', {
        taskQueue,
        workflowId,
        args: [{ initial, mediaTaskQueue: taskQueue }],
        signal: 'media.request',
        signalArgs: [initial],
        workflowExecutionTimeout: '5 minutes',
      });
    // Both deliveries are queued while no poller is running.
    const handle = await request();
    await request();
    await worker.runUntil(handle.result());
    expect(prepareMedia).toHaveBeenCalledTimes(1);
    const history = await handle.fetchHistory();
    const activities = history.events!.flatMap((e) =>
      e.activityTaskScheduledEventAttributes ? [e.activityTaskScheduledEventAttributes] : []
    );
    expect(activities.map((a) => a.activityType?.name)).toEqual([
      'prepareMedia',
      'acquireMedia',
      'mergeMedia',
      'publishMedia',
      'cleanupMedia',
      'readMediaObservers',
    ]);
    expect(new Set(activities.map((a) => a.taskQueue?.name))).toEqual(new Set([taskQueue]));
    expect(history.events![0].workflowExecutionStartedEventAttributes?.taskQueue?.name).toBe(taskQueue);
    await Worker.runReplayHistory({ workflowBundle }, history);
  } finally {
    await env.teardown();
  }
}, 120000);
