// Emulator only. Intentionally NOT named *.test.mjs. See README.md in this directory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, beforeEach } from 'node:test';
import { createRebuild, loadRebuildModules, runRebuild } from '../temporal-rebuild-search.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { port } = JSON.parse(readFileSync(resolve(root, 'firebase.test.json'), 'utf8')).emulators.firestore;
const host = process.env.FIRESTORE_EMULATOR_HOST;
// Checked before anything connects, so this can never reach a cloud database.
if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host))
  throw new Error('Run this with firebase emulators:exec and firebase.test.json');
const load = createRequire(resolve(root, 'package.json'));
const modules = loadRebuildModules();
const { syncDirect } = load('./function-kits/firestore-algolia-search/src/direct.ts');
const { acknowledgeSermon } = load('./function-kits/firestore-algolia-search/src/acknowledgement.ts');
const { Firestore } = load('firebase-admin/firestore');
const projectId = 'demo-search-sync';
const db = new Firestore({ projectId, databaseId: `search-sync-${randomUUID()}`, host, ssl: false });
after(() => db.terminate());

const index = new Map();
let refuse = false,
  task = 0,
  beforePublished;
globalThis.fetch = async (url, { body } = {}) => {
  const answer = (value, status = 200) => new Response(JSON.stringify(value), { status });
  const { pathname } = new URL(url);
  if (pathname.endsWith('/browse')) return answer({ hits: [...index.keys()].map((objectID) => ({ objectID })) });
  if (!pathname.endsWith('/batch')) {
    await beforePublished?.();
    return answer({ status: 'published' });
  }
  if (refuse) return answer({}, 503);
  for (const { action, body: record } of JSON.parse(body).requests)
    if (action === 'addObject') index.set(record.objectID, record);
    else index.delete(record.objectID);
  return answer({ taskID: ++task, objectIDs: [] });
};
const base = {
  projectId,
  indexName: 'sermons',
  collectionPath: 'sermons',
  fields: '',
  altObjectId: '',
  transformFunction: '',
  location: 'us-central1',
};
let runs = 0;
const sync = (id) =>
  syncDirect(db, { ...base, instanceId: 'sermons-index', appId: `app-${++runs}`, apiKey: 'none' }, id);
const row = () => db.doc('_searchSyncFailures/sermons-index:a').get();
const sermon = db.doc('sermons/a');
beforeEach(async () => {
  for (const collection of await db.listCollections()) await db.recursiveDelete(collection);
  index.clear();
  refuse = false;
  beforePublished = undefined;
});

test('direct sync: real versions, failure rows and acknowledgement', async () => {
  await sermon.set({ title: 'New', searchPending: true });
  refuse = true;
  await assert.rejects(sync('a'));
  const firstFailure = (await row()).get('firstFailedAt');
  await assert.rejects(sync('a'));
  assert.equal((await row()).get('attempts'), 2);
  assert(firstFailure.isEqual((await row()).get('firstFailedAt')));
  assert.match((await sermon.get()).get('searchSyncError'), /Timed out/);
  assert.deepEqual(await modules.listFailures(db, 'sermons-index'), ['a']);
  assert.deepEqual(await modules.listFailures(db, 'lists-index'), []);
  refuse = false;
  await sync('a');
  assert.equal((await row()).exists, false);
  const saved = (await sermon.get()).data();
  assert.equal(saved.searchPending, false);
  assert.equal('searchSyncError' in saved, false);
  await sync('a');
  assert.equal(index.get('a').searchPending, false);
  await sermon.delete();
  await sync('a');
  assert.equal(index.size, 0);
});
test('a failure recorded during a successful run is kept, and an already cleared one is no error', async () => {
  await sermon.set({ title: 'A' });
  const ref = db.doc('_searchSyncFailures/sermons-index:a');
  await ref.set({ instanceId: 'sermons-index', documentId: 'a', attempts: 1 });
  beforePublished = async () => {
    beforePublished = undefined;
    await ref.update({ attempts: 2 });
  };
  await sync('a');
  assert.equal((await row()).get('attempts'), 2);
  beforePublished = async () => {
    beforePublished = undefined;
    await ref.delete();
  };
  await sync('a');
  assert.equal((await row()).exists, false);
});
test('an edit between confirmation and acknowledgement stays pending', async () => {
  await sermon.set({ title: 'New', searchPending: true });
  const confirmed = await sermon.get();
  await sermon.update({ title: 'Edited' });
  await acknowledgeSermon(db, confirmed);
  assert.equal((await sermon.get()).get('searchPending'), true);
});
test('operator rebuild: the real job store accepts the job once, and the dry run stores nothing', async () => {
  await db.doc('_control/temporalRelease').set({
    schemaVersion: 1,
    revision: 1,
    releaseId: 'r',
    admission: 'open',
    domains: { search: { owner: 'temporal', admission: 'open' } },
  });
  await db
    .doc('_control/temporalReleaseState')
    .set({ releaseId: 'r', phase: 'complete', workerBuildId: 'a'.repeat(40) });
  await sermon.set({ title: 'A' });
  index.set('a', {}).set('ghost', {});
  const run = (apply) => {
    const options = { projectId, instanceId: 'sermons-index', maxRemovals: 1, apply };
    const config = { ...base, appId: 'app-rebuild', writeKey: 'none' };
    return runRebuild(options, createRebuild(db, options, config, modules, { workerHasRebuild: () => true }));
  };
  const report = await run(false);
  assert.deepEqual([report.documents, report.indexed, report.staleRecords, report.blocker], [1, 2, 1, null]);
  assert.equal((await db.collection('durableJobs').get()).size, 0);
  const results = await Promise.allSettled([run(true), run(true)]);
  assert.deepEqual(results.map((each) => each.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((each) => each.reason).reason.code, 'SEARCH_REBUILD_ALREADY_ACTIVE');
  const { job } = results.find((each) => each.value).value;
  const store = modules.createDurableJobStore({ firestore: db, projectId });
  await store.project(job, { state: 'running' });
  const result = { count: 1, removedCount: 1, rejectedCount: 0 };
  await store.project(job, { state: 'succeeded', result });
  assert.deepEqual((await store.loadJob(job)).result, result);
});
