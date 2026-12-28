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
  await assert.rejects(setup('urm-app').check());
});
