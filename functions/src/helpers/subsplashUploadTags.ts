import { verifyAcknowledgedTags } from './subsplashTagReadback';
import { randomUUID } from 'node:crypto';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { HttpsError } from 'firebase-functions/v2/https';
import axios from '../providerSandbox/http';
import { authenticateSubsplash, createAxiosConfig } from '../subsplashUtils';
import { withSubsplashLocks } from '../locks/withSubsplashLocks';
import {
  beginProviderMutationPlan,
  isDurablePublishingOperation,
  markPublishingCritical,
  prepareAcknowledgedProjectionPlan,
  prepareProviderMutationPlanCommit,
  publishingMutationRequestFingerprint,
  runDurableTransaction,
  runPublishingProviderMutation,
} from '../temporal/publishing/durableOperationContext';
import { providerReceiptId, readProviderReceipt } from '../temporal/publishing/providerReceipts';
import { assertSynchronousProviderMutationCompleted } from '../temporal/publishing/providerMutationCompletion';
import { readSubsplashTaggedMedia, sameSubsplashTags, verifySubsplashTags } from './subsplashTags';
import type { SubsplashMediaItemDetails } from './subsplashMediaItems';

export const uploadTagCheckpoint = (sermonId: string) =>
  firebaseAdmin.firestore().collection('subsplashPendingUploadTags').doc(sermonId);

const conflict = (): never => {
  throw new HttpsError('failed-precondition', 'The saved Subsplash tag repair does not match this media item.');
};

/** Recover the narrow crash window after the private create receipt was confirmed but before its ID was copied. */
export async function confirmedLegacyUploadId(sermonId: string, operationKey: string): Promise<string | undefined> {
  if (typeof operationKey !== 'string' || !operationKey.trim() || operationKey.startsWith('durable:'))
    return conflict();
  const step = 'subsplash-media-item';
  const receipt = await readProviderReceipt(providerReceiptId(operationKey, step));
  if (!receipt || receipt.state !== 'confirmed') return;
  const id = (receipt.result as { id?: string } | undefined)?.id;
  if (
    receipt.operationKey !== operationKey ||
    receipt.step !== step ||
    receipt.jobId ||
    receipt.projectId ||
    receipt.providerExecutionProfile ||
    (receipt.intentPayload as { lockKey?: string } | undefined)?.lockKey !== sermonId ||
    typeof id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(id)
  )
    return conflict();
  return id;
}

