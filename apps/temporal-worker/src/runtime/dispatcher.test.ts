import { providerMutationFingerprint } from '../../../../functions/src/temporal/publishing/providerMutationGuard';
import { durableEntityKey } from '@upperroom/orchestration/job-store';
import { OutboxDispatcher } from './dispatcher';
import { createServerlessDispatchHandler } from './serverless-dispatch';
import { loadRuntimeConfig } from './config';
import { safeActivities } from './safe-activities';
import {
  ApplicationFailure,
  CancelledFailure,
  defaultPayloadConverter,
  WorkflowIdReusePolicy,
} from '@temporalio/common';
const mockContext: any = { cancellationSignal: { aborted: false }, info: { attempt: 1 } };
jest.mock('@temporalio/activity', () => ({ Context: { current: () => mockContext } }));

const ref = { projectId: 'test-project', jobId: 'job1' };
const dispatch = {
  ref,
  workflowType: 'testWorkflow',
  workflowId: 'test:test-project:job1',
  taskQueue: 'urm-orchestration',
};
function harness(records: Record<string, any>, now: number | (() => number) = 1000, requireOpenAdmission = false) {
  const doc = (id: string): any => ({
    id,
    path: id,
    get: async () => ({ exists: !!records[id], data: () => records[id], get: (field: string) => records[id]?.[field] }),
    collection: (child: string) => ({ doc: (key: string) => doc(`${id}/${child}/${key}`) }),
    update: async (patch: any) => Object.assign(records[id], patch),
  });
  const db: any = {
    doc,
    runTransaction: async (run: any) =>
      run({
        get: async (reference: any) => ({ data: () => structuredClone(records[reference.id]) }),
        update: (reference: any, patch: any) => Object.assign(records[reference.id], patch),
      }),
    collection: (collection: string) => {
      const filters: Array<[string, string, any]> = [];
      const query: any = {
        doc: (id: string) => doc(collection + '/' + id),
        where: (key: string, op: string, value: any) => {
          filters.push([key, op, value]);
          return query;
        },
        orderBy: () => query,
        limit: () => query,
        get: async () => ({
          docs: Object.entries(records)
            .filter(
              ([id, value]) =>
                id.startsWith(collection + '/') &&
                filters.every(([k, op, v]) => (op === '==' ? value[k] === v : value[k] <= v))
            )
            .map(([id]) => ({ ref: doc(id) })),
        }),
      };
      return query;
    },
  };
  const workflow = {
    start: jest.fn().mockResolvedValue({}),
    options: {
      namespace: 'test-namespace',
      identity: 'test-dispatcher',
      loadedDataConverter: { payloadConverter: defaultPayloadConverter, payloadCodecs: [] },
    },
    getHandle: jest.fn().mockReturnValue({ cancel: jest.fn(), signal: jest.fn() }),
  };
  const workflowService = { signalWithStartWorkflowExecution: jest.fn().mockResolvedValue({}) };
  const dispatcher = new OutboxDispatcher({
    db,
    client: { workflow, workflowService } as any,
    projectId: ref.projectId,
    now: typeof now === 'number' ? () => now : now,
    leaseMs: 100,
    requireOpenAdmission,
  });
  return { dispatcher, workflow, workflowService, db };
}
const pending = (extra: any = {}) => ({
  state: 'pending',
  dispatch,
  attempt: 0,
  nextAttemptAt: 0,
  leaseExpiresAt: 0,
  ...extra,
});
test('dispatches a stable workflow and acknowledges only after Temporal accepts it', async () => {
  const records = { 'durableJobOutbox/a': pending() };
  const { dispatcher, workflow } = harness(records);
  await dispatcher.tick();
  expect(workflow.start).toHaveBeenCalledWith(
    'testWorkflow',
    expect.objectContaining({ workflowId: dispatch.workflowId, args: [ref] })
  );
  expect(records['durableJobOutbox/a'].state).toBe('dispatched');
  expect(dispatcher.healthy).toBe(true);
});
test.each([
  ['emailDeliveryWorkflow', 'urm-email'],
  ['SearchDocument', 'urm-search'],
  ['SearchBackfill', 'urm-search'],
  ['ImageIngest', 'urm-images'],
  ['ImageDelete', 'urm-images'],
  ['ImageReceiptReconciliation', 'urm-images'],
])('dispatches pending %s work on the workflow queue with the original workflow ID', async (workflowType, oldQueue) => {
  const legacy = { ...dispatch, workflowType, taskQueue: oldQueue };
  const records = {
    'durableJobOutbox/a': pending({ dispatch: legacy }),
    'durableJobOutbox/b': pending({ dispatch: legacy, state: 'dispatched' }),
  };
  const { dispatcher, workflow } = harness(records);
  await dispatcher.tick();
  expect(workflow.start).toHaveBeenCalledTimes(1);
  expect(workflow.start).toHaveBeenCalledWith(
    workflowType,
    expect.objectContaining({ workflowId: legacy.workflowId, taskQueue: 'urm-orchestration', args: [ref] })
  );
  expect(records['durableJobOutbox/a'].dispatch.taskQueue).toBe(oldQueue);
});

