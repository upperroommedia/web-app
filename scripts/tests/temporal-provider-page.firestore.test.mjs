import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { indexProviderPage, supportsProviderPage } from '../temporal-provider-page.mjs';
const port = JSON.parse(readFileSync(new URL('../../firebase.test.json', import.meta.url))).emulators.firestore.port;
assert.ok(['localhost', '127.0.0.1'].some((h) => process.env.FIRESTORE_EMULATOR_HOST === h + ':' + port));
const require = createRequire(new URL('../../package.json', import.meta.url));
require('ts-node').register({
  project: new URL('../../packages/orchestration/tsconfig.json', import.meta.url).pathname,
  transpileOnly: true,
});
const { Firestore } = require('firebase-admin/firestore');
const {
  extractProviderResources: extract,
  providerResourceKey: resourceKey,
  providerEdgeKey: edgeKey,
} = require('./packages/orchestration/src/provider-usage.ts');
const projectId = 'demo-urm-provider-page';
test('batched references survive a partial page replay and reject unsafe ownership, reservations and source changes', async (t) => {
  const db = new Firestore({ projectId });
  t.after(() => db.terminate());
  const marker = db.doc('_control/temporalProviderUsage');
  const control = db.doc('_control/temporalRelease');
  const epoch = 'test-' + Date.now();
  const collection = 'temporalProviderUsage';
  await marker.set({ epoch, status: 'building' });
  await control.set({ admission: 'paused' });
  const refs = Array.from({ length: 57 }, (_, i) => db.doc('sermons/s' + i));
  const batch = db.batch();
  refs.forEach((ref, i) => batch.set(ref, { subsplashId: 'shared', tagId: 'shared', soundCloudTrackId: 'track-' + i }));
  await batch.commit();
  const documents = (await db.getAll(...refs)).map((row) => ({
    data: row.data(),
    path: row.ref.path,
    updateTime: row.updateTime,
  }));
  const frozen = async (tx) => assert.equal((await tx.get(control)).get('admission'), 'paused');
  const run = (docs) =>
    indexProviderPage({
      db,
      frozen,
      marker,
      epoch,
      documents: docs,
      projectId,
      extract,
      resourceKey,
      edgeKey,
      collection,
    });
  const shared = extract(projectId, documents[0].path, documents[0].data).find((r) => r.remoteId === 'shared');
  const ref = db.doc(collection + '/' + resourceKey(shared) + '/epochs/' + epoch);
  for (const state of ['deleted', 'reserved']) {
    await ref.set({ state, referenceCount: 0 });
    await assert.rejects(run(documents), /RETAINED_RESOURCE_DELETED/);
  }
  await ref.delete();
  await refs[30].update({ other: true });
  await assert.rejects(run(documents), /CANONICAL_CHANGED/);
  assert.equal((await ref.get()).get('referenceCount'), 25);
  documents[30].updateTime = (await refs[30].get()).updateTime;
  assert.equal(await run(documents), 114);
  assert.equal(await run(documents), 114);
  assert.equal((await ref.get()).get('referenceCount'), 57);
  assert.equal((await ref.collection('edges').get()).size, 57);
  await control.update({ admission: 'open' });
  await assert.rejects(run(documents), /paused/);
  await control.update({ admission: 'paused' });
  await marker.update({ epoch: 'changed' });
  await assert.rejects(run(documents), /CANONICAL_CHANGED/);
  assert.equal(supportsProviderPage('durableJobIntents'), false);
  assert.equal(supportsProviderPage('temporalProviderAcknowledgements'), false);
  await assert.rejects(run([documents[0], documents[0]]), /INVALID_PAGE/);
});
