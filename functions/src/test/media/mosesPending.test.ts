const mockDispatch = jest.fn();
jest.mock('firebase-admin/functions', () => ({
  getFunctions: () => ({ taskQueue: () => ({ enqueue: mockDispatch, delete: jest.fn() }) }),
}));

import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { MOSES_PENDING_PATH, PROCESS_AUDIO_REQUESTS_PATH } from '@upperroom/contracts/processAudioQueue';
import { sermonStatusType } from '@upperroom/shared/types/SermonTypes';
import { queueOrReplaceProcessAudioRequest } from '../../../../functions-media/src/processAudioQueueStore';
import { reconcileMosesRequest } from '../../../../functions-media/src/retryDeferredGuestAudio';

const id = 'moses-outage-test';
const payload = { id, youtubeUrl: 'https://youtu.be/abcdefghijk?t=4', startTime: 4, duration: 23, deleteOriginal: true };
const database = firebaseAdmin.database();
const pending = database.ref(MOSES_PENDING_PATH + '/' + id);
const request = database.ref(PROCESS_AUDIO_REQUESTS_PATH + '/' + id);
const args = { database, payload, ownerId: 'initial', targetUri: 'https://process-audio-staging-pvaq33fxyq-uc.a.run.app/process-audio' };
const deps = {
  database, taskExists: jest.fn(async () => false),
  readStatus: jest.fn(async () => sermonStatusType.PENDING), enqueue: jest.fn(async () => undefined),
};

describe('durable Moses delivery', () => {
  afterEach(async () => {
    await Promise.all([pending.remove(), request.remove(), database.ref('processAudioLocks/' + id).remove()]);
    jest.clearAllMocks();
  });
  it('coalesces a late browser enqueue without resetting status', async () => {
    await queueOrReplaceProcessAudioRequest({ ...args, onlyIfMissing: true });
    const task = (await pending.get()).val();
    expect(task).toMatch(/^pa-/);
    const markPending = jest.fn();
    expect((await queueOrReplaceProcessAudioRequest({ ...args, ownerId: 'browser', markPending })).action).toBe('unchanged');
    expect(markPending).not.toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect((await request.child('queuedTaskId').get()).val()).toBe(task);
  });
  it('survives a lost enqueue and an arbitrarily long outage, then dispatches the exact trim once', async () => {
    mockDispatch.mockRejectedValueOnce(new Error('unavailable'));
    await queueOrReplaceProcessAudioRequest(args);
    const task = (await pending.get()).val();
    await request.update({ queuedAt: '2020-01-01T00:00:00.000Z' });
    await reconcileMosesRequest(id, task, deps);
    const replacement = (await pending.get()).val();
    expect(replacement).not.toBe(task);
    expect(deps.enqueue).toHaveBeenCalledWith(expect.objectContaining(payload), replacement);
    await reconcileMosesRequest(id, task, deps);
    await reconcileMosesRequest(id, replacement, { ...deps, taskExists: async () => true });
    expect(deps.enqueue).toHaveBeenCalledTimes(1);
  });
  it('does not resurrect edited, locked, completed, or deleted work', async () => {
    await queueOrReplaceProcessAudioRequest(args);
    const original = (await pending.get()).val();
    await queueOrReplaceProcessAudioRequest({ ...args, payload: { ...payload, duration: 6 } });
    const edited = (await pending.get()).val();
    expect(edited).not.toBe(original);
    await reconcileMosesRequest(id, original, deps);
    await database.ref('processAudioLocks/' + id).set({ acquiredAt: Date.now() });
    await reconcileMosesRequest(id, edited, deps);
    await database.ref('processAudioLocks/' + id).remove();
    await reconcileMosesRequest(id, edited, { ...deps, readStatus: async () => sermonStatusType.PROCESSED });
    expect((await pending.get()).exists()).toBe(false);
    await pending.set(edited);
    await reconcileMosesRequest(id, edited, { ...deps, readStatus: async () => undefined });
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect((await pending.get()).exists()).toBe(false);
  });
});