test('preserves a different explicit queue for a known workflow type', async () => {
  const records = {
    'durableJobOutbox/a': pending({
      dispatch: { ...dispatch, workflowType: 'SearchDocument', taskQueue: 'explicit-search' },
    }),
  };
  const { dispatcher, workflow } = harness(records);
  await dispatcher.tick();
  expect(workflow.start).toHaveBeenCalledWith(
    'SearchDocument',
    expect.objectContaining({ taskQueue: 'explicit-search' })
  );
});
test('a missing queue cannot default to orchestration for an unknown workflow type', async () => {
  const records = { 'durableJobOutbox/a': pending({ dispatch: { ...dispatch, taskQueue: undefined } }) };
  const { dispatcher, workflow } = harness(records);
  await dispatcher.tick();
  expect(workflow.start).not.toHaveBeenCalled();
  expect(records['durableJobOutbox/a'].state).toBe('pending');
});

test('recovers an expired lease and safely confirms an ambiguous previous start', async () => {
  const records = { 'durableJobOutbox/a': pending({ state: 'dispatching', leaseExpiresAt: 900, leaseToken: 'old' }) };
  const { dispatcher, workflow } = harness(records);
  workflow.start.mockRejectedValue(
    Object.assign(new Error('already started'), { name: 'WorkflowExecutionAlreadyStartedError' })
  );
  await dispatcher.tick();
  expect(records['durableJobOutbox/a'].state).toBe('dispatched');
  expect(records['durableJobOutbox/a'].leaseToken).not.toBe('old');
});
test('never steals an unexpired lease', async () => {
  const { dispatcher, workflow } = harness({
    'durableJobOutbox/a': pending({ state: 'dispatching', leaseExpiresAt: 1100 }),
  });
  await dispatcher.tick();
  expect(workflow.start).not.toHaveBeenCalled();
});
test('reuses the native signal-with-start ID for the same outbox document and isolates distinct submissions', async () => {
  let clock = 1000;
  const singleton = { ...dispatch, startArgs: { initial: ref }, signal: { name: 'request', args: ref } };
  const records = {
    'durableJobOutbox/a': pending({ dispatch: singleton }),
    'durableJobOutbox/b': pending({ dispatch: singleton, nextAttemptAt: 4000 }),
  };
  const { dispatcher, workflowService } = harness(records, () => clock);
  const rpc = workflowService.signalWithStartWorkflowExecution;
  rpc.mockRejectedValueOnce(new Error('lost response'));
  await dispatcher.tick();
  expect(records['durableJobOutbox/a'].state).toBe('pending');
  clock = 4000;
  await dispatcher.tick();
  expect(rpc).toHaveBeenCalledTimes(3);
  const [first, retry, other] = rpc.mock.calls.map(([request]) => request);
  expect(first).toMatchObject({
    requestId: expect.stringMatching(/^[a-f0-9]{64}$/),
    namespace: 'test-namespace',
    workflowId: singleton.workflowId,
    workflowType: { name: singleton.workflowType },
    taskQueue: { name: singleton.taskQueue },
    signalName: 'request',
    input: { payloads: [defaultPayloadConverter.toPayload({ initial: ref })] },
    signalInput: { payloads: [defaultPayloadConverter.toPayload(ref)] },
  });
  expect(retry).toEqual(first);
  expect(other.requestId).not.toBe(first.requestId);
  expect(records['durableJobOutbox/a'].state).toBe('dispatched');
});
test('cross-project records fail before reaching Temporal', async () => {
  const { dispatcher, workflow } = harness({
    'durableJobOutbox/a': pending({ dispatch: { ...dispatch, ref: { ...ref, projectId: 'production' } } }),
  });
  await expect(dispatcher.tick()).rejects.toThrow('OUTBOX_PROJECT_MISMATCH');
  expect(workflow.start).not.toHaveBeenCalled();
});
test('cancel commands signal singleton cancellation without destroying its coordinator', async () => {
  const records = {
    'durableJobCommands/a': pending({
      dispatch: undefined,
      ...ref,
      workflowId: dispatch.workflowId,
      action: 'cancel',
      signal: { name: 'media.cancel', args: [ref.jobId] },
    }),
  };
  const { dispatcher, workflow } = harness(records);
  await dispatcher.tick();
  expect(workflow.getHandle).toHaveBeenCalledWith(dispatch.workflowId);
  expect(workflow.getHandle().signal).toHaveBeenCalledWith('media.cancel', ref.jobId);
  expect(workflow.getHandle().cancel).not.toHaveBeenCalled();
});
test('lost acknowledgements remain pending with bounded backoff and readiness false', async () => {
  const records = { 'durableJobOutbox/a': pending() };
  const { dispatcher, workflow } = harness(records);
  workflow.start.mockRejectedValue(new Error('network'));
  await dispatcher.tick();
  expect(records['durableJobOutbox/a'].state).toBe('pending');
  expect(records['durableJobOutbox/a'].nextAttemptAt).toBeGreaterThan(1000);
  expect(dispatcher.healthy).toBe(false);
});
test('a signal RPC rejected without a reason stays pending until acknowledged on retry', async () => {
  let clock = 1000;
  const row = pending({ dispatch: { ...dispatch, signal: { name: 'request', args: ref } } });
  const { dispatcher, workflowService } = harness({ 'durableJobOutbox/a': row }, () => clock);
  workflowService.signalWithStartWorkflowExecution.mockRejectedValueOnce(undefined);
  await dispatcher.tick();
  expect(row.state).toBe('pending');
  expect(row.nextAttemptAt).toBeGreaterThan(clock);
  expect(dispatcher.healthy).toBe(false);
  clock = row.nextAttemptAt;
  await dispatcher.tick();
  expect(workflowService.signalWithStartWorkflowExecution).toHaveBeenCalledTimes(2);
  expect(row.state).toBe('dispatched');
});
test('rejects namespace/project mismatch and missing production TLS before startup', () => {
  const env = { FIREBASE_PROJECT_ID: 'test', TEMPORAL_NAMESPACE: 'other' };
  expect(() => loadRuntimeConfig(env)).toThrow('namespace');
  expect(() => loadRuntimeConfig({ ...env, TEMPORAL_NAMESPACE: 'test', NODE_ENV: 'production' })).toThrow('mutual TLS');
});
test('sanitizes raw provider secrets and ApplicationFailure details', async () => {
  const activities = safeActivities({
    raw: async () => {
      throw { message: 'secret', config: { headers: { Authorization: 'token' } } };
    },
    known: async () => {
      throw ApplicationFailure.nonRetryable('private signed URL', 'AMBIGUOUS', 'private-detail');
    },
    cancel: async () => {
      throw new CancelledFailure('private');
    },
  });
  await expect(activities.raw()).rejects.toMatchObject({
    message: 'Operation is temporarily unavailable',
    type: 'ACTIVITY_UNAVAILABLE',
  });
  await expect(activities.known()).rejects.toMatchObject({
    message: 'Operation could not be confirmed',
    type: 'AMBIGUOUS',
    nonRetryable: true,
  });
  await expect(activities.cancel()).rejects.toMatchObject({ message: 'Operation cancelled' });
});

