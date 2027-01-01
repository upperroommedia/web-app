const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createAlgoliaSession, algoliaFailure, neverSent } = require('../lib/algolia-session');

const KEY = 'TEST-PRIVATE-WRITE-KEY-CANARY';
let apps = 0;
const session = (input = {}) =>
  createAlgoliaSession({ appId: `app-${++apps}`, apiKey: KEY, budgetMs: 60_000, ...input });
const add = [{ action: 'addObject', body: { objectID: 'a' } }];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const refused = () =>
  Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', syscall: 'connect' } });
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', syscall: 'read' } });
/** Answer each request in turn; an Error is thrown, as fetch would. */
function network(t, ...answers) {
  const hosts = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    hosts.push(new URL(url).hostname);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer() : answer;
  });
  return hosts;
}
const failure = (promise) =>
  promise.then(
    () => assert.fail('expected a failure'),
    (error) => algoliaFailure(error)
  );

test('a write is accepted once and its task followed until published', async (t) => {
  const hosts = network(
    t,
    json({ taskID: 7, objectIDs: ['a'] }),
    json({ status: 'notPublished' }),
    json({ status: 'published' })
  );
  const s = session();
  assert.equal(await s.write('sermons', add), 7);
  await s.waitPublished('sermons', 7);
  assert.equal(hosts.length, 3);
  s.close();
});
for (const [name, answer] of [
  ['a dropped connection', dropped()],
  ['a server error', () => json({}, 503)],
])
  test(`${name} is never answered by sending the write again`, async (t) => {
    const hosts = network(t, answer);
    const error = await failure(session().write('sermons', add));
    assert.equal(error.code, 'SearchWriteUnconfirmed');
    assert.equal(error.nonRetryable, false);
    assert.equal(hosts.length, 1);
  });
test('a write that timed out is not sent again', async (t) => {
  let sent = 0;
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    sent++;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  t.mock.method(AbortSignal, 'timeout', () => {
    const controller = new AbortController();
    setImmediate(() => controller.abort(new DOMException('Timed out', 'TimeoutError')));
    return controller.signal;
  });
  assert.equal((await failure(session().write('sermons', add))).code, 'SearchWriteUnconfirmed');
  assert.equal(sent, 1);
});
test('the next attempt starts on a different host', async (t) => {
  const appId = 'remembers-hosts';
  const hosts = network(t, dropped(), json({ taskID: 1, objectIDs: [] }));
  await failure(session({ appId }).write('sermons', add));
  await session({ appId }).write('sermons', add);
  assert.equal(new Set(hosts).size, 2);
});
test('a write that never connected may use another host', async (t) => {
  const hosts = network(t, refused(), json({ taskID: 9, objectIDs: [] }));
  assert.equal(await session().write('sermons', add), 9);
  assert.equal(new Set(hosts).size, 2);
});
test('reads still fail over, including browse, which is a POST', async (t) => {
  network(t, dropped(), json({ hits: [] }));
  assert.deepEqual((await session().client.browse({ indexName: 'sermons' })).hits, []);
});
test('rate limiting is left to the caller, without a pause', async (t) => {
  const hosts = network(t, () => json({ message: 'Too many jobs' }, 429));
  const error = await failure(session().write('sermons', add));
  assert.deepEqual([error.code, error.nonRetryable, error.status], ['SearchProviderUnavailable', false, 429]);
  assert.equal(hosts.length, 1);
});
test('failures say whether to retry and never carry the key or the response', async (t) => {
  for (const [status, code, nonRetryable] of [
    [400, 'SearchProviderRequestRejected', true],
    [403, 'SearchAuthorizationRejected', true],
    [404, 'SearchProviderUnavailable', false],
  ]) {
    t.mock.restoreAll();
    network(t, () => json({ message: 'PRIVATE-RESPONSE-CANARY' }, status));
    const error = await failure(session().write('sermons', add));
    assert.deepEqual([error.code, error.nonRetryable], [code, nonRetryable]);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /CANARY/);
  }
});
test('the budget is absolute and ends a wait for a slow confirmation', async (t) => {
  network(t, () => json({ status: 'notPublished' }));
  const s = session({ budgetMs: 200 });
  const started = Date.now();
  assert.equal((await failure(s.waitPublished('sermons', 1))).code, 'SearchCompletionPending');
  assert.ok(Date.now() - started < 1500);
  assert.throws(() => s.check(), { code: 'SearchCompletionPending' });
});
test('cancellation stops a wait and keeps its own reason', async (t) => {
  network(t, () => json({ status: 'notPublished' }));
  const cancellation = new AbortController();
  const waiting = session({ cancellation: cancellation.signal }).waitPublished('sermons', 1);
  setImmediate(() => cancellation.abort(new Error('cancelled by caller')));
  await assert.rejects(waiting, /cancelled by caller/);
});
test('real connection errors: refused was never sent, dropped after connecting may have been', async (t) => {
  const server = net.createServer((socket) => socket.once('data', () => socket.destroy()));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const post = () => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: '{}' }).catch((error) => error);
  assert.equal(neverSent(await post()), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(neverSent(await post()), true);
  assert.equal(neverSent(await fetch('http://name.invalid/').catch((error) => error)), true);
});
