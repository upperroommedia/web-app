import { HttpsError } from 'firebase-functions/v2/https';
import { buildSubsplashLockBusyError } from './contentionError';
import { SUBSPLASH_LOCK_BUSY_CODE, type SubsplashLockBusyDetails } from './lockTypes';
import { isSubsplashLockActive } from './subsplashLockStore';
import { withSubsplashLocks } from './withSubsplashLocks';

// A single large Latest list can take nearly a minute. Share one deadline
// across the set and never retain unrelated leases while waiting for it.
export async function withListPublishLocks<T>(
  lockKeys: string[],
  run: () => Promise<T>,
  operationKey?: string,
  waitMs = 75_000
): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let entered = false;
    try {
      return await withSubsplashLocks(lockKeys, () => {
        entered = true;
        return run();
      }, { waitTimeoutMs: 0, operationKey });
    } catch (error) {
      // Only retry acquisition. Once the callback starts, a thrown error
      // cannot tell us which external requests have already taken effect.
      if (entered || !(error instanceof HttpsError) || error.code !== 'aborted') throw error;
      const details = error.details as Partial<SubsplashLockBusyDetails> | undefined;
      const key = details?.locked_keys?.[0];
      if (details?.code !== SUBSPLASH_LOCK_BUSY_CODE || !key || !lockKeys.includes(key)) throw error;
      // withSubsplashLocks has already stopped the heartbeats and unwound
      // the partial set. Poll only the contested key, then reacquire in order.
      let delay = 250;
      do {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw buildSubsplashLockBusyError({ lockedKeys: [key], waitMs });
        const pause = Math.min(remaining, delay + Math.floor(Math.random() * 200));
        await new Promise((resolve) => setTimeout(resolve, pause));
        delay = Math.min(1_000, delay * 2);
      } while (await isSubsplashLockActive(key));
      if (Date.now() >= deadline) throw buildSubsplashLockBusyError({ lockedKeys: [key], waitMs });
    }
  }
}
