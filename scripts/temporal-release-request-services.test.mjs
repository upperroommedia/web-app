import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { prepare } from '../ops/temporal/request-workers/production.mjs';
import { verifyRequestWorkers } from './temporal-release-request-services.mjs';
const accounts = createRequire(import.meta.url)('../ops/temporal/request-workers/production-identities.json');
const input = {
  accounts,
  buildId: 'a'.repeat(40),
  image: 'us-central1-docker.pkg.dev/urm-app/urm-temporal/worker@sha256:' + '1'.repeat(64),
  releaseId: '00000000-0000-4000-a000-000000000001',
  versions: Object.fromEntries(
    'SUBSPLASH_EMAIL SUBSPLASH_PASSWORD SOUNDCLOUD_CLIENT_ID SOUNDCLOUD_CLIENT_SECRET ADMIN_BASE_URL RUNTIME_ALERT_RECIPIENTS TEMPORAL_SEARCH_CONFIG DEFAULT_FROM SMTP_CONNECTION_URI firestore-send-email-SMTP_PASSWORD TEMPORAL_WORKER_API_KEY TEMPORAL_EMAIL_EGRESS_DESCRIPTOR FUNCTIONS_SENTRY_DSN'
      .split(' ')
      .map((k) => [k, '1'])
  ),
};
function fixture() {
  const { workers: plans } = prepare(input),
    docs = new Map(),
    probes = [];
  for (const { id, body } of plans) {
    const name = 'projects/urm-app/locations/us-central1/services/' + id,
      rev = id + '-00001-abc',
      latestReadyRevision = name + '/revisions/' + rev;
    const service = {
      ...structuredClone(body),
      name,
      uid: id,
      etag: 'initial',
      uri: 'https://' + id + '-abc-uc.a.run.app',
      generation: '1',
      observedGeneration: '1',
      latestReadyRevision,
      latestCreatedRevision: latestReadyRevision,
      terminalCondition: { state: 'CONDITION_SUCCEEDED' },
      trafficStatuses: [{ revision: rev, percent: 100 }],
    };
    const revision = {
      ...structuredClone(body.template),
      name: latestReadyRevision,
      uid: rev,
      conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
    };
    const policy = {
      etag: 'p',
      bindings: [{ role: 'roles/run.viewer', members: ['serviceAccount:' + body.template.serviceAccount] }],
    };
    for (const doc of [service, revision]) docs.set('https://run.googleapis.com/v2/' + doc.name, doc);
    docs.set('https://run.googleapis.com/v2/' + name + ':getIamPolicy', policy);
  }
  const [service, revision, policy] = docs.values();
  const params = {
    ...input,
    projectId: 'urm-app',
    plans,
    api: async (url) => structuredClone(docs.get(url)),
    probe: async (uri) => {
      probes.push(uri);
    },
  };
  return { params, service, revision, policy, probes };
}
test('pins all six disabled revisions and never emits secrets or admission authority', async () => {
  const { params, probes } = fixture();
  const r = await verifyRequestWorkers(params);
  assert.equal(r.phase, 'disabled-verified');
  assert.equal(new Set(probes).size, 6);
  assert(!JSON.stringify(r).includes('SUBSPLASH'));
  assert.equal(r.workers.length, 6);
});
for (const [name, mutate] of Object.entries({
  'changed startup': ({ revision: r }) => r.containers[0].args.push('unexpected'),
  'public service': ({ policy: p }) => p.bindings.push({ role: 'roles/run.invoker', members: ['allUsers'] }),
  'split traffic': ({ service: s }) => (s.trafficStatuses[0].percent = 99),
  'stale revision': ({ service: s }) => (s.latestCreatedRevision += 'x'),
  'idle reservation': ({ revision: r }) => (r.scaling.minInstanceCount = 1),
  'manual scaling': ({ service: s }) => (s.scaling.scalingMode = 'MANUAL'),
  'wrong account': ({ revision: r }) => (r.serviceAccount = 'other'),
  'changed secret': ({ revision: r }) => (r.volumes[0].secret.items[0].version = 'latest'),
  'missing role': ({ params: p }) => p.plans.pop(),
  'polling enabled': ({ revision: r }) =>
    (r.containers[0].env.find((e) => e.name === 'REQUEST_ENABLED').value = 'true'),
})) {
  test('blocks ' + name + ' before probing', async () => {
    const f = fixture();
    mutate(f);
    await assert.rejects(verifyRequestWorkers(f.params));
    assert.equal(f.probes.length, 0);
  });
}
test('rejects a concurrent redeploy or IAM change during probes', async () => {
  for (const k of ['service', 'policy']) {
    const f = fixture();
    f.params.probe = async () => {
      f[k].etag = 'other';
    };
    await assert.rejects(verifyRequestWorkers(f.params), /CHANGED_DURING_CHECK/);
  }
});

test('the staging drain distinguishes a protected session from a missing or reassigned lock', async () => {
  const { assertRequestWorkerDrain } = await import('./temporal-release-request-services.mjs');
  const doc = (id, data) => ({ id, exists: true, get: (k) => data[k] });
  const session = doc('s', { 'scope.jobId': 'a', resourceKeys: ['f'.repeat(64)] });
  const review = doc('a', { state: 'needs_attention', workflowId: 'protected' });
  const db = { projectId: 'urm-app-staging', collection: (name) => ({ where: () => name }), doc: (path) => path };
  let lock = doc('held', { jobId: 'a', sessionId: 's', state: 'held' });
  const tx = {
    get: async (name) => {
      const docs = { temporalProviderMutationSessions: [session], durableJobs: [review] }[name] ?? [];
      return { docs, empty: !docs.length };
    },
    getAll: async () => [lock],
  };
  const check = () => assertRequestWorkerDrain(tx, db, ['protected']);
  assert.deepEqual((await check()).reviews, ['a']);
  lock = { exists: false };
  await assert.rejects(check(), /UNOWNED_PROVIDER_LOCK/);
  lock = doc('held', { jobId: 'a', sessionId: 'other', state: 'held' });
  await assert.rejects(check(), /UNOWNED_PROVIDER_LOCK/);
  await assert.rejects(assertRequestWorkerDrain(tx, db, []), /PROTECTED_WORKFLOWS/);
});