test('a delayed acknowledgement cannot overwrite a newer lease', async () => {
  const records = { 'durableJobOutbox/a': pending() };
  const { dispatcher, workflow } = harness(records);
  workflow.start.mockImplementation(async () => {
    records['durableJobOutbox/a'].leaseToken = 'new-owner-token';
    return {};
  });
  await dispatcher.tick();
  expect(records['durableJobOutbox/a'].state).toBe('dispatching');
  expect(records['durableJobOutbox/a'].leaseToken).toBe('new-owner-token');
});

test('retry projections follow actual server retry policy and never hide the original failure', async () => {
  mockContext.info = { attempt: 2, retryPolicy: { maximumAttempts: 3 } };
  const project = jest.fn().mockRejectedValue(new Error('projection unavailable'));
  const operations = safeActivities(
    {
      run: async () => {
        throw new Error('private-provider-message');
      },
    },
    project
  );
  await expect(operations.run()).rejects.toMatchObject({ type: 'ACTIVITY_UNAVAILABLE' });
  expect(project).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 2, automaticRetry: true }));
  mockContext.info.attempt = 3;
  await expect(operations.run()).rejects.toMatchObject({ type: 'ACTIVITY_UNAVAILABLE' });
  expect(project).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 3, automaticRetry: false }));
  mockContext.info = { attempt: 1 };
});

