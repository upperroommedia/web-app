'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const Module = require('node:module');
const test = require('node:test');
const { reconcile } = require('../lib/reconcile.js');
const { RecordRejected } = require('../lib/records.js');
const { syncQueued } = require('../lib/sync.js');
const { explore, sample } = require('./reconcile-simulation.cjs');

const doc = (id, version = 1) => ({
  id,
  exists: version !== undefined,
  updateTime: version && { version, isEqual: (other) => other?.version === version },
});
const missing = (id) => ({ id, exists: false, updateTime: undefined });
function fake(reads, overrides = {}) {
  const calls = [];
  return {
    calls,
    io: {
      read: async (ids) => {
        calls.push(['read', ids]);
        return reads.length > 1 ? reads.shift() : reads[0];
      },
      extract: async (snapshot) => ({ objectID: snapshot.id }),
      write: async (operations) => {
        calls.push(['write', operations.map((row) => `${row.action} ${row.body.objectID}`)]);
        return calls.length;
      },
      waitPublished: async (task) => {
        calls.push(['published', task]);
      },
      ...overrides,
    },
  };
}

test('writes what exists, deletes what does not, waits, then reads again', async () => {
  const { io, calls } = fake([[doc('a'), missing('b')]]);
  assert.deepEqual(await reconcile(['a', 'b', 'a'], io), { present: 1, absent: 1, rejected: [] });
  assert.deepEqual(calls, [
    ['read', ['a', 'b']],
    ['write', ['addObject a', 'deleteObject b']],
    ['published', 2],
    ['read', ['a', 'b']],
  ]);
});
test('repeats only the documents that changed, using the state it just read', async () => {
  const { io, calls } = fake([[doc('a'), doc('b')], [doc('a'), missing('b')], [missing('b')]]);
  assert.deepEqual(await reconcile(['a', 'b'], io), { present: 1, absent: 1, rejected: [] });
  assert.deepEqual(
    calls.filter(([name]) => name !== 'published'),
    [
      ['read', ['a', 'b']],
      ['write', ['addObject a', 'addObject b']],
      ['read', ['a', 'b']],
      ['write', ['deleteObject b']],
      ['read', ['b']],
    ]
  );
});
test('does nothing for an empty list', async () => {
  const { io, calls } = fake([[]]);
  assert.deepEqual(await reconcile([], io), { present: 0, absent: 0, rejected: [] });
  assert.deepEqual(calls, []);
});
test('throws, so the caller retries, when documents never settle', async () => {
  let version = 0;
  const { io } = fake([], { read: async (ids) => ids.map((id) => doc(id, ++version)) });
  await assert.rejects(reconcile(['a'], io, 3), /kept changing/);
  assert.equal(version, 4);
});
test('one oversized record is reported without blocking the others', async () => {
  const { io, calls } = fake([[doc('big'), doc('ok')]], {
    extract: async (snapshot) => {
      if (snapshot.id === 'big') throw new RecordRejected('too large');
      return { objectID: snapshot.id };
    },
  });
  assert.deepEqual(await reconcile(['big', 'ok'], io), { present: 1, absent: 0, rejected: ['big'] });
  assert.deepEqual(calls[1], ['write', ['addObject ok']]);
});
test('any other extraction failure stops before anything is written', async () => {
  const { io, calls } = fake([[doc('ok'), doc('a')]], {
    extract: async (snapshot) => {
      if (snapshot.id === 'a') throw new Error('policy');
      return { objectID: 'ok' };
    },
  });
  await assert.rejects(reconcile(['ok', 'a'], io), /policy/);
  assert(!calls.some(([name]) => name === 'write'));
});
test('a record whose objectID is not its document ID is refused', async () => {
  const { io } = fake([[doc('a')]], { extract: async () => ({ objectID: 'other' }) });
  await assert.rejects(reconcile(['a'], io), /objectID/);
});
test('large batches are split by size and every part is confirmed', async () => {
  const text = 'x'.repeat(90000),
    ids = Array.from({ length: 200 }, (_, i) => `d${i}`);
  const { io, calls } = fake([ids.map((id) => doc(id))], {
    extract: async (snapshot) => ({ objectID: snapshot.id, text }),
  });
  await reconcile(ids, io);
  const writes = calls.filter(([name]) => name === 'write');
  assert(writes.length > 1);
  assert.deepEqual(
    writes.flatMap(([, rows]) => rows),
    ids.map((id) => `addObject ${id}`)
  );
  assert(writes.every(([, rows]) => rows.length * 90000 < 9_000_000));
  assert.equal(calls.filter(([name]) => name === 'published').length, writes.length);
});

