import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';
import { HttpsError } from 'firebase-functions/v2/https';
import * as lockStore from '../../locks/subsplashLockStore';
import { sortLockKeys, withSubsplashLocks } from '../../locks/withSubsplashLocks';
import { withListPublishLocks } from '../../locks/withListPublishLocks';
import { buildSubsplashLockBusyError } from '../../locks/contentionError';
import * as releaseFailureSink from '../../locks/releaseFailureSink';

jest.setTimeout(45_000);

const database = firebaseAdmin.database();
const firestore = firebaseAdmin.firestore();

const clearCollection = async (collectionName: string): Promise<void> => {
  const snapshot = await firestore.collection(collectionName).get();
  if (snapshot.empty) {
    return;
  }

  const batch = firestore.batch();
  snapshot.docs.forEach((doc) => {
    batch.delete(doc.ref);
  });
  await batch.commit();
};

describe('subsplash lock store', () => {
  beforeEach(async () => {
    jest.restoreAllMocks();
    await database.ref('subsplashLocks').remove();
    await clearCollection('lockReleaseFailures');
  });

  it('times out waiting for an active lock after 10 seconds', async () => {
    const lockKey = 'series:timeout-check';
    await lockStore.acquireWithWait(lockKey, {
      ownerToken: 'owner-1',
      leaseTtlMs: 400,
      pollIntervalMs: 25,
    });

    const heartbeat = lockStore.startHeartbeat(lockKey, {
      ownerToken: 'owner-1',
      leaseTtlMs: 400,
      intervalMs: 100,
    });

    const startedAt = Date.now();
    let thrown: unknown;
    try {
      await lockStore.acquireWithWait(lockKey, {
        ownerToken: 'owner-2',
      });
    } catch (error) {
      thrown = error;
    } finally {
      heartbeat.stop();
      await lockStore.releaseLock(lockKey, 'owner-1').catch(() => undefined);
    }

    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(9_900);
    expect(thrown).toBeInstanceOf(HttpsError);
    expect((thrown as HttpsError).details).toMatchObject({
      code: 'SUBSPLASH_LOCK_BUSY',
      locked_keys: [lockKey],
      wait_ms: 10_000,
    });
  });

  it('releases earlier lists while waiting for a busy destination, then publishes exactly once', async () => {
    const busy = 'list:z';
    const earlier = 'list:a';
    await lockStore.acquireWithWait(busy, { ownerToken: 'other' });
    const run = jest.fn(async () => 'published');
    const original = lockStore.isSubsplashLockActive;
    const poll = jest.spyOn(lockStore, 'isSubsplashLockActive').mockImplementationOnce(async (key) => {
      expect(key).toBe(busy);
      expect(await original(earlier)).toBe(false);
      expect(run).not.toHaveBeenCalled();
      await lockStore.releaseLock(busy, 'other');
      return false;
    });
    await expect(withListPublishLocks([busy, earlier], run, 'op', 5_000)).resolves.toBe('published');
    expect(run).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(await original(earlier)).toBe(false);
    expect(await original(busy)).toBe(false);
  });

  it('times out the whole set without starting a provider mutation', async () => {
    await lockStore.acquireWithWait('list:z', { ownerToken: 'other' });
    const run = jest.fn();
    await expect(withListPublishLocks(['list:a', 'list:z'], run, 'op', 150)).rejects.toMatchObject({
      code: 'aborted', details: { code: 'SUBSPLASH_LOCK_BUSY', wait_ms: 150, locked_keys: ['list:z'] },
    });
    expect(run).not.toHaveBeenCalled();
    expect(await lockStore.isSubsplashLockActive('list:a')).toBe(false);
  });

  it('does not repeat a started mutation even if it throws the same contention code', async () => {
    const error = buildSubsplashLockBusyError({ lockedKeys: ['list:a'] });
    const run = jest.fn().mockRejectedValue(error);
    await expect(withListPublishLocks(['list:a'], run, 'op', 2_000)).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('releases its lock while another job in this process is trying to take it', async () => {
    for (let run = 0; run < 25; run++) {
      const lockKey = `list:release-race-${run}`;
      await lockStore.acquireWithWait(lockKey, { ownerToken: 'holder' });
      const next = lockStore.acquireWithWait(lockKey, { ownerToken: 'next', pollIntervalMs: 20 });
      await lockStore.releaseLock(lockKey, 'holder');
      await expect(next).resolves.toMatchObject({ ownerToken: 'next' });
      await expect(lockStore.releaseLock(lockKey, 'holder')).rejects.toThrow('ownership mismatch');
      expect(await lockStore.isSubsplashLockActive(lockKey)).toBe(true);
      await lockStore.releaseLock(lockKey, 'next');
      expect(await lockStore.isSubsplashLockActive(lockKey)).toBe(false);
    }
  });

  it('keeps renewing its lease while another job in this process is trying to take it', async () => {
    const lockKey = 'list:renew-race';
    await lockStore.acquireWithWait(lockKey, { ownerToken: 'holder', leaseTtlMs: 600 });
    const heartbeat = lockStore.startHeartbeat(lockKey, { ownerToken: 'holder', leaseTtlMs: 600, intervalMs: 50 });
    const rivals = Array.from({ length: 5 }, (_, i) =>
      lockStore.acquireWithWait(lockKey, { ownerToken: `rival-${i}`, waitTimeoutMs: 2_000, pollIntervalMs: 5 })
    );
    const results = await Promise.allSettled(rivals);
    expect(results.map((result) => result.status)).toEqual(rivals.map(() => 'rejected'));
    heartbeat.stop();
    await lockStore.releaseLock(lockKey, 'holder');
    expect(await lockStore.isSubsplashLockActive(lockKey)).toBe(false);
  });

  it('allows stale lock takeover after lease expiry', async () => {
    const lockKey = 'series:stale-takeover';
    await lockStore.acquireWithWait(lockKey, {
      ownerToken: 'owner-stale',
      leaseTtlMs: 250,
      pollIntervalMs: 25,
    });

    await new Promise((resolve) => setTimeout(resolve, 350));

    const reclaimed = await lockStore.acquireWithWait(lockKey, {
      ownerToken: 'owner-fresh',
      waitTimeoutMs: 2_000,
      pollIntervalMs: 25,
      leaseTtlMs: 1_000,
    });

    expect(reclaimed.ownerToken).toBe('owner-fresh');
    await lockStore.releaseLock(lockKey, 'owner-fresh');
  });

  it('never deletes the lock of a job that took over after the lease expired', async () => {
    // A second connection stands for a job in another process: this one can still hold the old value.
    const app = initializeApp({ ...firebaseAdmin.app().options }, 'other-process');
    const other = getDatabase(app);
    try {
      for (let run = 0; run < 25; run++) {
        const lockKey = `list:takeover-${run}`;
        const path = `subsplashLocks/${encodeURIComponent(lockKey)}`;
        const seen = database.ref(path);
        seen.on('value', () => undefined); // Keeps the old job's value cached here.
        await lockStore.acquireWithWait(lockKey, { ownerToken: 'expired', leaseTtlMs: 1 });
        await new Promise((resolve) => setTimeout(resolve, 5));
        const takeover = other.ref(path).transaction((current: { leaseExpiresAtMs: number } | null) =>
          current && current.leaseExpiresAtMs > Date.now()
            ? undefined
            : { lockKey, ownerToken: 'new', leaseExpiresAtMs: Date.now() + 60_000 }
        );
        // Half of the releases race the takeover; the rest come after it.
        if (run % 2) await takeover;
        const release = lockStore.releaseLock(lockKey, 'expired').then(
          () => 'released',
          (error: Error) => error.message
        );
        expect((await takeover).committed).toBe(true);
        const result = await release;
        if (run % 2) expect(result).toContain('ownership mismatch');
        expect((await other.ref(path).get()).val()).toMatchObject({ ownerToken: 'new' });
        // A third job here is refused even while this process still sees the old value. Do not ask
        // isSubsplashLockActive: it is only a hint, and may answer from that cached value.
        await expect(
          lockStore.acquireWithWait(lockKey, { ownerToken: 'rival', waitTimeoutMs: 0 })
        ).rejects.toMatchObject({ code: 'aborted' });
        seen.off();
      }
    } finally {
      await deleteApp(app);
    }
  });

  it('uses deterministic order for multi-lock acquisition', async () => {
    expect(sortLockKeys(['media-item:z', 'series:b', 'list:a', 'series:a'])).toEqual([
      'series:a',
      'series:b',
      'list:a',
      'media-item:z',
    ]);

    const acquireSpy = jest
      .spyOn(lockStore, 'acquireWithWait')
      .mockImplementation(async (lockKey, options: lockStore.AcquireWithWaitOptions = {}) => ({
        lockKey,
        ownerToken: options.ownerToken ?? 'ordered-owner',
        leaseTtlMs: options.leaseTtlMs ?? 1_000,
        acquiredAtMs: Date.now(),
      }));
    const heartbeatStop = jest.fn();
    jest.spyOn(lockStore, 'startHeartbeat').mockReturnValue({ stop: heartbeatStop });
    jest.spyOn(lockStore, 'releaseLock').mockResolvedValue(undefined);

    await withSubsplashLocks(['media-item:z', 'series:b', 'list:a', 'series:a'], async () => true, {
      ownerToken: 'ordered-owner',
    });

    expect(acquireSpy.mock.calls.map(([lockKey]) => lockKey)).toEqual([
      'series:a',
      'series:b',
      'list:a',
      'media-item:z',
    ]);
  });

  it('records release failures in dead-letter sink and still resolves', async () => {
    jest
      .spyOn(lockStore, 'acquireWithWait')
      .mockResolvedValue({
        lockKey: 'series:release-failure',
        ownerToken: 'owner-1',
        leaseTtlMs: 1_000,
        acquiredAtMs: Date.now(),
      });
    jest.spyOn(lockStore, 'startHeartbeat').mockReturnValue({ stop: jest.fn() });
    jest.spyOn(lockStore, 'releaseLock').mockRejectedValue(new Error('release failed'));
    const deadLetterSpy = jest
      .spyOn(releaseFailureSink, 'logLockReleaseFailure')
      .mockResolvedValue(undefined);

    await expect(
      withSubsplashLocks(['series:release-failure'], async () => 'done', { ownerToken: 'owner-1' })
    ).resolves.toBe('done');

    expect(deadLetterSpy).toHaveBeenCalledTimes(1);
  });
});
