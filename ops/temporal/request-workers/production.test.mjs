import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { followNewestKey, prepare, planServingRevisions } from './production.mjs';
const accounts = createRequire(import.meta.url)('./production-identities.json');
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
test('production candidates cannot wake, cross projects or reserve instances', () => {
  const { workers, queue, router } = prepare(input);
  assert.equal(workers.length, 6);
  assert.match(queue.name, /^projects\/urm-app\//);
  const urls = Object.fromEntries(
    workers.map((x) => [x.body.labels['urm-role'], 'https://' + x.id + '-example-uc.a.run.app'])
  );
  const routes = router(urls);
  for (const { body } of [...workers, routes]) {
    assert.equal(body.scaling.minInstanceCount, 0);
    assert.equal(body.template.scaling.minInstanceCount, 0);
    const c = body.template.containers[0];
    assert.equal(c.resources.cpuIdle, true);
    assert.equal(c.env.find((v) => v.name === 'REQUEST_ENABLED').value, 'false');
    assert(!JSON.stringify(c.env).includes('urm-app-staging'));
    assert(!c.env.some((v) => v.name === 'STAGING_PROVIDER_MODE'));
    assert(!body.invokerIamDisabled);
  }
  assert.throws(() => prepare({ ...input, image: input.image.replace('urm-app', 'urm-app-staging') }));
  assert.throws(() => prepare({ ...input, accounts: { ...accounts, media: accounts.email } }));
  assert.throws(() => prepare({ ...input, versions: { ...input.versions, TEMPORAL_WORKER_API_KEY: 'latest' } }));
});
test('the audio limits fit its scratch disk', () => {
  const { workers } = prepare(input);
  const { volumes, containers } = workers.find((x) => x.body.labels['urm-role'] === 'media').body.template;
  const GiB = 2 ** 30;
  const limit = (name) => Number(containers[0].env.find((v) => v.name === 'TEMPORAL_MEDIA_' + name).value);
  assert.equal(volumes.find((v) => v.name === 'scratch').emptyDir.sizeLimit, '10Gi');
  assert(limit('WORKSPACE_MAX_BYTES') >= limit('MAX_SOURCE_BYTES') + 2 * limit('MAX_OUTPUT_BYTES'));
  // Leaves room for what the file system keeps for itself.
  assert(limit('WORKSPACE_MAX_BYTES') + limit('DISK_HEADROOM_BYTES') <= 9 * GiB);
  // functions/src/temporal/sourceSessions.ts refuses uploads above the same size.
  assert.equal(limit('MAX_SOURCE_BYTES'), 3 * GiB);
});
test('prepared dispatcher cannot poll or dispatch and has no provider secrets', () => {
  const {
    dispatcher: { body, id },
  } = prepare(input);
  assert.equal(id, 'urm-dispatch-' + 'a'.repeat(20));
  const t = body.template,
    c = t.containers[0],
    env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
  assert.equal(env.TEMPORAL_DISPATCH_ADMISSION, 'disabled');
  assert.equal(env.TEMPORAL_DISPATCHER_ENABLED, 'false');
  assert.equal(env.TEMPORAL_NAMESPACE, 'urm-app.qwejt');
  assert.equal(env.TEMPORAL_WORKER_HOSTING, 'traditional');
  assert.equal(t.serviceAccount, accounts.router.email);
  assert.deepEqual(
    t.volumes.map((v) => v.secret.secret),
    ['TEMPORAL_WORKER_API_KEY']
  );
  assert(!c.env.some((e) => e.valueSource));
  assert.equal(t.scaling.minInstanceCount, 0);
  assert.equal(body.scaling.minInstanceCount, 0);
  assert(c.resources.cpuIdle);
});

test('every service follows the newest Temporal key, and no other secret', () => {
  const { workers, dispatcher, router } = prepare(input);
  const urls = Object.fromEntries(
    workers.map(({ id, body }) => [body.labels['urm-role'], 'https://' + id + '-yshbijirxq-uc.a.run.app'])
  );
  for (const { body } of [...workers, dispatcher, router(urls)])
    for (const { secret } of body.template.volumes.filter((v) => v.secret))
      assert.equal(secret.items[0].version, secret.secret === 'TEMPORAL_WORKER_API_KEY' ? 'latest' : '1');
  assert.throws(() => followNewestKey({ volumes: [] }), /no single Temporal key/);
});
test('only provider roles mount pinned production credentials', () => {
  const { workers, dispatcher } = prepare(input);
  const shared = ['SUBSPLASH_EMAIL', 'SUBSPLASH_PASSWORD'];
  const sound = ['SOUNDCLOUD_CLIENT_ID', 'SOUNDCLOUD_CLIENT_SECRET'];
  for (const { body } of [...workers, dispatcher]) {
    const role = body.labels['urm-role'];
    const provider = body.template.containers[0].env.filter((e) => /^(SUBSPLASH|SOUNDCLOUD)_/.test(e.name));
    assert.deepEqual(
      provider.map((e) => e.name),
      role === 'orchestration' ? [...shared, ...sound] : role === 'images' ? shared : []
    );
    for (const e of provider) assert.deepEqual(e.valueSource.secretKeyRef, { secret: e.name, version: '1' });
  }
  for (const name of [...shared, ...sound])
    assert.throws(() => prepare({ ...input, versions: { ...input.versions, [name]: undefined } }));
});

test('every new build reports failures, and a release made before that keeps its exact plan', () => {
  const { FUNCTIONS_SENTRY_DSN: pinned, ...before } = input.versions;
  const current = prepare({ ...input, versions: { ...before, FUNCTIONS_SENTRY_DSN: '7' } });
  const of = (body) => body.template.containers[0].env.filter((e) => e.name === 'TEMPORAL_SENTRY_DSN');
  assert.equal(current.workers.length, 6);
  for (const { body } of current.workers)
    assert.deepEqual(of(body), [
      { name: 'TEMPORAL_SENTRY_DSN', valueSource: { secretKeyRef: { secret: 'FUNCTIONS_SENTRY_DSN', version: '7' } } },
    ]);
  // Its account cannot read the secret.
  assert.deepEqual(of(current.dispatcher.body), []);
  for (const version of [undefined, 'latest', 7])
    assert.throws(
      () => prepare({ ...input, versions: { ...before, FUNCTIONS_SENTRY_DSN: version } }),
      /FUNCTIONS_SENTRY_DSN/
    );
  const service = current.workers[0].body.template.containers[0].args[1];
  const earlier = prepare({ ...input, versions: before, programs: { service } });
  const without = structuredClone(current.workers);
  for (const { body } of without) {
    const [c] = body.template.containers;
    c.env = c.env.filter((e) => e.name !== 'TEMPORAL_SENTRY_DSN');
    body.template.volumes.find((v) => v.name === 'temporal-api').secret.items[0].version = '1';
  }
  assert.equal(JSON.stringify(earlier.workers), JSON.stringify(without));
  // A release that had the secret is described with it.
  assert.equal(prepare({ ...input, programs: { service } }).workers.flatMap((w) => of(w.body)).length, 6);
});

test('production deadlines use the bound dispatcher, only live collections and isolated queues', () => {
  const req = createRequire(import.meta.url);
  const old = process.env.REQUEST_PROJECT;
  process.env.REQUEST_PROJECT = 'urm-app';
  const path = req.resolve('./router.cjs');
  const cached = req.cache[path];
  delete req.cache[path];
  try {
    const { dispatchJob, dueQueries, dispatchDeadline, routedWakeTask, checkTask } = req(path);
    const { workers, router, roleQueues, dispatcher } = prepare(input);
    const urls = Object.fromEntries(
      workers.map((x) => [x.body.labels['urm-role'], 'https://' + x.id + '-example-uc.a.run.app'])
    );
    const routes = router(urls);
    for (const trigger of [routes.trigger, routes.uploadTrigger, ...routes.dispatchTriggers]) {
      assert.ok(trigger.name.startsWith('projects/urm-app/locations/nam5/triggers/'));
      assert.equal(trigger.destination.cloudRun.region, 'us-central1');
    }
    const job = dispatcher.body.template.containers[0].env.find(
      (x) => x.name === 'TEMPORAL_DISPATCH_RECONCILE_JOB'
    ).value;
    assert.equal(dispatchJob(accounts.router.email, input.buildId), job);
    assert.throws(() => dispatchJob(accounts.scheduler.email, input.buildId));
    assert.throws(() => dispatchJob(accounts.router.email, '../bad'));
    assert.equal(routes.recovery('https://' + routes.id + '-example-uc.a.run.app').schedule, '*/30 * * * *');
    assert.deepEqual(
      routes.dispatchTriggers.map((t) => t.eventFilters[0].value),
      ['durableJobOutbox/*', 'durableJobCommands/*']
    );
    assert.deepEqual(
      dueQueries(1000).map((q) => q.from[0].collectionId),
      ['durableJobOutbox', 'durableJobOutbox', 'durableJobCommands', 'durableJobCommands']
    );
    assert.throws(() => dispatchDeadline('temporalSandboxListCommitReviewRequests', {}, 1000));
    assert.equal(
      dispatchDeadline(
        'durableJobCommands',
        { state: { stringValue: 'dispatching' }, leaseExpiresAt: { integerValue: '70000' } },
        1000
      ),
      71000
    );
    assert.equal(roleQueues.length, 7);
    const parents = new Set();
    for (const [role, url] of Object.entries({
      ...urls,
      moses: 'https://moses-guest.upperroommedia.org/internal/production-youtube',
    })) {
      const { parent, task } = routedWakeTask(role, url, input.buildId, accounts.router.email, 1000);
      assert(roleQueues.some((q) => q.name + '/tasks' === parent && q.rateLimits.maxConcurrentDispatches < 16));
      assert.equal(task.httpRequest.oidcToken.audience, url);
      assert.match(parent, /^projects\/urm-app\//);
      parents.add(parent);
    }
    assert.equal(parents.size, 7);
    const check = checkTask(urls, input.buildId, accounts.router.email, 11000);
    assert.match(check.parent, /^projects\/urm-app\/locations\/us-central1\/queues\/urm-follow-/);
    assert.match(check.task.httpRequest.url, /\/reconcile$/);
  } finally {
    delete req.cache[path];
    if (cached) req.cache[path] = cached;
    if (old === undefined) delete process.env.REQUEST_PROJECT;
    else process.env.REQUEST_PROJECT = old;
  }
});

test('serving revisions require a matching plan and registration and retain zero minimums', () => {
  const { workers } = prepare(input);
  const candidate = {
    ...input,
    projectId: 'urm-app',
    phase: 'disabled-verified',
    workers: workers.map((w) => ({
      name: 'projects/urm-app/locations/us-central1/services/' + w.id,
      uri: 'https://' + w.id + '-yshbijirxq-uc.a.run.app',
      planDigest: createHash('sha256').update(JSON.stringify(w.body)).digest('hex'),
      role: w.body.labels['urm-role'],
    })),
  };
  const registration = {
    phase: 'registered-unrouted',
    buildId: input.buildId,
    queues: candidate.workers.map((p) => 'urm-' + p.role),
  };
  const revisions = planServingRevisions(input, candidate, registration);
  assert.equal(revisions.length, 8);
  for (const { id, template } of revisions) {
    assert.equal(template.scaling.minInstanceCount, 0);
    assert(template.containers[0].resources.cpuIdle);
    const env = Object.fromEntries(template.containers[0].env.map((e) => [e.name, e.value]));
    if (id.startsWith('urm-dispatch-')) {
      assert.equal(env.TEMPORAL_DISPATCH_EVENT_SUBJECT, accounts.event.uniqueId);
      assert.equal(env.TEMPORAL_DISPATCH_SCHEDULER_SUBJECT, accounts.scheduler.uniqueId);
      assert.equal(env.TEMPORAL_DISPATCH_ADMISSION, 'enabled');
      assert.equal(env.TEMPORAL_DISPATCH_AUDIENCE, 'https://' + id + '-yshbijirxq-uc.a.run.app');
      assert.equal(env.TEMPORAL_DISPATCHER_ENABLED, 'false');
    } else assert.equal(env.REQUEST_ENABLED, 'true');
  }
  assert.throws(() => planServingRevisions(input, candidate, { ...registration, queues: [] }));
  assert.throws(() => planServingRevisions(input, candidate, { ...registration, buildId: 'b'.repeat(40) }));
  candidate.workers[0].planDigest = '0'.repeat(64);
  assert.throws(() => planServingRevisions(input, candidate, registration));
});