// ---- Interleavings -------------------------------------------------------
const update = {
  initial: { a: 1 },
  changes: [
    ['set', 'a'],
    ['set', 'a'],
  ],
};
const remove = {
  initial: { a: 1 },
  changes: [
    ['set', 'a'],
    ['delete', 'a'],
  ],
};
const rebuildDuringDelete = { initial: { a: 1 }, rebuild: ['a'], changes: [['delete', 'a']] };

for (const [name, scenario] of Object.entries({
  'two updates': update,
  'an update then a delete': remove,
  'a rebuild during a delete': rebuildDuringDelete,
}))
  test(`every order converges, even if Algolia applies writes in any order: ${name}`, async () => {
    const report = await explore(reconcile, { ...scenario, order: 'any' });
    assert(report.complete, `stopped after ${report.states} states`);
    assert.deepEqual(report.stale, []);
  });

for (const [name, scenario] of Object.entries({
  'an update then a delete': remove,
  'a rebuild during a delete': rebuildDuringDelete,
}))
  test(`a crash at any step converges once retried with the same IDs: ${name}`, async () => {
    const report = await explore(reconcile, { ...scenario, crashes: 1, order: 'fifo' });
    assert(report.complete, `stopped after ${report.states} states`);
    assert.deepEqual(report.stale, []);
  });

test('sampled orders converge with several documents, changes and crashes', async () => {
  const report = await sample(
    reconcile,
    {
      initial: { a: 1, b: 2 },
      indexed: { a: 1, b: 2, ghost: 3 },
      rebuild: ['a', 'b', 'ghost'],
      crashes: 2,
      order: 'fifo',
      changes: [
        ['delete', 'a'],
        ['set', 'b'],
        ['set', 'a'],
        ['set', 'b'],
        ['delete', 'b'],
      ],
    },
    4000
  );
  assert.deepEqual(report.stale, []);
});

// ---- Both live paths at once --------------------------------------------
/** The worker's own syncQueued() with its I/O. Like the worker, a job skips saving a version that it
 * has already confirmed, also on a later attempt. Its per-document lock is left out, so these runs
 * overlap more freely than real ones can. */
const queuedWith =
  (sync) =>
  ([id], io) =>
    sync({
      read: async () => (await io.read([id]))[0],
      objectId: (snapshot) => snapshot.id,
      knownIds: () => [id],
      remove: async () => {
        await io.waitPublished(await io.write([{ action: 'deleteObject', body: { objectID: id } }]));
        delete io.job.confirmed;
      },
      save: async (_, snapshot) => {
        if (io.job.confirmed === snapshot.version) return;
        await io.waitPublished(await io.write([{ action: 'addObject', body: await io.extract(snapshot) }]));
        io.job.confirmed = snapshot.version;
      },
    });
const queued = queuedWith(syncQueued);
/** Every way to give up to four runs, retries included, to one path or the other. */
const mixturesOf = (queued) =>
  Array.from({ length: 16 }, (_, bits) => (ids, io) => ((bits >> (io.run - 1) % 4) & 1 ? queued : reconcile)(ids, io));
const createThenDelete = {
  initial: {},
  changes: [
    ['set', 'a'],
    ['delete', 'a'],
  ],
};
const deleteAgain = {
  initial: { a: 1 },
  changes: [
    ['delete', 'a'],
    ['set', 'a'],
    ['delete', 'a'],
  ],
};
const recreate = {
  initial: { a: 1 },
  changes: [
    ['delete', 'a'],
    ['set', 'a'],
  ],
};
for (const [name, scenario] of Object.entries({
  'two updates': update,
  'an update then a delete': remove,
  'a create then a delete': createThenDelete,
  'a delete then a create': recreate,
}))
  for (const [failures, options] of Object.entries({
    'any write order': { order: 'any' },
    'one crash, retried on either path': { order: 'fifo', crashes: 1 },
  }))
    test(`queued and direct runs mixed in every way converge: ${name}, ${failures}`, async () => {
      for (const mixed of mixturesOf(queued)) {
        const report = await explore(mixed, { ...scenario, ...options });
        assert(report.complete, `stopped after ${report.states} states`);
        assert.deepEqual(report.stale, []);
      }
    });

