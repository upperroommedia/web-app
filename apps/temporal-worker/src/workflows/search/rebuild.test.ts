import { randomUUID } from 'node:crypto';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils';
import { WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { createLocalTestEnvironment } from '../../test-support/local-test-environment';
import histories from './histories.fixture.json';
import { SearchRebuild } from './rebuild';

const workflowsPath = require.resolve('../index');
const ref = { projectId: 'urm-app', jobId: 'rebuild' };

/** Firestore and Algolia as two sets. Activities do what the real ones do, in the same order. */
function world(documents: string[], records: string[] = [], pageSize = 2) {
  const docs = new Set(documents),
    index = new Set(records),
    failed = new Set<string>(), // Documents with a failure row, which the stale listing includes.
    calls: string[] = [],
    finished: unknown[][] = [];
  const page = (all: string[], cursor?: string) => {
    const rest = all.sort().filter((id) => cursor === undefined || id > cursor);
    const ids = rest.slice(0, pageSize);
    return { ids, ...(rest.length > pageSize ? { cursor: ids.at(-1) } : {}) };
  };
  const activities = {
    listSearchDocuments: jest.fn(async (_ref: unknown, cursor?: string) => {
      calls.push('list');
      return page([...docs], cursor);
    }),
    listStaleSearchRecords: jest.fn(async (_ref: unknown, cursor?: string) => {
      calls.push('stale');
      const stale = [...index].filter((id) => !docs.has(id));
      return page([...new Set([...stale, ...failed])], cursor) as {
        ids: string[];
        cursor?: string;
        needsApproval?: number;
      };
    }),
    reconcileSearchDocuments: jest.fn(async (_ref: unknown, ids: string[]) => {
      calls.push(`write ${ids.join(',')}`);
      for (const id of ids) docs.has(id) ? index.add(id) : index.delete(id);
      const present = ids.filter((id) => docs.has(id)).length;
      return { present, absent: ids.length - present, rejected: [] as string[] };
    }),
    finishSearchRebuild: jest.fn(async (...args: unknown[]) => {
      finished.push([Context.current().info.taskQueue, ...args.slice(1)]);
      return true;
    }),
  };
  return { docs, index, failed, calls, finished, activities };
}
type World = ReturnType<typeof world>;

async function until(check: () => boolean | Promise<boolean>, stage = 'state') {
  for (let i = 0; i < 1200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Expected ${stage} was not reached`);
}
const versioning = (deploymentName: string, buildId: string) => ({
  workerDeploymentOptions: {
    version: { deploymentName, buildId },
    useWorkerVersioning: true,
    defaultVersioningBehavior: 'PINNED' as const,
  },
});

describe.each([['time skipping'], ['local server']])('%s', (kind) => {
  const skipping = kind === 'time skipping';
  let environment: TestWorkflowEnvironment;
  beforeAll(async () => {
    environment = skipping ? await TestWorkflowEnvironment.createTimeSkipping() : await createLocalTestEnvironment();
  }, 120_000);
  afterAll(async () => environment?.teardown());

  /** The production split: workflow code, provider activities and controls on separate queues. */
  async function withWorkers(
    fake: World['activities'],
    run: () => Promise<void>,
    options: object = {},
    path = workflowsPath
  ) {
    const base = { connection: environment.nativeConnection, shutdownForceTime: '80 seconds', ...options };
    const { finishSearchRebuild } = fake;
    const [a, b, c] = await Promise.all([
      Worker.create({ ...base, taskQueue: 'urm-orchestration', workflowsPath: path, maxCachedWorkflows: 0 }),
      Worker.create({ ...base, taskQueue: 'urm-search', activities: fake }),
      Worker.create({ ...base, taskQueue: 'urm-controls', activities: { finishSearchRebuild } }),
    ]);
    await a.runUntil(() => b.runUntil(() => c.runUntil(run)));
  }
  const start = () =>
    environment.client.workflow.start(SearchRebuild, {
      workflowId: `rebuild-${randomUUID()}`,
      taskQueue: 'urm-orchestration',
      args: [{ ref }],
    });

  if (skipping) {
    test('checks first, writes every page, then removes stale records', async () => {
      const w = world(['a', 'b', 'c'], ['a', 'ghost']);
      await withWorkers(w.activities, async () => {
        const handle = await start();
        await handle.result();
        expect(w.calls).toEqual(['stale', 'list', 'write a,b', 'list', 'write c', 'stale', 'write ghost']);
        expect([...w.index].sort()).toEqual(['a', 'b', 'c']);
        expect(w.finished).toEqual([['urm-search', 'succeeded', { count: 3, removedCount: 1, rejectedCount: 0 }]]);
        await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory());
      });
    }, 120_000);

    test('an empty index and collection finish without a write', async () => {
      const w = world([]);
      await withWorkers(w.activities, async () => {
        await (await start()).result();
        expect(w.calls).toEqual(['stale', 'list', 'stale']);
      });
    }, 120_000);

    test('a worker that dies after writing is retried with the same IDs, even if the document is gone', async () => {
      const w = world(['a', 'b']);
      const normal = w.activities.reconcileSearchDocuments.getMockImplementation()!;
      w.activities.reconcileSearchDocuments.mockImplementationOnce(async (...args) => {
        await normal(...args);
        w.docs.delete('a');
        // No result and no heartbeat, like a killed process. The server notices after 30 seconds.
        await Context.current().cancelled;
        throw new Error('unreachable');
      });
      await withWorkers(w.activities, async () => {
        await (await start()).result();
        expect(w.calls).toEqual(['stale', 'list', 'write a,b', 'write a,b', 'stale']);
        expect([...w.index]).toEqual(['b']);
      });
    }, 120_000);

    test('long rebuilds continue as new without losing or repeating a page', async () => {
      const ids = Array.from({ length: 60 }, (_, i) => `d${String(i).padStart(2, '0')}`);
      const w = world(ids, [], 1);
      await withWorkers(w.activities, async () => {
        const handle = await start();
        await handle.result();
        expect(w.calls.filter((call) => call.startsWith('write'))).toEqual(ids.map((id) => `write ${id}`));
        expect(w.finished).toEqual([['urm-search', 'succeeded', { count: 60, removedCount: 0, rejectedCount: 0 }]]);
        const latest = await environment.client.workflow.getHandle(handle.workflowId).describe();
        expect(latest.runId).not.toBe(handle.firstExecutionRunId);
      });
    }, 120_000);

    test('a newer rebuild ends this one', async () => {
      const w = world(['a']);
      w.activities.listSearchDocuments.mockRejectedValue(ApplicationFailure.nonRetryable('old', 'STALE_GENERATION'));
      await withWorkers(w.activities, async () => {
        await (await start()).result();
        expect(w.finished).toEqual([['urm-search', 'superseded', { count: 0, removedCount: 0, rejectedCount: 0 }]]);
      });
    }, 120_000);

    test('workflow code still replays histories recorded before SearchRebuild existed', async () => {
      expect(Object.keys(histories)).toHaveLength(8);
      for (const [name, history] of Object.entries(histories)) {
        const [, project, job] = /^(production|staging)-(.+)$/.exec(name)!;
        const workflowId = `search:${project === 'production' ? 'urm-app' : 'urm-app-staging'}:${job}`;
        await Worker.runReplayHistory({ workflowsPath }, historyFromJSON(history), workflowId);
      }
    }, 120_000);
    return;
  }

  test('a failing page waits for a person, then resumes with the IDs already listed', async () => {
    const w = world(['a', 'b', 'c']);
    w.activities.reconcileSearchDocuments.mockRejectedValueOnce(
      ApplicationFailure.nonRetryable('rejected', 'SearchAuthorizationRejected')
    );
    await withWorkers(w.activities, async () => {
      const handle = await start();
      await until(() => w.finished.length === 1);
      expect(w.finished[0]).toEqual([
        'urm-controls',
        'needs_attention',
        { count: 0, removedCount: 0, rejectedCount: 0, stoppedBy: 'SearchAuthorizationRejected' },
      ]);
      await handle.signal('search.resume');
      await handle.result();
      expect(w.calls).toEqual(['stale', 'list', 'write a,b', 'list', 'write c', 'stale']);
      await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory());
    });
  }, 120_000);

  test('oversized records do not stop the others, and resuming retries only them', async () => {
    const w = world(['a', 'b', 'c']);
    w.activities.reconcileSearchDocuments.mockResolvedValueOnce({ present: 1, absent: 0, rejected: ['b'] });
    await withWorkers(w.activities, async () => {
      const handle = await start();
      await until(() => w.finished.length === 1);
      expect(w.finished).toEqual([
        [
          'urm-controls',
          'needs_attention',
          { count: 2, removedCount: 0, rejectedCount: 1, stoppedBy: 'SearchRecordRejected' },
        ],
      ]);
      await handle.signal('search.resume');
      await handle.result();
      expect(w.calls.at(-1)).toBe('write b');
      expect(w.finished[1]).toEqual(['urm-search', 'succeeded', { count: 3, removedCount: 0, rejectedCount: 0 }]);
    });
  }, 120_000);

  test('a document that is too large is tried and counted once, although its failure is listed again', async () => {
    const w = world(['a', 'b', 'c']);
    const normal = w.activities.reconcileSearchDocuments.getMockImplementation()!;
    let tooLarge = true;
    w.activities.reconcileSearchDocuments.mockImplementation(async (_ref, ids) => {
      const { present, absent } = await normal(_ref, ids);
      if (!tooLarge || !ids.includes('b')) return { present, absent, rejected: [] };
      w.failed.add('b');
      return { present: present - 1, absent, rejected: ['b'] };
    });
    await withWorkers(w.activities, async () => {
      const handle = await start();
      await until(() => w.finished.length === 1);
      expect(w.finished[0][2]).toMatchObject({ count: 2, rejectedCount: 1 });
      expect(w.calls.filter((call) => call.includes('b') && call.startsWith('write'))).toEqual(['write a,b']);
      tooLarge = false;
      await handle.signal('search.resume');
      await handle.result();
      expect(w.finished[1]).toEqual(['urm-search', 'succeeded', { count: 3, removedCount: 0, rejectedCount: 0 }]);
    });
  }, 120_000);

  test('an implausible removal count stops everything before the first write', async () => {
    const w = world(['a'], ['ghost']);
    w.activities.listStaleSearchRecords.mockResolvedValue({ ids: [], needsApproval: 1 });
    await withWorkers(w.activities, async () => {
      const handle = await start();
      await until(() => w.finished.length === 1);
      await handle.cancel();
      await expect(handle.result()).rejects.toBeInstanceOf(WorkflowFailedError);
      // Cancelling must not erase why it stopped or how many records were affected.
      const why = { stoppedBy: 'SearchRemovalNeedsApproval', staleCount: 1 };
      const counts = { count: 0, removedCount: 0, rejectedCount: 0, ...why };
      expect(w.finished).toEqual([
        ['urm-controls', 'needs_attention', counts],
        ['urm-controls', 'cancelled', counts],
      ]);
      expect(w.activities.reconcileSearchDocuments).not.toHaveBeenCalled();
      expect([...w.index]).toEqual(['ghost']);
    });
  }, 120_000);

  test.each([
    ['confirms its page once more', true],
    ['reports a page it could not confirm', false],
  ])(
    'a cancelled rebuild %s before it stops',
    async (_name, confirmable) => {
      const w = world(['a', 'b']);
      const normal = w.activities.reconcileSearchDocuments.getMockImplementation()!;
      let writing = false;
      if (!confirmable)
        w.activities.reconcileSearchDocuments.mockImplementation(async () => {
          throw ApplicationFailure.nonRetryable('down', 'SearchProviderUnavailable');
        });
      w.activities.reconcileSearchDocuments.mockImplementationOnce(async (...args) => {
        await normal(...args);
        w.docs.delete('a');
        writing = true;
        const context = Context.current();
        const beat = setInterval(() => context.heartbeat(), 50);
        await context.cancelled.finally(() => clearInterval(beat));
        throw new Error('unreachable');
      });
      await withWorkers(w.activities, async () => {
        const handle = await start();
        await until(() => writing);
        await handle.cancel();
        await expect(handle.result()).rejects.toBeInstanceOf(WorkflowFailedError);
        expect((await handle.describe()).status.name).toBe('CANCELLED');
        expect(w.index.has('a')).toBe(!confirmable);
        const counts = confirmable
          ? { count: 1, removedCount: 1, rejectedCount: 0 }
          : { count: 0, removedCount: 0, rejectedCount: 0, status: 'unconfirmed_writes' };
        expect(w.finished).toEqual([['urm-controls', 'cancelled', counts]]);
      });
    },
    120_000
  );

  test('cancelling without any search worker still finishes, and says what was not confirmed', async () => {
    const w = world(['a']);
    const { finishSearchRebuild } = w.activities;
    const base = { connection: environment.nativeConnection };
    const workflows = await Worker.create({
      ...base,
      taskQueue: 'urm-orchestration',
      workflowsPath,
      interceptors: { workflowModules: [require.resolve('../../test-support/faster-timeouts')] },
    });
    const controls = await Worker.create({ ...base, taskQueue: 'urm-controls', activities: { finishSearchRebuild } });
    const progress = { phase: 'documents' as const, cursor: 'a', pending: ['a'], rejected: [], count: 7, removed: 0 };
    await workflows.runUntil(() =>
      controls.runUntil(async () => {
        const handle = await environment.client.workflow.start(SearchRebuild, {
          workflowId: `rebuild-${randomUUID()}`,
          taskQueue: 'urm-orchestration',
          args: [{ ref, progress }],
        });
        const writes = async () =>
          ((await handle.fetchHistory()).events ?? [])
            .map((event) => event.activityTaskScheduledEventAttributes)
            .filter((scheduled) => scheduled?.activityType?.name === 'reconcileSearchDocuments');
        await until(async () => (await writes()).length === 1);
        await handle.cancel();
        await until(() => w.finished.length === 1, 'cancelled');
        await expect(handle.result()).rejects.toBeInstanceOf(WorkflowFailedError);
        const counts = { count: 7, removedCount: 0, rejectedCount: 0, status: 'unconfirmed_writes' };
        expect(w.finished).toEqual([['urm-controls', 'cancelled', counts]]);
        // A stopped worker gets ten minutes to start, which is one second here.
        expect(Number((await writes())[1]!.scheduleToStartTimeout!.seconds)).toBe(1);
      })
    );
  }, 60_000);

  describe('worker rollback', () => {
    // The search workflows alone: a build from before SearchRebuild was added.
    const olderBuild = require.resolve('./index');
    async function makeCurrent(deploymentName: string, buildId: string) {
      const service = environment.connection.workflowService,
        namespace = environment.namespace ?? 'default';
      await until(async () => {
        const version = await service
          .describeWorkerDeploymentVersion({ namespace, deploymentVersion: { deploymentName, buildId } })
          .catch(() => undefined);
        const queues = version?.workerDeploymentVersionInfo?.taskQueueInfos ?? [];
        return ['urm-orchestration', 'urm-search', 'urm-controls'].every((name) =>
          queues.some((queue) => queue.name === name)
        );
      }, `${buildId} registration`);
      const request = { namespace, deploymentName, buildId, identity: 'test', ignoreMissingTaskQueues: true };
      await service.setWorkerDeploymentCurrentVersion(request);
      await until(async () => {
        const actual = await service.describeWorkerDeployment({ namespace, deploymentName });
        const routing = actual.workerDeploymentInfo?.routingConfig;
        return routing?.currentDeploymentVersion?.buildId === buildId;
      }, `${buildId} current`);
    }

    test('a running rebuild finishes on the build that started it', async () => {
      const deployment = `rollback-${randomUUID()}`,
        w = world(['a', 'b']),
        old = world([]);
      const normal = w.activities.reconcileSearchDocuments.getMockImplementation()!;
      let release!: () => void,
        writing = false;
      const gate = new Promise<void>((resolve) => (release = resolve));
      w.activities.reconcileSearchDocuments.mockImplementationOnce(async (...args) => {
        writing = true;
        await gate;
        return normal(...args);
      });
      const onNew = async () => {
        await makeCurrent(deployment, 'new');
        const handle = await start();
        await until(() => writing);
        await makeCurrent(deployment, 'old');
        release();
        await handle.result();
        expect([...w.index].sort()).toEqual(['a', 'b']);
        expect(old.calls).toEqual([]);
      };
      await withWorkers(
        old.activities,
        () => withWorkers(w.activities, onNew, versioning(deployment, 'new')),
        versioning(deployment, 'old'),
        olderBuild
      );
    }, 180_000);

    test('a waiting rebuild survives a build without it and keeps its listed IDs', async () => {
      const deployment = `rollback-${randomUUID()}`,
        w = world(['a', 'b']);
      w.activities.reconcileSearchDocuments.mockRejectedValueOnce(
        ApplicationFailure.nonRetryable('rejected', 'SearchAuthorizationRejected')
      );
      let id = '',
        firstRun = '';
      // Not tied to one run, so it always follows the latest.
      const latest = () => environment.client.workflow.getHandle(id);
      const onOld = async () => {
        await makeCurrent(deployment, 'old');
        await latest().signal('search.resume');
        // It moves to the older build, which cannot run it. It must wait, not fail.
        await until(async () => (await latest().describe()).runId !== firstRun, 'rotation');
        await until(async () => {
          const { events } = await latest().fetchHistory();
          return Boolean(events?.some((event) => event.workflowTaskFailedEventAttributes));
        }, 'unsupported build');
        expect((await latest().describe()).status.name).toBe('RUNNING');
      };
      await withWorkers(
        w.activities,
        async () => {
          await makeCurrent(deployment, 'new');
          const handle = await start();
          id = handle.workflowId;
          firstRun = handle.firstExecutionRunId;
          await until(() => w.finished.length === 1);
          await withWorkers(world([]).activities, onOld, versioning(deployment, 'old'), olderBuild);
        },
        versioning(deployment, 'new')
      );
      await withWorkers(
        w.activities,
        async () => {
          await makeCurrent(deployment, 'fixed');
          await latest().result();
        },
        versioning(deployment, 'fixed')
      );
      expect(w.calls).toEqual(['stale', 'list', 'write a,b', 'stale']);
      expect([...w.index].sort()).toEqual(['a', 'b']);
      expect(w.finished.at(-1)?.[1]).toBe('succeeded');
    }, 180_000);
  });
});
