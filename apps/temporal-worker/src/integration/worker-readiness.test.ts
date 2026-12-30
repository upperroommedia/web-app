// Controlled Storage IAM response, with the real receipt writer and collector.
jest.mock('../runtime/cloud-run-storage-readiness', () => {
  const actual = jest.requireActual('../runtime/cloud-run-storage-readiness');
  return {
    ...actual,
    verifyCloudRunStorageReadiness: jest.fn(async (role) => {
      const expected = actual.expectedCloudRunStorageAccess(role);
      return expected ? { ...expected, observedAt: new Date().toISOString() } : null;
    }),
  };
});
// Fail if staging even loads the live transport adapter.
jest.mock('@upperroom/function-kit-firestore-send-email/lib/temporal/provider', () => {
  throw new Error('STAGING_LOADED_LIVE_EMAIL_PROVIDER');
});
// Controlled serving-read fixture, alongside the controlled Cloud Run identity.
// Native SDK execution/Firestore receipts here do NOT prove deployed RTDB access.
jest.mock('../runtime/cloud-run-rtdb-readiness', () => ({
  verifyCloudRunRtdbReadiness: jest.fn(async () => ({
    databaseURL: 'https://urm-app-staging-default-rtdb.firebaseio.com/',
    readPath: 'bundle-metadata',
    readSucceeded: true,
    observedAt: new Date().toISOString(),
  })),
}));
import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalTestEnvironment } from '../test-support/local-test-environment';
import { Worker } from '@temporalio/worker';
import { createWorkerReadinessActivities, WORKER_READINESS_COLLECTION } from '../runtime/readiness-probe';
import type { WorkerRuntimeProbe } from '../workflows/verification/runtime';
import type { WorkerWitness } from '../runtime/worker-witness';

/** Real local Temporal + dedicated Firestore emulator. The controlled cloudRun
 * fixture tests receipt plumbing; it is NOT a Cloud Run identity attestation. */
