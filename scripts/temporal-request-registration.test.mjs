import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { registerEmptyQueues, assertRegistrationWindow } from './temporal-request-registration.mjs';
const sdk = createRequire(new URL('../apps/temporal-worker/package.json', import.meta.url));
const { TestWorkflowEnvironment } = sdk('@temporalio/testing');
const buildId = 'a'.repeat(40),
  operationId = randomUUID(),
  releaseId = randomUUID();
test('register six isolated deployments without promoting or executing any work', { timeout: 60000 }, async () => {
  const env = await TestWorkflowEnvironment.createLocal({
    server: { executable: { type: 'cached-download', version: 'v1.9.1' } },
  });
  try {
    const options = {
      connection: env.connection,
      namespace: 'default',
      buildId,
      operationId,
      checkWindow: async () => {},
    };
    const receipt = await registerEmptyQueues(options);
    assert.equal(receipt.queues.length, 6);
    assert.equal(receipt.phase, 'registered-unrouted');
    await assert.rejects(registerEmptyQueues({ ...options, buildId: 'b'.repeat(40) }));
  } finally {
    await env.teardown();
  }
});

test('production registration requires a paused first deployment and matching operation', () => {
  const now = Date.now();
  const snapshot = {
    state: { releaseId, phase: 'provider-usage-ready', controlRevision: 3, compatibilityCommit: buildId },
    control: {
      releaseId,
      revision: 3,
      admission: 'paused',
      domains: Object.fromEntries(
        ['accounts', 'bundles', 'emails', 'images', 'media', 'publishing', 'search'].map((d) => [
          d,
          { admission: 'paused', owner: 'legacy' },
        ])
      ),
    },
    operation: { releaseId, action: 'workers-ready', operationId },
    platform: {
      releaseId,
      workerHosting: 'cloud-run-request-services',
      firebaseProjectId: 'urm-app',
      temporalNamespace: 'urm-app.qwejt',
      workerBuildId: buildId,
    },
    expiresAt: now + 90000,
  };
  assertRegistrationWindow(snapshot, now);
  for (const change of [
    (s) => (s.control.admission = 'open'),
    (s) => (s.control.domains.media.owner = 'temporal'),
    (s) => (s.control.domains.search.admission = 'open'),
    (s) => delete s.control.domains.images,
    (s) => s.state.controlRevision++,
    (s) => (s.state.phase = 'complete'),
    (s) => (s.operation.action = 'open'),
    (s) => (s.operation.releaseId = randomUUID()),
    (s) => (s.platform.workerBuildId = 'f'.repeat(40)),
    (s) => (s.platform.firebaseProjectId = 'urm-app-staging'),
    (s) => (s.expiresAt = now),
    (s) => (s.expiresAt = now + 120001),
  ]) {
    const copy = structuredClone(snapshot);
    change(copy);
    assert.throws(() => assertRegistrationWindow(copy, now));
  }
});
