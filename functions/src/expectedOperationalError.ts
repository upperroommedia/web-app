import { isTrustedScriptedSandboxFault } from './providerSandbox/scriptedFailure';
import { SUBSPLASH_LOCK_BUSY_CODE } from './locks/lockTypes';

/** A membership change waits for the publish that owns its list. The trigger retries it. */
export const MEMBERSHIP_SYNC_DEFERRED_CODE = 'MEMBERSHIP_SYNC_DEFERRED';
export const SUBSPLASH_SERIES_OWNERSHIP_MISMATCH_CODE = 'SUBSPLASH_SERIES_OWNERSHIP_MISMATCH';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isExpectedOperationalError = (error: unknown): boolean => {
  if (isTrustedScriptedSandboxFault(error)) return true;
  if (!isRecord(error) || !isRecord(error.details)) {
    return false;
  }

  return (
    (error.code === 'aborted' &&
      (error.details.code === SUBSPLASH_LOCK_BUSY_CODE || error.details.code === MEMBERSHIP_SYNC_DEFERRED_CODE)) ||
    (error.code === 'failed-precondition' && error.details.code === SUBSPLASH_SERIES_OWNERSHIP_MISMATCH_CODE)
  );
};