/** Called after the sermon lock has been released. Metadata edits and deletes share this remote media lock. */
export async function completeSubsplashUploadTags(
  sermonId: string,
  mediaId: string,
  operationKey: string,
  desired: string[]
): Promise<SubsplashMediaItemDetails | undefined> {
  const marker = uploadTagCheckpoint(sermonId);
  if (!(await marker.get()).exists) return;
  const db = firebaseAdmin.firestore();
  const operation = operationKey + ':tags';
  const target = {
    provider: 'subsplash' as const,
    account: 'app:9XTSHD',
    resourceType: 'media' as const,
    resourceId: mediaId,
  };
  return withSubsplashLocks(
    ['media-item:' + mediaId],
    async () => {
      const checkpoint = (await marker.get()).data();
      if (!checkpoint || checkpoint.state === 'retired') return;
      let revision = checkpoint.verificationRevision;
      let initialState = checkpoint.state;
      const durable = isDurablePublishingOperation();
      const previous: string[] = checkpoint.requestedTags ?? [];
      if (!Array.isArray(previous) || !previous.every((tag) => typeof tag === 'string')) return conflict();
      const sameSelection = Array.isArray(checkpoint.desiredTags) && sameSubsplashTags(checkpoint.desiredTags, desired);
      if (checkpoint.mediaItemId !== mediaId || (checkpoint.durable && !durable)) return conflict();
      if (
        checkpoint.state === 'verified' &&
        sameSelection &&
        Array.isArray(checkpoint.verifiedTags) &&
        desired.every((tag) => checkpoint.verifiedTags.includes(tag))
      )
        return durable
          ? undefined
          : verifySubsplashTags(mediaId, await authenticateSubsplash(), checkpoint.verifiedTags, previous);
      const token = await authenticateSubsplash();
      const priorLegacySend = checkpoint.state === 'sending' || checkpoint.state === 'acknowledged';
      let originalTags: string[] | undefined;
      let verifiedItem: SubsplashMediaItemDetails | undefined;
      if (priorLegacySend && durable && checkpoint.state === 'acknowledged') {
        const original = {
          operation,
          step: 'legacy-upload-tags',
          fingerprint: publishingMutationRequestFingerprint({
            method: 'PATCH',
            target,
            payload: { id: mediaId, app_key: '9XTSHD', tags: checkpoint.expectedTags },
          }),
        };
        await verifyAcknowledgedTags(mediaId, token, checkpoint.expectedTags, original);
        originalTags = checkpoint.expectedTags;
      } else if (priorLegacySend || (checkpoint.state === 'verified' && !sameSelection)) {
        const frozen = checkpoint.state === 'verified' ? checkpoint.verifiedTags : checkpoint.expectedTags;
        if (!Array.isArray(frozen) || !frozen.every((tag) => typeof tag === 'string')) return conflict();
        verifiedItem = await verifySubsplashTags(
          mediaId,
          token,
          frozen,
          !sameSelection && checkpoint.state !== 'sending' ? previous : undefined
        );
        originalTags = verifiedItem.tags ?? [];
      }
      if (!durable && priorLegacySend && !sameSelection) {
        const settledRevision = randomUUID();
        await db.runTransaction(async (tx) => {
          const prior = await tx.get(marker);
          if (
            prior.get('mediaItemId') !== mediaId ||
            prior.get('durable') ||
            prior.get('verificationRevision') !== revision ||
            prior.get('attemptId') !== checkpoint.attemptId ||
            prior.get('state') !== initialState
          )
            return conflict();
          tx.update(marker, {
            state: 'verified',
            verifiedTags: originalTags,
            requestedTags: checkpoint.desiredTags,
            verificationRevision: settledRevision,
          });
        });
        revision = settledRevision;
        initialState = 'verified';
      }
      if (durable) await beginProviderMutationPlan({ operation, resources: [target] });
      const replay = durable && checkpoint.patchOperation === operation;
      const acknowledgedReplay = replay && checkpoint.state === 'durable_acknowledged';
      if (!acknowledgedReplay && !originalTags) verifiedItem = await readSubsplashTaggedMedia(mediaId, token);
      const observed: string[] = acknowledgedReplay
        ? checkpoint.expectedTags
        : originalTags ?? verifiedItem?.tags ?? [];
      const retained = observed.filter((tag) => !previous.includes(tag));
      const expected: string[] = replay ? checkpoint.expectedTags : [...new Set([...retained, ...desired])];
      if (acknowledgedReplay) {
        const payload = { id: mediaId, app_key: '9XTSHD', tags: expected };
        await verifyAcknowledgedTags(mediaId, token, expected, {
          operation,
          step: 'upload-tags',
          fingerprint: publishingMutationRequestFingerprint({ method: 'PATCH', target, payload }),
        });
      } else if (replay || !sameSubsplashTags(observed, expected)) {
        const payload = { id: mediaId, app_key: '9XTSHD', tags: expected };
        const request = { step: 'upload-tags', method: 'PATCH' as const, target, payload };
        const ownership = {
          requestedTags: [...new Set([...previous, ...desired])],
          desiredTags: desired,
          expectedTags: expected,
          state: 'pending',
        };
        const attemptId = randomUUID();
        if (durable) {
          await runDurableTransaction(db, async (tx) => {
            const [saved, sermon] = await Promise.all([tx.get(marker), tx.get(db.collection('sermons').doc(sermonId))]);
            if (
              saved.get('mediaItemId') !== mediaId ||
              sermon.get('subsplashId') !== mediaId ||
              saved.get('verificationRevision') !== revision
            )
              return conflict();
            const frozen = await prepareAcknowledgedProjectionPlan(tx, {
              operation,
              completesActivity: false,
              requests: [{ ...request, fingerprint: publishingMutationRequestFingerprint(request) }],
              writes: [
                {
                  path: marker.path,
                  expectedFields: { mediaItemId: mediaId, patchOperation: operation },
                  patch: { state: 'verified', requestedTags: desired, verifiedTags: expected },
                },
              ],
              verifications: [{ ...target, expectedProviderFields: payload }],
            });
            tx.update(marker, {
              ...ownership,
              patchOperation: operation,
              durable: true,
              verificationRevision: attemptId,
            });
            frozen.commit();
          });
          await markPublishingCritical('PUBLISHING_METADATA_CRITICAL', {
            provider: 'subsplash',
            accountId: target.account,
            resourceType: 'media',
            resourceId: mediaId,
            method: 'PATCH',
            canonicalPaths: ['sermons/' + sermonId],
          });
        } else {
          await db.runTransaction(async (tx) => {
            const prior = await tx.get(marker);
            if (
              prior.get('mediaItemId') !== mediaId ||
              prior.get('durable') ||
              prior.get('verificationRevision') !== revision ||
              prior.get('state') !== initialState ||
              prior.get('attemptId') !== checkpoint.attemptId
            )
              return conflict();
            tx.update(marker, { ...ownership, attemptId, verificationRevision: attemptId, state: 'sending' });
          });
        }
        revision = attemptId;
        await runPublishingProviderMutation({
          ...request,
          operation,
          send: async () => {
            const config = createAxiosConfig(
              'https://core.subsplash.com/media/v1/media-items/' + mediaId,
              token,
              'PATCH',
              payload
            );
            const response = await axios({ ...config, maxRedirects: 0, skipSubsplashEdgeRetry: true } as typeof config);
            assertSynchronousProviderMutationCompleted(response);
            return { completion: 'acknowledged', result: { updated: true } };
          },
        });
        if (durable)
          await runDurableTransaction(db, async (tx) => {
            const saved = await tx.get(marker);
            if (
              saved.get('mediaItemId') !== mediaId ||
              saved.get('verificationRevision') !== revision ||
              saved.get('patchOperation') !== operation
            )
              return conflict();
            tx.update(marker, { state: 'durable_acknowledged' });
          });
        else
          await db.runTransaction(async (tx) => {
            const prior = await tx.get(marker);
            if (
              prior.get('mediaItemId') !== mediaId ||
              prior.get('attemptId') !== attemptId ||
              prior.get('state') !== 'sending' ||
              prior.get('durable')
            )
              return conflict();
            tx.update(marker, { state: 'acknowledged' });
          });
        if (durable)
          await verifyAcknowledgedTags(mediaId, token, expected, {
            operation,
            step: request.step,
            fingerprint: publishingMutationRequestFingerprint(request),
          });
        else verifiedItem = await verifySubsplashTags(mediaId, token, expected);
      }
      await runDurableTransaction(db, async (tx) => {
        const saved = await tx.get(marker);
        if (
          saved.get('mediaItemId') !== mediaId ||
          saved.get('verificationRevision') !== revision ||
          Boolean(saved.get('durable')) !== durable
        )
          return conflict();
        if (durable && (await tx.get(db.collection('sermons').doc(sermonId))).get('subsplashId') !== mediaId)
          return conflict();
        const settled = durable ? await prepareProviderMutationPlanCommit(tx, { operation }) : undefined;
        tx.update(marker, {
          state: 'verified',
          desiredTags: desired,
          requestedTags: desired,
          verifiedTags: expected,
          verificationRevision: randomUUID(),
        });
        settled?.commit();
      });
      return durable ? undefined : verifiedItem;
    },
    { operationKey }
  );
}
