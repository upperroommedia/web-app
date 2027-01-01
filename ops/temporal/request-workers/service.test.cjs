const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
// Run the actual inline Cloud Run program up to (but not including) listen.
const source = readFileSync(require.resolve('./service.cjs'), 'utf8');
function setup(project = 'urm-app-staging') {
  const buildId = 'a'.repeat(40),
    parentBuild = 'b'.repeat(40);
  const env = {
    FIREBASE_PROJECT_ID: project,
    TEMPORAL_TASK_QUEUES: 'urm-controls',
    K_REVISION: 'candidate-00001',
    REQUEST_RELEASE_ID: 'parent',
    TEMPORAL_WORKER_IMAGE: 'pinned',
  };
  const gate = runInNewContext(source.slice(0, source.indexOf('const server = createServer')) + '\ngate', {
    require,
    process: { env },
  });
  const control = {
    admission: 'open',
    revision: 42,
    releaseId: 'parent',
    domains: Object.fromEntries(
      ['media', 'publishing', 'images', 'emails', 'accounts', 'bundles', 'search'].map((k) => [
        k,
        { admission: 'open', owner: 'temporal' },
      ])
    ),
  };
  const state = { controlRevision: 42, phase: 'complete', compatibilityCommit: parentBuild, releaseId: 'parent' };
  const worker = {
    revision: env.K_REVISION,
    revisionUid: 'uid',
    account: 'control',
    queue: 'urm-controls',
    deploymentName: 'dep',
  };
  const generation = {
    projectId: project,
    schemaVersion: 1,
    releaseId: 'parent',
    parentBuild,
    buildId,
    image: 'pinned',
    phase: 'serving',
    workers: { controls: worker },
  };
  const lock = { exists: false };
  const tx = {
    getAll: async () => [{ data: () => control }, { data: () => state }, lock],
    get: async (path) => {
      assert.equal(path, '_control/requestWorkers-' + buildId);
      return { data: () => generation };
    },
  };
  const db = { doc: (k) => k, runTransaction: (fn) => fn(tx) };
  const check = () =>
    gate(
      db,
      { buildId, queues: ['urm-controls'], deploymentName: 'dep' },
      { cloudRun: { revisionUid: 'uid', serviceAccount: 'control' } }
    );
  return { generation, worker, state, control, check, lock };
}
test('staging worker authority is scoped to one live revision and application checkpoint', async () => {
  const f = setup();
  await f.check();
  for (const [target, key, value] of [
    [f.worker, 'revisionUid', 'wrong'],
    [f.worker, 'revision', 'stale'],
    [f.worker, 'account', 'other'],
    [f.worker, 'queue', 'urm-email'],
    [f.worker, 'deploymentName', 'other'],
    [f.generation, 'image', 'other'],
    [f.generation, 'parentBuild', 'other'],
    [f.generation, 'releaseId', 'foreign'],
    [f.generation, 'phase', 'registering'],
    [f.control, 'admission', 'paused'],
    [f.lock, 'exists', true],
    [f.state, 'controlRevision', 41],
  ]) {
    const before = target[key];
    target[key] = value;
    await assert.rejects(f.check());
    target[key] = before;
  }
});
test('a later production build polls only with its exact, unexpired succession record', async () => {
  const f = setup('urm-app');
  // A record without a succession operation, such as a copied staging one, is refused.
  await assert.rejects(f.check());
  f.generation.operationId = '12345678-1234-4123-8123-123456789abc';
  await f.check();
  for (const [target, key, value] of [
    [f.worker, 'revisionUid', 'wrong'],
    [f.worker, 'revision', 'stale'],
    [f.generation, 'image', 'other'],
    [f.generation, 'parentBuild', 'other'],
    [f.generation, 'projectId', 'urm-app-staging'],
    [f.generation, 'operationId', 'latest'],
    [f.generation, 'phase', 'registering'],
    [f.generation, 'phase', 'retired'],
    [f.control, 'admission', 'paused'],
    [f.lock, 'exists', true],
  ]) {
    const before = target[key];
    target[key] = value;
    await assert.rejects(f.check(), undefined, key);
    target[key] = before;
  }
  f.generation.phase = 'registering';
  f.generation.expiresAt = Date.now() + 60000;
  await f.check();
  f.generation.expiresAt = Date.now() - 1;
  await assert.rejects(f.check());
});

