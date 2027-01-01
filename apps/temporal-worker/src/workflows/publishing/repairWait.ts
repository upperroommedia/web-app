/** Without a refusal, a pending result follows a committed write. The pause leaves room for publishes
 * that use the same provider account. After a refused read, wait at least as long as the provider
 * asked, and longer each time in a row. */
export const repairWaitMs = (retryAfterMs = 0, refusals: number): number =>
  refusals ? Math.max(Math.min(retryAfterMs, 3_600_000), Math.min(10_000 * 2 ** (refusals - 1), 300_000)) : 5_000;
/** Reads refused in a row before this attempt, and how long the repair has waited for them. */
export interface RefusedReads {
  refusals: number;
  waitedMs: number;
}
