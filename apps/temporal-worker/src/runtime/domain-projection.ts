import { providerWaitText, type DurableJob } from '@upperroom/contracts/temporal';
import type { DurableJobPatch } from '@upperroom/orchestration/job-store';
export interface DomainStepResult {
  state: string;
  code?: string;
  receiptId?: string;
  acknowledgementId?: string;
  blockingJobId?: string;
  mutationSessionId?: string;
  result?: Record<string, unknown>;
  cancelOnly?: boolean;
  waitForProvider?: { provider: 'subsplash' | 'soundcloud' };
}
export const isRetryingDomainStep = (code?: string): boolean =>
  [
    'PUBLISHING_AUDIO_PROCESSING',
    'PUBLISHING_TAG_READBACK_PENDING',
    'PUBLISHING_TRANSIENT',
    'PUBLISHING_PROVIDER_ALLOCATION_PENDING',
    'PUBLISHING_LIST_RESOURCE_BUSY',
    'PUBLISHING_DELETION_SETTLEMENT_PENDING',
  ].includes(code ?? '');
/** A source-certified stop finishes recovery, without claiming the desired deletion completed. */
export function createStoppedRepairProjection(
  job: Pick<DurableJob, 'revision' | 'result' | 'steps'>,
  result: { state: string; mode?: string; providerEffects?: string; contentPreserved?: boolean },
  now: number
): DurableJobPatch | undefined {
  if (
    result.state !== 'completed' ||
    result.mode !== 'partial_stop' ||
    result.contentPreserved !== true ||
    !['not_started', 'partial'].includes(result.providerEffects ?? '')
  )
    return;
  return {
    expectedRevision: job.revision,
    state: 'cancel_requested',
    actions: [],
    attention: undefined,
    error: undefined,
    result: {
      ...job.result,
      resolutionPurpose: 'cleanup',
      mode: 'partial_stop',
      providerEffects: result.providerEffects!,
      contentPreserved: true,
    },
    steps: job.steps
      .filter((step) => step.id !== 'cleanup' && !['succeeded', 'cancelled', 'superseded'].includes(step.state))
      .map((step) => {
        const { error, nextRetryAt, ...prior } = step;
        return { ...prior, state: 'cancelled' as const, finishedAt: now };
      }),
  };
}
/** The job's result without the task that used to block it, when it names one. */
function withoutBlockingJob(result: DurableJob['result']): Pick<DurableJobPatch, 'result'> {
  if (!result || !('blockingJobId' in result)) return {};
  const { blockingJobId, ...rest } = result;
  return { result: rest };
}
/** Reviewed cancellation remains live until external changes are confirmed and cleaned. */
export function createDomainAttentionProjection(
  job: Pick<DurableJob, 'kind'> & Partial<Pick<DurableJob, 'state' | 'attention' | 'actions' | 'error' | 'result'>>,
  id: string,
  result: DomainStepResult
): DurableJobPatch {
  // A busy list names its holder only when that task needs review. Show it now
  // rather than after an hour of retries, which continue in the background.
  const listDependency =
    id === 'lists' &&
    (result.code === 'PUBLISHING_LIST_RESOURCE_REVIEW_REQUIRED' ||
      (result.code === 'PUBLISHING_LIST_RESOURCE_BUSY' && result.blockingJobId !== undefined));
  const temporary = isRetryingDomainStep(result.code) && !listDependency;
  const listDependencyMessage = 'Another publishing task still holds these lists. Review that task before continuing.';
  const blockedByJob =
    result.blockingJobId && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(result.blockingJobId)
      ? { blockingJobId: result.blockingJobId }
      : {};
  const allocationReview = result.code === 'PUBLISHING_PROVIDER_ALLOCATION_REVIEW_REQUIRED';
  const mutableUnresolved = [
    'PROVIDER_MUTATION_UNRESOLVED',
    'PUBLISHING_CANCEL_MUTATION_REVIEW_REQUIRED',
    'PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED',
  ].includes(result.code ?? '');
  const metadataDestinationsChanged = result.code === 'PUBLISHING_METADATA_DESTINATIONS_CHANGED';
  const allocationSourceChanged = result.code === 'PUBLISHING_ALLOCATION_SOURCE_CHANGED';
  const sourceFrozen = result.code === 'PUBLISHING_SOURCE_CLAIMS_FROZEN';
  const listChangedUnsent = result.code === 'PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT';
  const graphChangedUnsent = listChangedUnsent || result.code === 'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT';
  const graphChangedMessage = listChangedUnsent
    ? 'A selected list changed before its update was sent. Confirmed list publications remain in place. Review list status before publishing the remaining lists.'
    : 'The destination changed before any request was sent. Refresh it and submit a new task.';
  const waitingFor = temporary ? result.waitForProvider?.provider : undefined;
  const quarantinedResult = result.code === 'PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED';
  const mutationResult =
    result.mutationSessionId && /^[a-f0-9]{64}$/.test(result.mutationSessionId)
      ? { mutationSessionId: result.mutationSessionId }
      : {};
  const soundCloudReconnect = result.code === 'SOUNDCLOUD_RECONNECT_REQUIRED' && result.state === 'blocked';
  if (
    !result.cancelOnly &&
    job.state === 'needs_attention' &&
    (((temporary || listDependency) && job.attention?.stepId !== id) ||
      (soundCloudReconnect && job.attention?.kind === 'external_result_unknown'))
  ) {
    // A retry in another destination cannot hide an unresolved provider receipt.
    return {
      state: 'needs_attention',
      actions: job.actions ?? ['resolve', 'cancel'],
      attention: job.attention,
      ...(job.error ? { error: job.error } : {}),
      ...(job.result ? { result: job.result } : {}),
    };
  }
  const unknownAccountAccess = [
    'ACCOUNT_CLAIMS_RECONCILIATION_REQUIRED',
    'ACCOUNT_SESSIONS_RECONCILIATION_REQUIRED',
  ].includes(result.code ?? '');
  const account =
    job.kind.startsWith('invite.') || ['role.resolve', 'role.assign', 'speaker.resolve'].includes(job.kind);
  if (
    result.cancelOnly &&
    [
      'PUBLISHING_CANCEL_PROVIDER_FETCH_PENDING',
      'PUBLISHING_CANCEL_REFERENCE_PROOF_PENDING',
      'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING',
    ].includes(result.code ?? '')
  )
    return {
      state: 'cancel_requested',
      actions: [],
      attention: undefined,
      result: { resolutionPurpose: 'cleanup' },
      error: {
        code: result.code!,
        message:
          result.code === 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING'
            ? 'Confirmed destination changes are being applied to tracking.'
            : result.code === 'PUBLISHING_CANCEL_REFERENCE_PROOF_PENDING'
            ? 'Cancellation is waiting for protected resource references to be verified.'
            : 'Cancellation is waiting for the provider to finish fetching protected audio.',
        retryable: true,
      },
    };
  if (result.cancelOnly)
    return {
      state: 'cancel_requested',
      actions: mutableUnresolved || sourceFrozen ? [] : ['resolve'],
      result: {
        resolutionPurpose: 'cleanup',
        ...(result.receiptId ? { receiptId: result.receiptId } : {}),
        ...mutationResult,
      },
      attention: {
        kind: result.code === 'PUBLISHING_DRIFT' ? 'remote_drift' : 'external_result_unknown',
        stepId: id,
        ...(result.acknowledgementId && /^[a-f0-9]{64}$/.test(result.acknowledgementId)
          ? { acknowledgementId: result.acknowledgementId }
          : {}),
        ...(result.receiptId ? { receiptId: result.receiptId } : {}),
        message: quarantinedResult
          ? 'The destination response could not be safely recorded. Tracking needs review and cancellation remains pending.'
          : mutableUnresolved
          ? 'The original provider request may still arrive. Cancellation remains pending until its outcome is verified.'
          : 'Cancellation is waiting for confirmation and cleanup of external changes.',
      },
      error: {
        code: /^[A-Z0-9_]{1,100}$/.test(result.code ?? '') ? result.code! : 'CANCELLATION_REVIEW_REQUIRED',
        message: quarantinedResult
          ? 'The destination response could not be safely recorded. Tracking needs review and cancellation remains pending.'
          : mutableUnresolved
          ? 'The original provider request may still arrive. Cancellation remains pending until its outcome is verified.'
          : 'Review the external result so cancellation cleanup can finish.',
        retryable: false,
      },
    };
  return {
    state: temporary ? 'retrying' : 'needs_attention',
    // The task holding the list no longer needs review.
    ...(temporary && job.attention?.kind === 'provider_dependency' ? { attention: undefined } : {}),
    actions:
      mutableUnresolved || sourceFrozen
        ? []
        : graphChangedUnsent || allocationSourceChanged || metadataDestinationsChanged
        ? ['cancel']
        : temporary || listDependency
        ? ['cancel']
        : account
        ? unknownAccountAccess || (result.receiptId && result.state === 'needs_review')
          ? ['resolve']
          : ['resume']
        : result.state === 'needs_review'
        ? ['resolve', 'cancel']
        : ['resume', 'cancel'],
    ...(!temporary
      ? {
          attention: {
            kind: listDependency
              ? 'provider_dependency'
              : graphChangedUnsent
              ? 'remote_drift'
              : unknownAccountAccess || allocationReview || mutableUnresolved || result.state === 'needs_review'
              ? 'external_result_unknown'
              : soundCloudReconnect
              ? 'reconnect_provider'
              : 'permission_changed',
            ...(soundCloudReconnect && { provider: 'soundcloud' as const }),
            stepId: id,
            ...(result.acknowledgementId && /^[a-f0-9]{64}$/.test(result.acknowledgementId)
              ? { acknowledgementId: result.acknowledgementId }
              : {}),
            ...(result.receiptId ? { receiptId: result.receiptId } : {}),
            message: listDependency
              ? listDependencyMessage
              : metadataDestinationsChanged
              ? 'The selected destinations changed during this task. Cancel it to review any original update, then refresh and submit a new task.'
              : allocationSourceChanged
              ? 'The source changed while its destination result was being prepared. Cancel this task to review its original result, then refresh and submit a new task.'
              : sourceFrozen
              ? 'This task is paused while its destination changes are reviewed.'
              : graphChangedUnsent
              ? graphChangedMessage
              : quarantinedResult
              ? 'The destination response could not be safely recorded. Tracking needs review before this task can continue.'
              : mutableUnresolved
              ? 'The original provider request may still arrive. Its outcome must be verified before this task can continue.'
              : allocationReview
              ? 'Review the earlier publishing task before this operation can continue.'
              : soundCloudReconnect
              ? 'Reconnect SoundCloud, then resume this task.'
              : 'This operation needs review before it can continue.',
          },
        }
      : {}),
    ...(result.receiptId || Object.keys(blockedByJob).length || Object.keys(mutationResult).length
      ? { result: { ...(result.receiptId ? { receiptId: result.receiptId } : {}), ...blockedByJob, ...mutationResult } }
      : withoutBlockingJob(job.result)),
    error: {
      ...(waitingFor && { provider: waitingFor }),
      code: waitingFor
        ? 'PUBLISHING_PROVIDER_WAITING'
        : /^[A-Z0-9_]{1,100}$/.test(result.code ?? '')
        ? result.code!
        : 'DOMAIN_REVIEW_REQUIRED',
      message: listDependency
        ? listDependencyMessage
        : metadataDestinationsChanged
        ? 'The selected destinations changed during this task. Cancel it to review any original update, then refresh and submit a new task.'
        : allocationSourceChanged
        ? 'The source changed while its destination result was being prepared. Cancel this task to review its original result, then refresh and submit a new task.'
        : sourceFrozen
        ? 'This task is paused while its destination changes are reviewed.'
        : graphChangedUnsent
        ? graphChangedMessage
        : quarantinedResult
        ? 'The destination response could not be safely recorded. Tracking needs review before this task can continue.'
        : mutableUnresolved
        ? 'The original provider request may still arrive. Its outcome must be verified before this task can continue.'
        : result.code === 'PUBLISHING_LIST_RESOURCE_BUSY'
        ? 'Waiting for another publishing task to release the selected lists.'
        : result.code === 'PUBLISHING_PROVIDER_ALLOCATION_PENDING'
        ? 'Waiting for another publishing task to finish or be reviewed.'
        : result.code === 'PUBLISHING_DELETION_SETTLEMENT_PENDING'
        ? 'Confirming deletion tracking before completing this task.'
        : waitingFor
        ? providerWaitText(waitingFor).detail
        : temporary
        ? 'This step is waiting to retry automatically.'
        : soundCloudReconnect
        ? 'Reconnect SoundCloud, then resume this task.'
        : 'Review is required before continuing.',
      retryable: temporary,
    },
  };
}
/** Clear only the confirmed step's attention; concurrent destination waits remain visible. */
export function createDomainSuccessProjection(
  job: Pick<DurableJob, 'kind' | 'state' | 'attention' | 'result' | 'revision'>,
  id: string,
  result: DomainStepResult
): DurableJobPatch | undefined {
  if (
    result.cancelOnly ||
    job.result?.resolutionPurpose === 'cleanup' ||
    !['needs_attention', 'reconciling'].includes(job.state) ||
    job.attention?.stepId !== id
  )
    return;
  const account =
    job.kind.startsWith('invite.') || ['role.resolve', 'role.assign', 'speaker.resolve'].includes(job.kind);
  return {
    state: 'running',
    expectedRevision: job.revision,
    actions: account ? [] : ['cancel'],
    ...withoutBlockingJob(job.result),
  };
}