test('lost acknowledgements of completed singleton jobs do not restart old intent', async () => {
  const records = {
    'durableJobOutbox/a': pending({ dispatch: { ...dispatch, signal: { name: 'request', args: ref } } }),
    'durableJobs/job1': { projectId: ref.projectId, state: 'succeeded' },
  };
  const { dispatcher, workflow, workflowService } = harness(records);
  await dispatcher.tick();
  expect(workflowService.signalWithStartWorkflowExecution).not.toHaveBeenCalled();
  expect(records['durableJobOutbox/a'].state).toBe('dispatched');
});

test('heartbeat cancellation waits for provider work and receipts to drain', async () => {
  jest.useFakeTimers();
  mockContext.heartbeat = jest.fn();
  mockContext.info = { attempt: 1, heartbeatTimeoutMs: 1000 };
  let finish: (() => void) | undefined;
  let receiptWritten = false;
  const activity = safeActivities({
    write: async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      receiptWritten = true;
    },
  });
  const pending = activity.write();
  const assertion = expect(pending).rejects.toBeInstanceOf(CancelledFailure);
  mockContext.cancellationSignal.aborted = true;
  jest.advanceTimersByTime(500);
  expect(mockContext.heartbeat).toHaveBeenCalled();
  expect(receiptWritten).toBe(false);
  finish!();
  await assertion;
  expect(receiptWritten).toBe(true);
  mockContext.cancellationSignal.aborted = false;
  mockContext.info = { attempt: 1 };
  jest.useRealTimers();
});

test('superseded projections still deliver the explicit server cancellation command', async () => {
  const records = {
    'durableJobCommands/a': pending({
      dispatch: undefined,
      ...ref,
      workflowId: dispatch.workflowId,
      action: 'cancel',
      cancellationReason: 'superseded',
    }),
    'durableJobs/job1': { projectId: ref.projectId, state: 'superseded' },
  };
  const { dispatcher, workflow } = harness(records);
  await dispatcher.tick();
  expect(workflow.getHandle().cancel).toHaveBeenCalled();
  expect(records['durableJobCommands/a'].state).toBe('dispatched');
});

