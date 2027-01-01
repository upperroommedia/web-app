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
const STALLED_CHECKS = 10;
export const publishingEvidenceAvailable = defineSignal<[PublishingEvidenceRef]>('publishingEvidenceAvailable');
const compilation = proxyActivities<{
  compilePublishingCriticalRepairEvidence(
    ref: DurableJobRef,
    stalledChecks?: number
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
  let stalled = 0;
  // Checks that keep failing or never advance are reported by the next check, and slow down.
  const isStalled = () => stalled >= STALLED_CHECKS && patched('publishing-review-stalled-v1');
  const waitAfterStall = async (evidence: number) => {
    stalled++;
    if (isStalled()) await condition(() => options.resumed() || options.evidenceVersion() > evidence, '5 minutes');
    else await sleep('30 seconds');
  };
  while (!options.resumed()) {
    if (pages >= 100 || workflowInfo().continueAsNewSuggested || workflowInfo().targetWorkerDeploymentVersionChanged)
      return options.rotate();
    const evidence = options.evidenceVersion();
    let result: { state: 'ready' | 'pending' | 'unavailable'; progressed?: true };
    try {
      result = await (isStalled()
        ? compilation.compilePublishingCriticalRepairEvidence(ref, stalled)
        : compilation.compilePublishingCriticalRepairEvidence(ref));
    } catch (error) {
      if (isCancellation(error)) throw error;
      const cause = (error as { cause?: { type?: string; nonRetryable?: boolean } })?.cause;
      const settled =
        cause?.nonRetryable === true &&
        ((cause.type === 'PERMISSION_CHANGED' && patched('publishing-review-authority-backoff-v1')) ||
          (cause.type === 'OPERATION_INVALID' && patched('publishing-review-invalid-v1')));
      if (!settled) {
        await waitAfterStall(evidence);
        pages++;
        continue;
      }
      // Redelivering the same frozen proof cannot restore authority, and refused
      // data cannot become valid. Wait for evidence or explicit resume, retaining
      // the normal missed-signal timer.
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
      if (result.progressed !== true) await waitAfterStall(evidence);
      else stalled = 0;
      continue;
    }
    stalled = 0;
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