test('a bootstrap wake cannot grant normal polling, other jobs, or an unbounded maintenance window', async () => {
  const project = 'urm-app',
    releaseId = '12345678-1234-4123-8123-123456789abc',
    buildId = 'a'.repeat(40);
  const { bootstrapTargets, bootstrapWindow, bootstrapActivities } = runInNewContext(
    source.slice(0, source.indexOf('const server = createServer')) +
      '\n({bootstrapTargets,bootstrapWindow,bootstrapActivities})',
    {
      require,
      process: {
        env: { FIREBASE_PROJECT_ID: project, REQUEST_RELEASE_ID: releaseId, TEMPORAL_TASK_QUEUES: 'urm-orchestration' },
      },
    }
  );
  const control = {
    schemaVersion: 1,
    revision: 2,
    admission: 'paused',
    releaseId,
    domains: Object.fromEntries(
      ['accounts', 'media', 'images', 'publishing', 'search', 'emails', 'bundles'].map((k) => [
        k,
        { owner: 'temporal', admission: 'paused' },
      ])
    ),
  };
  const state = {
    releaseId,
    phase: 'backend-ready',
    controlRevision: 2,
    compatibilityCommit: buildId,
    workerBuildId: buildId,
  };
  const op = {
    operationId: releaseId,
    releaseId,
    action: 'bootstrap-bundles',
    operatorIdentity: { runtimeCommit: buildId, resourceBinding: { workerHosting: 'cloud-run-request-services' } },
  };
  const targets = bootstrapTargets(releaseId),
    t = targets[0];
  const { BUNDLE_TYPES, bootstrapRequestId } = await import('../../../scripts/temporal-bootstrap-bundles.mjs');
  assert.deepEqual(
    Array.from(targets, (t) => t.requestId),
    BUNDLE_TYPES.map((type) => bootstrapRequestId(releaseId, type))
  );
  const job = {
    projectId: project,
    kind: 'bundle.regenerate',
    requestedBy: 'system:firebase-event',
    entity: { type: 'bundle', id: t.type },
    ...t,
  };
  let created = Date.now() - 1000;
  const tx = {
    getAll: async () => [control, state, op].map((v) => ({ data: () => v, createTime: { toMillis: () => created } })),
    get: async () => ({ data: () => job }),
  };
  const verify = () => bootstrapWindow(tx, { doc: (k) => k }, { buildId }, releaseId, t);
  const dispatch = await verify();
  assert.equal(dispatch.workflowId, t.workflowId);
  for (const [obj, key, change] of [
    [control, 'admission', 'open'],
    [state, 'phase', 'complete'],
    [op, 'action', 'open'],
    [state, 'workerBuildId', 'stale'],
    [job, 'requestId', 'forged'],
    [job, 'kind', 'sermon.publish'],
    [control.domains.media, 'owner', 'legacy'],
  ]) {
    const prev = obj[key];
    obj[key] = change;
    await assert.rejects(verify());
    obj[key] = prev;
  }
  let count = 0;
  const allowed = bootstrapActivities(
    { regenerateBundle: () => count++, publish: () => assert.fail() },
    targets,
    verify,
    () => t.workflowId
  );
  assert.deepEqual(Object.keys(allowed), ['regenerateBundle']);
  await allowed.regenerateBundle(dispatch.ref);
  await assert.rejects(allowed.regenerateBundle({ ...dispatch.ref, jobId: targets[1].jobId }));
  created -= 900000;
  await assert.rejects(allowed.regenerateBundle(dispatch.ref));
  assert.equal(count, 1);
});