test.each([
  'PROVIDER_MUTATION_UNRESOLVED',
  'PUBLISHING_CANCEL_MUTATION_REVIEW_REQUIRED',
  'PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED',
])('quarantined destination failure %s retains its safe code without generic SDK replay', async (code) => {
  const activity = safeActivities({
    write: async () => {
      throw { code, message: 'private provider request', config: { headers: { Authorization: 'secret' } } };
    },
  });
  await expect(activity.write()).rejects.toMatchObject({
    type: code,
    nonRetryable: true,
    message: 'Operation is no longer eligible',
  });
});

function evidenceFixture() {
  const scope = { ...ref, operation: 'metadata' },
    sessionId = providerMutationFingerprint(scope),
    claim = 'claim',
    step = 'patch',
    factId = providerMutationFingerprint([sessionId, step, claim]);
  const payload = { ...ref, generation: 2, sessionId, factId },
    entity = { type: 'sermon' as const, id: 's' },
    kind = 'sermon.publish' as const;
  const records: any = {
    'durableJobCommands/evidence': pending({
      dispatch: undefined,
      ...ref,
      workflowId: dispatch.workflowId,
      generation: 2,
      evidenceVersion: 1,
      action: 'evidence_available',
      signal: { name: 'publishingEvidenceAvailable', args: [payload] },
    }),
    'durableJobs/job1': { ...ref, workflowId: dispatch.workflowId, generation: 2, state: 'needs_attention' },
    'durableJobIntents/job1': { ...ref, generation: 2, entity, kind },
    [`temporalProviderMutationSessions/${sessionId}`]: { scope },
    [`temporalProviderMutationFacts/${factId}`]: {
      sessionId,
      claim,
      step,
      executionId: 'original',
      fingerprint: 'body',
      completion: 'acknowledged',
    },
    [`temporalProviderMutationSessions/${sessionId}/requests/${providerMutationFingerprint(step)}`]: {
      claim,
      executionId: 'original',
      fingerprint: 'body',
      state: 'acknowledged',
    },
    [`durableJobEntities/${durableEntityKey(ref.projectId, entity, kind)}`]: { generation: 2, activeJobId: ref.jobId },
  };
  return { records, payload, ...harness(records) };
}
test('metadata evidence signals only an exact current private original completion', async () => {
  const f = evidenceFixture();
  await f.dispatcher.tick();
  expect(f.workflow.getHandle().signal).toHaveBeenCalledWith('publishingEvidenceAvailable', f.payload);
  expect(f.workflow.start).not.toHaveBeenCalled();
  expect(f.records['durableJobCommands/evidence'].state).toBe('dispatched');
});
test.each(['generation', 'fact', 'terminal'])(
  'drops %s evidence without signaling desired operations',
  async (mode) => {
    const f = evidenceFixture();
    if (mode === 'generation') f.records['durableJobs/job1'].generation = 3;
    if (mode === 'terminal') f.records['durableJobs/job1'].state = 'succeeded';
    if (mode === 'fact') f.records[`temporalProviderMutationFacts/${f.payload.factId}`].claim = 'forged';
    await f.dispatcher.tick();
    expect(f.workflow.getHandle().signal).not.toHaveBeenCalled();
    expect(f.records['durableJobCommands/evidence'].state).toBe('dispatched');
  }
);
test('a new coalesced fact arriving while signaling remains pending after old lease acknowledgement', async () => {
  const f = evidenceFixture();
  f.workflow.getHandle().signal.mockImplementation(async () => {
    f.records['durableJobCommands/evidence'].evidenceVersion = 2;
  });
  await f.dispatcher.tick();
  expect(f.records['durableJobCommands/evidence']).toMatchObject({
    state: 'pending',
    evidenceVersion: 2,
    acknowledgedEvidenceVersion: 1,
    nextAttemptAt: 0,
  });
});

