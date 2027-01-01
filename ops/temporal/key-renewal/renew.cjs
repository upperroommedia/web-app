'use strict';
// Runs once a month as a Cloud Run job. Temporal keys always expire, so each key
// creates its own replacement long before that. Every service reads the newest
// secret version, so nothing needs a release. A key is never printed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const DAY = 86_400_000;
const CLOUD = 'https://saas-api.tmprl.cloud/cloud/';
const KEYS = {
  TEMPORAL_WORKER_API_KEY: { 'urm-app': 'urm-production-worker', 'urm-app-staging': 'urm-staging-worker' },
  TEMPORAL_OPERATOR_API_KEY: { 'urm-app': 'urm-production-operator', 'urm-app-staging': 'urm-staging-operator' },
};
const expiry = (key) => JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).exp * 1000;

function createRenewal({
  project,
  request,
  now = Date.now,
  pause = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
}) {
  const secrets = 'https://secretmanager.googleapis.com/v1/projects/' + project + '/secrets/';
  const cloud = (key, path, body) =>
    request(CLOUD + path, { token: key, body, headers: { 'temporal-cloud-api-version': 'v0.23.0' } });
  const read = async (name) =>
    Buffer.from((await request(secrets + name + '/versions/latest:access')).payload.data, 'base64')
      .toString('utf8')
      .trim();
  return async function renew(name, { belowDays, lifeDays }) {
    const expected = KEYS[name]?.[project];
    assert(expected, 'Unknown key');
    const old = await read(name);
    const left = Math.floor((expiry(old) - now()) / DAY);
    if (left >= belowDays) return { name, state: 'current', daysLeft: left };
    const { serviceAccount: owner } = await cloud(old, 'current-identity');
    assert.equal(owner.spec.name, expected, 'The key belongs to another account');
    const made = await cloud(old, 'api-keys', {
      spec: {
        ownerId: owner.id,
        ownerType: 'OWNER_TYPE_SERVICE_ACCOUNT',
        displayName: expected + '-' + new Date(now()).toISOString().slice(0, 10),
        description: 'Automatic renewal',
        expiryTime: new Date(now() + lifeDays * DAY).toISOString(),
      },
      asyncOperationId: randomUUID(),
    });
    assert(typeof made.token === 'string' && expiry(made.token) > expiry(old), 'The new key does not last longer');
    log({ name, created: made.keyId });
    // A new key works after a short while. Store it only once it has proved itself.
    let identity;
    for (let attempt = 0; !identity; attempt++) {
      identity = await cloud(made.token, 'current-identity').catch((e) => {
        if (attempt >= 24) throw e;
      });
      if (!identity) await pause(5_000);
    }
    assert.equal(identity.serviceAccount.id, owner.id, 'The new key belongs to another account');
    assert.deepEqual(identity.serviceAccount.spec.namespaceScopedAccess, owner.spec.namespaceScopedAccess);
    // Services of the worker role also need it accepted by the namespace itself,
    // which can take a minute longer than the management interface.
    await pause(90_000);
    await request(secrets + name + ':addVersion', {
      body: { payload: { data: Buffer.from(made.token).toString('base64') } },
    });
    assert.equal(await read(name), made.token, 'The stored key reads back differently');
    return { name, state: 'renewed', daysLeft: Math.floor((expiry(made.token) - now()) / DAY) };
  };
}

async function googleToken() {
  const url = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
  const r = await fetch(url, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5_000) });
  assert(r.ok, 'No Google identity');
  return (await r.json()).access_token;
}
/** Errors name the address and the status, never a body: a body could hold a key. */
async function requestJson(url, { token, body, headers = {} } = {}) {
  const r = await fetch(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      ...headers,
      Authorization: 'Bearer ' + (token ?? (await googleToken())),
    },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(new URL(url).pathname + ' answered ' + r.status);
  return r.json();
}
/** Sentry emails the team about a new error. */
async function report(dsn, project, failures, send = fetch) {
  const { protocol, host, pathname, username } = new URL(dsn);
  const event = {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'fatal',
    environment: project === 'urm-app' ? 'production' : 'staging',
    message: 'A Temporal key could not be renewed: ' + failures.map((f) => f.name + ' (' + f.reason + ')').join(', '),
    fingerprint: ['temporal-key-renewal', project, new Date().toISOString().slice(0, 7)],
  };
  const lines = [{ event_id: event.event_id, sent_at: new Date().toISOString() }, { type: 'event' }, event];
  const r = await send(protocol + '//' + host + '/api' + pathname + '/envelope/', {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=' + username + ', sentry_client=urm-key-renewal/1',
    },
    body: lines.map((l) => JSON.stringify(l)).join('\n'),
  });
  assert(r.ok, 'Sentry answered ' + r.status);
}
async function main(env) {
  const project = env.RENEWAL_PROJECT;
  const limits = { belowDays: Number(env.RENEW_BELOW_DAYS), lifeDays: 365 };
  assert(Number.isInteger(limits.belowDays) && limits.belowDays > 0);
  const log = (line) => console.log(JSON.stringify(line));
  const renew = createRenewal({ project, request: requestJson, log });
  const failures = [];
  for (const name of Object.keys(KEYS))
    await renew(name, limits).then(log, (e) => {
      failures.push({ name, reason: String(e.message).slice(0, 200) });
      log({ name, state: 'failed', reason: String(e.message).slice(0, 200) });
    });
  if (env.REPORT_TEST === 'true') failures.push({ name: 'none', reason: 'this is a test of the alert' });
  if (!failures.length) return;
  await report(env.SENTRY_DSN, project, failures);
  process.exitCode = 1;
}
module.exports = { createRenewal, report, KEYS };
if (process.env.RENEWAL_PROJECT)
  main(process.env).catch((e) => {
    console.error(JSON.stringify({ state: 'failed', reason: String(e?.message).slice(0, 200) }));
    process.exitCode = 1;
  });
