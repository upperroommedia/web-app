import { routineQueue, useStagingRouting } from '../routine-queue';
import { ApplicationFailure, ActivityFailure } from '@temporalio/common';
import {
  ActivityCancellationType,
  CancellationScope,
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  getExternalWorkflowHandle,
  isCancellation,
  makeContinueAsNewFunc,
  proxyActivities,
  patched,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import {
  MEDIA_ARCHIVE_RETRY_DELAYS,
  type MediaArchiveWait,
  type MediaActivities,
  type MediaJobRef,
  type MediaOutcome,
} from '../../../../process-audio/src/temporal/types';

export const mediaRequest = defineSignal<[MediaJobRef]>('media.request');
export const mediaCancel = defineSignal<[string]>('media.cancel');
export const mediaAuthRecovered = defineSignal<[string]>('media.authRecovered');
export const mediaCompleted = defineSignal<[Pick<MediaJobRef, 'jobId' | 'projectId'>]>('media.completed');
export const mediaState = defineQuery<{ current: MediaJobRef | null; desired: MediaJobRef; phase: string }>(
  'media.state'
);

type Resume = {
  authAttempts: number;
  archiveAttempts: number;
  recoveryGeneration: string | null;
  verifiedRecoveryGeneration?: string | null;
  archiveDueAt?: number;
  archiveScheduledAt?: number;
};
export interface MediaCoordinatorInput {
  initial: MediaJobRef;
  mediaTaskQueue: string;
  controlTaskQueue?: string;
  resume?: Resume;
}
const ARCHIVE_DELAYS = MEDIA_ARCHIVE_RETRY_DELAYS;

/** Per-sermon serialization, durable waits and latest-request coalescing. No source data enters history. */
export async function SermonAudioCoordinator(input: MediaCoordinatorInput): Promise<void> {
  const archiveProtocol = patched('media-archive-resume-v1');
  const authenticationProtocol = patched('media-host-authentication-resume-v1');
  const operations = proxyActivities<
    Pick<MediaActivities, 'acquireMedia' | 'mergeMedia' | 'recoverMediaAuthentication'>
  >({
    taskQueue: input.mediaTaskQueue,
    startToCloseTimeout: '2 hours',
    scheduleToCloseTimeout: '12 hours',
    heartbeatTimeout: '1 minute',
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: '5 seconds', maximumInterval: '5 minutes', maximumAttempts: 5 },
  });
  const projections = proxyActivities<
    Pick<
      MediaActivities,
      | 'prepareMedia'
      | 'publishMedia'
      | 'projectMediaWaiting'
      | 'projectMediaFailure'
      | 'cleanupMedia'
      | 'readMediaObservers'
    >
  >({
    taskQueue:
      input.controlTaskQueue ??
      (input.mediaTaskQueue === 'urm-media' ? routineQueue(input.initial.projectId, 'urm-media') : 'urm-controls'),
    startToCloseTimeout: '3 minutes',
    scheduleToCloseTimeout: '30 minutes',
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: '5 seconds', maximumInterval: '1 minute', maximumAttempts: 10 },
  });
  // Signal-With-Start handles later edits. Close before the scale-down window
  // so an idle coordinator does not need a new instance just to expire.
  const idleTimeout = useStagingRouting(input.initial.projectId, 'staging-audio-idle-v1') ? '30 seconds' : '10 minutes';
  let desired = input.initial;
  let current: MediaJobRef | null = null;
  let phase = 'queued';
  let recoveryGeneration = authenticationProtocol
    ? input.resume?.verifiedRecoveryGeneration ?? null
    : input.resume?.recoveryGeneration ?? null;
  let recoveryWake = 0;
  let cancellationJob: string | null = null;
  let activeScope: CancellationScope | undefined;
  let completedRevision = 0;
  let processedCount = 0;
  setHandler(mediaRequest, (ref) => {
    if (ref.sermonId !== desired.sermonId || ref.revision <= desired.revision) return;
    desired = ref;
    if (current && ref.revision > current.revision) activeScope?.cancel();
  });
  setHandler(mediaCancel, (jobId) => {
    if (jobId !== desired.jobId && jobId !== current?.jobId) return;
    cancellationJob = jobId;
    if (jobId === current?.jobId) activeScope?.cancel();
  });
  setHandler(mediaAuthRecovered, (generation) => {
    if (authenticationProtocol) recoveryWake += 1;
    else recoveryGeneration = generation;
  });
  setHandler(mediaState, () => ({ current, desired, phase }));

  const superseded = (ref: MediaJobRef) => desired.revision > ref.revision;
  while (true) {
    if (!(await condition(() => desired.revision > completedRevision, idleTimeout))) {
      await condition(allHandlersFinished);
      if (desired.revision <= completedRevision) return;
    }
    current = desired;
    const ref = current;
    let authAttempts = input.resume && processedCount === 0 ? input.resume.authAttempts : 0;
    let archiveAttempts = input.resume && processedCount === 0 ? input.resume.archiveAttempts : 0;
    let waitCycles = 0;
    let hostBound = false;
    let archiveDueAt = input.resume && processedCount === 0 ? input.resume.archiveDueAt : undefined;
    let archiveScheduledAt = input.resume && processedCount === 0 ? input.resume.archiveScheduledAt : undefined;
    let continuation: Resume | undefined;
    // A recovery signal is only a wake hint. Only the actual recovery Activity
    // result may supply this argument for the next scheduled acquisition.
    let authenticatedGeneration: string | undefined;
    const resume = () => ({
      authAttempts,
      archiveAttempts,
      recoveryGeneration,
      ...(authenticationProtocol ? { verifiedRecoveryGeneration: recoveryGeneration } : {}),
      ...(archiveDueAt ? { archiveDueAt } : {}),
      ...(archiveScheduledAt !== undefined ? { archiveScheduledAt } : {}),
    });
    activeScope = new CancellationScope();
    try {
      await activeScope.run(async () => {
        const obsolete = async (outcome?: MediaOutcome) => {
          if (outcome?.kind === 'completed') return;
          await projections.projectMediaFailure(
            ref,
            outcome?.kind === 'cancelled' ? 'CANCELLED' : outcome?.kind === 'deleted' ? 'SERMON_DELETED' : 'SUPERSEDED'
          );
        };
        if (cancellationJob === ref.jobId) {
          await projections.projectMediaFailure(ref, 'CANCELLED');
          return;
        }
        phase = 'preparing';
        let outcome: MediaOutcome = await projections.prepareMedia(ref);
        if (outcome.kind !== 'ready') {
          await obsolete(outcome);
          return;
        }
        if (!hostBound && workflowInfo().targetWorkerDeploymentVersionChanged) {
          continuation = resume();
          return;
        }
        while (true) {
          if (superseded(ref)) {
            await obsolete();
            return;
          }
          while (archiveDueAt && Date.now() < archiveDueAt) {
            phase = 'waiting_archive';
            await condition(
              () => superseded(ref) || (!hostBound && workflowInfo().targetWorkerDeploymentVersionChanged),
              Math.min(5 * 60_000, archiveDueAt - Date.now())
            );
            if (superseded(ref)) {
              await obsolete();
              return;
            }
            if (!hostBound && workflowInfo().targetWorkerDeploymentVersionChanged) {
              continuation = resume();
              return;
            }
          }
          const archiveResume: MediaArchiveWait | undefined =
            archiveProtocol && archiveDueAt !== undefined && archiveScheduledAt !== undefined
              ? { attempt: archiveAttempts, scheduledAt: archiveScheduledAt, dueAt: archiveDueAt }
              : undefined;
          phase = 'acquiring';
          try {
            outcome =
              authenticationProtocol && authenticatedGeneration !== undefined
                ? await operations.acquireMedia(ref, archiveResume, authenticatedGeneration)
                : archiveResume
                ? await operations.acquireMedia(ref, archiveResume)
                : await operations.acquireMedia(ref);
          } catch (error) {
            // This signal can only be emitted before a native reservation. Never
            // repeat an ambiguous dispatch or use a timer to bypass admission.
            if (
              hostBound ||
              !(error instanceof ActivityFailure) ||
              !(error.cause instanceof ApplicationFailure) ||
              error.cause.type !== 'MOSES_RENDER_OFFLINE' ||
              !patched('media-wait-for-moses-v1')
            )
              throw error;
            phase = 'waiting_moses';
            await condition(() => superseded(ref) || workflowInfo().targetWorkerDeploymentVersionChanged, '5 minutes');
            if (superseded(ref)) {
              await obsolete();
              return;
            }
            if (
              ++waitCycles >= 100 ||
              workflowInfo().continueAsNewSuggested ||
              workflowInfo().targetWorkerDeploymentVersionChanged
            ) {
              continuation = resume();
              return;
            }
            continue;
          }
          archiveDueAt = undefined;
          archiveScheduledAt = undefined;
          authenticatedGeneration = undefined;
          // The durable native episode binds recovery to this workflow run.
          // Only remote Activity results carry this field in recorded history.
          if ('hostBound' in outcome && outcome.hostBound) hostBound = true;
          if (outcome.kind === 'ready') break;
          if (outcome.kind === 'completed') return;
          if (outcome.kind === 'superseded' || outcome.kind === 'deleted' || outcome.kind === 'cancelled') {
            await obsolete(outcome);
            return;
          }
          if (outcome.kind === 'restricted') {
            await projections.projectMediaFailure(ref, 'YOUTUBE_ACCOUNT_ACCESS_DENIED');
            return;
          }
          if (outcome.kind === 'waiting_archive') {
            archiveAttempts += 1;
            if (archiveAttempts > 12) {
              await projections.projectMediaFailure(ref, 'YOUTUBE_ARCHIVE_RETRY_EXHAUSTED');
              return;
            }
            phase = 'waiting_archive';
            if (archiveProtocol) {
              archiveScheduledAt = Date.now();
              archiveDueAt =
                archiveScheduledAt + ARCHIVE_DELAYS[Math.min(archiveAttempts - 1, ARCHIVE_DELAYS.length - 1)];
              await projections.projectMediaWaiting(ref, 'archive', archiveAttempts, {
                attempt: archiveAttempts,
                scheduledAt: archiveScheduledAt,
                dueAt: archiveDueAt,
              });
            } else {
              await projections.projectMediaWaiting(ref, 'archive', archiveAttempts);
              archiveDueAt = Date.now() + ARCHIVE_DELAYS[Math.min(archiveAttempts - 1, ARCHIVE_DELAYS.length - 1)];
            }
            continue;
          }
          phase = 'waiting_auth';
          let observedWake = recoveryWake;
          await projections.projectMediaWaiting(ref, 'authentication', authAttempts);
          let observedGeneration = recoveryGeneration;
          while (true) {
            if (superseded(ref)) {
              await obsolete();
              return;
            }
            await condition(
              () =>
                superseded(ref) ||
                (authenticationProtocol ? recoveryWake !== observedWake : recoveryGeneration !== observedGeneration),
              '5 minutes'
            );
            if (superseded(ref)) {
              await obsolete();
              return;
            }
            const recovery = await operations.recoverMediaAuthentication(ref);
            if (
              recovery.ready &&
              recovery.generation &&
              recovery.generation !== (authenticationProtocol ? recoveryGeneration : observedGeneration)
            ) {
              recoveryGeneration = recovery.generation;
              if (authenticationProtocol) authenticatedGeneration = recovery.generation;
              authAttempts += 1;
              if (authAttempts > 6) {
                await projections.projectMediaFailure(ref, 'YOUTUBE_AUTH_RETRY_EXHAUSTED');
                return;
              }
              break;
            }
            waitCycles += 1;
            observedGeneration = recoveryGeneration;
            observedWake = recoveryWake;
            if (hostBound && waitCycles >= 72) {
              await projections.projectMediaFailure(ref, 'YOUTUBE_AUTH_RETRY_EXHAUSTED');
              return;
            }
            if (
              !hostBound &&
              (waitCycles >= 100 ||
                workflowInfo().continueAsNewSuggested ||
                workflowInfo().targetWorkerDeploymentVersionChanged)
            ) {
              continuation = resume();
              return;
            }
          }
        }
        if (superseded(ref)) {
          await obsolete();
          return;
        }
        if (!hostBound && workflowInfo().targetWorkerDeploymentVersionChanged) {
          continuation = resume();
          return;
        }
        phase = 'merging';
        const merged = await operations.mergeMedia(ref);
        if (merged.kind !== 'ready') {
          await obsolete(merged);
          return;
        }
        if (superseded(ref)) {
          await obsolete();
          return;
        }
        if (!hostBound && workflowInfo().targetWorkerDeploymentVersionChanged) {
          continuation = resume();
          return;
        }
        phase = 'publishing';
        const published = await projections.publishMedia(ref);
        if (published.kind !== 'ready') await obsolete(published);
      });
    } catch (error) {
      await CancellationScope.nonCancellable(async () => {
        await projections.projectMediaFailure(
          ref,
          isCancellation(error) && superseded(ref)
            ? 'SUPERSEDED'
            : isCancellation(error)
            ? 'CANCELLED'
            : 'MEDIA_PROCESSING_FAILED'
        );
      });
      if (isCancellation(error) && cancellationJob !== ref.jobId && !superseded(ref)) throw error;
    } finally {
      await CancellationScope.nonCancellable(async () => {
        await projections.cleanupMedia(ref);
        // Observer registration followed by a status read covers the late-registration race.
        if (!continuation)
          for (const observer of await projections.readMediaObservers(ref)) {
            try {
              await getExternalWorkflowHandle(observer).signal(mediaCompleted, {
                jobId: ref.jobId,
                projectId: ref.projectId,
              });
            } catch {
              /* Closed observers reconcile from the persisted terminal projection. */
            }
          }
      });
      activeScope = undefined;
    }
    if (continuation) {
      const rotate = workflowInfo().targetWorkerDeploymentVersionChanged
        ? makeContinueAsNewFunc<typeof SermonAudioCoordinator>({ initialVersioningBehavior: 'AUTO_UPGRADE' })
        : continueAsNew<typeof SermonAudioCoordinator>;
      await condition(allHandlersFinished);
      await rotate({
        initial: desired,
        mediaTaskQueue: input.mediaTaskQueue,
        ...(input.controlTaskQueue ? { controlTaskQueue: input.controlTaskQueue } : {}),
        ...(desired.jobId === ref.jobId ? { resume: continuation } : {}),
      });
    }
    completedRevision = ref.revision;
    processedCount += 1;
    current = null;
    phase = 'idle';
    // Continue with the current ref as already completed, so restart cannot redo a completed request.
    if (
      processedCount >= 50 ||
      workflowInfo().continueAsNewSuggested ||
      workflowInfo().targetWorkerDeploymentVersionChanged
    ) {
      await condition(allHandlersFinished);
      if (desired.revision > completedRevision) {
        const rotate = workflowInfo().targetWorkerDeploymentVersionChanged
          ? makeContinueAsNewFunc<typeof SermonAudioCoordinator>({ initialVersioningBehavior: 'AUTO_UPGRADE' })
          : continueAsNew<typeof SermonAudioCoordinator>;
        await rotate({
          initial: desired,
          mediaTaskQueue: input.mediaTaskQueue,
          ...(input.controlTaskQueue ? { controlTaskQueue: input.controlTaskQueue } : {}),
        });
      }
      // Idle coordinator can close; signalWithStart starts the next revision without losing ingress.
      return;
    }
  }
}