test('a record is settled only once dispatched, and the check waits for a send in progress here', async () => {
  const path = 'durableJobOutbox/a';
  const records: Record<string, any> = {
    [path]: pending(),
    'durableJobOutbox/other': pending({ state: 'dispatching', leaseToken: 'other', leaseExpiresAt: 5000 }),
  };
  const { dispatcher, workflow } = harness(records);
  expect(await dispatcher.settled(path)).toBe(false);
  const duringSend: Array<Promise<boolean>> = [];
  const checkDuringSend = async () => {
    duringSend.push(dispatcher.settled(path));
    await new Promise((resolve) => setImmediate(resolve));
  };
  workflow.start.mockImplementationOnce(async () => {
    await checkDuringSend();
    throw new Error('lost');
  });
  await dispatcher.tick();
  expect(records[path].state).toBe('pending');
  expect(await dispatcher.settled(path)).toBe(false);
  expect(await dispatcher.settled('durableJobOutbox/other')).toBe(false);
  expect(await dispatcher.settled('durableJobOutbox/missing')).toBe(true);
  records[path].nextAttemptAt = 0;
  workflow.start.mockImplementationOnce(checkDuringSend);
  await dispatcher.tick();
  expect(await dispatcher.settled(path)).toBe(true);
  expect(await Promise.all(duringSend)).toEqual([false, true]);
});

test('a record that keeps failing stops asking for its events again, but still sends when it is due', async () => {
  const path = 'durableJobOutbox/a';
  const records: Record<string, any> = { [path]: pending({ attempt: 8 }) };
  const { dispatcher, workflow } = harness(records);
  workflow.start.mockRejectedValue(new Error('refused'));
  await dispatcher.tick();
  expect(records[path]).toMatchObject({ state: 'pending', attempt: 9 });
  expect(await dispatcher.settled(path)).toBe(false);
  records[path].nextAttemptAt = 0;
  await dispatcher.tick();
  expect(records[path]).toMatchObject({ state: 'pending', attempt: 10 });
  expect(await dispatcher.settled(path)).toBe(true);
  // New evidence or the next reconciliation makes it due, and then it is sent as usual.
  records[path].nextAttemptAt = 0;
  expect(await dispatcher.settled(path)).toBe(false);
  workflow.start.mockResolvedValue(undefined);
  await dispatcher.tick();
  expect(records[path].state).toBe('dispatched');
});

test('40 jobs written at once are all sent, with no 503 and no pass for our own claims and acknowledgements', async () => {
  const records: Record<string, any> = {};
  const { dispatcher, workflow, db } = harness(records);
  let passes = 0;
  const handler = createServerlessDispatchHandler({
    projectId: 'urm-app-staging',
    admission: 'enabled',
    reconcileJob: 'projects/urm-app-staging/locations/us-central1/jobs/reconcile',
    authorization: { verify: async () => ({ kind: 'event', subject: 'events' }), drain: async () => undefined },
    settled: (path) => dispatcher.settled(path),
    run: async (signal) => {
      passes++;
      await dispatcher.tick(signal);
      return dispatcher.healthy;
    },
  });
  // Every write to a record causes an event, as it does in Firestore.
  const answers: Array<Promise<number>> = [];
  const deliver = (path: string) =>
    answers.push(
      new Promise((resolve) => {
        const headers = {
          'ce-id': `event-${answers.length}`,
          'ce-type': 'google.cloud.firestore.document.v1.written',
          'ce-source': '//firestore.googleapis.com/projects/urm-app-staging/databases/(default)',
          'ce-subject': `documents/${path}`,
        };
        const response = { writeHead: (status: number) => ({ end: () => resolve(status) }) };
        void handler({ method: 'POST', url: '/dispatch', headers, resume: () => undefined } as any, response as any);
      })
    );
  const run = db.runTransaction;
  db.runTransaction = (mutate: any) =>
    run((tx: any) =>
      mutate({
        ...tx,
        update: (reference: any, patch: any) => {
          tx.update(reference, patch);
          deliver(reference.id);
        },
      })
    );
  for (let job = 0; job < 40; job++) {
    records[`durableJobOutbox/${job}`] = pending();
    deliver(`durableJobOutbox/${job}`);
  }
  const statuses: number[] = [];
  while (statuses.length < answers.length) statuses.push(await answers[statuses.length]);
  expect(statuses).toEqual(Array(120).fill(204));
  expect(workflow.start).toHaveBeenCalledTimes(40);
  expect(Object.values(records).map((record) => record.state)).toEqual(Array(40).fill('dispatched'));
  expect(passes).toBeLessThanOrEqual(2);
});

