'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { Timestamp } = require('firebase-admin/firestore');
const { DIRECT_BUDGET_MS, DIRECT_OPTIONS, syncDirect } = require('../lib/direct');

const config = {
  instanceId: 'sermons-index',
  projectId: 'test-project',
  appId: 'direct-app',
  apiKey: 'PRIVATE-KEY-CANARY',
  indexName: 'sermons',
  collectionPath: 'sermons',
  fields: '',
  altObjectId: '',
  transformFunction: '',
  location: 'us-central1',
};
const ROW = '_searchSyncFailures/sermons-index:a';

let worlds = 0;
/** A small Firestore plus an Algolia that answers over fetch(), as the real one does. */
function world(t, initial = {}) {
  const w = { docs: new Map(), index: new Map(), algolia: {}, writes: [], rowWritesFail: false };
  const appId = `direct-${++worlds}`; // Failed hosts are remembered per application.
  let clock = 0,
    task = 0;
  w.set = (path, data) => w.docs.set(path, { data, at: Timestamp.fromMillis(++clock) });
  for (const [path, data] of Object.entries(initial)) w.set(path, data);
  const ref = (path) => ({
    path,
    get: async () => {
      if (w.readFails) throw Object.assign(new Error('unavailable'), { code: 14 });
      const row = w.docs.get(path);
      return {
        id: path.split('/').at(-1),
        ref: ref(path),
        exists: !!row,
        updateTime: row?.at,
        data: () => row?.data,
        get: (k) => row?.data[k],
      };
    },
    set: async (patch) => {
      if (w.rowWritesFail) throw new Error('Firestore is down');
      const next = { ...w.docs.get(path)?.data };
      for (const [key, value] of Object.entries(patch))
        next[key] = value?.constructor?.name === 'NumericIncrementTransform' ? (next[key] ?? 0) + 1 : value;
      w.set(path, next);
    },
    delete: async ({ lastUpdateTime }) => {
      const row = w.docs.get(path);
      if (!row) throw Object.assign(new Error('gone'), { code: 5 });
      if (!row.at.isEqual(lastUpdateTime)) throw Object.assign(new Error('changed'), { code: 9 });
      w.docs.delete(path);
    },
  });
  w.db = {
    doc: ref,
    runTransaction: async (run) =>
      run({
        get: (each) => each.get(),
        update: ({ path }, patch) => {
          const next = { ...w.docs.get(path).data };
          for (const [key, value] of Object.entries(patch))
            if (value?.constructor?.name === 'DeleteTransform') delete next[key];
            else next[key] = value;
          w.set(path, next);
        },
      }),
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`) }),
    getAll: async (...refs) => Promise.all(refs.map((each) => each.get())),
  };
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { pathname } = new URL(url);
    const answer = (value, status = 200) => new Response(JSON.stringify(value), { status });
    if (!pathname.endsWith('/batch')) {
      await w.algolia.beforePublished?.();
      return answer({ status: 'published' });
    }
    if (w.algolia.status) return answer({ message: 'PRIVATE-RESPONSE-CANARY' }, w.algolia.status);
    const { requests } = JSON.parse(body);
    for (const { action, body: record } of requests) {
      w.writes.push(`${action} ${record.objectID}`);
      if (action === 'addObject') w.index.set(record.objectID, record);
      else w.index.delete(record.objectID);
    }
    return answer({ taskID: ++task, objectIDs: requests.map((each) => each.body.objectID) });
  });
  w.sync = (id = 'a', patch = {}) => syncDirect(w.db, { ...config, appId, ...patch }, id);
  return w;
}

test('writes the whole current document, and removes a deleted one', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'Now' } });
  w.index.set('a', { objectID: 'a', title: 'Old', removed: 'field' });
  await w.sync();
  assert.deepEqual(w.index.get('a'), { objectID: 'a', path: 'sermons/a', title: 'Now' });
  w.docs.delete('sermons/a');
  await w.sync();
  assert.equal(w.index.size, 0);
  assert(![...w.docs.keys()].some((path) => path.startsWith('_')), 'a healthy run stores nothing');
});
test('a change made while Algolia is working is indexed too', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'First' } });
  w.algolia.beforePublished = () => {
    w.algolia.beforePublished = undefined;
    w.set('sermons/a', { title: 'Second' });
  };
  await w.sync();
  assert.equal(w.index.get('a').title, 'Second');
});
test('every failed attempt updates one row, and success removes it', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'A' } });
  w.algolia.status = 503;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(w.sync(), (error) => {
      assert.equal(error.code, 'SearchWriteUnconfirmed');
      assert.doesNotMatch(error.stack + JSON.stringify(error), /CANARY/);
      return true;
    });
    assert.equal(w.docs.get(ROW).data.attempts, attempt);
  }
  const { firstFailedAt, lastFailedAt, ...row } = w.docs.get(ROW).data;
  assert(firstFailedAt.toMillis() <= lastFailedAt.toMillis());
  assert.deepEqual(row, {
    schemaVersion: 1,
    instanceId: 'sermons-index',
    documentId: 'a',
    documentPath: 'sermons/a',
    attempts: 3,
    code: 'SearchWriteUnconfirmed',
    status: null,
  });
  w.algolia.status = undefined;
  await w.sync();
  assert.equal(w.docs.has(ROW), false);
  assert.equal(w.index.get('a').title, 'A');
});
test('a new upload is acknowledged once indexed, and a delay is shown until then', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'New', searchPending: true } });
  const sermon = () => w.docs.get('sermons/a').data;
  w.algolia.status = 503;
  await assert.rejects(w.sync());
  assert.match(sermon().searchSyncError, /Timed out/);
  assert.equal(sermon().searchPending, true);
  w.algolia.status = undefined;
  await w.sync();
  assert.equal(sermon().searchPending, false);
  assert.equal(sermon().searchSyncError, undefined);
  assert.equal(typeof sermon().searchIndexedAtMillis, 'number');
  await w.sync(); // The event for the acknowledgement itself.
  assert.equal(w.index.get('a').searchPending, false);
});
test('an edit made just after indexing is not acknowledged by the older run', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'New', searchPending: true } });
  const run = w.db.runTransaction;
  w.db.runTransaction = async (body) => {
    w.db.runTransaction = run;
    w.set('sermons/a', { title: 'Edited', searchPending: true });
    return run(body);
  };
  await w.sync();
  assert.equal(w.docs.get('sermons/a').data.searchPending, true);
});
test('a run that started before another one failed leaves that failure listed', async (t) => {
  for (const alreadyFailing of [false, true]) {
    const w = world(t, { 'sermons/a': { title: 'A' }, ...(alreadyFailing ? { [ROW]: { attempts: 1 } } : {}) });
    w.algolia.beforePublished = () => {
      w.algolia.beforePublished = undefined;
      w.set(ROW, { attempts: 2, code: 'newer' });
    };
    await w.sync();
    assert.equal(w.docs.get(ROW).data.code, 'newer');
    t.mock.restoreAll();
  }
});
test('a document Algolia cannot store is listed and not retried', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'x'.repeat(110_000) } });
  await w.sync();
  assert.equal(w.docs.get(ROW).data.code, 'SearchRecordRejected');
  assert.deepEqual(w.writes, []);
  w.set('sermons/a', { title: 'short' });
  await w.sync();
  assert.equal(w.docs.has(ROW), false);
});
test('the event is still retried when the failure itself cannot be stored', async (t) => {
  const w = world(t, { 'sermons/a': { title: 'A' } });
  w.algolia.status = 503;
  w.rowWritesFail = true;
  await assert.rejects(w.sync(), { code: 'SearchWriteUnconfirmed' });
  w.algolia.status = undefined;
  w.readFails = true;
  await assert.rejects(w.sync(), { code: 'SearchSourceUnavailable' });
  // Even a failure that is normally final must be retried until its row exists.
  w.readFails = false;
  w.set('sermons/a', { title: 'x'.repeat(110_000) });
  await assert.rejects(w.sync(), { code: 'SearchRecordRejected' });
});
test('refuses identities it could not clean up after a delete', async (t) => {
  for (const patch of [
    { altObjectId: 'slug' },
    { transformFunction: 'change' },
    { collectionPath: 'lists/{id}/items' },
  ]) {
    const w = world(t, { 'sermons/a': { title: 'A' } });
    await assert.rejects(w.sync('a', patch), { code: 'DirectSyncUnsupported' });
    assert.deepEqual(w.writes, []);
    t.mock.restoreAll();
  }
});
test('the private staging users index stays empty', async (t) => {
  const w = world(t, { 'users/a': { email: 'x' } });
  await w.sync('a', {
    projectId: 'urm-app-staging',
    collectionPath: 'users',
    instanceId: 'users-index',
    indexName: 'users',
  });
  assert.deepEqual(w.writes, []);
});

// ---- Capacity --------------------------------------------------------------
const slots = DIRECT_OPTIONS.concurrency * DIRECT_OPTIONS.maxInstances;
test('all five indexes together stay below the lowest limit at which Algolia refuses writes', () => {
  assert(slots * 5 < 500);
  assert(slots * 2 < 100, 'two busy indexes are not even slowed down');
  assert(DIRECT_BUDGET_MS + 45_000 <= DIRECT_OPTIONS.timeoutSeconds * 1000, 'time is left to record a failure');
});
/**
 * Seconds until the last of `events` finishes. An event that finds no free place is refused and
 * comes back later, as Pub/Sub does here: 10s doubling to 600s. Real delivery is gentler, because
 * Cloud Run queues briefly and Pub/Sub slows its pushes.
 */
function drain(events, duration, outageSeconds = 0) {
  const queue = Array.from({ length: events }, () => ({ at: 0, tries: 0 })),
    running = [];
  let state = 7,
    finished = 0,
    last = 0;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const later = (event, now) =>
    queue.push({ at: now + Math.min(600, 10 * 2 ** event.tries) * (0.5 + random() / 2), tries: event.tries + 1 });
  for (let now = 0; finished < events; now++) {
    for (let i = running.length - 1; i >= 0; i--)
      if (running[i].until <= now) {
        const [{ event, failed }] = running.splice(i, 1);
        if (failed) later(event, now);
        else {
          finished++;
          last = now;
        }
      }
    for (const event of queue.splice(0).sort((a, b) => a.at - b.at)) {
      if (event.at > now) queue.push(event);
      else if (running.length >= slots) later(event, now);
      else
        running.push({
          event,
          failed: now < outageSeconds,
          until: now + (now < outageSeconds ? 60 : duration(random)),
        });
    }
  }
  return last;
}
test('bulk edits finish well inside the 24 hours that Eventarc keeps an event', () => {
  const typical = (random) => 5 + random() * 40,
    slowest = () => DIRECT_BUDGET_MS / 1000;
  const minutes = {
    '300 documents, typical': drain(300, typical) / 60,
    '300 documents, all at the time limit': drain(300, slowest) / 60,
    'every sermon (4,100), typical': drain(4100, typical) / 60,
    'every sermon (4,100), all at the time limit': drain(4100, slowest) / 60,
    'every sermon after a 6 hour outage, at the time limit': drain(4100, slowest, 6 * 3600) / 60,
  };
  for (const [name, value] of Object.entries(minutes)) console.log(`  ${name}: ${Math.round(value)} min`);
  assert(minutes['300 documents, all at the time limit'] < 60);
  assert(Object.values(minutes).every((value) => value < 20 * 60));
});

test('every index configuration names its mode', () => {
  for (const index of ['images', 'lists', 'sermons', 'speakers', 'users'])
    for (const project of ['urm-app', 'urm-app-staging']) {
      const text = readFileSync(`${__dirname}/../config-${index}-index/.env.${project}`, 'utf8');
      assert.match(text, /^DOCUMENT_SYNC_MODE=(queued|direct)$/m);
    }
});
