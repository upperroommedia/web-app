'use strict';
// Runs once a month as a Cloud Run job. Temporal keys always expire, so each key
// creates its own replacement long before that. Every service reads the newest
// secret version, so nothing needs a release. A key is never printed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const http2 = require('node:http2');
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
  reachable,
  now = Date.now,
  pause = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
}) {
  const secrets = 'https://secretmanager.googleapis.com/v1/projects/' + project + '/secrets/';
  const cloud = (key, path, body) =>
    request(CLOUD + path, { token: key, body, headers: { 'temporal-cloud-api-version': 'v0.23.0' } });
  const read = async (name, version = 'latest') =>
    Buffer.from((await request(secrets + name + '/versions/' + version + ':access')).payload.data, 'base64')
      .toString('utf8')
      .trim();
  /** The account behind a key, once Temporal's management and the namespace itself accept it. */
  async function prove(key) {
    const { serviceAccount } = await cloud(key, 'current-identity');
    await reachable(project + '.qwejt', key);
    return serviceAccount;
  }
  /** A new key can be accepted by one server and not yet by the next, so it must work several times in a row. */
  async function settled(key, inARow, attempts) {
    for (let good = 0, attempt = 1; ; attempt++) {
      const account = await prove(key).catch((e) => {
        good = 0;
        if (attempt >= attempts) throw e;
      });
      if (account && ++good >= inARow) return account;
      assert(attempt < attempts, 'The key did not work reliably');
      await pause(10_000);
    }
  }
  return async function renew(name, { belowDays, lifeDays }) {
    const expected = KEYS[name]?.[project];
    assert(expected, 'Unknown key');
    const old = await read(name);
    // Also for a key with time left: services start with it, so a bad one must be noticed.
    const owner = await settled(old, 1, 3);
    assert.equal(owner.spec.name, expected, 'The key belongs to another account');
    const left = Math.floor((expiry(old) - now()) / DAY);
    if (left >= belowDays) return { name, state: 'current', daysLeft: left };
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
    log({ name, created: made.keyId });
    assert(typeof made.token === 'string' && expiry(made.token) > expiry(old), 'The new key does not last longer');
    const account = await settled(made.token, 3, 18);
    assert.equal(account.id, owner.id, 'The new key belongs to another account');
    assert.deepEqual(
      account.spec.namespaceScopedAccess,
      owner.spec.namespaceScopedAccess,
      'The new key has other access'
    );
    const stored = await request(secrets + name + ':addVersion', {
      body: { payload: { data: Buffer.from(made.token).toString('base64') } },
    });
    // By its number: "latest" may still answer with the previous version for a moment.
    const version = stored.name.split('/').at(-1);
    assert.equal(await read(name, version), made.token, 'The stored key reads back differently');
    return { name, state: 'renewed', version, daysLeft: Math.floor((expiry(made.token) - now()) / DAY) };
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
    signal: AbortSignal.timeout(15_000),
    headers: {
      'Content-Type': 'application/json',
      ...headers,
      Authorization: 'Bearer ' + (token ?? (await googleToken())),
    },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(new URL(url).pathname + ' answered ' + r.status);
  return r.json().catch(() => {
    throw new Error(new URL(url).pathname + ' did not answer with JSON');
  });
}
/** Asks the namespace for its own description, at the address the workers use. gRPC without a library. */
function namespaceReachable(namespace, key, connect = http2.connect) {
  return new Promise((resolve, reject) => {
    const session = connect('https://' + namespace + '.tmprl.cloud:7233');
    let status;
    const finish = (reason) => {
      clearTimeout(timer);
      session.destroy();
      if (reason) reject(new Error('The namespace ' + reason));
      else resolve();
    };
    const timer = setTimeout(finish, 15_000, 'did not answer in time');
    session.on('error', () => finish('could not be reached'));
    const call = session.request({
      ':method': 'POST',
      ':path': '/temporal.api.workflowservice.v1.WorkflowService/DescribeNamespace',
      'content-type': 'application/grpc',
      te: 'trailers',
      authorization: 'Bearer ' + key,
      'temporal-namespace': namespace,
    });
    const note = (headers) => (status = headers['grpc-status'] ?? status);
    call.on('response', note).on('trailers', note);
    call.on('error', () => finish('could not be reached'));
    call.on('close', () => finish(String(status) === '0' ? undefined : 'refused the key, status ' + status));
    call.resume();
    const name = Buffer.from(namespace);
    const message = Buffer.concat([Buffer.from([0x0a, name.length]), name]); // field 1: the namespace
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    call.end(Buffer.concat([head, message]));
  });
}
async function toSentry(dsn, type, item, send = fetch) {
  const { protocol, host, pathname, username } = new URL(dsn);
  const lines = [{ sent_at: new Date().toISOString(), event_id: item.event_id }, { type }, item];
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
const environment = (project) => (project === 'urm-app' ? 'production' : 'staging');
/** Sentry emails the team about a new error. */
const report = (dsn, project, failures, send) =>
  toSentry(
    dsn,
    'event',
    {
      event_id: randomUUID().replaceAll('-', ''),
      timestamp: Date.now() / 1000,
      platform: 'node',
      level: 'fatal',
      environment: environment(project),
      message: 'A Temporal key could not be renewed: ' + failures.map((f) => f.name + ' (' + f.reason + ')').join(', '),
      // The names keep a test, or the other key, from hiding a new failure in the same month.
      fingerprint: [
        'temporal-key-renewal',
        project,
        new Date().toISOString().slice(0, 7),
        ...failures.map((f) => f.name).sort(),
      ],
    },
    send
  );
/** Sentry expects this every month and raises an alert itself when it stays away. */
const checkIn = (dsn, project, ok, send) =>
  toSentry(
    dsn,
    'check_in',
    {
      check_in_id: randomUUID().replaceAll('-', ''),
      monitor_slug: 'temporal-key-renewal',
      status: ok ? 'ok' : 'error',
      environment: environment(project),
      monitor_config: {
        schedule: { type: 'crontab', value: '0 15 3 * *' },
        timezone: 'Etc/UTC',
        checkin_margin: 1440,
        max_runtime: 60,
      },
    },
    send
  );
async function main(env, { request = requestJson, reachable = namespaceReachable, send, pause, ...rest } = {}) {
  const project = env.RENEWAL_PROJECT;
  const limits = { belowDays: Number(env.RENEW_BELOW_DAYS), lifeDays: 365 };
  assert(Number.isInteger(limits.belowDays) && limits.belowDays > 0);
  const log = rest.log ?? ((line) => console.log(JSON.stringify(line)));
  const renew = createRenewal({ project, request, reachable, pause, log, now: rest.now });
  const failures = [];
  for (const name of Object.keys(KEYS))
    await renew(name, limits).then(log, (e) => {
      const reason = String(e.message).split('\n')[0].slice(0, 200);
      failures.push({ name, reason });
      log({ name, state: 'failed', reason });
    });
  const ok = !failures.length;
  if (env.REPORT_TEST === 'true') failures.push({ name: 'none', reason: 'this is a test of the alert' });
  const told = await Promise.allSettled([
    checkIn(env.SENTRY_DSN, project, ok, send),
    ...(failures.length ? [report(env.SENTRY_DSN, project, failures, send)] : []),
  ]);
  for (const t of told) if (t.reason) log({ state: 'failed', reason: String(t.reason.message).slice(0, 200) });
  return !failures.length && told.every((t) => !t.reason);
}
module.exports = { createRenewal, namespaceReachable, report, main, KEYS };
if (process.env.RENEWAL_PROJECT)
  main(process.env).then(
    (ok) => (process.exitCode = ok ? 0 : 1),
    (e) => {
      console.error(JSON.stringify({ state: 'failed', reason: String(e?.message).slice(0, 200) }));
      process.exitCode = 1;
    }
  );
