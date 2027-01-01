const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const firestore = require('firebase-admin/firestore');
const originalLoad = Module._load;
Object.assign(process.env, {
  FIREBASE_KIT_INSTANCE_ID: 'sermons-index',
  GCLOUD_PROJECT: 'test-project',
  COLLECTION_PATH: 'sermons',
  ALGOLIA_APP_ID: 'test-app',
  ALGOLIA_API_KEY: 'test-key',
  ALGOLIA_INDEX_NAME: 'sermons',
  LOCATION: 'us-central1',
  DATABASE_ID: '(default)',
  DO_FULL_INDEXING: 'true',
});
const locks = new Map();
const docs = new Map();
const records = new Map();
const enqueued = [];
let failWrite = false;
let failIdentityCommit = false;
let providerFailure;
const loggedErrors = [];
let whileSaving;
function snap(path, data = docs.get(path), version = 1) {
  return {
    exists: data !== undefined,
    id: path.split('/').at(-1),
    ref: { path },
    get: (field) => data?.[field],
    data: () => data,
    updateTime: firestore.Timestamp.fromMillis(version),
  };
}
function lockRef(id) {
  return {
    id,
    get: async () => ({ data: () => locks.get(id) }),
    set: async (value) => {
      if (failIdentityCommit && Object.hasOwn(value, 'lastObjectId')) throw new Error('Identity metadata write failed');
      locks.set(id, { ...locks.get(id), ...value });
    },
  };
}
const db = {
  doc: (path) => ({ get: async () => snap(path) }),
  collection: (path) => (path === '_algoliaSyncLocks' ? { doc: lockRef } : query(path)),
  collectionGroup: (path) => query(path),
  runTransaction: async (handler) =>
    handler({
      get: (ref) => ref.get(),
      set: (ref, data) => {
        ref.set(data);
      },
    }),
};
function query(path) {
  let cursor;
  let limit;
  return {
    orderBy() {
      return this;
    },
    limit(value) {
      limit = value;
      return this;
    },
    startAfter(value) {
      cursor = value;
      return this;
    },
    async get() {
      const results = [...docs.entries()]
        .filter(([name]) => name.startsWith(`${path}/`) && (!cursor || name.split('/').at(-1) > cursor))
        .sort()
        .slice(0, limit)
        .map(([name, data]) => snap(name, data));
      return { docs: results, size: results.length };
    },
  };
}
const client = {
  async saveObjects({ objects, waitForTasks }) {
    assert.equal(waitForTasks, true);
    if (providerFailure) throw providerFailure;
    if (failWrite) throw new Error('Algolia unavailable');
    for (const record of objects) records.set(record.objectID, record);
    if (whileSaving) await whileSaving();
  },
  async deleteObjects({ objectIDs, waitForTasks }) {
    assert.equal(waitForTasks, true);
    for (const id of objectIDs) records.delete(id);
  },
};
Module._load = function (name, ...args) {
  if (name === 'firebase-functions') {
    const actual = originalLoad.call(this, name, ...args);
    return { ...actual, logger: { ...actual.logger, error: (...values) => loggedErrors.push(values) } };
  }
  if (name === 'algoliasearch') return { algoliasearch: () => client };
  if (name === 'firebase-admin/firestore') return { ...firestore, getFirestore: () => db };
  if (name === 'firebase-admin/functions')
    return { getFunctions: () => ({ taskQueue: () => ({ enqueue: async (data) => enqueued.push(data) }) }) };
  return originalLoad.call(this, name, ...args);
};
const kit = require('../lib/index');
Module._load = originalLoad;
async function event(before, after) {
  await kit.executeIndexOperation.run({ data: { before, after } });
}
function reset() {
  locks.clear();
  docs.clear();
  records.clear();
  enqueued.length = 0;
  loggedErrors.length = 0;
  providerFailure = undefined;
  failWrite = false;
  failIdentityCommit = false;
  whileSaving = undefined;
  process.env.ALT_OBJECT_ID = '';
}