test('fresh native role executions persist private witnesses and return only receipt hashes', async () => {
  const config = JSON.parse(readFileSync(resolve(__dirname, '../../../../firebase.test.json'), 'utf8'));
  const port = config.emulators.firestore.port;
  if (!new RegExp(`^(127\\.0\\.0\\.1|localhost):${port}$`).test(process.env.FIRESTORE_EMULATOR_HOST ?? ''))
    throw new Error('Dedicated firebase.test.json emulator harness required');
  const app = initializeApp({ projectId: 'urm-app-staging' });
  const db = getFirestore(app);
  const environment = await createLocalTestEnvironment();
  const workers: Worker[] = [],
    running: Promise<void>[] = [];
  const buildId = 'a'.repeat(40),
    nonce = randomUUID().replaceAll('-', '');
  const ownedNonces = [nonce];
  let conflictReceipt: { id: string; digest: string } | undefined;
  const witness = (role: string): WorkerWitness => ({
    buildId,
    instanceId: `process-${role}`,
    cloudRun: {
      projectId: 'urm-app-staging',
      region: 'us-central1',
      pool: `pool-${role}`,
      revision: `pool-${role}-00001`,
      revisionUid: `uid-${role}`,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      serviceAccount: `${role}@urm-app-staging.iam.gserviceaccount.com`,
      instanceId: `native-${role}`,
    },
  });
  const previousMode = process.env.STAGING_PROVIDER_MODE;
  process.env.STAGING_PROVIDER_MODE = 'sandbox';
  try {
    for (const role of ['orchestration', 'controls', 'media', 'images', 'email']) {
      const queue = `urm-${role}`;
      const activities = createWorkerReadinessActivities({
        workflowBundle: { schemaVersion: 1, buildId, bundleSHA256: 'f'.repeat(64), bundleBytes: 100 },
        firestore: db,
        projectId: 'urm-app-staging',
        buildId,
        queue,
        witness:
          role === 'images'
            ? { ...witness(role), cloudRun: { ...witness(role).cloudRun!, projectId: 'urm-app' } }
            : witness(role),
      });
      if (role === 'email') {
        // Real native context + real SDK create conflict, no fake execution context.
        const record = activities.recordWorkerReadiness;
        activities.recordWorkerReadiness = async (request) => {
          conflictReceipt = await record(request);
          return record(request);
        };
      }
      const worker = await Worker.create({
        connection: environment.nativeConnection,
        taskQueue: queue,
        workflowsPath:
          role === 'orchestration' || role === 'media'
            ? require.resolve('../workflows/verification/runtime')
            : undefined,
        activities,
      });
      workers.push(worker);
      running.push(worker.run());
    }
    const handle = await environment.client.workflow.start<typeof WorkerRuntimeProbe>('WorkerRuntimeProbe', {
      taskQueue: 'urm-orchestration',
      workflowId: `serverless-readiness-${nonce}`,
      args: [{ projectId: 'urm-app-staging', buildId, nonce, roles: ['orchestration', 'controls', 'media'] }],
      workflowExecutionTimeout: '10 minutes',
    });
    const result = await handle.result();
    expect(Object.keys(result)).toEqual(['orchestration', 'controls', 'media']);
    for (const role of ['orchestration', 'controls', 'media']) {
      expect(Object.keys(result[role]).sort()).toEqual(['digest', 'id']);
      expect(result[role].id).toMatch(/^[a-f0-9]{64}$/);
      const stored = await db.collection(WORKER_READINESS_COLLECTION).doc(result[role].id).get();
      expect(stored.get('digest')).toBe(result[role].digest);
      expect(stored.get('runId')).toBe(handle.firstExecutionRunId);
      expect(stored.get('worker.cloudRun.instanceId')).toBe(`native-${role}`);
      expect(stored.get('taskQueue')).toBe(`urm-${role}`);
      expect(stored.get('attempt')).toBe(1);
    }
    const history = await handle.fetchHistory();
    const activityCommands = (history.events ?? []).flatMap((event) =>
      event.activityTaskScheduledEventAttributes ? [event.activityTaskScheduledEventAttributes] : []
    );
    expect(activityCommands.map((command) => command.taskQueue?.name)).toEqual([
      'urm-orchestration',
      'urm-controls',
      'urm-media',
    ]);
    expect(new Set(activityCommands.map((command) => command.workflowTaskCompletedEventId?.toString())).size).toBe(1);
    for (const command of activityCommands) {
      expect(command.scheduleToCloseTimeout?.seconds?.toString()).toBe('240');
      expect(command.startToCloseTimeout?.seconds?.toString()).toBe('30');
      expect(command.retryPolicy?.maximumAttempts).toBe(1);
    }
    const payloads: string[] = [];
    const inspect = (value: unknown): void => {
      if (value instanceof Uint8Array) {
        payloads.push(Buffer.from(value).toString('utf8'));
        return;
      }
      if (value && typeof value === 'object') for (const item of Object.values(value)) inspect(item);
    };
    inspect(history);
    const text = payloads.join('\n');
    expect(text).not.toContain('native-controls');
    expect(text).not.toContain('uid-orchestration');
    expect(text).not.toContain('@urm-app-staging.iam.gserviceaccount.com');
    const conflictNonce = randomUUID().replaceAll('-', '');
    ownedNonces.push(conflictNonce);
    const conflict = await environment.client.workflow.start('WorkerRuntimeProbe', {
      taskQueue: 'urm-orchestration',
      workflowId: `serverless-readiness-${conflictNonce}`,
      args: [{ projectId: 'urm-app-staging', buildId, nonce: conflictNonce, roles: ['email'] }],
      workflowExecutionTimeout: '10 seconds',
    });
    await expect(conflict.result()).rejects.toThrow();
    const failedHistory = await conflict.fetchHistory();
    expect(
      failedHistory.events?.find((event) => event.activityTaskFailedEventAttributes)?.activityTaskFailedEventAttributes
        ?.failure?.message
    ).toBe('WORKER_READINESS_EVIDENCE_UNCONFIRMED');
    expect(conflictReceipt).toBeDefined();
    expect((await db.collection(WORKER_READINESS_COLLECTION).doc(conflictReceipt!.id).get()).get('digest')).toBe(
      conflictReceipt!.digest
    );
    const email = (await db.collection(WORKER_READINESS_COLLECTION).doc(conflictReceipt!.id).get()).get('email');
    expect(email).toMatchObject({
      provider: 'firestore-capture',
      externalDelivery: false,
      projectId: 'urm-app-staging',
      profileId: 'urm-app-staging-mail-capture-v1',
    });
    const captureRef = db.collection('_mailSandboxCaptures').doc(email.captureId);
    const capture = await captureRef.get();
    expect(capture.get('options.to')).toBe('readiness@recipient.invalid');
    expect(capture.get('payloadSha256')).toBe(email.payloadSha256);
    expect(capture.get('externalDelivery')).toBe(false);
    expect(capture.updateTime).toEqual(capture.createTime);
    // Existing capture deduplication checks message identity. Readiness must
    // additionally detect a changed private record even if its hash field survived.
    await captureRef.update({ externalDelivery: true });
    const { verifyEmailCaptureReadiness } = await import(
      '@upperroom/function-kit-firestore-send-email/lib/temporal/capture'
    );
    await expect(
      verifyEmailCaptureReadiness(db, conflictNonce, conflict.firstExecutionRunId, new AbortController().signal)
    ).rejects.toThrow('EMAIL_CAPTURE_READINESS_UNCONFIRMED');
    await captureRef.delete();
    const rejectedNonce = randomUUID().replaceAll('-', '');
    ownedNonces.push(rejectedNonce);
    const rejected = await environment.client.workflow.start('WorkerRuntimeProbe', {
      taskQueue: 'urm-orchestration',
      workflowId: `serverless-readiness-${rejectedNonce}`,
      args: [{ projectId: 'urm-app-staging', buildId, nonce: rejectedNonce, roles: ['controls', 'images'] }],
      workflowExecutionTimeout: '10 seconds',
    });
    await expect(rejected.result()).rejects.toThrow();
    const partial = await db.collection(WORKER_READINESS_COLLECTION).where('nonce', '==', rejectedNonce).get();
    expect(partial.docs.map((row) => [row.get('role'), row.get('attempt')])).toEqual([['controls', 1]]);
    const invalidNonce = randomUUID().replaceAll('-', '');
    ownedNonces.push(invalidNonce);
    const bad = await environment.client.workflow.start('WorkerRuntimeProbe', {
      taskQueue: 'urm-orchestration',
      workflowId: `serverless-readiness-${invalidNonce}`,
      args: [{ projectId: 'urm-app-staging', buildId, nonce: invalidNonce, roles: ['controls', 'controls'] }],
      workflowExecutionTimeout: '10 seconds',
    });
    await expect(bad.result()).rejects.toThrow();
    expect((await db.collection(WORKER_READINESS_COLLECTION).where('nonce', '==', invalidNonce).get()).empty).toBe(
      true
    );
  } finally {
    for (const worker of workers) if (worker.getStatus().runState === 'RUNNING') worker.shutdown();
    await Promise.allSettled(running);
    await environment.teardown();
    const evidence = await db.collection(WORKER_READINESS_COLLECTION).where('nonce', 'in', ownedNonces).get();
    for (const doc of evidence.docs) await doc.ref.delete();
    if (previousMode === undefined) delete process.env.STAGING_PROVIDER_MODE;
    else process.env.STAGING_PROVIDER_MODE = previousMode;
    await db.terminate();
    await deleteApp(app);
  }
}, 60000);
