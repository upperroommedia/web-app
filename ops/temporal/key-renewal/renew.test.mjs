import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const { main, namespaceReachable, KEYS } = createRequire(import.meta.url)('./renew.cjs');
const DAY = 86_400_000;
const now = () => 1_800_000_000_000;
const key = (days, id) =>
  'h.' + Buffer.from(JSON.stringify({ exp: (now() + days * DAY) / 1000, id })).toString('base64url') + '.s';
const WORKER = 'TEMPORAL_WORKER_API_KEY';
const OPERATOR = 'TEMPORAL_OPERATOR_API_KEY';
const SECRETS = 'https://secretmanager.googleapis.com/v1/projects/urm-app-staging/secrets/';
const CLOUD = 'https://saas-api.tmprl.cloud/cloud/';

/** Runs the whole job. The operator key always has time left; the options describe the worker key. */
async function run({
  days = 30,
  owner = 'urm-staging-worker',
  life = 365,
  lag = 0,
  flaky,
  refused,
  change,
  env,
  sentry = 200,
} = {}) {
  const w = { stored: { [WORKER]: [key(days, 'old')], [OPERATOR]: [key(10, 'older'), key(300, 'op')] } };
  Object.assign(w, { created: [], lines: [], sent: [], probes: [], pauses: [] });
  const fresh = (token) => w.made && token === w.made.token;
  const request = async (url, { token, body } = {}) => {
    const secret =
      url.startsWith(SECRETS) && url.slice(SECRETS.length).match(/^(\w+)(?:\/versions\/(\w+):access|:addVersion)$/);
    if (secret) {
      const versions = w.stored[secret[1]];
      if (body) {
        w.changed = secret[1];
        versions.push(Buffer.from(body.payload.data, 'base64').toString());
        return { name: 'projects/1/secrets/' + secret[1] + '/versions/' + versions.length };
      }
      // Right after a change "latest" still answers with the version before it.
      const index = secret[2] === 'latest' ? versions.length - (w.changed === secret[1] ? 2 : 1) : secret[2] - 1;
      return { payload: { data: Buffer.from(versions[index]).toString('base64') } };
    }
    if (url === CLOUD + 'api-keys') {
      w.created.push({ token, ...body });
      return (w.made = { keyId: 'new', token: key(life, 'new') });
    }
    assert.equal(url, CLOUD + 'current-identity');
    const operator = token === w.stored[OPERATOR][1];
    const access = { namespace: 'n', permission: 'write' };
    const serviceAccount = {
      id: 'sa',
      spec: { name: operator ? 'urm-staging-operator' : owner, namespaceScopedAccess: access },
    };
    if (fresh(token)) change?.(serviceAccount);
    return { serviceAccount };
  };
  const reachable = async (namespace, token) => {
    assert.equal(namespace, 'urm-app-staging.qwejt');
    if (!fresh(token)) return assert(token !== refused?.(w), 'The namespace refused the key');
    w.probes.push(token);
    if (w.probes.length <= lag || w.probes.length === flaky) throw new Error('not yet');
  };
  const send = async (url, options) => {
    const [, type, item] = options.body.split('\n').map((l) => JSON.parse(l));
    w.sent.push({ url, type: type.type, item });
    return { ok: sentry === 200, status: sentry };
  };
  w.ok = await main(
    {
      RENEWAL_PROJECT: 'urm-app-staging',
      RENEW_BELOW_DAYS: '120',
      SENTRY_DSN: 'https://public@host.example/42',
      ...env,
    },
    { request, reachable, send, now, pause: async (ms) => w.pauses.push(ms), log: (line) => w.lines.push(line) }
  );
  const said = JSON.stringify([w.lines, w.sent]);
  for (const token of [...Object.values(w.stored).flat(), w.made?.token]) assert(!token || !said.includes(token));
  w.errors = w.sent.filter((s) => s.type === 'event').map((s) => s.item);
  w.checkIns = w.sent.filter((s) => s.type === 'check_in').map((s) => s.item);
  return w;
}

test('each key belongs to its own account', () => {
  assert.deepEqual(KEYS, {
    [WORKER]: { 'urm-app': 'urm-production-worker', 'urm-app-staging': 'urm-staging-worker' },
    [OPERATOR]: { 'urm-app': 'urm-production-operator', 'urm-app-staging': 'urm-staging-operator' },
  });
});