test('an interrupted pass leaves ambiguous leases and does not claim its next record', async () => {
  const records = { 'durableJobOutbox/a': pending(), 'durableJobOutbox/b': pending() };
  const { dispatcher, workflow } = harness(records);
  const abort = new AbortController();
  workflow.start.mockImplementationOnce(async () => {
    abort.abort();
    return {};
  });
  await dispatcher.tick(abort.signal);
  expect(workflow.start).toHaveBeenCalledTimes(1);
  expect(records['durableJobOutbox/a'].state).toBe('dispatching');
  expect(records['durableJobOutbox/b'].state).toBe('pending');
  expect(dispatcher.healthy).toBe(false);
});

const openRelease = () => ({
  schemaVersion: 1,
  revision: 1,
  releaseId: 'fixture-release',
  admission: 'open',
  domains: Object.fromEntries(
    ['media', 'publishing', 'images', 'emails', 'accounts', 'bundles', 'search'].map((domain) => [
      domain,
      { owner: 'temporal', admission: 'open' },
    ])
  ),
});
test.each([
  undefined,
  { ...openRelease(), admission: 'paused' },
  { ...openRelease(), schemaVersion: 2 },
  { ...openRelease(), revision: 0 },
  { ...openRelease(), releaseId: '' },
  { ...openRelease(), domains: {} },
  { ...openRelease(), domains: [] },
  { ...openRelease(), domains: { ...openRelease().domains, media: [] } },
  { ...openRelease(), domains: { ...openRelease().domains, media: { owner: ['temporal'], admission: ['open'] } } },
])('independent dispatcher fails closed for unavailable or invalid admission %j', async (control) => {
  const records: Record<string, any> = { 'durableJobOutbox/a': pending() };
  if (control) records['_control/temporalRelease'] = control;
  const { dispatcher, workflow } = harness(records, 1000, true);
  await dispatcher.tick();
  expect(workflow.start).not.toHaveBeenCalled();
  expect(records['durableJobOutbox/a'].attempt).toBe(0);
  expect(dispatcher.healthy).toBe(false);
});
test.each(['durableJobOutbox', 'durableJobCommands'])(
  'independent dispatcher rechecks release pause inside the %s lease transaction',
  async (collection) => {
    const records: Record<string, any> = { [`${collection}/a`]: pending(), '_control/temporalRelease': openRelease() };
    const { dispatcher, workflow, db } = harness(records, 1000, true);
    const transaction = db.runTransaction;
    db.runTransaction = async (run: any) => {
      records['_control/temporalRelease'].admission = 'paused';
      return transaction(run);
    };
    await dispatcher.tick();
    expect(workflow.start).not.toHaveBeenCalled();
    expect(dispatcher.healthy).toBe(false);
    expect(records[`${collection}/a`].attempt).toBe(0);
  }
);
test('independent dispatcher resumes the unchanged pending operation after admission opens', async () => {
  const records: Record<string, any> = {
    'durableJobOutbox/a': pending(),
    '_control/temporalRelease': { ...openRelease(), admission: 'paused' },
  };
  const { dispatcher, workflow } = harness(records, 1000, true);
  await dispatcher.tick();
  expect(records['durableJobOutbox/a'].attempt).toBe(0);
  records['_control/temporalRelease'] = { ...openRelease(), revision: 2 };
  await dispatcher.tick();
  expect(workflow.start).toHaveBeenCalledTimes(1);
  expect(records['durableJobOutbox/a'].state).toBe('dispatched');
});