test('live handler replaces removed fields and delayed deletes retain recreated documents', async () => {
  reset();
  docs.set('sermons/a', { title: 'Latest' });
  records.set('a', { title: 'Old', removed: 'Stale' });
  await event(snap('sermons/a', { title: 'Old' }), snap('sermons/a', { title: 'Outdated' }));
  assert.deepEqual(records.get('a'), { title: 'Latest', objectID: 'a', path: 'sermons/a' });
  await event(snap('sermons/a', { title: 'Old' }), snap('sermons/a', undefined));
  assert.equal(records.get('a').title, 'Latest');
  docs.delete('sermons/a');
  await event(snap('sermons/a', { title: 'Latest' }), snap('sermons/a'));
  assert.equal(records.has('a'), false);
});
test('alternate ID migration removes previous records and deletion uses stored identity', async () => {
  reset();
  process.env.ALT_OBJECT_ID = 'slug';
  docs.set('sermons/a', { slug: 'new', title: 'Latest' });
  records.set('old', { title: 'Old' });
  await event(snap('sermons/a', { slug: 'old' }), snap('sermons/a'));
  assert.equal(records.has('old'), false);
  assert.equal(records.get('new').title, 'Latest');
  docs.delete('sermons/a');
  await event(snap('sermons/a', undefined), snap('sermons/a'));
  assert.equal(records.has('new'), false);
});
test('indexing failure propagates and releases lease for subsequent retries', async () => {
  reset();
  docs.set('sermons/a', { title: 'Title' });
  failWrite = true;
  await assert.rejects(event(snap('sermons/a', undefined), snap('sermons/a')), /retry required/);
  assert.equal([...locks.values()][0].leaseUntil, 0);
  failWrite = false;
  await event(snap('sermons/a', undefined), snap('sermons/a'));
  assert.equal(records.get('a').title, 'Title');
});
test('write-ahead identity removes an orphan after provider save succeeds but metadata fails', async () => {
  for (const nextSource of [{ slug: 'final' }, undefined]) {
    reset();
    process.env.ALT_OBJECT_ID = 'slug';
    docs.set('sermons/a', { slug: 'initial' });
    await event(snap('sermons/a', undefined), snap('sermons/a'));
    docs.set('sermons/a', { slug: 'uncommitted' });
    failIdentityCommit = true;
    await assert.rejects(event(snap('sermons/a', { slug: 'initial' }), snap('sermons/a')), /retry required/);
    assert.equal(records.has('uncommitted'), true);
    assert.equal([...locks.values()][0].lastObjectId, 'initial');
    assert.equal([...locks.values()][0].pendingObjectId, 'uncommitted');
    failIdentityCommit = false;
    if (nextSource) docs.set('sermons/a', nextSource);
    else docs.delete('sermons/a');
    // Replaying the original event cannot supply the uncommitted identity itself.
    await event(snap('sermons/a', { slug: 'initial' }), snap('sermons/a'));
    assert.equal(records.has('uncommitted'), false);
    assert.equal(records.has('initial'), false);
    assert.equal(records.has('final'), !!nextSource);
    assert.equal([...locks.values()][0].pendingObjectId, null);
  }
});
test('overlapping deliveries share a confirmed version only after the provider finishes', async (t) => {
  const original = process.env.K_REVISION;
  process.env.K_REVISION = 'kit-rev';
  t.after(() => {
    if (original === undefined) delete process.env.K_REVISION;
    else process.env.K_REVISION = original;
  });
  let saves = 0;
  reset();
  docs.set('sermons/a', { title: 'Title' });
  let start;
  let finish;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  whileSaving = async () => {
    saves++;
    start();
    await done;
  };
  const first = event(snap('sermons/a', undefined), snap('sermons/a'));
  await started;
  const second = event(snap('sermons/a', undefined), snap('sermons/a'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saves, 1);
  finish();
  await Promise.all([first, second]);
  assert.equal(saves, 1);
  assert.equal(records.get('a').title, 'Title');
});
test('contended lease still retries if the owner never releases', async (t) => {
  reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = require('node:crypto').createHash('sha256').update('sermons-index:sermons/a').digest('hex');
  const lease = { owner: 'other', leaseUntil: Date.now() + 600000 };
  locks.set(id, lease);
  const failure = assert.rejects(event(snap('sermons/a'), snap('sermons/a')), /retry required/);
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(5000);
  }
  await failure;
  assert.deepEqual(locks.get(id), lease);
  assert.equal(records.size, 0);
});
test('no deployment and no leftover task can start a rebuild', async () => {
  const { declaredLifecycleHooks } = require('firebase-functions/lifecycle');
  assert.deepEqual(Object.values(declaredLifecycleHooks).filter(Boolean), []);
  const saved = process.env.TASK_ORCHESTRATOR_SEARCH;
  try {
    for (const owner of ['legacy', 'temporal'])
      for (const mode of ['queued', 'direct'])
        for (const data of [{}, { docId: '24', successCount: 25 }]) {
          reset();
          Object.assign(process.env, { TASK_ORCHESTRATOR_SEARCH: owner, DOCUMENT_SYNC_MODE: mode });
          docs.set('sermons/a', { title: 'Title' });
          await kit.executeFullIndexOperation.run({ id: 'task', data });
          assert.deepEqual([records.size, locks.size, enqueued.length], [0, 0, 0]);
        }
  } finally {
    delete process.env.DOCUMENT_SYNC_MODE;
    if (saved === undefined) delete process.env.TASK_ORCHESTRATOR_SEARCH;
    else process.env.TASK_ORCHESTRATOR_SEARCH = saved;
  }
});
test('provider credentials and transport stacks never escape the queued handler boundary', async () => {
  for (const [operation, invoke] of [['live-index', () => event(snap('sermons/a', undefined), snap('sermons/a'))]]) {
    reset();
    docs.set('sermons/a', { title: 'Title' });
    const secret = 'private-algolia-key-regression';
    providerFailure = Object.assign(new Error(`Transport request failed with x-algolia-api-key: ${secret}`), {
      status: 503,
      transporterStackTrace: [{ request: { headers: { 'x-algolia-api-key': secret } } }],
    });
    providerFailure.stack += `\ntransport credentials ${secret}`;
    await assert.rejects(invoke(), (error) => {
      assert.equal(error.message, 'Algolia indexing failed; retry required');
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack, new RegExp(secret));
      assert.doesNotMatch(JSON.stringify(error), new RegExp(secret));
      return true;
    });
    assert.equal(loggedErrors.length, 1);
    assert.doesNotMatch(JSON.stringify(loggedErrors), new RegExp(secret));
    assert.deepEqual(loggedErrors[0][1], { operation, errorType: 'Error', status: 503 });
  }
});
test('direct mode goes straight to Algolia with no job, lock or release check, and can return to the queue', async (t) => {
  reset();
  const saved = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
  const batches = [];
  client.batch = async ({ batchWriteParams: { requests } }) => {
    batches.push(requests);
    return { taskID: 1 };
  };
  client.getTask = async () => ({ status: 'published' });
  db.getAll = async (...refs) => refs.map(() => ({ exists: false }));
  const collection = db.collection;
  const touched = [];
  db.collection = (path) => {
    touched.push(path);
    if (path === '_algoliaSyncLocks') return collection(path);
    return { doc: (id) => ({ get: async () => snap(`${path}/${id}`) }) };
  };
  t.after(() => (db.collection = collection));
  // Neither owner matters: this path has no job to admit, so a release pause cannot hold it.
  for (const owner of ['temporal', 'legacy']) {
    Object.assign(process.env, { DOCUMENT_SYNC_MODE: 'direct', TASK_ORCHESTRATOR_SEARCH: owner });
    docs.set('sermons/a', { title: `Current ${owner}` });
    await event(snap('sermons/a', { title: 'Old' }), snap('sermons/a', { title: 'Event data is never used' }));
    assert.deepEqual(batches.pop(), [
      { action: 'addObject', body: { objectID: 'a', path: 'sermons/a', title: `Current ${owner}` } },
    ]);
  }
  assert.deepEqual([...new Set(touched)].sort(), ['_searchSyncFailures', 'sermons']);
  process.env.DOCUMENT_SYNC_MODE = 'queued';
  await event(snap('sermons/a', { title: 'Old' }), snap('sermons/a'));
  assert.equal(records.get('a').title, 'Current legacy');
  assert.equal(batches.length, 0);
  process.env.DOCUMENT_SYNC_MODE = 'Direct';
  await assert.rejects(event(snap('sermons/a'), snap('sermons/a')), /Unknown DOCUMENT_SYNC_MODE/);
});
test('a queued job always knows the object ID, even for a document created since', async (t) => {
  reset();
  const saved = process.env.TASK_ORCHESTRATOR_SEARCH;
  t.after(() =>
    saved === undefined ? delete process.env.TASK_ORCHESTRATOR_SEARCH : (process.env.TASK_ORCHESTRATOR_SEARCH = saved)
  );
  process.env.TASK_ORCHESTRATOR_SEARCH = 'temporal';
  const created = {};
  const { collection, doc, runTransaction } = db;
  t.after(() => Object.assign(db, { collection, doc, runTransaction }));
  const control = {
    schemaVersion: 1,
    revision: 1,
    admission: 'open',
    domains: { search: { owner: 'temporal', admission: 'open' } },
  };
  db.collection = (name) => ({ doc: (id) => ({ name, id }) });
  db.doc = (path) => ({ name: path });
  db.runTransaction = async (run) =>
    run({
      get: async ({ name }) => ({
        exists: false,
        data: () => (name === '_control/temporalRelease' ? control : undefined),
      }),
      create: (ref, data) => (created[ref.name] = data),
      set: () => {},
    });
  await event(snap('sermons/a', undefined), snap('sermons/a', { title: 'New' }));
  assert.deepEqual(created.durableJobIntents.payload, {
    instanceId: 'sermons-index',
    documentPath: 'sermons/a',
    previousObjectId: 'a',
  });
});
test('capacity settings change only for an index in direct mode', () => {
  const { execFileSync } = require('node:child_process');
  const load = (mode) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '-e',
          "const e=require('./lib/index').executeIndexOperation.__endpoint;console.log(JSON.stringify([e.timeoutSeconds,e.maxInstances,e.concurrency??null,e.minInstances]))",
        ],
        { cwd: `${__dirname}/..`, env: { ...process.env, DOCUMENT_SYNC_MODE: mode }, encoding: 'utf8' }
      )
    );
  assert.deepEqual(load('queued'), [180, 20, null, 0]);
  assert.deepEqual(load('direct'), [300, 2, 20, 0]);
});
test('deployed trigger path preserves CLI-resolved parameter expression', () => {
  const document = kit.executeIndexOperation.__endpoint.eventTrigger.eventFilterPathPatterns.document;
  assert.equal(document.toCEL(), '{{ params.COLLECTION_PATH }}/{documentId}');
  assert.equal(kit.executeIndexOperation.__endpoint.eventTrigger.retry, true);
  assert.deepEqual(kit.executeIndexOperation.__endpoint.secretEnvironmentVariables, [{ key: 'ALGOLIA_API_KEY' }]);
});
test('replacement staging live ingress refuses legacy ownership before any effects', async () => {
  reset();
  const saved = { ...process.env };
  try {
    process.env.GCLOUD_PROJECT = 'urm-app-staging';
    process.env.ALGOLIA_APP_ID = '2VZFOFLFHE';
    process.env.TASK_ORCHESTRATOR_SEARCH = 'legacy';
    process.env.STAGING_TEMPORAL_SEARCH_ONLY = 'true';
    process.env.DO_FULL_INDEXING = 'false';
    docs.set('sermons/a', { title: 'Held' });
    await assert.rejects(event(snap('sermons/a', undefined), snap('sermons/a')), /held until Temporal/);
    assert.equal(records.size, 0);
    assert.equal(locks.size, 0);
    assert.equal(enqueued.length, 0);
    // Removing the explicit parameter cannot bypass the replacement-app fence.
    delete process.env.STAGING_TEMPORAL_SEARCH_ONLY;
    await assert.rejects(event(snap('sermons/a', undefined), snap('sermons/a')), /held until Temporal/);
    assert.equal(records.size, 0);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

test('legacy continuation cannot write over an unresolved Temporal task receipt', async () => {
  reset();
  const { createHash } = require('node:crypto');
  const lockId = createHash('sha256').update('sermons-index:sermons/a').digest('hex');
  const retained = {
    owner: null,
    leaseUntil: 0,
    pendingObjectId: 'a',
    pendingAlgoliaTask: { schemaVersion: 1, taskID: 713 },
  };
  locks.set(lockId, retained);
  docs.set('sermons/a', { title: 'New canonical title' });
  records.set('a', { title: 'Provider write awaiting confirmation' });
  await assert.rejects(event(snap('sermons/a', { title: 'Previous' }), snap('sermons/a')), /retry required/);
  assert.deepEqual(locks.get(lockId), retained);
  assert.deepEqual(records.get('a'), { title: 'Provider write awaiting confirmation' });
  // The same caller/context can write once the outstanding task fact is settled.
  locks.set(lockId, { ...retained, pendingAlgoliaTask: null });
  await event(snap('sermons/a', { title: 'Previous' }), snap('sermons/a'));
  assert.equal(records.get('a').title, 'New canonical title');
});
test('a completed older version never acknowledges a newer contending update', async (t) => {
  reset();
  const original = process.env.K_REVISION;
  process.env.K_REVISION = 'revision';
  t.after(() => {
    if (original === undefined) delete process.env.K_REVISION;
    else process.env.K_REVISION = original;
  });
  docs.set('sermons/a', { title: 'Updated' });
  const id = require('node:crypto').createHash('sha256').update('sermons-index:sermons/a').digest('hex');
  locks.set(id, { owner: 'older', leaseUntil: Date.now() + 600000 });
  const next = event(snap('sermons/a', { title: 'Older' }), snap('sermons/a'));
  await new Promise((resolve) => setImmediate(resolve));
  locks.set(id, {
    owner: null,
    leaseUntil: 0,
    confirmedVersion: firestore.Timestamp.fromMillis(0),
    confirmedRevision: 'revision',
    lastObjectId: 'a',
  });
  await next;
  assert.equal(records.get('a').title, 'Updated');
});
