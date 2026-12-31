'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { Timestamp } = require('firebase-admin/firestore');
const { acknowledgeSermon, reportSermonDelay } = require('../lib/acknowledgement');
const { reconcile } = require('../lib/reconcile');

const PATH = 'sermons/a';
const TIMEOUT = 'Timed out waiting for Algolia to index the latest sermon version.';
const deletion = (state) => ({
  'temporalMediaState/a': { 'deletionParentRef.jobId': 'del' },
  'durableJobs/del': { kind: 'sermon.delete', 'entity.id': 'a', state },
});

/** A Firestore that sends one event for every change to a sermon, as the real one does. */
function store(sermon, others = {}) {
  let clock = 0;
  const events = [],
    rows = new Map();
  const put = (path, data) => {
    rows.set(path, { data, at: Timestamp.fromMillis(++clock) });
    if (path.startsWith('sermons/')) events.push(path);
  };
  const doc = (path) => ({ path });
  const read = (path) => {
    const row = rows.get(path);
    return {
      id: path.split('/')[1],
      ref: doc(path),
      exists: !!row,
      updateTime: row?.at,
      get: (field) => row?.data[field],
    };
  };
  for (const [path, data] of Object.entries(others)) put(path, data);
  if (sermon) put(PATH, sermon);
  const db = {
    doc,
    runTransaction: async (run) =>
      run({
        get: async ({ path }) => read(path),
        update: ({ path }, patch) => {
          const next = { ...rows.get(path).data };
          for (const [key, value] of Object.entries(patch))
            if (value?.constructor?.name === 'DeleteTransform') delete next[key];
            else next[key] = value;
          put(path, next);
        },
      }),
  };
  return { db, events, put, read, remove: (path) => rows.delete(path), sermon: () => rows.get(PATH)?.data };
}
const uploaded = { title: 'New', searchPending: true };

test('a confirmed upload stops being pending, and an earlier delay message goes away', async () => {
  const s = store({ ...uploaded, searchSyncError: TIMEOUT });
  await acknowledgeSermon(s.db, s.read(PATH));
  const { searchIndexedAtMillis, ...rest } = s.sermon();
  assert.deepEqual(rest, { title: 'New', searchPending: false });
  assert(Math.abs(Date.now() - searchIndexedAtMillis) < 5000);
});
test('an older run never acknowledges a newer edit, a deleted sermon or a recreated one', async () => {
  const s = store(uploaded);
  const older = s.read(PATH);
  s.put(PATH, { ...uploaded, title: 'Edited' });
  await acknowledgeSermon(s.db, older);
  assert.deepEqual(s.sermon(), { ...uploaded, title: 'Edited' });
  s.remove(PATH);
  await acknowledgeSermon(s.db, older);
  assert.equal(s.sermon(), undefined);
  s.put(PATH, uploaded);
  await acknowledgeSermon(s.db, older);
  assert.equal(s.sermon().searchPending, true);
});
test('a sermon being deleted keeps its exact version, until that deletion ends', async () => {
  for (const [state, changes] of [
    ['running', 0],
    ['queued', 0],
    ['cancelled', 1],
    ['failed', 1],
  ])
    for (const act of [(s) => acknowledgeSermon(s.db, s.read(PATH)), (s) => reportSermonDelay(s.db, PATH)]) {
      const s = store(uploaded, deletion(state));
      const before = s.events.length;
      await act(s);
      assert.equal(s.events.length - before, changes, state);
    }
});
test('nothing is written for sermons that are not pending, or for other collections', async () => {
  const s = store({ title: 'Old' });
  const before = s.events.length;
  await acknowledgeSermon(s.db, s.read(PATH));
  await reportSermonDelay(s.db, PATH);
  s.put('lists/a', { searchPending: true });
  await acknowledgeSermon(s.db, s.read('lists/a'));
  await reportSermonDelay(s.db, 'lists/a');
  await acknowledgeSermon(s.db, s.read('sermons/missing'));
  assert.equal(s.events.length, before);
});
test('a delay is reported once, however many attempts fail', async () => {
  const s = store(uploaded);
  for (let i = 0; i < 5; i++) await reportSermonDelay(s.db, PATH);
  assert.equal(s.sermon().searchSyncError, TIMEOUT);
  assert.equal(s.sermon().searchPending, true);
  assert.equal(s.events.length, 2); // The upload, and one report.
});
test('the events that these updates cause come to an end, with the index holding the final version', async () => {
  const s = store(uploaded);
  const index = new Map();
  let failures = 3,
    runs = 0;
  while (s.events.length) {
    assert(++runs < 20, 'the updates keep causing each other');
    const path = s.events[0];
    let confirmed;
    try {
      await reconcile(['a'], {
        read: async () => [s.read(path)],
        extract: async (snapshot) => ({ objectID: 'a', searchPending: snapshot.get('searchPending') }),
        write: async ([{ body }]) => {
          if (failures-- > 0) throw new Error('Algolia is down');
          index.set('a', body);
          return 1;
        },
        waitPublished: async () => {},
        confirmed: (snapshot) => (confirmed = snapshot),
      });
      if (confirmed) await acknowledgeSermon(s.db, confirmed);
      s.events.shift();
    } catch {
      await reportSermonDelay(s.db, path);
    }
  }
  assert.equal(s.sermon().searchPending, false);
  assert.equal(index.get('a').searchPending, false);
  assert.equal(runs, 6); // Three failures, then the upload, the report and the acknowledgement.
});
