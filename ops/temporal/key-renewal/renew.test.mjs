import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { createRenewal, report } = createRequire(import.meta.url)('./renew.cjs');
const DAY = 86_400_000;
const now = () => 1_800_000_000_000;
const key = (days, id) =>
  'h.' + Buffer.from(JSON.stringify({ exp: (now() + days * DAY) / 1000, id })).toString('base64url') + '.s';
const limits = { belowDays: 120, lifeDays: 365 };
const WORKER = 'TEMPORAL_WORKER_API_KEY';
function world({ days = 30, owner = 'urm-staging-worker', slow = 0, change = () => {} } = {}) {
  const w = { stored: [key(days, 'old')], created: [], paths: [] };
  const identity = (id = 'sa') => ({
    serviceAccount: { id, spec: { name: owner, namespaceScopedAccess: { namespace: 'n', permission: 'write' } } },
  });
  w.request = async (url, { token, body } = {}) => {
    w.paths.push(url);
    if (url.endsWith(':access')) return { payload: { data: Buffer.from(w.stored.at(-1)).toString('base64') } };
    if (url.endsWith(':addVersion')) return void w.stored.push(Buffer.from(body.payload.data, 'base64').toString());
    if (url.endsWith('/api-keys')) {
      w.created.push(body.spec);
      return (w.made = { keyId: 'new', token: key(365, 'new') });
    }
    const fresh = token === w.made?.token;
    if (fresh && slow-- > 0) throw new Error('not yet');
    const answer = identity();
    if (fresh) change(answer.serviceAccount);
    return answer;
  };
  w.renew = createRenewal({ project: 'urm-app-staging', request: w.request, now, pause: async () => {} });
  return w;
}
test('a key with enough time left is only read', async () => {
  const w = world({ days: 200 });
  assert.deepEqual(await w.renew(WORKER, limits), { name: WORKER, state: 'current', daysLeft: 200 });
  assert.equal(w.paths.length, 1);
});
test('a key near its end is replaced once the new one works', async () => {
  const w = world({ slow: 3 });
  assert.deepEqual(await w.renew(WORKER, limits), { name: WORKER, state: 'renewed', daysLeft: 365 });
  assert.equal(w.stored.length, 2);
  assert.equal(w.created.length, 1);
  assert.equal(w.created[0].ownerId, 'sa');
});
for (const [name, options] of Object.entries({
  'belongs to another account': { owner: 'someone-else' },
  'never starts to work': { slow: Infinity },
  'has another owner': { change: (s) => (s.id = 'other') },
  'has other access': { change: (s) => (s.spec.namespaceScopedAccess = { namespace: 'n', permission: 'admin' }) },
}))
  test('nothing is stored when the key ' + name, async () => {
    const w = world(options);
    await assert.rejects(w.renew(WORKER, limits));
    assert.equal(w.stored.length, 1);
  });
test('an alert names the key and the reason, and holds no secret', async () => {
  let sent;
  await report(
    'https://public@host.example/42',
    'urm-app',
    [{ name: WORKER, reason: '/cloud/api-keys answered 403' }],
    async (url, options) => {
      sent = { url, ...options };
      return { ok: true };
    }
  );
  assert.equal(sent.url, 'https://host.example/api/42/envelope/');
  const event = JSON.parse(sent.body.split('\n')[2]);
  assert.equal(event.environment, 'production');
  assert.match(event.message, /TEMPORAL_WORKER_API_KEY \(.*403\)/);
});
