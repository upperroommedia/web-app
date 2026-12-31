import { Context } from '@temporalio/activity';
import type { Firestore } from 'firebase-admin/firestore';
import { createSearchRebuildActivities } from './rebuild';
import { createSearchControlActivities } from './controls';
import { removalLimit } from './stale-records';
import {
  AlgoliaFailure,
  createAlgoliaSession,
} from '../../../../../function-kits/firestore-algolia-search/src/algolia-session';

jest.mock('@temporalio/activity', () => ({ Context: { current: jest.fn() } }));
jest.mock('../../../../../function-kits/firestore-algolia-search/src/algolia-session', () => ({
  ...jest.requireActual('../../../../../function-kits/firestore-algolia-search/src/algolia-session'),
  createAlgoliaSession: jest.fn(),
}));

const ref = { projectId: 'test-project', jobId: 'rebuild-one' };
const configuration = {
  projectId: ref.projectId,
  appId: 'test-app',
  indexName: 'records',
  collectionPath: 'sermons',
  fields: 'title',
  altObjectId: '',
  transformFunction: '',
  location: 'us-central1',
  writeKey: 'synthetic-write-key',
};
type Row = { title: string; version: number; searchPending?: boolean };

function fixture(initial: Record<string, string>, indexed = Object.keys(initial), config = {}, payload = {}) {
  const docs = new Map<string, Row>(Object.entries(initial).map(([id, title]) => [id, { title, version: 1 }]));
  const index = new Map<string, Record<string, unknown>>(indexed.map((id) => [id, { objectID: id }]));
  const cancellation = new AbortController();
  const info = { attempt: 1 };
  (Context.current as jest.Mock).mockReturnValue({ info, cancellationSignal: cancellation.signal });
  const snapshot = (id: string) => {
    const row = docs.get(id);
    return {
      id,
      ref: { path: `sermons/${id}` },
      exists: row !== undefined,
      get: (field: string) => (['title', 'searchPending'].includes(field) ? row?.[field as 'title'] : undefined),
      updateTime: row && { version: row.version, isEqual: (other: Row) => other?.version === row.version },
    };
  };
  let after: string | undefined, size: number;
  const query = {
    orderBy: () => query,
    select: () => query,
    limit: (value: number) => ((size = value), (after = undefined), query),
    startAfter: (id: string) => ((after = id), query),
    get: async () => {
      const ids = [...docs.keys()].sort().filter((id) => after === undefined || id > after);
      return { docs: ids.slice(0, size).map(snapshot) };
    },
    doc: (id: string) => ({ id }),
  };
  // Failure rows are kept apart from the documents, by row ID.
  const failures = new Map<string, Record<string, unknown>>();
  const failureRef = (id: string) => ({
    failure: id,
    delete: async () => void failures.delete(id),
    set: async (patch: Record<string, unknown>) => void failures.set(id, { ...failures.get(id), ...patch }),
  });
  const failureRow = (id: string) => ({
    exists: failures.has(id),
    ref: failureRef(id),
    get: (field: string) => failures.get(id)?.[field],
  });
  const failureRows = {
    doc: failureRef,
    where: (_field: string, _op: string, instanceId: string) => ({
      select: () => ({
        get: async () => ({
          docs: [...failures.keys()].filter((id) => failures.get(id)!.instanceId === instanceId).map(failureRow),
        }),
      }),
    }),
  };
  const firestore = {
    doc: (path: string) => ({ path }),
    runTransaction: async (run: (tx: unknown) => Promise<void>) =>
      run({
        get: async ({ path }: { path: string }) =>
          path.startsWith('sermons/') ? snapshot(path.split('/')[1]) : { get: () => undefined },
        update: ({ path }: { path: string }, patch: object) => {
          const id = path.split('/')[1];
          docs.set(id, { ...docs.get(id)!, ...patch, version: docs.get(id)!.version + 1 });
        },
      }),
    collection: (name: string) => (name === '_searchSyncFailures' ? failureRows : query),
    getAll: async (...refs: { id?: string; failure?: string }[]) =>
      refs.flatMap((row) => (row.failure ? [failureRow(row.failure)] : row.id ? [snapshot(row.id)] : [])),
  } as unknown as Firestore;
  const fail = (instanceId: string, documentId: string) =>
    failures.set(`${instanceId}:${documentId}`, { instanceId, documentId, code: 'SearchWriteUnconfirmed' });
  let task = 0;
  const batches: string[][] = [];
  const client = {
    browse: jest.fn(async ({ browseParams }: { browseParams: { cursor?: string } }) => {
      const ids = [...index.keys()].sort(),
        start = Number(browseParams.cursor ?? 0);
      return {
        hits: ids.slice(start, start + 1000).map((objectID) => ({ objectID })),
        cursor: ids.length > start + 1000 ? String(start + 1000) : undefined,
      };
    }),
  };
  const session = {
    client,
    write: jest.fn(async (_index: string, requests: { action: string; body: { objectID: string } }[]) => {
      batches.push(requests.map((row) => `${row.action} ${row.body.objectID}`));
      for (const { action, body } of requests)
        action === 'addObject' ? index.set(body.objectID, body) : index.delete(body.objectID);
      return ++task;
    }),
    check: () => cancellation.signal.throwIfAborted(),
    waitPublished: jest.fn(async () => {}),
    close: jest.fn(),
  };
  (createAlgoliaSession as jest.Mock).mockReturnValue(session);
  const deps = {
    firestore,
    assertCurrent: jest.fn(async () => {}),
    loadIntent: jest.fn(async () => ({ payload: { instanceId: 'sermons-index', ...payload } })),
    configurations: { 'sermons-index': { ...configuration, ...config } },
    project: jest.fn(async (_ref: unknown, _patch: Record<string, unknown>) => {}),
  };
  const activities = createSearchRebuildActivities(deps);
  return { docs, index, info, client, session, deps, batches, cancellation, activities, failures, fail };
}
beforeEach(() => jest.clearAllMocks());

