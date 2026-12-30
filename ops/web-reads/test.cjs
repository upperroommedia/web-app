'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { randomUUID } = require('node:crypto');
const test = require('node:test');

const projectId = 'demo-temporal-ci';
assert.equal(process.env.GCLOUD_PROJECT, projectId);
assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9100');
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:18081');
process.env.FIREBASE_PROJECT_ID = projectId;
const server = require('./dist/index.cjs').listen(0, '127.0.0.1');
const app = initializeApp({ projectId });
const auth = getAuth(app);
async function provision(role) {
  const email = randomUUID() + '@example.invalid';
  const password = randomUUID();
  const user = await auth.createUser({ email, password });
  await auth.setCustomUserClaims(user.uid, { role });
  const response = await fetch(
    'http://' +
      process.env.FIREBASE_AUTH_EMULATOR_HOST +
      '/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  assert.equal(response.status, 200);
  const { idToken } = await response.json();
  assert.ok(idToken);
  return { token: idToken, uid: user.uid };
}
async function read(name, token, data = {}, status = 200) {
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/reads/' + name, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ data }),
  });
  assert.equal(res.status, status, name);
  assert.match(res.headers.get('cache-control'), /private, no-store/);
  if (status === 404) return;
  const body = await res.json();
  if (status === 401) return assert.equal(body.error.status, 'UNAUTHENTICATED');
  return body.result;
}
test('isolated callable service preserves the Firebase and application authorization boundaries', async (t) => {
  t.after(async () => {
    server.close();
    await deleteApp(app);
  });
  if (!server.listening) await once(server, 'listening');
  const admin = await provision('admin'),
    uploader = await provision('uploader'),
    publisher = await provision('publisher');
  for (const route of [
    'listusers',
    'getusersbyids',
    'listrolerequests',
    'listspeakerrequests',
    'listinvites',
    'getProviderSandboxStatus',
  ]) {
    await read(route, null, {}, 401);
  }
  await read('listusers', 'invalid', {}, 401);
  for (const route of [
    'constructor',
    '__proto__',
    'toString',
    'inspectProviderSandboxJob',
    'createinvite',
    '__proto__',
    'LISTUSERS',
  ])
    await read(route, admin.token, {}, 404);
  for (const caller of [uploader, publisher]) {
    for (const route of ['listusers', 'listinvites']) {
      const result = await read(route, caller.token);
      assert.equal(result.status, 'error');
      assert.equal(result.data, undefined);
    }
  }
  const directory = await read('listusers', admin.token);
  assert.equal(directory.status, 'success');
  assert.ok(directory.data.some((row) => row.uid === admin.uid));
  assert.ok(directory.data.every((row) => !row.passwordHash && !row.refreshToken));
  assert.equal((await read('getusersbyids', uploader.token, { uids: [admin.uid] })).status, 'error');
  assert.equal((await read('getusersbyids', uploader.token, { uids: [uploader.uid] })).data[0].uid, uploader.uid);
  assert.equal((await read('getusersbyids', publisher.token, { uids: [uploader.uid] })).data[0].uid, uploader.uid);
  for (const route of ['listrolerequests', 'listspeakerrequests', 'listinvites']) {
    assert.equal((await read(route, admin.token)).status, 'success', route);
  }
  assert.equal((await read('getProviderSandboxStatus', admin.token)).mode, 'blocked');
  // The first database read must not load a tree of external packages from the container filesystem.
  assert.ok(!Object.keys(require.cache).some((path) => path.includes('/node_modules/@google-cloud/firestore/')));
});