interface AwaitMediaInput {
  ref: MediaJobRef;
  mediaTaskQueue: string;
  controlTaskQueue?: string;
  observerTaskQueue?: 'urm-orchestration';
  nextCheckMs?: number;
}
type MediaCompletion = { kind: 'succeeded' | 'failed' | 'cancelled' | 'superseded' };

/** Delete waits for actual native shutdown before provider/source cleanup is allowed. */
export async function DrainSermonAudio(input: AwaitMediaInput): Promise<MediaCompletion> {
  const cancellation = proxyActivities<Pick<MediaActivities, 'requestMediaCancellation'>>({
    taskQueue: input.controlTaskQueue ?? 'urm-controls',
    startToCloseTimeout: '1 minute',
    scheduleToCloseTimeout: '30 minutes',
    retry: { initialInterval: '5 seconds', maximumInterval: '1 minute' },
  });
  await cancellation.requestMediaCancellation(input.ref);
  try {
    await getExternalWorkflowHandle(`audio:${input.ref.projectId}:${input.ref.sermonId}`).signal(
      mediaCancel,
      input.ref.jobId
    );
  } catch {
    /* A pending outbox observes the persisted cancellation before any native work begins. */
  }
  return AwaitSermonAudio(input);
}

/** A bounded dependency execution observes the sole coordinator; it never starts a second processor. */
export async function AwaitSermonAudio(input: AwaitMediaInput): Promise<MediaCompletion> {
  const controls = proxyActivities<
    Pick<MediaActivities, 'registerMediaObserver' | 'readMediaCompletion' | 'requestMediaCancellation'>
  >({
    taskQueue: input.controlTaskQueue ?? 'urm-controls',
    startToCloseTimeout: '1 minute',
    scheduleToCloseTimeout: '30 minutes',
    retry: { initialInterval: '5 seconds', maximumInterval: '1 minute' },
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  });
  const observations =
    input.observerTaskQueue && input.ref.projectId === 'urm-app-staging'
      ? proxyActivities<Pick<MediaActivities, 'registerMediaObserver' | 'readMediaCompletion'>>({
          taskQueue: input.observerTaskQueue,
          startToCloseTimeout: '1 minute',
          scheduleToCloseTimeout: '30 minutes',
          retry: { initialInterval: '5 seconds', maximumInterval: '1 minute' },
          cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
        })
      : controls;
  let notified = false;
  let phase = 'registering';
  setHandler(defineQuery<string>('media.dependencyState'), () => phase);
  let nextCheckMs = input.nextCheckMs ?? 1000;
  setHandler(mediaCompleted, (ref) => {
    if (ref.jobId === input.ref.jobId && ref.projectId === input.ref.projectId) notified = true;
  });
  try {
    await observations.registerMediaObserver(input.ref, workflowInfo().workflowId);
    for (let checks = 0; ; checks++) {
      const completion = await observations.readMediaCompletion(input.ref);
      if (completion.kind !== 'pending') return { kind: completion.kind };
      phase = 'waiting';
      await condition(() => notified, nextCheckMs);
      notified = false;
      nextCheckMs = Math.min(5 * 60_000, nextCheckMs * 2);
      if (
        checks >= 200 ||
        workflowInfo().continueAsNewSuggested ||
        workflowInfo().targetWorkerDeploymentVersionChanged
      ) {
        await condition(allHandlersFinished);
        const rotate = workflowInfo().targetWorkerDeploymentVersionChanged
          ? makeContinueAsNewFunc<typeof AwaitSermonAudio>({ initialVersioningBehavior: 'AUTO_UPGRADE' })
          : continueAsNew<typeof AwaitSermonAudio>;
        await rotate({ ...input, nextCheckMs });
      }
    }
  } catch (error) {
    if (!isCancellation(error)) throw error;
    phase = 'cancelling';
    // Cancellation acknowledgement to the parent is delayed until native work has stopped and settled.
    await CancellationScope.nonCancellable(async () => {
      await controls.requestMediaCancellation(input.ref);
      try {
        await getExternalWorkflowHandle(`audio:${input.ref.projectId}:${input.ref.sermonId}`).signal(
          mediaCancel,
          input.ref.jobId
        );
      } catch {
        /* Reconcile completed/coordinator-restarted work from the persisted status. */
      }
      while ((await controls.readMediaCompletion(input.ref)).kind === 'pending') {
        await condition(() => notified, '30 seconds');
        notified = false;
      }
    });
    throw error;
  }
}

export { MediaArtifactCleanup } from './retention';
