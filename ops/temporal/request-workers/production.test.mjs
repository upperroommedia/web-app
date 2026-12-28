import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { prepare } from './production.mjs';
const accounts = createRequire(import.meta.url)('./production-identities.json');
const input = {
  accounts,
  buildId: 'a'.repeat(40),
  image: 'us-central1-docker.pkg.dev/urm-app/urm-temporal/worker@sha256:' + '1'.repeat(64),
  releaseId: '00000000-0000-4000-a000-000000000001',
  versions: Object.fromEntries(
    'SUBSPLASH_EMAIL SUBSPLASH_PASSWORD SOUNDCLOUD_CLIENT_ID SOUNDCLOUD_CLIENT_SECRET ADMIN_BASE_URL RUNTIME_ALERT_RECIPIENTS TEMPORAL_SEARCH_CONFIG DEFAULT_FROM SMTP_CONNECTION_URI firestore-send-email-SMTP_PASSWORD TEMPORAL_WORKER_API_KEY TEMPORAL_EMAIL_EGRESS_DESCRIPTOR'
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