test.each(['expired', 'replaced', 'paused', 'different-revision'] as const)(
  'dispatcher suppresses an RPC when the original send fence is %s',
  async (mode) => {
    let now = 1000;
    const row = pending();
    const control = openRelease();
    const { dispatcher, workflow, db } = harness(
      {
        'durableJobOutbox/a': row,
        '_control/temporalRelease': control,
      },
      () => now,
      true
    );
    const transaction = db.runTransaction;
    let reads = 0;
    db.runTransaction = async (...options: any[]) => {
      if (++reads === 2) {
        expect(row.state).toBe('dispatching');
        if (mode === 'expired') now += 100;
        if (mode === 'replaced') row.leaseToken = 'original-was-replaced';
        if (mode === 'paused') control.admission = 'paused';
        if (mode === 'different-revision') control.revision++;
      }
      return transaction(...options);
    };
    await dispatcher.tick();
    expect(workflow.start).not.toHaveBeenCalled();
    expect(dispatcher.healthy).toBe(false);
    expect(row.state).toBe(['expired', 'replaced'].includes(mode) ? 'dispatching' : 'pending');
  }
);

test('a confirmed response after lease expiry cannot settle the lease or acknowledge delivery', async () => {
  let now = 1000;
  const row = pending();
  const { dispatcher, workflow } = harness({ 'durableJobOutbox/a': row }, () => now);
  workflow.start.mockImplementationOnce(async () => {
    now += 100;
  });
  await dispatcher.tick();
  expect(workflow.start).toHaveBeenCalledTimes(1);
  expect(row.state).toBe('dispatching');
  expect(row.acknowledgedAt).toBeUndefined();
  expect(dispatcher.healthy).toBe(false);
});

test('paused bootstrap dispatches just the verified bundle, even after a lost reply', async () => {
  const jobId = 'job-' + '1'.repeat(48);
  const path = 'durableJobOutbox/' + jobId;
  const bundleRef = { projectId: ref.projectId, jobId };
  const expected = {
    ref: bundleRef,
    workflowType: 'bundlesWorkflow',
    workflowId: 'bundle:test-project:topics',
    taskQueue: 'urm-orchestration',
    signal: { name: 'requestBundleRegeneration', args: bundleRef },
  };
  const data: any = {
    [path]: pending({ projectId: ref.projectId, jobId, dispatch: expected }),
    'durableJobOutbox/other': pending(),
  };
  const { db, workflow, workflowService } = harness(data);
  let time = 1000;
  const verify = jest.fn().mockResolvedValue(structuredClone(expected));
  const dispatcher = new OutboxDispatcher({
    db,
    projectId: ref.projectId,
    client: { workflow, workflowService } as any,
    now: () => time,
    bundleBootstrap: { jobId, verify },
  });
  await expect(dispatcher.tick()).rejects.toThrow('BOOTSTRAP_SCAN_FORBIDDEN');
  workflowService.signalWithStartWorkflowExecution.mockRejectedValueOnce(Error('lost reply'));
  await expect(dispatcher.dispatchBootstrap()).rejects.toThrow('lost reply');
  time += 10000;
  await dispatcher.dispatchBootstrap();
  await dispatcher.dispatchBootstrap();
  expect(workflowService.signalWithStartWorkflowExecution).toHaveBeenCalledTimes(2);
  const calls = workflowService.signalWithStartWorkflowExecution.mock.calls;
  expect(calls[0][0].requestId).toBe(calls[1][0].requestId);
  expect(data[path].state).toBe('dispatched');
  expect(data['durableJobOutbox/other'].state).toBe('pending');
  data[path].state = 'pending';
  verify.mockResolvedValueOnce(structuredClone(expected)).mockRejectedValueOnce(Error('lock lost'));
  await expect(dispatcher.dispatchBootstrap()).rejects.toThrow('lock lost');
  time += 10000;
  data[path].dispatch = { ...expected, startArgs: { unexpected: true } };
  await expect(dispatcher.dispatchBootstrap()).rejects.toThrow('BOOTSTRAP_OUTBOX_CHANGED');
  expect(workflowService.signalWithStartWorkflowExecution).toHaveBeenCalledTimes(2);
});
