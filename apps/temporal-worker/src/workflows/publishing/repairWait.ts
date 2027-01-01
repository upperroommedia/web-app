/** Without a refusal, a pending result follows a committed write. The pause leaves room for publishes
 * that use the same provider account. After refused reads in a row, wait 10 seconds, then twice as long
 * each time up to 5 minutes, or as long as the provider asked, up to an hour. */
export const repairWaitMs = (retryAfterMs = 0, refusals: number): number =>
  refusals ? Math.max(Math.min(retryAfterMs, 3_600_000), Math.min(10_000 * 2 ** (refusals - 1), 300_000)) : 5_000;
/** Reads refused in a row before this attempt, and how long the repair has waited for them. */
export interface RefusedReads {
  refusals: number;
  waitedMs: number;
}

/** Wait before asking a silent provider again: at least as long as it asked, otherwise 5 seconds and
 * twice as long each time, up to 5 minutes. Undefined when the time is up or it asked for longer. */
export function providerWaitMs(retryAfterMs: number, earlierWaits: number, remainingMs: number): number | undefined {
  if (remainingMs <= 0 || retryAfterMs > remainingMs) return undefined;
  return Math.min(remainingMs, Math.max(retryAfterMs, Math.min(5_000 * 2 ** earlierWaits, 300_000)));
}
