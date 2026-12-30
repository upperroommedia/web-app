jest.mock('firebase-functions/v2', () => ({ firestore: { onDocumentWritten: jest.fn() } }));
jest.mock('@upperroom/shared/firebase/firebaseAdmin', () => ({ __esModule: true, default: { firestore: jest.fn() } }));
jest.mock('../../DocumentListeners/currentCanonicalMirrors', () => ({
  ...jest.requireActual('../../DocumentListeners/currentCanonicalMirrors'),
  reconcileCurrentCanonicalMirrors: jest.fn(),
}));
jest.mock('../../handleError', () => ({ __esModule: true, default: (error: unknown) => error }));
jest.mock('../../algoliaSecrets', () => ({ algoliaSecretsWithRuntimeAlerts: [] }));
jest.mock('../../algoliaSyncSermon', () => ({ waitForSermonToReachAlgolia: jest.fn() }));
import { Timestamp } from 'firebase-admin/firestore';
import { firestore } from 'firebase-functions/v2';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { reconcileCurrentCanonicalMirrors } from '../../DocumentListeners/currentCanonicalMirrors';
import { waitForSermonToReachAlgolia } from '../../algoliaSyncSermon';

const sourceData = {
  id: 'sermon-1',
  title: 'Current canonical title',
  images: [],
  editedAtMillis: 7,
  searchPending: true,
};
const event = (before: unknown, after: unknown) => ({
  params: { sermonId: 'sermon-1' },
  data: { before: { data: () => before }, after: { data: () => after } },
});
let runHandler: (event: unknown) => Promise<void>;
let sourceTime: Timestamp;
let currentTime: Timestamp;
const created = new Timestamp(9, 0);
let currentExists: boolean;
let pending: boolean;
let writes: object[];
let docRead: jest.Mock;
let transaction: jest.Mock;
beforeAll(() => {
  const ref = { get: (...args: unknown[]) => docRead(...args) };
  jest.mocked(firebaseAdmin.firestore).mockReturnValue({
    doc: (path: string) => (path.startsWith('sermons/') ? ref : path),
    runTransaction: (...args: unknown[]) => transaction(...args),
  } as unknown as ReturnType<typeof firebaseAdmin.firestore>);
  jest.requireActual('../../DocumentListeners/Sermons/sermonWriteTrigger');
  runHandler = jest.mocked(firestore.onDocumentWritten).mock.calls[0][1] as unknown as typeof runHandler;
});
let guard: Record<string, Record<string, string>>;
beforeEach(() => {
  guard = {};
  sourceTime = new Timestamp(10, 1);
  currentTime = sourceTime;
  currentExists = true;
  pending = true;
  writes = [];
  jest.mocked(reconcileCurrentCanonicalMirrors).mockReset().mockResolvedValue();
  jest.mocked(waitForSermonToReachAlgolia).mockReset().mockResolvedValue(true);
  docRead = jest.fn(async () => ({ data: () => sourceData, updateTime: sourceTime }));
  transaction = jest.fn(async (run) =>
    run({
      get: async (ref: unknown) =>
        typeof ref === 'string'
          ? { get: (key: string) => guard[ref]?.[key] }
          : { exists: currentExists, updateTime: currentTime, get: () => pending },
      update: (_ref: unknown, patch: object) => writes.push(patch),
    })
  );
});
const timeoutError = 'Timed out waiting for Algolia to index the latest sermon version.';
const timedOut = { ...sourceData, searchSyncError: timeoutError };
function retryEvent(age = 0) {
  const change = event(sourceData, timedOut);
  return {
    ...change,
    time: new Date(Date.now() - age).toISOString(),
    data: { ...change.data, after: { ...change.data.after, createTime: created } },
  };
}
function readTimedOut(override: Record<string, unknown> = {}) {
  docRead.mockResolvedValue({ data: () => timedOut, createTime: created, updateTime: sourceTime, ...override });
}
describe('sermonWriteTrigger current-state projection and acknowledgement', () => {
  it('ignores delayed delete events completely, preserving recreated roots, descendants and Storage', async () => {
    await runHandler(event(sourceData, undefined));
    expect(reconcileCurrentCanonicalMirrors).not.toHaveBeenCalled();
    expect(docRead).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
  it('acknowledges only the canonical revision actually observed by the index poll', async () => {
    await runHandler(event(undefined, { ...sourceData, title: 'Stale event title' }));
    expect(waitForSermonToReachAlgolia).toHaveBeenCalledWith({ sermonId: 'sermon-1', editedAtMillis: 7 });
    expect(writes).toMatchObject([{ searchPending: false }]);
  });
  it('does not acknowledge a newer edit even if editedAtMillis stayed the same', async () => {
    jest.mocked(waitForSermonToReachAlgolia).mockImplementation(async () => {
      currentTime = new Timestamp(10, 2);
      return true;
    });
    await runHandler(event(undefined, sourceData));
    expect(writes).toEqual([]);
  });
  it('does not resurrect a deleted or recreated canonical sermon after the index poll', async () => {
    jest.mocked(waitForSermonToReachAlgolia).mockImplementation(async () => {
      currentExists = false;
      return true;
    });
    await runHandler(event(undefined, sourceData));
    expect(writes).toEqual([]);
    currentExists = true;
    currentTime = new Timestamp(11, 0);
    await runHandler(event(undefined, sourceData));
    expect(writes).toEqual([]);
  });
  it('preserves nested media and placement structure while propagating canonical truth', async () => {
    await runHandler(event(undefined, sourceData));
    const [, options] = jest.mocked(reconcileCurrentCanonicalMirrors).mock.calls[0];
    const patch = options.project(
      { ...sourceData, numberOfLists: 99, publishActivity: 'private' },
      { type: 'sermon', mediaItem: {}, position: 3 }
    );
    expect(patch).toEqual({
      name: sourceData.title,
      images: [],
      mediaItem: { id: 'sermon-1', title: sourceData.title, images: [], editedAtMillis: 7 },
    });
    expect(patch).not.toHaveProperty('position');
  });
  it('does not poll or acknowledge if mirror reconciliation fails', async () => {
    jest.mocked(reconcileCurrentCanonicalMirrors).mockRejectedValue(new Error('PAGE_FAILED'));
    await expect(runHandler(event(undefined, sourceData))).rejects.toThrow('PAGE_FAILED');
    expect(waitForSermonToReachAlgolia).not.toHaveBeenCalled();
  });
});

describe('late Algolia publication', () => {
  it('rechecks a timed-out upload without replaying list mirrors, then ignores its acknowledgement', async () => {
    jest.mocked(waitForSermonToReachAlgolia).mockResolvedValueOnce(false);
    await runHandler(event(undefined, sourceData));
    expect(writes).toEqual([{ searchSyncError: timeoutError }]);
    readTimedOut();
    await runHandler(retryEvent());
    expect(writes[1]).toMatchObject({ searchPending: false, searchIndexedAtMillis: expect.any(Number) });
    expect(waitForSermonToReachAlgolia).toHaveBeenLastCalledWith({
      sermonId: 'sermon-1',
      editedAtMillis: 7,
      singleAttempt: true,
    });
    await runHandler(event(timedOut, { ...sourceData, searchPending: false }));
    expect(reconcileCurrentCanonicalMirrors).toHaveBeenCalledTimes(1);
    expect(waitForSermonToReachAlgolia).toHaveBeenCalledTimes(2);
  });
  it('uses the same event for bounded redelivery without a write loop or repeated mirror work', async () => {
    readTimedOut();
    const delivery = retryEvent();
    jest.mocked(waitForSermonToReachAlgolia).mockResolvedValueOnce(false);
    await expect(runHandler(delivery)).rejects.toThrow('Search acknowledgement pending');
    expect(writes).toEqual([]);
    await runHandler(delivery);
    expect(writes).toMatchObject([{ searchPending: false }]);
    pending = false;
    await runHandler(delivery);
    expect(writes).toHaveLength(1);
    expect(reconcileCurrentCanonicalMirrors).not.toHaveBeenCalled();
  });
  it('stops redelivery after the deadline and still accepts a matching record on the last delivery', async () => {
    readTimedOut();
    jest.mocked(waitForSermonToReachAlgolia).mockResolvedValueOnce(false);
    await runHandler(retryEvent(16 * 60_000));
    expect(writes).toEqual([]);
    await runHandler(retryEvent(16 * 60_000));
    expect(writes).toMatchObject([{ searchPending: false }]);
  });
  it('does not retry a deleted, recreated or already acknowledged upload or a counter-only change', async () => {
    for (const override of [
      { data: () => undefined },
      { createTime: new Timestamp(11, 0) },
      { data: () => ({ ...timedOut, searchPending: false }) },
      { data: () => sourceData },
    ]) {
      readTimedOut(override);
      await runHandler(retryEvent());
    }
    readTimedOut();
    await runHandler(event(timedOut, { ...timedOut, numberOfLists: 2 }));
    expect(waitForSermonToReachAlgolia).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
  it('rechecks the latest version after an overlapping write and never clears its pending flag using an old lookup', async () => {
    readTimedOut();
    currentTime = new Timestamp(10, 2);
    await expect(runHandler(retryEvent())).rejects.toThrow('Search acknowledgement pending');
    expect(writes).toEqual([]);
    sourceTime = currentTime;
    readTimedOut({ data: () => ({ ...timedOut, editedAtMillis: 8 }) });
    await runHandler(retryEvent());
    expect(waitForSermonToReachAlgolia).toHaveBeenLastCalledWith({
      sermonId: 'sermon-1',
      editedAtMillis: 8,
      singleAttempt: true,
    });
    expect(writes).toMatchObject([{ searchPending: false }]);
  });
});

it.each([true, false])('protects frozen deletion proof when the search wait settles with %s', async (indexed) => {
  jest.mocked(waitForSermonToReachAlgolia).mockImplementation(async () => {
    guard['temporalMediaState/sermon-1'] = { 'deletionParentRef.jobId': 'del' };
    guard['durableJobs/del'] = { kind: 'sermon.delete', 'entity.id': 'sermon-1', state: 'running' };
    return indexed;
  });
  await runHandler(event(undefined, sourceData));
  expect(transaction).toHaveBeenCalled();
  expect(writes).toEqual([]);
});
it('allows search acknowledgement after cancellation', async () => {
  guard['temporalMediaState/sermon-1'] = { 'deletionParentRef.jobId': 'del' };
  guard['durableJobs/del'] = { kind: 'sermon.delete', 'entity.id': 'sermon-1', state: 'cancelled' };
  await runHandler(event(undefined, sourceData));
  expect(writes).toMatchObject([{ searchPending: false }]);
});