test('queued and direct runs mixed in every way converge: deleted, recreated and deleted again', async () => {
  for (const mixed of mixturesOf(queued)) {
    const report = await explore(mixed, { ...deleteAgain, order: 'any' });
    assert(report.complete, `stopped after ${report.states} states`);
    assert.deepEqual(report.stale, []);
    // With a crash, trying every order also finds nothing (limit 2e6), but takes two minutes.
    assert.deepEqual((await sample(mixed, { ...deleteAgain, order: 'fifo', crashes: 1 }, 1000)).stale, []);
  }
});

/** Load the compiled routine with one step taken out, to prove the simulation notices. */
function without(find, replacement, name = 'reconcile') {
  const file = require.resolve(name === 'reconcile' ? '../lib/reconcile.js' : '../lib/sync.js'),
    source = readFileSync(file, 'utf8');
  assert.equal(source.split(find).length, 2, `Expected exactly one "${find}"`);
  const loaded = new Module(file);
  loaded.filename = file;
  loaded.paths = module.paths;
  loaded._compile(source.replace(find, replacement), file);
  return loaded.exports[name];
}
test('without the second read, an older write can win', async () => {
  const broken = without('const current = await io.read(pending)', 'const current = snapshots');
  for (const scenario of [update, remove, rebuildDuringDelete])
    assert((await explore(broken, { ...scenario, order: 'fifo' })).stale.length > 0);
});
test('a queued run that trusts its own earlier removal can leave a deleted record behind', async () => {
  const broken = without(
    'await io.remove(known, snapshot)',
    '{ if (!(io.removed ??= new Set()).has(known)) await io.remove(known, snapshot); io.removed.add(known); }',
    'syncQueued'
  );
  let stale = 0;
  for (const mixed of mixturesOf(queuedWith(broken)))
    stale += (await explore(mixed, { ...deleteAgain, order: 'fifo' })).stale.length;
  assert(stale > 0);
});
test('without the second read, a queued run can win with an older write', async () => {
  const broken = without('const current = await read()', 'const current = snapshot', 'syncQueued');
  assert((await explore(queuedWith(broken), { ...remove, order: 'fifo' })).stale.length > 0);
});
test('without waiting for "published", an older write can win', async () => {
  const broken = without('await io.waitPublished(task)', 'void task');
  for (const scenario of [update, remove, rebuildDuringDelete])
    assert((await explore(broken, { ...scenario, order: 'any' })).stale.length > 0);
});

// ---- What is not guaranteed ----------------------------------------------
test('limit: a crash after acceptance relies on Algolia applying accepted writes in order', async () => {
  const report = await explore(reconcile, { ...rebuildDuringDelete, crashes: 1, order: 'any' });
  assert(report.complete, `stopped after ${report.states} states`);
  assert(report.stale.length > 0);
  assert(report.stale.every(({ notes }) => notes.crashedAt.some((step) => / published$/.test(step))));
});
test('limit: a timed-out write is harmful only if it arrives after the last write that would repair it', async () => {
  const report = await explore(reconcile, { ...rebuildDuringDelete, timeouts: 1, order: 'fifo' });
  assert(report.complete, `stopped after ${report.states} states`);
  assert.deepEqual(report.staleWithoutLate, [], 'If it never arrives, the retry is enough');
  assert(report.stale.length > 0, 'The simulation should reach the late arrival');
  // Any run that writes after the late arrival repairs it.
  assert(report.stale.every(({ notes }) => notes.wroteSinceLate === false));
});
test('limit: a late write does no harm if the document has not changed since', async () => {
  const report = await explore(reconcile, {
    initial: { a: 1 },
    indexed: {},
    rebuild: ['a'],
    timeouts: 1,
    order: 'fifo',
  });
  assert(report.complete);
  assert.deepEqual(report.stale, []);
});
