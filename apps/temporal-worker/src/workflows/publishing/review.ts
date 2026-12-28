import { useStagingRouting } from '../routine-queue';
import {
  ActivityCancellationType,
  condition,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import type { DurableJobRef, PublishingEvidenceRef } from '@upperroom/contracts/temporal';
export const publishingEvidenceAvailable = defineSignal<[PublishingEvidenceRef]>('publishingEvidenceAvailable');
const compilation = proxyActivities<{
  compilePublishingCriticalRepairEvidence(
    ref: DurableJobRef
  ): Promise<{ state: 'ready' | 'pending' | 'unavailable'; progressed?: true }>;
}>({
  taskQueue: 'urm-controls',
  startToCloseTimeout: '1 minute',
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 5 },
});
export function receivePublishingEvidence(ref: DurableJobRef): () => number {
  let version = 0;
  const seen = new Set<string>();
  setHandler(publishingEvidenceAvailable, (payload) => {
    if (
      !payload ||
      payload.projectId !== ref.projectId ||
      payload.jobId !== ref.jobId ||
      !Number.isSafeInteger(payload.generation) ||
      payload.generation < 1 ||
      !/^[a-f0-9]{64}$/.test(payload.sessionId) ||
      !/^[a-f0-9]{64}$/.test(payload.factId)
    )
      return;
    if (seen.has(payload.factId)) return;
    seen.add(payload.factId);
    if (seen.size > 128) seen.delete(seen.values().next().value!);
    version++;
  });
  return () => version;
}
/** Evidence can wake this private compiler; it cannot return control to a desired mutation. */
export async function awaitPublishingReview(
  ref: DurableJobRef,
  options: { resumed(): boolean; evidenceVersion(): number; rotate(): Promise<never> }
): Promise<void> {
  const adaptive = useStagingRouting(ref.projectId, 'staging-review-wake-v1');
  let previous: string | undefined;
  let quietHours = 1;
  let pages = 0;
  while (!options.resumed()) {
    if (pages >= 100 || workflowInfo().continueAsNewSuggested || workflowInfo().targetWorkerDeploymentVersionChanged)
      return options.rotate();
    const evidence = options.evidenceVersion();
    let result: { state: 'ready' | 'pending' | 'unavailable'; progressed?: true };
    try {
      result = await compilation.compilePublishingCriticalRepairEvidence(ref);
    } catch (error) {
      if (isCancellation(error)) throw error;
      const cause = (error as { cause?: { type?: string; nonRetryable?: boolean } })?.cause;
      if (
        cause?.type !== 'PERMISSION_CHANGED' ||
        cause.nonRetryable !== true ||
        !patched('publishing-review-authority-backoff-v1')
      ) {
        await sleep('30 seconds');
        pages++;
        continue;
      }
      // Redelivering the same frozen proof cannot restore authority. Wait for
      // evidence or explicit resume, retaining the normal missed-signal timer.
      // Never retry the mutation or convert this refusal into an approval.
      result = { state: 'unavailable' };
    }
    pages++;
    if (pages >= 100 || workflowInfo().continueAsNewSuggested || workflowInfo().targetWorkerDeploymentVersionChanged)
      return options.rotate();
    if (result.state === 'pending') {
      previous = undefined;
      // A successful bounded metadata page has made progress. Scheduling the
      // next control activity yields to the queue without delaying review for
      // every compiler phase. Failures retain the backoff above; the page bound
      // and continuation preserve finite history.
      if (result.progressed !== true) await sleep('30 seconds');
      continue;
    }
    // Durable source signals provide the normal wake-up. A sparse fallback repairs
    // a missed historical notification without continuously polling unknown RPCs.
    const changed = () => options.resumed() || options.evidenceVersion() > evidence;
    if (!adaptive) {
      await condition(changed, '1 hour');
      continue;
    }
    // A settled result needs new evidence or explicit approval. Keep a bounded
    // reconciliation timer for missed signals. A real notification always wins.
    const key = result.state + '/' + evidence;
    quietHours = key === previous ? Math.min(24, quietHours * 2) : 1;
    previous = key;
    await condition(
      () => changed() || workflowInfo().targetWorkerDeploymentVersionChanged || workflowInfo().continueAsNewSuggested,
      quietHours * 60 * 60 * 1000
    );
  }
}
