import { mediaDocuments } from '../../../process-audio/src/temporal/media-documents';
import { readSandboxListStopHandoff, requestSandboxListNativeCancellation } from './sandbox-list-stop-handoff';
import { beginClaimedPublishingStep } from './activity-step-start';
import { readAuthoritativeCriticalRepairStepIds } from '../../../../functions/src/temporal/publishing/criticalRepairStepAuthority';
import {
  validateSermonDeletionPartialStopRead,
  prepareSermonDeletionPartialStopUnclaimedReservation,
  validatePartialStopReservedCanonicalReference,
} from '../../../../functions/src/helpers/sermonDeletionPartialStop';
import {
  assertCriticalRepairCatalogClaimAllowed,
  validateCertifiedCriticalRepairOperation,
  validateCertifiedCriticalRepairDeletionPhase,
} from '../../../../functions/src/temporal/publishing/criticalRepairCatalog';
import { validateAcknowledgedRepairProviderRead } from '../../../../functions/src/temporal/publishing/criticalAcknowledgedRepair';
import {
  prepareProviderMutationSessionCommitFromClosedEvidence,
  providerMutationFingerprint,
  PROVIDER_MUTATION_SESSIONS,
  jobHoldsProviderItems,
} from '../../../../functions/src/temporal/publishing/providerMutationGuard';
import {
  createDomainAttentionProjection,
  createDomainSuccessProjection,
  createStoppedRepairProjection,
  isRetryingDomainStep,
  type DomainStepResult,
} from './domain-projection';
import { reportLongRefusal } from './repair-refusals';
import type { RefusedReads } from '../workflows/publishing/repairWait';
import type { WorkerWitness } from './worker-witness';
import type { Client } from '@temporalio/client';
import { ActivityExecutionContext } from './execution';
import { createCriticalRepairAuthority } from './critical-repair';
import {
  repairPublishingCritical,
  publishingCriticalRepairDigest,
  loadValidatedPublishingCriticalRepairCertificate,
  preparePublishingCriticalRepair,
} from '../../../../functions/src/temporal/publishing/criticalRepair';
import { pauseAfterRefusedRead } from '../../../../functions/src/temporal/publishing/repairReadRefusal';
import { createHash } from 'node:crypto';
import { Context } from '@temporalio/activity';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { getFirebaseImagesBucket } from '@upperroom/shared/shared/firebaseProjectConfig';
import { Storage, type Bucket } from '@google-cloud/storage';
import { withProviderIndexedTransaction } from '@upperroom/orchestration/provider-transaction';
import { createDurableJobStore, durableEntityKey } from '@upperroom/orchestration/job-store';
import type { DurableJobRef, DurableJobStep } from '@upperroom/contracts/temporal';

import { createLifecycleActivities } from '../activities/lifecycle';

import { createActorAuthorization } from './authorization';

import {
  runCriticalPublishingRepair,
  type DurableCriticalPreparation,
} from '../../../../functions/src/temporal/publishing/durableOperationContext';
import { createProviderMutationRegistry } from './provider-mutations';
import { createPublishingEvidenceWakeup } from './evidence-wakeup';

import { createMutationSettlementProjection } from './mutation-settlement';
import { assertLiveProviderMutationProject } from './provider-isolation';
import { isSandboxProviderIntent } from '../../../../functions/src/providerSandbox/admission';
import { withSandboxRequestContext } from '../../../../functions/src/providerSandbox/http';
import {
  getProviderExecutionProfile,
  assertSandboxIntentProfile,
  assertMatchingSandboxProfile,
  assertSandboxCatalogReady,
  sandboxProfileDocumentPath,
} from '../../../../functions/src/providerSandbox/profile';
import { safeActivities, safeCancellation, type ActivityFailureProjection } from './safe-activities';

function once<T extends object>(create: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= create());
}

