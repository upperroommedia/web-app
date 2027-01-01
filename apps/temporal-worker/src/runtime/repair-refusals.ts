import { repairWaitMs, type RefusedReads } from '../workflows/publishing/repairWait';
import { reportWorkerFailure } from './observability';

const HOUR = 3_600_000;
/** How many reports are due once the repair has waited this long: one after half an hour, then hourly. */
const due = (waitedMs: number): number => Math.floor((waitedMs + HOUR / 2) / HOUR);

/** A repair whose reads stay refused only waits, and nobody would know. Counting the coming wait
 * means that a provider asking for a long pause is reported before it, not after it. */
export function reportLongRefusal(
  jobId: string,
  retryAfterMs: number,
  { refusals, waitedMs }: RefusedReads = { refusals: 0, waitedMs: 0 }
): void {
  try {
    if (due(waitedMs + repairWaitMs(retryAfterMs, refusals + 1)) <= due(waitedMs)) return;
    console.error(
      JSON.stringify({
        event: 'publishing_repair_stalled',
        severity: 'ERROR',
        jobId,
        refusedReads: refusals + 1,
        waitedMs,
      })
    );
    reportWorkerFailure('PUBLISHING_REPAIR_STALLED');
  } catch {
    // Reporting must never stop or delay the repair.
  }
}
