import type { CriticalRepairResult } from './criticalRepair';

/** The provider was too busy to answer a read, so nothing changed. Report the repair as still
 * pending: the workflow waits, then starts again with fresh reads. Any other error is rethrown. */
export function pauseAfterRefusedRead(error: unknown): CriticalRepairResult & { retryAfterMs: number } {
  const { response, config } = (error ?? {}) as {
    response?: { status?: number; headers?: Record<string, unknown> };
    config?: { method?: string };
  };
  if (![429, 503].includes(response?.status ?? 0) || (config?.method ?? 'get').toLowerCase() !== 'get') throw error;
  const header = String(response!.headers?.['retry-after'] ?? '').trim();
  const requested = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  const retryAfterMs = Number.isFinite(requested) ? Math.max(0, requested) : 0;
  console.warn(JSON.stringify({ event: 'repair_read_refused', status: response!.status, retryAfterMs }));
  return { state: 'blocked', code: 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING', retryAfterMs };
}