export function createRuntimeActivities(
  projectId: string,
  selectedQueues: readonly string[],
  client?: Pick<Client, 'workflow' | 'connection'>,
  witness?: WorkerWitness,
  diagnosticMedia?: { bucket: Bucket; operationId: string; releaseId: string }
) {
  if (firebaseAdmin.app().options.projectId !== projectId) throw new Error('Firebase runtime project mismatch');
  if (
    diagnosticMedia &&
    (projectId !== 'urm-app-staging' ||
      !witness?.cloudRunJob ||
      selectedQueues.length !== 1 ||
      selectedQueues[0] !== 'urm-media')
  )
    throw new Error('MEDIA_RECOVERY_STORAGE_BINDING_UNCONFIRMED');
  const db = firebaseAdmin.firestore();
  const executions = new ActivityExecutionContext(client, witness);
  const criticalRepair = createCriticalRepairAuthority({
    firestore: db,
    auth: firebaseAdmin.auth(),
    projectId,
    getExecution: executions.current,
    digest: publishingCriticalRepairDigest,
    loadValidatedCertificate: (ref, id, tx) => loadValidatedPublishingCriticalRepairCertificate(db, ref, id, tx),
    authorizeCertifiedDeletionInTransaction: async (tx, ref, certificate, operation, phase) => {
      if (
        !certificate.catalog ||
        certificate.operations.some(
          (op) => op.kind === 'publishing_zero_effects_stop' || op.kind === 'sermon_deletion_partial_stop'
        )
      )
        throw Object.assign(new Error('Certified deletion authority is unavailable'), { code: 'PERMISSION_CHANGED' });
      await validateCertifiedCriticalRepairDeletionPhase(
        tx,
        db,
        ref,
        certificate.catalog,
        operation as Parameters<typeof validateCertifiedCriticalRepairDeletionPhase>[4],
        phase
      );
    },
    authorizeDerivedOperation: async (ref, certificate, operation) => {
      if (certificate.operations.some((op) => op.kind === 'publishing_zero_effects_stop'))
        throw Object.assign(new Error('Stopped task cannot authorize a destination operation'), {
          code: 'PERMISSION_CHANGED',
        });
      const partialStop = certificate.operations.find((op) => op.kind === 'sermon_deletion_partial_stop');
      if (partialStop) {
        if (certificate.operations.length !== 1 || (operation as { kind?: unknown })?.kind !== 'provider_read')
          throw Object.assign(new Error('Stopped task cannot authorize a destination mutation'), {
            code: 'PERMISSION_CHANGED',
          });
        await db.runTransaction(async (tx) => {
          await store.assertCurrentInTransaction(tx, ref);
          await validateSermonDeletionPartialStopRead(
            tx,
            db,
            ref,
            partialStop,
            operation as Parameters<typeof validateSermonDeletionPartialStopRead>[4]
          );
        });
        return;
      }
      if (certificate.catalog) {
        try {
          await db.runTransaction(async (tx) => {
            await store.assertCurrentInTransaction(tx, ref);
            await validateCertifiedCriticalRepairOperation(
              tx,
              db,
              ref,
              certificate.catalog!,
              operation as Parameters<typeof validateCertifiedCriticalRepairOperation>[4]
            );
          });
          return;
        } catch (error) {
          if ((operation as { kind?: unknown })?.kind !== 'provider_read') throw error;
        }
      }
      if ((operation as { kind?: unknown })?.kind !== 'provider_read')
        throw Object.assign(new Error('Certified operation is unavailable'), { code: 'PERMISSION_CHANGED' });
      const read = operation as Parameters<typeof validateAcknowledgedRepairProviderRead>[4];
      let lastError: unknown;
      for (const approved of certificate.operations) {
        if (approved.kind !== 'acknowledged_projection') continue;
        try {
          await db.runTransaction(async (tx) => {
            await store.assertCurrentInTransaction(tx, ref);
            await validateAcknowledgedRepairProviderRead(tx, db, ref, approved, read);
          });
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError ?? Object.assign(new Error('Certified read is unavailable'), { code: 'PERMISSION_CHANGED' });
    },
    authorizeDeletedCanonicalCleanup: async (intent, execution, tx) => {
      if (intent.kind === 'sermon.delete') {
        const { validateDeletedSermonCleanup } = await import(
          '../../../../functions/src/helpers/sermonDeletionMirrors'
        );
        await validateDeletedSermonCleanup(db, intent, execution, tx);
      } else if (intent.kind === 'list.delete') {
        const { validateDeletedListCleanup } = await import('../../../../functions/src/helpers/listDeletionMirrors');
        await validateDeletedListCleanup(db, intent, execution, tx);
      } else
        throw Object.assign(new Error('Deleted canonical cleanup proof unavailable'), { code: 'PERMISSION_CHANGED' });
    },
    assertExecution: (ref, tx) =>
      tx
        ? store.assertCurrentInTransaction(tx, ref)
        : db.runTransaction((transaction) => store.assertCurrentInTransaction(transaction, ref)),
  });
  const authorizeActor = createActorAuthorization(
    firebaseAdmin.auth(),
    db,
    executions.current,
    criticalRepair.authorizeIntent,
    async (intent, execution, tx) => {
      const { validateDeletedSermonCleanup } = await import('../../../../functions/src/helpers/sermonDeletionMirrors');
      return validateDeletedSermonCleanup(db, intent, execution, tx);
    },
    async (intent, execution, tx) => {
      const { validateDeletedListCleanup } = await import('../../../../functions/src/helpers/listDeletionMirrors');
      await validateDeletedListCleanup(db, intent, execution, tx);
    }
  );
  const store = createDurableJobStore({
    getExecution: executions.current,
    firestore: db,
    projectId,
    authorizeActor,
    prepareCriticalAttention: async (tx, job, patch) => {
      try {
        const planned = await preparePublishingCriticalRepair(tx, db, { ref: job, expectedRevision: job.revision });
        return {
          attention: {
            ...(patch.attention ?? { kind: 'remote_drift' as const }),
            message: 'An administrator must review the confirmed changes before this task can be stopped safely.',
            resolutionKind: 'critical_repair' as const,
            certificateId: planned.certificateId,
            requiresRetentionAcknowledgement: planned.certificate.operations.some(
              (op) => String(op.kind) === 'legacy_soundcloud_retain'
            )
              ? true
              : undefined,
            repairPurpose: planned.certificate.operations.some((op) => op.kind === 'provider_delete')
              ? ('complete_fixed_cleanup' as const)
              : ('repair_confirmed_changes' as const),
          },
          commit: planned.commit,
        };
      } catch (error) {
        if (
          typeof (error as { code?: unknown })?.code === 'string' &&
          (error as { code: string }).code.startsWith('PUBLISHING_CRITICAL_REPAIR_')
        )
          return undefined;
        throw error;
      }
    },
  });
  executions.bindStore(store);
  const project = async (ref: DurableJobRef, patch: Parameters<typeof store.project>[1]) => {
    await store.project(ref, patch);
  };
  const recordStep = async (ref: DurableJobRef, step: DurableJobStep) => {
    await store.recordStep(ref, step);
  };
  const domainStep = async (ref: DurableJobRef, id: string, result: DomainStepResult) => {
    const success = result.state === 'completed';
    const temporary = isRetryingDomainStep(result.code);
    await recordStep(ref, {
      id,
      label: id === 'delete-plan' ? 'Prepare deletion' : id.replace(/-/g, ' '),
      state: success ? 'succeeded' : temporary ? 'retrying' : 'waiting',
      attempt: Context.current().info.attempt,
    });
    if (success && result.result) await project(ref, { result: result.result });
    if (success) {
      const patch = createDomainSuccessProjection(await store.loadJob(ref), id, result);
      if (patch) {
        try {
          await project(ref, patch);
        } catch (error) {
          if ((error as { code?: string })?.code !== 'STALE_REVISION') throw error;
        }
      }
    }
    if (!success) await project(ref, (current) => createDomainAttentionProjection(current, id, result));
  };
  const assertCurrent = async (ref: DurableJobRef) => {
    await store.assertCurrent(ref);
  };
  const assertCurrentInTransaction = async (
    tx: Parameters<typeof store.assertCurrentInTransaction>[0],
    ref: DurableJobRef
  ) => store.assertCurrentInTransaction(tx, ref);
  const mutations = createProviderMutationRegistry({
    prepareEvidenceWakeup: createPublishingEvidenceWakeup(db, projectId),
    assertNewProviderEffectInTransaction: async (tx, ref) => {
      const intent = await store.assertCurrentInTransaction(tx, ref);
      try {
        await assertCriticalRepairCatalogClaimAllowed(tx, db, ref);
      } catch (error) {
        if ((error as { code?: unknown })?.code !== 'PUBLISHING_CRITICAL_REPAIR_CATALOG_REQUIRED') throw error;
        throw Object.assign(new Error('Original publishing claims are unavailable for review'), {
          code: 'PUBLISHING_SOURCE_CLAIMS_FROZEN',
        });
      }
      if (
        (intent.kind === 'sermon.delete' &&
          intent.entity.type === 'sermon' &&
          !(await tx.get(db.collection('sermons').doc(intent.entity.id))).exists) ||
        (intent.kind === 'list.delete' &&
          intent.entity.type === 'list' &&
          !(await tx.get(db.collection('lists').doc(intent.entity.id))).exists)
      )
        throw Object.assign(new Error('Canonical deletion permits frozen cleanup only'), {
          code: 'PUBLISHING_CANONICAL_DELETION_EFFECT_FORBIDDEN',
        });
    },
    firestore: db,
    projectId,
    getExecution: executions.current,
    getUiStepIds: executions.currentStepIds,
    assertCurrentInTransaction: async (tx, ref) => {
      if (Context.current().cancellationSignal.aborted) throw safeCancellation(Context.current().cancellationSignal);
      const intent = await store.assertCurrentInTransaction(tx, ref);
      await authorizeActor(intent, tx);
      if (Context.current().cancellationSignal.aborted) throw safeCancellation(Context.current().cancellationSignal);
    },
  });
  // Register only the dependencies of selected roles. In the traditional
  // multi-queue process, share a factory result across its two consumers.
  const publishingNames = new Set<string>();
  const getPublishing = once(() => {
    const { createPublishingMediaDependency } =
      require('../../../../functions-media/src/temporal/publishingDependency') as typeof import('../../../../functions-media/src/temporal/publishingDependency');
    const { createMediaArtifactCleanupActivities } =
      require('../../../../functions-media/src/temporal/artifactCleanup') as typeof import('../../../../functions-media/src/temporal/artifactCleanup');
    const { verifyPublishingProviderFetchSettled } =
      require('../../../../functions/src/temporal/publishing/providerReadiness') as typeof import('../../../../functions/src/temporal/publishing/providerReadiness');
    const { admitMedia } =
      require('../../../../functions/src/temporal/bridge') as typeof import('../../../../functions/src/temporal/bridge');
    const { createPublishingActivities } =
      require('../../../../functions/src/temporal/publishing/activities') as typeof import('../../../../functions/src/temporal/publishing/activities');
    const { createFirebasePublishingDependencies } =
      require('../../../../functions/src/temporal/publishing/firebaseDependencies') as typeof import('../../../../functions/src/temporal/publishing/firebaseDependencies');
    const { createPublishingEntityActivities } =
      require('../../../../functions/src/temporal/publishing/entityActivities') as typeof import('../../../../functions/src/temporal/publishing/entityActivities');
    const { createAccountActivities } =
      require('../../../../functions/src/temporal/accounts/activities') as typeof import('../../../../functions/src/temporal/accounts/activities');
    const { createBundleActivities } =
      require('../../../../functions/src/temporal/bundles/activities') as typeof import('../../../../functions/src/temporal/bundles/activities');
    const shared = {
      getSourceStepIds: executions.currentStepIds,
      prepareProviderMutationEffectsClosed: (
        ref: DurableJobRef,
        tx: Parameters<typeof store.assertCurrentInTransaction>[0],
        plan: Parameters<typeof mutations.prepareProviderMutationEffectsClosed>[2]
      ) => mutations.prepareProviderMutationEffectsClosed(tx, ref, plan),
      abortProviderMutationPlan: mutations.abortProviderMutationPlan,
      beginProviderMutationPlan: mutations.beginProviderMutationPlan,
      runPublishingProviderMutation: mutations.runPublishingProviderMutation,
      prepareProviderMutationPlanCommit: (
        ref: DurableJobRef,
        tx: Parameters<typeof store.assertCurrentInTransaction>[0],
        plan: Parameters<typeof mutations.prepareProviderMutationPlanCommit>[2]
      ) => mutations.prepareProviderMutationPlanCommit(tx, ref, plan),
      prepareAcknowledgedProjectionPlan: (
        ref: DurableJobRef,
        tx: Parameters<typeof store.assertCurrentInTransaction>[0],
        plan: Parameters<typeof mutations.prepareAcknowledgedProjectionPlan>[2]
      ) => mutations.prepareAcknowledgedProjectionPlan(tx, ref, plan),
      markCritical: async (ref: DurableJobRef, reasonCode: string, prepare?: DurableCriticalPreparation) => {
        await store.markCritical(ref, {
          reasonCode,
          prepare: async (tx) => {
            // The store now fences both sides of preparation in this transaction.
            const commit = prepare ? await prepare(tx) : () => {};
            if (Context.current().cancellationSignal.aborted)
              throw safeCancellation(Context.current().cancellationSignal);
            return () => {
              if (Context.current().cancellationSignal.aborted)
                throw safeCancellation(Context.current().cancellationSignal);
              commit();
            };
          },
        });
      },
      getExecutionIdentity: store.getExecutionIdentity,
      loadIntent: store.loadIntent,
      assertCurrent,
      assertCurrentInTransaction,
      recordStep: domainStep,
    };
    const publishingMedia = createPublishingMediaDependency({
      firestore: db,
      bucket: firebaseAdmin.storage().bucket(),
      projectId,
      loadIntent: async (ref) => (await store.loadIntent<any>(ref)).payload,
      assertCurrent,
      assertCurrentInTransaction: async (tx, ref) => {
        await store.assertCurrentInTransaction(tx, ref);
      },
      verifyProviderFetchSettled: verifyPublishingProviderFetchSettled,
      admitMedia: (payload, actorUid, requestId, parentRef) =>
        admitMedia(payload, actorUid, requestId, undefined, undefined, undefined, undefined, parentRef),
    });
    const publishing = createPublishingActivities(
      createFirebasePublishingDependencies({
        getSourceStepIds: shared.getSourceStepIds,
        prepareProviderMutationEffectsClosed: shared.prepareProviderMutationEffectsClosed,
        abortProviderMutationPlan: shared.abortProviderMutationPlan,
        beginProviderMutationPlan: shared.beginProviderMutationPlan,
        runPublishingProviderMutation: shared.runPublishingProviderMutation,
        prepareProviderMutationPlanCommit: shared.prepareProviderMutationPlanCommit,
        prepareAcknowledgedProjectionPlan: shared.prepareAcknowledgedProjectionPlan,
        markCritical: shared.markCritical,
        loadIntent: async (ref) => (await store.loadIntent<any>(ref)).payload,
        assertCurrent: async (ref) => {
          await store.assertCurrent(ref);
        },
        commitCurrent: async (ref, mutate) => {
          // Recheck identity, execution and live permissions on every transaction attempt.
          await db.runTransaction(async (tx) => {
            const intent = await store.assertCurrentInTransaction(tx, ref);
            await authorizeActor(intent, tx);
            await withProviderIndexedTransaction(tx, db, projectId, mutate);
          });
        },
        leaseAudio: async (ref, sermonId, sourcePath, sourceGeneration) => {
          await publishingMedia.leasePublishingAudio(ref, sermonId, sourcePath, sourceGeneration);
        },
        releaseAudio: publishingMedia.releasePublishingAudio,
        recordStep: domainStep,
      })
    );
    const entities = createPublishingEntityActivities({
      getSourceStepIds: shared.getSourceStepIds,
      prepareProviderMutationEffectsClosed: mutations.prepareProviderMutationEffectsClosed,
      abortProviderMutationPlan: shared.abortProviderMutationPlan,
      beginProviderMutationPlan: shared.beginProviderMutationPlan,
      runPublishingProviderMutation: shared.runPublishingProviderMutation,
      prepareProviderMutationPlanCommit: mutations.prepareProviderMutationPlanCommit,
      prepareAcknowledgedProjectionPlan: mutations.prepareAcknowledgedProjectionPlan,
      markCritical: shared.markCritical,
      loadIntent: store.loadIntent,
      assertCurrent,
      commitCurrent: async (ref, mutate) => {
        await store.commitCurrent(ref, async (tx, intent) => {
          await authorizeActor(intent, tx);
          return withProviderIndexedTransaction(tx, db, projectId, mutate);
        });
      },
      leaseAudio: async (ref, sermonId, sourcePath, sourceGeneration) => {
        await publishingMedia.leasePublishingAudio(ref, sermonId, sourcePath, sourceGeneration);
      },
      releaseAudio: publishingMedia.releasePublishingAudio,
      holdsProviderItems: (ref) => jobHoldsProviderItems(db, ref),
      recordResult: async (ref, result) => {
        await domainStep(ref, 'entity', result);
      },
    });
    const artifactCleanup = createMediaArtifactCleanupActivities({
      firestore: db,
      bucket: firebaseAdmin.storage().bucket(),
      projectId,
      loadIntent: store.loadIntent,
      assertAuthorized: assertCurrent,
      assertCurrentInTransaction,
    });

    const accountActivities = createAccountActivities({
      ...shared,
      assertCurrent: async (ref) => {
        await db.runTransaction(async (tx) => {
          await store.assertCurrentInTransaction(tx, ref);
        });
      },
    });
    const bundleActivities = createBundleActivities(shared);

    for (const name of Object.keys(publishing)) publishingNames.add(name);
    return { publishing, publishingMedia, entities, accountActivities, bundleActivities, artifactCleanup };
  });
  const { observers } = mediaDocuments(db, projectId);
  const getMedia = once(() => {
    const {
      createRuntimeYouTubeArchiveWaitRecorder,
      createRuntimeYouTubeRender,
      createRuntimeYouTubeRenderAuthentication,
    } = require('./hetzner-media') as typeof import('./hetzner-media');
    const { createMediaActivities } =
      require('../../../process-audio/src/temporal/activities') as typeof import('../../../process-audio/src/temporal/activities');
    const { createMediaProjection } = require('./media-projection') as typeof import('./media-projection');
    const assertMediaActorInTransaction = async (
      tx: Parameters<typeof store.assertCurrentInTransaction>[0],
      ref: DurableJobRef
    ) => {
      const intent = await store.assertCurrentInTransaction(tx, ref);
      await authorizeActor(intent, tx);
      return intent;
    };
    const media = createMediaActivities({
      requireRemoteYouTube: witness?.cloudRun !== undefined,
      recordYouTubeArchiveWait: createRuntimeYouTubeArchiveWaitRecorder({
        projectId,
        firestore: db,
        witness,
        assertCurrent: assertMediaActorInTransaction,
      }),
      renderYouTube: createRuntimeYouTubeRender({
        projectId,
        firestore: db,
        witness,
        bucket: firebaseAdmin.storage().bucket(),
        assertCurrent: assertMediaActorInTransaction,
      }),
      recoverYouTubeRenderAuthentication: createRuntimeYouTubeRenderAuthentication({
        projectId,
        firestore: db,
        witness,
        assertCurrent: assertMediaActorInTransaction,
      }),
      assertAuthorizedInTransaction: assertMediaActorInTransaction,
      assertAuthorized: assertCurrent,
      projectId,
      firestore: db,
      database: firebaseAdmin.database(),
      bucket: diagnosticMedia?.bucket ?? firebaseAdmin.storage().bucket(),
      ...(diagnosticMedia
        ? {
            recoveryArtifactRegistry: {
              operationId: diagnosticMedia.operationId,
              releaseId: diagnosticMedia.releaseId,
              bucketName: diagnosticMedia.bucket.name,
            },
          }
        : {}),
      ytdlpPath: process.env.YTDLP_PATH || '/usr/local/bin/yt-dlp',
      projectJob: async (ref, value) => {
        const patch = createMediaProjection(
          await store.loadJob(ref),
          value,
          Context.current().info.attempt,
          Date.now()
        );
        if (patch) await project(ref, patch);
      },
    });

    return media;
  });
  const retrySteps: Record<string, { id: string; label: string }> = {
    preparePublishingDeletePlan: { id: 'delete-plan', label: 'Prepare deletion' },
    repairPublishingCritical: { id: 'cleanup', label: 'Repair applied publishing changes' },
    deliverEmail: { id: 'deliver', label: 'Process email' },
    acquireMedia: { id: 'downloading', label: 'Download audio' },
    mergeMedia: { id: 'merging', label: 'Prepare final audio' },
    publishMedia: { id: 'publishing', label: 'Save audio' },
    ensurePublishingMedia: { id: 'subsplash-media', label: 'Prepare published media' },
    checkPublishingMediaReady: { id: 'subsplash-media', label: 'Confirm published media' },
    checkPublishingSoundCloudReady: { id: 'soundcloud-track', label: 'Confirm SoundCloud audio' },
    replacePublishingAudio: { id: 'provider-audio', label: 'Replace published audio' },
    updatePublishingMemberships: { id: 'lists', label: 'Update publishing selections' },
    updatePublishingMetadata: { id: 'projection', label: 'Update published details' },
    reconcilePublishingState: { id: 'projection', label: 'Confirm publishing state' },
    prepareImage: { id: 'source', label: 'Verify image source' },
    allocateImage: { id: 'allocate', label: 'Reserve image destination' },
    commitImage: { id: 'commit', label: 'Make image available' },
    deleteImageProviders: { id: 'delete', label: 'Remove image destinations' },
    ensurePublishingSoundCloud: { id: 'soundcloud-track', label: 'Publish to SoundCloud' },
    applyPublishingLists: { id: 'lists', label: 'Update lists' },
    applyPublishingSeries: { id: 'series', label: 'Update series' },
    applyAccountClaims: { id: 'claims', label: 'Apply account access' },
    revokeAccountSessions: { id: 'sessions', label: 'Refresh account sessions' },
    regenerateBundle: { id: 'bundle', label: 'Refresh cached content' },
    uploadImageBytes: { id: 'upload', label: 'Upload image' },
    syncSearchDocument: { id: 'search', label: 'Update search' },
    listSearchDocuments: { id: 'search', label: 'Update search' },
    listStaleSearchRecords: { id: 'search', label: 'Update search' },
    reconcileSearchDocuments: { id: 'search', label: 'Update search' },
    executePublishingEntityActivity: { id: 'entity', label: 'Update publishing' },
    executeReviewedPublishingEntityCreate: { id: 'entity', label: 'Finish reviewed publishing setup' },
    executePublishingMaintenancePage: { id: 'entity', label: 'Maintain publishing' },
  };
  const projectFailure = async ({ name, args, failure, attempt, automaticRetry }: ActivityFailureProjection) => {
    if (!automaticRetry || !retrySteps[name]) return;
    const ref = args[0] as DurableJobRef | undefined;
    if (!ref || ref.projectId !== projectId || typeof ref.jobId !== 'string') return;
    const job = await store.loadJob(ref);
    if (!['queued', 'running', 'retrying', 'reconciling'].includes(job.state)) return;
    const step = retrySteps[name];
    await store.recordStep(ref, {
      ...step,
      state: 'retrying',
      attempt,
      error: { code: failure.type!, message: 'This step will retry automatically.', retryable: true },
    });
    await project(ref, {
      state: 'retrying',
      error: { code: failure.type!, message: 'A temporary problem is being retried automatically.', retryable: true },
    });
  };
  const stepIds = (name: string, args: unknown[]) => {
    if (name === 'reportAccountAttention' && typeof args[1] === 'string') return [args[1]];
    if (name === 'projectPublishingAttention' || name === 'recoverPublishingActivityFailure') {
      const known = [
        'subsplash-media',
        'soundcloud-track',
        'lists',
        'series',
        'projection',
        'cleanup',
        'provider-audio',
        'delete-plan',
      ];
      const alias: Record<string, string> = {
        memberships: 'lists',
        metadata: 'projection',
        reconciliation: 'projection',
      };
      const step = typeof args[1] === 'string' ? alias[args[1]] ?? args[1] : 'projection';
      return [known.includes(step) ? step : 'projection'];
    }
    const other: Record<string, string> = {
      validateAccountOperation: 'validate',
      resolveAccountDocument: 'resolve',
      notifyAccountOutcome: 'notification',
      getEmailReceiptState: 'deliver',
      exhaustEmailRetries: 'deliver',
      reportPublishingCancellationFailure: 'cleanup',
      reportPublishingEntityCancellationFailure: 'entity',
      cleanupCancelledPublishing: 'cleanup',
      cleanupCancelledPublishingEntity: 'entity',
      projectPublishingEntityAttention: 'entity',
      recoverPublishingEntityFailure: 'entity',
      createAccountSpeaker: 'speaker',
      commitPublishingProjection: 'projection',
      cleanupPublishingProviders: 'cleanup',
      prepareDeletionEffects: 'delete-plan',
      releaseDeletedSermonArtifacts: 'projection',
      prepareMedia: 'preparing',
      uploadImageBytes: 'upload',
    };
    return [retrySteps[name]?.id ?? other[name] ?? name];
  };
  const publishingControlNamesForStart = new Set([
    'loadPublishingPlan',
    'projectPublishingAttention',
    'recoverPublishingActivityFailure',
    'reportPublishingCancellationFailure',
  ]);
  const publishingAdditionalStarts: Record<string, Pick<DurableJobStep, 'id' | 'label'>> = {
    commitPublishingProjection: { id: 'projection', label: 'Save publishing state' },
    cleanupPublishingProviders: { id: 'cleanup', label: 'Remove published destinations' },
    cleanupCancelledPublishing: { id: 'cleanup', label: 'Confirm cancelled publishing effects' },
  };
  const publishingEntityStarts = new Set([
    'executePublishingEntityActivity',
    'executeReviewedPublishingEntityCreate',
    'executePublishingMaintenancePage',
  ]);
  const protect = <T extends object>(activities: T) =>
    safeActivities(activities, projectFailure, (name, args, run) =>
      executions.run(name, args, stepIds(name, args), async () => {
        try {
          if (
            (publishingNames.has(name) &&
              ![
                'loadPublishingPlan',
                'projectPublishingAttention',
                'recoverPublishingActivityFailure',
                'reportPublishingCancellationFailure',
                'checkPublishingMediaReady',
                'checkPublishingSoundCloudReady',
              ].includes(name)) ||
            [
              'executePublishingEntityActivity',
              'executePublishingMaintenancePage',
              'cleanupCancelledPublishingEntity',
              'repairPublishingCritical',
              'createAccountSpeaker',
              'allocateImage',
              'uploadImageBytes',
              'deleteImageProviders',
              'reconcileImageReceipt',
              'cancelImage',
              'supersedeImage',
            ].includes(name)
          )
            assertLiveProviderMutationProject(projectId);
          const ref = args[0] as DurableJobRef | undefined;
          if (projectId === 'urm-app-staging' && ref?.projectId === projectId && typeof ref.jobId === 'string') {
            const intent = await store.loadIntent(ref);
            if (isSandboxProviderIntent(intent.kind, intent.payload as Record<string, unknown>)) {
              const profile = getProviderExecutionProfile(projectId);
              if (profile.mode === 'sandbox') {
                const job = await store.loadJob(ref);
                const pinned = assertSandboxIntentProfile(profile, intent);
                assertMatchingSandboxProfile(profile, job.providerExecution);
                if (job.providerExecution?.scenario !== pinned.scenario)
                  throw new Error('PROVIDER_INTENT_PROFILE_MISMATCH');
                const marker = await db.doc(sandboxProfileDocumentPath(profile)).get();
                assertSandboxCatalogReady(profile, marker.data());
              }
            }
          }
          // Source catalogue enrollment binds the public parent step to this
          // already registered SDK execution. Establish it before source work,
          // rather than waiting for the provider result to create the step.
          const publishingStep =
            publishingNames.has(name) && !publishingControlNamesForStart.has(name)
              ? retrySteps[name] ?? publishingAdditionalStarts[name]
              : publishingEntityStarts.has(name)
              ? retrySteps[name]
              : undefined;
          if (publishingStep) {
            await beginClaimedPublishingStep(
              store,
              args[0] as DurableJobRef,
              publishingStep,
              executions.current(),
              executions.currentStepIds()
            );
          }
          return await (ref?.projectId === projectId && typeof ref.jobId === 'string'
            ? withSandboxRequestContext({ jobId: ref.jobId, sourceStepIds: executions.currentStepIds() }, run)
            : run());
        } finally {
          mutations.clearCurrent();
        }
      })
    );
  const select = <T extends object, K extends Extract<keyof T, string>>(
    activities: T,
    names: readonly K[]
  ): Pick<T, K> =>
    Object.fromEntries(Object.entries(activities).filter(([name]) => names.includes(name as K))) as Pick<T, K>;
  const artifactControlNames = ['loadMediaCleanupPlan'] as const;
  const publishingControlNames = [
    'loadPublishingPlan',
    'projectPublishingAttention',
    'recoverPublishingActivityFailure',
    'reportPublishingCancellationFailure',
  ] as const;
  const entityControlNames = [
    'recoverPublishingEntityFailure',
    'reportPublishingEntityCancellationFailure',
    'projectPublishingEntityAttention',
  ] as const;
  const publishingMediaControlNames = [
    'preparePublishingDeletion',
    'prepareDeletionEffects',
    'clearPublishingDeletionGuard',
    'releaseDeletedSermonArtifacts',
    'leasePublishingAudio',
  ] as const;
  const accountControlNames = ['validateAccountOperation', 'reportAccountAttention'] as const;
  const bundleControlNames = ['resolveLatestBundleJob'] as const;
  const omit = <T extends object, K extends Extract<keyof T, string>>(activities: T, names: readonly K[]): Omit<T, K> =>
    Object.fromEntries(Object.entries(activities).filter(([name]) => !names.includes(name as K))) as Omit<T, K>;
  const factories = {
    'urm-orchestration': () => {
      const { publishing, publishingMedia, entities, accountActivities, bundleActivities, artifactCleanup } =
        getPublishing();
      const lifecycle = createLifecycleActivities(store);
      return protect({
        ...(projectId === 'urm-app-staging'
          ? {
              registerMediaObserver: observers.registerMediaObserver,
              readMediaCompletion: observers.readMediaCompletion,
              beginDurableJob: lifecycle.beginDurableJob,
              finishDurableJob: lifecycle.finishDurableJob,
              loadPublishingPlan: publishing.loadPublishingPlan,
              resolveLatestBundleJob: bundleActivities.resolveLatestBundleJob,
              validateAccountOperation: accountActivities.validateAccountOperation,
            }
          : {}),
        repairPublishingCritical: async (ref: DurableJobRef, certificateId: string, refused?: RefusedReads) => {
          const simulatorStop = await readSandboxListStopHandoff(
            db,
            ref,
            certificateId,
            store.assertCurrentInTransaction
          );
          if (simulatorStop) return simulatorStop;
          const certificate = await criticalRepair.loadCertificate(ref, certificateId);
          const affectedSteps = await readAuthoritativeCriticalRepairStepIds(ref, certificate, db);
          const result = await executions.withRepairSteps(ref, affectedSteps, async () => {
            await criticalRepair.loadCertificate(ref, certificateId);
            return runCriticalPublishingRepair(ref.jobId, () =>
              repairPublishingCritical(ref, certificateId, {
                firestore: db,
                loadCertificate: criticalRepair.loadCertificate,
                authorizeOperation: (op) => criticalRepair.authorizeOperation(ref, certificateId, op),
                authorizeCertifiedDeletionInTransaction: (tx, op, phase) =>
                  criticalRepair.authorizeCertifiedDeletionInTransaction(tx, ref, certificateId, op, phase),
                authorizePartialStopInTransaction: (tx, current, op) =>
                  criticalRepair.authorizePartialStopInTransaction(tx, current, certificateId, op),
                prepareUnclaimedReservationDisposition: async (tx, input) => {
                  if (input.ref.projectId !== ref.projectId || input.ref.jobId !== ref.jobId || input.session.db !== db)
                    throw Object.assign(new Error('Partial stop reservation scope is unavailable'), {
                      code: 'PERMISSION_CHANGED',
                    });
                  await criticalRepair.authorizePartialStopInTransaction(tx, ref, certificateId, input.operation);
                  const commit = await prepareSermonDeletionPartialStopUnclaimedReservation(tx, input);
                  await criticalRepair.authorizePartialStopInTransaction(tx, ref, certificateId, input.operation);
                  return commit;
                },
                getRepairObservationScope: async () => {
                  const certificate = await criticalRepair.loadCertificate(ref, certificateId),
                    execution = executions.current();
                  if (!execution || execution.activityType !== 'repairPublishingCritical')
                    throw Object.assign(new Error('Repair execution is unavailable'), { code: 'PERMISSION_CHANGED' });
                  return publishingCriticalRepairDigest({
                    certificateDigest: publishingCriticalRepairDigest(certificate),
                    projectId,
                    jobId: ref.jobId,
                    execution,
                  });
                },
                prepareFinalSettlement: async (tx, session, validateSourceCompletion) => {
                  await store.assertCurrentInTransaction(tx, ref);
                  await criticalRepair.assertCurrentInTransaction(tx, ref, certificateId);
                  if (
                    session.db !== db ||
                    session.scope.projectId !== projectId ||
                    session.scope.jobId !== ref.jobId ||
                    session.id !== providerMutationFingerprint(session.scope)
                  )
                    throw Object.assign(new Error('Repair settlement scope is unavailable'), {
                      code: 'PERMISSION_CHANGED',
                    });
                  const persisted = await tx.get(db.collection(PROVIDER_MUTATION_SESSIONS).doc(session.id));
                  if (
                    !['active', 'committed'].includes(persisted.get('state')) ||
                    persisted.get('effectsClosed') !== true ||
                    providerMutationFingerprint(persisted.get('resources')) !==
                      providerMutationFingerprint(session.resources)
                  )
                    throw Object.assign(new Error('Repair settlement proof is unavailable'), {
                      code: 'PROVIDER_MUTATION_UNRESOLVED',
                    });
                  return prepareProviderMutationSessionCommitFromClosedEvidence(
                    tx,
                    session,
                    async (transaction, current, seal) => {
                      const proof = await validateSourceCompletion(transaction, current, seal);
                      await criticalRepair.assertCurrentInTransaction(transaction, ref, certificateId);
                      return proof;
                    }
                  );
                },

                commitCurrent: async (current, mutate) => {
                  await criticalRepair.loadCertificate(current, certificateId);
                  await db.runTransaction(async (tx) => {
                    await store.assertCurrentInTransaction(tx, current);
                    const approved = await criticalRepair.assertCurrentInTransaction(tx, current, certificateId);
                    const partialStop = approved.operations.find((op) => op.kind === 'sermon_deletion_partial_stop');
                    const issuedPartialProof =
                      partialStop && approved.operations.length === 1
                        ? { ref: current, certificateId, operation: partialStop }
                        : undefined;
                    await withProviderIndexedTransaction(tx, db, projectId, mutate, {
                      ...(issuedPartialProof
                        ? {
                            reservedProjection: {
                              jobId: current.jobId,
                              sourceProof: issuedPartialProof,
                              validate: async (transaction, proof, { change, resource }) => {
                                if (proof !== issuedPartialProof || !partialStop)
                                  throw Object.assign(new Error('Partial stop reference authority is unavailable'), {
                                    code: 'PERMISSION_CHANGED',
                                  });
                                await criticalRepair.authorizePartialStopInTransaction(
                                  transaction,
                                  current,
                                  certificateId,
                                  partialStop
                                );
                                await validatePartialStopReservedCanonicalReference(
                                  transaction,
                                  db,
                                  current,
                                  partialStop,
                                  change,
                                  resource
                                );
                                await criticalRepair.authorizePartialStopInTransaction(
                                  transaction,
                                  current,
                                  certificateId,
                                  partialStop
                                );
                              },
                            },
                          }
                        : {}),
                      beforeCommit: async (transaction) => {
                        await criticalRepair.assertCurrentInTransaction(transaction, current, certificateId);
                      },
                    });
                  });
                },
              }).catch((error: unknown) => {
                const paused = pauseAfterRefusedRead(error);
                reportLongRefusal(ref.jobId, paused.retryAfterMs, refused);
                return paused;
              })
            );
          });
          const settled = createMutationSettlementProjection(await store.loadJob(ref), result, Date.now());
          if (settled) {
            try {
              await project(ref, settled);
            } catch (error) {
              if ((error as { code?: string })?.code !== 'STALE_REVISION') throw error;
            }
          }
          await domainStep(ref, 'cleanup', { ...result, cancelOnly: true });
          const stopped = createStoppedRepairProjection(await store.loadJob(ref), result, Date.now());
          if (stopped) await project(ref, stopped);
          return result;
        },
        ...omit(artifactCleanup, artifactControlNames),
        ...omit(publishing, publishingControlNames),
        ...omit(publishingMedia, publishingMediaControlNames),
        ...omit(entities, entityControlNames),
        ...omit(accountActivities, accountControlNames),
        ...omit(bundleActivities, bundleControlNames),
      });
    },
    'urm-controls': () => {
      const { publishing, publishingMedia, entities, accountActivities, bundleActivities, artifactCleanup } =
        getPublishing();
      const { createEmailControlActivities } =
        require('../activities/email/controls') as typeof import('../activities/email/controls');
      const { createReviewedCreateActivities } = require('./reviewed-create') as typeof import('./reviewed-create');
      const { createCriticalRepairCompilationActivities } =
        require('./private-compilation') as typeof import('./private-compilation');
      const { createProviderOrphanReviewActivities } =
        require('../../../../functions/src/temporal/publishing/orphanReview') as typeof import('../../../../functions/src/temporal/publishing/orphanReview');

      const { createImageControlActivities } =
        require('../../../../functions/src/temporal/images/activities') as typeof import('../../../../functions/src/temporal/images/activities');
      const { createSearchControlActivities } =
        require('../activities/search/controls') as typeof import('../activities/search/controls');
      // A review or cancellation check does not need the native audio stack.
      // Preserve the same protected activity surface and resolve media only on use.
      type Media = ReturnType<typeof getMedia>;
      return protect({
        ...observers,
        prepareMedia: (...args: Parameters<Media['prepareMedia']>) => getMedia().prepareMedia(...args),
        publishMedia: (...args: Parameters<Media['publishMedia']>) => getMedia().publishMedia(...args),
        projectMediaWaiting: (...args: Parameters<Media['projectMediaWaiting']>) =>
          getMedia().projectMediaWaiting(...args),
        projectMediaFailure: (...args: Parameters<Media['projectMediaFailure']>) =>
          getMedia().projectMediaFailure(...args),
        cleanupMedia: (...args: Parameters<Media['cleanupMedia']>) => getMedia().cleanupMedia(...args),
        requestMediaCancellation: (...args: Parameters<Media['requestMediaCancellation']>) =>
          getMedia().requestMediaCancellation(...args),
        ...select(artifactCleanup, artifactControlNames),
        ...select(publishingMedia, publishingMediaControlNames),
        ...select(publishing, publishingControlNames),
        ...select(entities, entityControlNames),
        ...select(accountActivities, accountControlNames),
        ...select(bundleActivities, bundleControlNames),
        ...createCriticalRepairCompilationActivities(db, store, projectId),
        ...createReviewedCreateActivities(db, store, projectId),
        requestSandboxListNativeCancellation: async (ref: DurableJobRef, certificateId: string) => {
          if (!client) throw new Error('SANDBOX_LIST_NATIVE_CANCELLATION_UNAVAILABLE');
          await requestSandboxListNativeCancellation(
            db,
            client,
            ref,
            certificateId,
            executions.current(),
            store.assertCurrentInTransaction
          );
        },
        ...createLifecycleActivities(store, {
          authorizeCriticalRepair: async (ref, certificateId) =>
            (await readSandboxListStopHandoff(db, ref, certificateId, store.assertCurrentInTransaction)) ??
            criticalRepair.loadCertificate(ref, certificateId),
        }),
        ...createEmailControlActivities({ db, store, projectId }),
        ...createImageControlActivities({
          imagesBucket: getFirebaseImagesBucket(),
          firestore: db,
          loadIntent: store.loadIntent,
          project,
        }),
        ...createSearchControlActivities({ firestore: db, project }),
        ...createProviderOrphanReviewActivities(db, projectId, project),
      });
    },
    'urm-media': () => protect(getMedia()),
    'urm-email': () => {
      const { createEmailActivities } = require('../activities/email') as typeof import('../activities/email');

      return protect(createEmailActivities({ db, store, projectId }));
    },
    'urm-images': () => {
      const { createImageActivities } =
        require('../../../../functions/src/temporal/images/activities') as typeof import('../../../../functions/src/temporal/images/activities');
      return protect(
        createImageActivities({
          imagesBucket: getFirebaseImagesBucket(),
          getActor: (uid: string) => firebaseAdmin.auth().getUser(uid),
          firestore: db,
          storage: new Storage({ projectId }),
          loadJob: store.loadJob,
          assertCurrentInTransaction,
          loadIntent: store.loadIntent,
          assertCurrent,
          recordStep,
          project,
        })
      );
    },
    'urm-search': () => {
      const { loadSearchConfigurations } = require('./search-config') as typeof import('./search-config');

      const { createSearchActivities } = require('../activities/search') as typeof import('../activities/search');
      const { assertAdmissionReleaseInTransaction } =
        require('../../../../functions/src/temporal/releaseControl') as typeof import('../../../../functions/src/temporal/releaseControl');
      const configurations = loadSearchConfigurations(projectId, selectedQueues);
      const search = createSearchActivities({
        firestore: db,
        configurations,
        loadIntent: store.loadIntent,
        assertCurrent,
        assertCurrentInTransaction,
        project,
        enqueueDocument: async (input) => {
          const jobId = createHash('sha256')
            .update(JSON.stringify([projectId, input.requestId]))
            .digest('hex');
          const ref = { projectId, jobId };
          const entity = {
            type: 'maintenance' as const,
            id: createHash('sha256').update(`${input.instanceId}:${input.documentPath}`).digest('hex'),
          };
          await db.runTransaction(async (tx) => {
            const job = await tx.get(db.collection('durableJobs').doc(jobId));
            const entityDoc = db
              .collection('durableJobEntities')
              .doc(durableEntityKey(projectId, entity, 'search.sync'));
            const entityState = await tx.get(entityDoc);
            if (job.exists) return;
            await assertAdmissionReleaseInTransaction(tx, db, 'search.sync', { continuation: true });
            store.createInTransaction(tx, {
              ref,
              kind: 'search.sync',
              entity,
              actorUid: 'system:search',
              payload: input,
              requestId: input.requestId,
              generation: (entityState.data()?.generation ?? 0) + 1,
              createdAt: Date.now(),
              dispatch: {
                ref,
                workflowType: 'SearchDocument',
                workflowId: `search:${projectId}:${jobId}`,
                taskQueue: 'urm-orchestration',
              },
            });
          });
          return ref;
        },
      });

      return protect({
        ...select(search, [
          'listSearchDocuments',
          'listStaleSearchRecords',
          'reconcileSearchDocuments',
          'finishSearchRebuild',
        ] as const),
        ...(projectId === 'urm-app-staging'
          ? select(search, ['confirmSearchPage', 'finishSearch', 'finishSearchBackfill'] as const)
          : {}),
        syncSearchDocument: async (...args: Parameters<typeof search.syncSearchDocument>) => {
          await store.assertCurrent(args[0]);
          return search.syncSearchDocument(...args);
        },
        searchBackfillPage: async (...args: Parameters<typeof search.searchBackfillPage>) => {
          await store.assertCurrent(args[0]);
          return search.searchBackfillPage(...args);
        },
      });
    },
  };
  const queues = Object.fromEntries(
    selectedQueues.map((queue) => [queue, factories[queue as keyof typeof factories]()])
  ) as Record<keyof typeof factories, ReturnType<(typeof factories)[keyof typeof factories]>>;
  return { db, store, queues };
}