test('keys with enough time left are checked and kept', async () => {
  const w = await run({ days: 200 });
  assert.equal(w.ok, true);
  assert.deepEqual(w.lines, [
    { name: WORKER, state: 'current', daysLeft: 200 },
    { name: OPERATOR, state: 'current', daysLeft: 300 },
  ]);
  assert.equal(w.created.length, 0);
  assert.deepEqual([w.errors.length, w.checkIns.length, w.checkIns[0].status], [0, 1, 'ok']);
  assert.deepEqual([w.checkIns[0].monitor_slug, w.checkIns[0].environment], ['temporal-key-renewal', 'staging']);
  assert.equal(w.checkIns[0].monitor_config.schedule.value, '0 15 3 * *');
});

test('a key near its end is replaced by one that lasts a year', async () => {
  const w = await run({ lag: 3 });
  assert.equal(w.ok, true);
  assert.deepEqual(w.lines[1], { name: WORKER, state: 'renewed', version: '2', daysLeft: 365 });
  assert.deepEqual(w.stored[WORKER], [key(30, 'old'), key(365, 'new')]);
  assert.equal(w.created.length, 1);
  const { token, spec, asyncOperationId } = w.created[0];
  assert.equal(token, key(30, 'old'));
  assert.match(asyncOperationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(spec, {
    ownerId: 'sa',
    ownerType: 'OWNER_TYPE_SERVICE_ACCOUNT',
    displayName: 'urm-staging-worker-2027-01-15',
    description: 'Automatic renewal',
    expiryTime: new Date(now() + 365 * DAY).toISOString(),
  });
  assert.equal(w.stored[OPERATOR].length, 2);
});

test('a new key must work three times in a row before it is stored', async () => {
  const w = await run({ flaky: 3 });
  assert.equal(w.ok, true);
  assert.equal(w.probes.length, 6);
  assert.deepEqual(w.pauses, Array(5).fill(10_000));
});

for (const [name, options] of Object.entries({
  'the key belongs to another account': { owner: 'someone-else' },
  'a key with time left belongs to another account': { days: 200, owner: 'someone-else' },
  'a key with time left is refused by the namespace': { days: 200, refused: (w) => w.stored[WORKER][0] },
  'the new key never works in the namespace': { lag: Infinity },
  'the new key has another owner': { change: (s) => (s.id = 'other') },
  'the new key has other access': {
    change: (s) => (s.spec.namespaceScopedAccess = { namespace: 'n', permission: 'admin' }),
  },
  'the new key ends sooner': { life: 20 },
}))
  test('nothing is stored and the team hears of it when ' + name, async () => {
    const w = await run(options);
    assert.equal(w.ok, false);
    assert.equal(w.stored[WORKER].length, 1);
    assert.equal(w.errors.length, 1);
    assert.match(w.errors[0].message, /^A Temporal key could not be renewed: TEMPORAL_WORKER_API_KEY \(.+\)$/);
    assert.equal(w.errors[0].fingerprint.at(-1), WORKER);
    assert.equal(w.checkIns[0].status, 'error');
    // The other key is still looked after.
    assert(w.lines.some((l) => l.name === OPERATOR && l.state === 'current'));
  });

test('a test alert is separate from a real one, and a silent Sentry fails the run', async () => {
  const w = await run({ days: 200, env: { REPORT_TEST: 'true' } });
  assert.deepEqual([w.ok, w.errors[0].fingerprint.at(-1), w.checkIns[0].status], [false, 'none', 'ok']);
  assert.equal(w.sent[0].url, 'https://host.example/api/42/envelope/');
  assert.equal((await run({ days: 200, sentry: 500 })).ok, false);
});

test('the namespace is asked as workers ask it, and only status 0 counts', async () => {
  const ask = (answer) => {
    let sent;
    const connect = (address) => {
      const session = Object.assign(new EventEmitter(), { destroy() {} });
      session.request = (headers) => {
        const call = Object.assign(new EventEmitter(), { resume() {} });
        call.end = (body) => {
          sent = { address, headers, body };
          setImmediate(() => answer(call, session));
        };
        return call;
      };
      return session;
    };
    return namespaceReachable('name.acct', 'the-key', connect).then(() => sent);
  };
  const { address, headers, body } = await ask((call) => {
    call.emit('response', { ':status': 200 });
    call.emit('trailers', { 'grpc-status': '0' });
    call.emit('close');
  });
  assert.equal(address, 'https://name.acct.tmprl.cloud:7233');
  assert.equal(headers.authorization, 'Bearer the-key');
  assert.deepEqual(body, Buffer.from('\0\0\0\0\x0b\n\x09name.acct'));
  await assert.rejects(
    ask((call) => (call.emit('response', { 'grpc-status': '7' }), call.emit('close'))),
    /refused the key, status 7/
  );
  await assert.rejects(
    ask((call) => call.emit('close')),
    /refused/
  );
  await assert.rejects(
    ask((_call, session) => session.emit('error', new Error('x'))),
    /could not be reached/
  );
});
