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
    'ADMIN_BASE_URL RUNTIME_ALERT_RECIPIENTS TEMPORAL_SEARCH_CONFIG DEFAULT_FROM SMTP_CONNECTION_URI firestore-send-email-SMTP_PASSWORD TEMPORAL_WORKER_API_KEY TEMPORAL_EMAIL_EGRESS_DESCRIPTOR'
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
