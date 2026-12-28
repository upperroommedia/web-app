const { test } = require('node:test');
const assert = require('node:assert/strict');
const { roles } = require('./router.cjs');
test('one service owns the ordinary audio workflow and activities', () => {
  assert.deepEqual(roles('audio.process', 'urm-media'), ['media']);
  assert.deepEqual(roles('audio.process', 'urm-orchestration'), ['orchestration', 'media']);
});
test('search, images and email can start in parallel with their workflow', () => {
  assert.deepEqual(roles('bundle.regenerate', 'urm-orchestration'), ['orchestration']);
  assert.deepEqual(roles('search.sync', 'urm-orchestration'), ['orchestration', 'search']);
  assert.deepEqual(roles('image.ingest', 'urm-orchestration'), ['orchestration', 'images']);
  assert.deepEqual(roles('email.deliver', 'urm-orchestration'), ['orchestration', 'email', 'controls']);
  assert.deepEqual(roles('sermon.publish', 'urm-orchestration'), ['orchestration', 'controls']);
});
test('unknown queues cannot select an arbitrary service', () => {
  assert.deepEqual(roles('audio.process', 'https://example.invalid'), []);
  assert.deepEqual(roles('sermon.publish', 'urm-media'), []);
});
test('release templates preserve boundaries and reject cross-project substitutions', () => {
  const { worker, router } = require('./resources.cjs');
  const sha = '1'.repeat(40),
    project = 'urm-app-staging',
    release = '00000000-0000-4000-a000-000000000001';
  const image = 'us-central1-docker.pkg.dev/urm-app-staging/urm-temporal/worker@sha256:' + '2'.repeat(64);
  const account = 'worker@urm-app-staging.iam.gserviceaccount.com';
  const binding = {
    projectId: project,
    region: 'us-central1',
    namespace: project + '.qwejt',
    role: 'orchestration',
    taskQueue: 'urm-orchestration',
    buildId: sha,
    image,
    runnerServiceAccount: account,
  };
  const env = Object.entries({
    TEMPORAL_BUILD_ID: sha,
    TEMPORAL_TASK_QUEUES: binding.taskQueue,
    TEMPORAL_WORKER_IMAGE: image,
    STAGING_PROVIDER_MODE: 'sandbox',
    FIREBASE_PROJECT_ID: project,
  }).map(([name, value]) => ({ name, value }));
  const plan = {
    binding,
    body: {
      template: {
        serviceAccount: account,
        volumes: [{ name: 'temporal-api', secret: { secret: 'TEMPORAL_WORKER_API_KEY' } }],
        containers: [{ image, name: 'worker', env, resources: {}, volumeMounts: [{ name: 'temporal-api' }] }],
      },
    },
  };
  const { body } = worker(plan, release);
  assert.equal(body.template.scaling.minInstanceCount, 0);
  assert.equal(body.scaling.minInstanceCount, 0);
  assert.equal(body.template.containers[0].resources.cpuIdle, true);
  assert.equal(body.template.containers[0].env.at(-1).value, 'false');
  const targets = Object.fromEntries(
    ['orchestration', 'media', 'email', 'images', 'controls', 'search'].map((role) => [
      role,
      'https://urm-http-' + role + '-' + sha.slice(0, 12) + '-qa-uc.a.run.app',
    ])
  );
  const dispatch = { runnerServiceAccount: account, schedulerServiceAccount: account, eventServiceAccount: account };
  const r = router([plan], dispatch, targets);
  assert.equal(r.body.scaling.minInstanceCount, 0);
  assert.equal(r.trigger.eventFilters[2].value, 'google.cloud.firestore.document.v1.created');
  assert.equal(r.uploadTrigger.eventFilters[0].value, 'durableUploadSessions/*');
  assert.equal(r.trigger.eventFilters[0].value, 'durableJobOutbox/*');
  assert.throws(() => router([plan], dispatch, { ...targets, media: 'https://other.invalid' }));
  assert.throws(() => worker({ ...plan, binding: { ...binding, projectId: 'urm-app' } }, release));
  assert.throws(() => worker({ ...plan, binding: { ...binding, taskQueue: 'urm-media' } }, release));
});
test('coalesces bursts by role and never forwards credentials to an unbound target', () => {
  const { wakeTask } = require('./router.cjs');
  const build = 'a'.repeat(40),
    account = 'td-r-' + 'b'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com';
  const uri = 'https://urm-http-media-aaaaaaaaaaaa-qa-uc.a.run.app';
  const make = (t) => wakeTask('media', uri, build, account, t).task;
  assert.equal(make(0).name, make(4999).name);
  assert.notEqual(make(4999).name, make(5000).name);
  assert.equal(make(0).httpRequest.oidcToken.audience, uri);
  assert.throws(() => wakeTask('search', uri, build, account, 0));
  assert.throws(() => wakeTask('media', uri, build, account.replace('-staging', ''), 0));
});

test('only a fresh accepted file creates a speculative media wake', () => {
  const { earlyFile } = require('./router.cjs');
  const j = {
    kind: { stringValue: 'upload.create' },
    state: { stringValue: 'awaiting_source' },
    createdAt: { integerValue: '2000' },
    result: {
      mapValue: { fields: { sourceUpload: { mapValue: { fields: { storagePath: { stringValue: 'uploads/id' } } } } } },
    },
  };
  assert(earlyFile(j, 2500));
  assert(!earlyFile({ ...j, result: undefined }, 2500));
  assert(!earlyFile({ ...j, state: { stringValue: 'cancelled' } }, 2500));
  assert(!earlyFile(j, 32000));
});
test('Moses has a fixed authenticated route and independent recovery for both queue types', () => {
  const { wakeTask, mosesBacklog } = require('./router.cjs');
  const { permitted } = require('./moses-wake.cjs');
  const account = 'td-r-' + 'a'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com';
  const aud = 'https://yt-moses-staging.upperroommedia.org/internal/staging-youtube';
  const p = { aud, iss: 'https://accounts.google.com', email: account, email_verified: true };
  assert(permitted(p, account));
  assert(!permitted({ ...p, email_verified: false }, account));
  assert(!permitted({ ...p, aud: 'other' }, account));
  assert(!permitted({ ...p, email: 'another' }, account));
  assert.deepEqual(roles('audio.process', 'urm-moses-youtube'), ['moses']);
  assert.deepEqual(roles('search.sync', 'urm-moses-youtube'), []);
  assert.throws(() => wakeTask('moses', aud + '/redirect', 'a'.repeat(40), account, 5000));
  assert.equal(wakeTask('moses', aud, 'a'.repeat(40), account, 5000).task.httpRequest.url, aud + '/wake');
  for (const [a, b] of [
    [0, 0],
    [1, 0],
    [0, 1],
  ]) {
    const row = (n) => ({ stats: { approximateBacklogCount: n } });
    assert.equal(mosesBacklog({ versionsInfo: { '': { typesInfo: { 1: row(a), 2: row(b) } } } }), !!(a + b));
  }
  assert.throws(() => mosesBacklog({}));
});