test('lists document IDs in pages and never touches Algolia', async () => {
  const f = fixture(
    Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`d${String(i).padStart(3, '0')}`, 'x'])),
    []
  );
  const first = await f.activities.listSearchDocuments(ref);
  expect(first.ids).toHaveLength(500);
  expect(await f.activities.listSearchDocuments(ref, first.cursor)).toEqual({ ids: ['d500'] });
  expect(createAlgoliaSession).not.toHaveBeenCalled();
});
test('writes current documents and removes listed documents that were deleted since', async () => {
  const f = fixture({ a: 'First', gone: 'Old' });
  const { ids } = await f.activities.listSearchDocuments(ref);
  f.docs.delete('gone');
  expect(await f.activities.reconcileSearchDocuments(ref, ids)).toEqual({ present: 1, absent: 1, rejected: [] });
  expect([...f.index.values()]).toEqual([{ objectID: 'a', path: 'sermons/a', title: 'First' }]);
  expect(f.session.close).toHaveBeenCalledTimes(1);
});
test('a document deleted after a crashed attempt is removed when the same IDs are retried', async () => {
  const f = fixture({ a: 'First' }, []);
  const { ids } = await f.activities.listSearchDocuments(ref);
  f.session.waitPublished.mockRejectedValueOnce(new AlgoliaFailure('SearchCompletionPending'));
  await expect(f.activities.reconcileSearchDocuments(ref, ids)).rejects.toMatchObject({
    type: 'SearchCompletionPending',
    nonRetryable: false,
  });
  expect(f.index.has('a')).toBe(true);
  f.docs.delete('a');
  f.info.attempt = 2;
  await f.activities.reconcileSearchDocuments(ref, ids);
  expect(f.index.has('a')).toBe(false);
  // Listing again instead would have found nothing to repair.
  expect(await f.activities.listSearchDocuments(ref)).toEqual({ ids: [] });
});
test('finds and removes records whose document no longer exists', async () => {
  const f = fixture({ a: 'A', b: 'B' }, ['a', 'b', 'ghost', 'bad/id', '__reserved__'], {}, { maxRemovals: 3 });
  const { ids } = await f.activities.listStaleSearchRecords(ref);
  expect(ids).toEqual(['__reserved__', 'bad/id', 'ghost']);
  expect(await f.activities.reconcileSearchDocuments(ref, ids)).toEqual({ present: 0, absent: 3, rejected: [] });
  expect([...f.index.keys()]).toEqual(['a', 'b']);
});
test('a record recreated after the stale listing is written, not removed', async () => {
  const f = fixture({ a: 'A' }, ['a', 'ghost'], {}, { maxRemovals: 1 });
  const { ids } = await f.activities.listStaleSearchRecords(ref);
  f.docs.set('ghost', { title: 'Back', version: 9 });
  expect(await f.activities.reconcileSearchDocuments(ref, ids)).toMatchObject({ present: 1, absent: 0 });
  expect(f.index.get('ghost')).toMatchObject({ title: 'Back' });
});
test.each([
  ['more than the limit', 500, 51],
  ['a large share of a small index', 9, 3],
  ['every record of a small index', 0, 50],
])('asks for approval instead of listing %s', async (_name, present, stale) => {
  const documents = Object.fromEntries(Array.from({ length: present }, (_, i) => [`d${i}`, 'x']));
  const ghosts = Array.from({ length: stale }, (_, i) => `ghost${i}`);
  const f = fixture(documents, [...Object.keys(documents), ...ghosts]);
  expect(await f.activities.listStaleSearchRecords(ref)).toEqual({ ids: [], needsApproval: stale });
  expect(f.session.write).not.toHaveBeenCalled();
});
test('an approved removal count is honoured, and long lists are paged', async () => {
  const ghosts = Array.from({ length: 1201 }, (_, i) => `g${String(i).padStart(4, '0')}`);
  const f = fixture({ a: 'A' }, ['a', ...ghosts], {}, { maxRemovals: 1201 });
  let cursor: string | undefined;
  const pages: number[] = [];
  do {
    const page = await f.activities.listStaleSearchRecords(ref, cursor);
    await f.activities.reconcileSearchDocuments(ref, page.ids);
    pages.push(page.ids.length);
    cursor = page.cursor;
  } while (cursor);
  expect(pages).toEqual([500, 500, 201]);
  expect([...f.index.keys()]).toEqual(['a']);
});
test('acknowledges uploads that were still waiting for search', async () => {
  const f = fixture({ a: 'A', b: 'B' });
  f.docs.set('b', { title: 'B', version: 2, searchPending: true });
  await f.activities.reconcileSearchDocuments(ref, ['a', 'b']);
  expect(f.docs.get('b')).toMatchObject({ searchPending: false, version: 3 });
  expect(f.docs.get('a')).toEqual({ title: 'A', version: 1 });
});
test('an edit between confirmation and acknowledgement stays pending', async () => {
  const f = fixture({ a: 'A' });
  f.docs.set('a', { title: 'A', version: 2, searchPending: true });
  const firestore = f.deps.firestore as unknown as { getAll: (...refs: { id?: string }[]) => Promise<unknown[]> };
  const getAll = firestore.getAll;
  let reads = 0;
  firestore.getAll = async (...refs) => {
    const read = await getAll(...refs);
    if (refs[0].id && ++reads === 2) f.docs.set('a', { title: 'Edited', version: 3, searchPending: true });
    return read;
  };
  await f.activities.reconcileSearchDocuments(ref, ['a']);
  expect(f.docs.get('a')).toEqual({ title: 'Edited', version: 3, searchPending: true });
});
test('a change made while Algolia was still working is written before the page is done', async () => {
  const f = fixture({ a: 'A', b: 'B' });
  f.session.waitPublished.mockImplementationOnce(async () => {
    f.docs.set('a', { title: 'Edited meanwhile', version: 2 });
    f.docs.delete('b');
  });
  expect(await f.activities.reconcileSearchDocuments(ref, ['a', 'b'])).toEqual({ present: 1, absent: 1, rejected: [] });
  expect([...f.index.values()]).toMatchObject([{ title: 'Edited meanwhile' }]);
});
test('repairs documents whose last update failed, and clears their rows', async () => {
  const f = fixture({ a: 'A' }, ['a']);
  f.fail('sermons-index', 'a');
  // Neither in Firestore nor in the index, so nothing else would list it.
  f.fail('sermons-index', 'nowhere');
  f.fail('lists-index', 'a');
  const { ids } = await f.activities.listStaleSearchRecords(ref);
  expect(ids).toEqual(['a', 'nowhere']);
  await f.activities.reconcileSearchDocuments(ref, ids);
  expect([...f.failures.keys()]).toEqual(['lists-index:a']);
});
test('a record too large for Algolia is listed as a failure and the rest are written', async () => {
  const f = fixture({ big: 'x'.repeat(110_000), ok: 'fits' });
  f.fail('sermons-index', 'ok');
  expect(await f.activities.reconcileSearchDocuments(ref, ['big', 'ok'])).toEqual({
    present: 1,
    absent: 0,
    rejected: ['big'],
  });
  expect([...f.failures.keys()]).toEqual(['sermons-index:big']);
  expect(f.failures.get('sermons-index:big')).toMatchObject({
    code: 'SearchRecordRejected',
    documentPath: 'sermons/big',
  });
});
test('an unconfirmed page keeps its failure rows', async () => {
  const f = fixture({ a: 'A' });
  f.fail('sermons-index', 'a');
  f.session.waitPublished.mockRejectedValueOnce(new AlgoliaFailure('SearchCompletionPending'));
  await expect(f.activities.reconcileSearchDocuments(ref, ['a'])).rejects.toBeDefined();
  expect(f.failures.size).toBe(1);
});
test('the default removal limit is 50 records or 5 percent, and never more than a fifth of the index', () => {
  expect([0, 4, 5, 50, 249, 250, 1000, 4048].map((indexed) => removalLimit(indexed))).toEqual([
    0, 0, 1, 10, 49, 50, 50, 202,
  ]);
  expect([removalLimit(4048, 0), removalLimit(10, 10)]).toEqual([0, 10]);
});
test('the private staging users index is neither read nor written', async () => {
  const f = fixture({ a: 'A' }, ['a'], { recordPolicy: 'empty-private' });
  expect(await f.activities.listSearchDocuments(ref)).toEqual({ ids: [] });
  expect(await f.activities.listStaleSearchRecords(ref)).toEqual({ ids: [] });
  await expect(f.activities.reconcileSearchDocuments(ref, ['a'])).rejects.toMatchObject({ nonRetryable: true });
  expect(createAlgoliaSession).not.toHaveBeenCalled();
});
test.each([{ altObjectId: 'slug' }, { transformFunction: 'shape' }, { collectionPath: 'lists/{list}/items' }])(
  'refuses a configuration whose object IDs are not document IDs: %j',
  async (config) => {
    const f = fixture({ a: 'A' }, ['a'], config);
    await expect(f.activities.listStaleSearchRecords(ref)).rejects.toMatchObject({ type: 'SearchRebuildUnsupported' });
  }
);
test('a replaced rebuild stops before writing', async () => {
  const f = fixture({ a: 'A' });
  f.deps.assertCurrent.mockRejectedValue(Object.assign(new Error('replaced'), { code: 'STALE_GENERATION' }));
  await expect(f.activities.reconcileSearchDocuments(ref, ['a'])).rejects.toMatchObject({ code: 'STALE_GENERATION' });
  expect(f.session.write).not.toHaveBeenCalled();
});
test('confirming the last page after a cancel request is not blocked by the job state', async () => {
  const f = fixture({ a: 'A' });
  f.deps.project.mockRejectedValue(Object.assign(new Error('cancelling'), { code: 'STALE_REVISION' }));
  await expect(f.activities.reconcileSearchDocuments(ref, ['a'])).resolves.toMatchObject({ present: 1 });
});
test('finishing records the counts and reports whether the job was still live', async () => {
  const f = fixture({});
  const { finishSearchRebuild } = createSearchControlActivities(f.deps);
  const counts = { count: 3, removedCount: 1, rejectedCount: 0 };
  expect(await finishSearchRebuild(ref, 'succeeded', counts)).toBe(true);
  expect(f.deps.project).toHaveBeenLastCalledWith(ref, { state: 'succeeded', actions: [], result: counts });
  f.deps.project.mockRejectedValueOnce(Object.assign(new Error('replaced'), { code: 'STALE_GENERATION' }));
  expect(await finishSearchRebuild(ref, 'needs_attention', counts)).toBe(false);
  expect(f.deps.project).toHaveBeenLastCalledWith(ref, { state: 'superseded', actions: [], result: counts });
  // Replaced and already finished: there is nothing left to save, so it must not be retried.
  f.deps.project
    .mockRejectedValueOnce(Object.assign(new Error('replaced'), { code: 'STALE_GENERATION' }))
    .mockRejectedValueOnce(Object.assign(new Error('finished'), { code: 'TERMINAL_JOB' }));
  expect(await finishSearchRebuild(ref, 'cancelled', counts)).toBe(false);
  f.deps.project.mockRejectedValueOnce(Object.assign(new Error('finished'), { code: 'TERMINAL_JOB' }));
  expect(await finishSearchRebuild(ref, 'cancelled', counts)).toBe(false);
});
