import { getSubsplashTagValidationError } from '@upperroom/shared/shared/subsplashTagValidation';
import { verifyAcknowledgedTags } from './helpers/subsplashTagReadback';
import { publishingMutationRequestFingerprint } from './temporal/publishing/durableOperationContext';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { providerPayloadFingerprint } from './temporal/publishing/providerReceipts';
import { getSubsplashMediaItemDetails } from './helpers/subsplashMediaItems';
import { verifyAcknowledgedProviderObservations } from './temporal/publishing/criticalAcknowledgedRepair';
import { assertSynchronousProviderMutationCompleted } from './temporal/publishing/providerMutationCompletion';
import {
  runPublishingProviderMutation,
  markPublishingCritical,
  isDurablePublishingOperation,
} from './temporal/publishing/durableOperationContext';
import { logger } from 'firebase-functions/v2';
import { onCall, CallableRequest, HttpsError } from 'firebase-functions/v2/https';
import axios, { currentSandboxProfile } from './providerSandbox/http';
import {
  buildSubsplashTags,
  readSubsplashTags,
  replaceSuppliedTagCategories,
  verifySubsplashTags,
} from './helpers/subsplashTags';
import { authenticateSubsplash, createAxiosConfig } from './subsplashUtils';
import { UPLOAD_TO_SUBSPLASH_INCOMING_DATA } from './uploadToSubsplash';
import { canUserRolePublish } from '@upperroom/shared/types/User';
import { ImageType } from '@upperroom/shared/types/Image';
import handleError from './handleError';
import { withIdempotency } from './locks/withIdempotency';
import { withSubsplashLocks } from './locks/withSubsplashLocks';
import { emitOperationalAlert } from './notifications/emitOperationalAlert';
import { subsplashSecretsWithRuntimeAlerts } from './subsplashSecrets';
import { repairMismatchedSubsplashImageRefs } from './helpers/subsplashImageRefs';

const normalizeOptionalText = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export interface EDIT_SUBSPLASH_SERMON_INCOMING_DATA
  extends Partial<Omit<UPLOAD_TO_SUBSPLASH_INCOMING_DATA, 'audioUrl' | 'autoPublish'>> {
  operationKey: string;
  subsplashId: string;
}

type PreparedMetadata = { requestData: string; images?: unknown[] };

export const editSubsplashSermonDomain = async (
  request: Pick<CallableRequest<EDIT_SUBSPLASH_SERMON_INCOMING_DATA>, 'data' | 'auth'>,
  trustedOptions: {
    providerMutationOperation?: string;
    readPrepared?: () => Promise<PreparedMetadata | undefined>;
    onPrepared?: (prepared: PreparedMetadata) => Promise<void>;
  } = {}
): Promise<unknown> => {
  if (!canUserRolePublish(request.auth?.token.role)) {
    throw new HttpsError(
      'unauthenticated',
      'The function must be called while authenticated with publish permissions.'
    );
  }
  if (
    !currentSandboxProfile() &&
    (process.env.SUBSPLASH_EMAIL == undefined || process.env.SUBSPLASH_PASSWORD == undefined)
  ) {
    throw new HttpsError('failed-precondition', 'SUBSPLASH_EMAIL or SUBSPLASH_PASSWORD is not set.');
  }

  const data = request.data;
  if (!data || typeof data !== 'object') {
    throw new HttpsError('invalid-argument', 'Request data is required.');
  }
  if (!data.operationKey || !data.operationKey.trim()) {
    throw new HttpsError('invalid-argument', 'operationKey is required.');
  }
  if (!data.subsplashId || !data.subsplashId.trim()) {
    throw new HttpsError('invalid-argument', 'subsplashId is required.');
  }
  const tagError = getSubsplashTagValidationError(data);
  if (tagError) throw new HttpsError('invalid-argument', tagError);
  const operationKey = data.operationKey.trim();
  const subsplashId = data.subsplashId.trim();
  logger.info('editSubsplashSermon.start', { operationKey, subsplashId });
  try {
    return await withIdempotency(operationKey, async () =>
      withSubsplashLocks(
        [`media-item:${subsplashId}`],
        async () => {
          const bearerToken = await authenticateSubsplash();
          const changesTags = data.speakers !== undefined || data.topics !== undefined;
          if (changesTags) buildSubsplashTags(data);
          const legacy =
            changesTags && !trustedOptions.providerMutationOperation
              ? firebaseAdmin
                  .firestore()
                  .collection('subsplashMetadataRequests')
                  .doc(providerPayloadFingerprint(operationKey))
              : undefined;
          const saved = (await legacy?.get())?.data();
          const inputFingerprint = legacy ? providerPayloadFingerprint(data) : undefined;
          if (saved && (saved.inputFingerprint !== inputFingerprint || saved.mediaId !== subsplashId))
            throw new HttpsError('failed-precondition', 'The saved metadata request belongs to a different edit.');
          const original = (await trustedOptions.readPrepared?.()) ?? (saved?.prepared as PreparedMetadata | undefined);
          const prepare = async (): Promise<PreparedMetadata> => {
            const tags = changesTags
              ? replaceSuppliedTagCategories(await readSubsplashTags(subsplashId, bearerToken), data)
              : undefined;

            const repairedImages = Array.isArray(data.images)
              ? await repairMismatchedSubsplashImageRefs(data.images, bearerToken, data.operationKey)
              : undefined;
            const validImages = Array.isArray(repairedImages)
              ? repairedImages
                  .map((image) => {
                    const remoteImageId = image.subsplashId || image.id;
                    if (!remoteImageId) {
                      return undefined;
                    }

                    return {
                      id: remoteImageId,
                      type: image.type,
                    };
                  })
                  .filter((image): image is { id: string; type: ImageType['type'] } => image !== undefined)
              : undefined;
            const normalizedSubtitle = normalizeOptionalText(data.subtitle);

            // only send non null values to subsplash
            const requestData = JSON.stringify({
              app_key: '9XTSHD',
              ...(tags === undefined ? {} : { tags }),
              ...(typeof data.title === 'string' ? { title: data.title } : {}),
              ...(normalizedSubtitle ? { subtitle: normalizedSubtitle } : {}),
              ...(typeof data.description === 'string' ? { summary: data.description } : {}),
              ...(data.date && { date: data.date }),
              ...(validImages && {
                _embedded: {
                  images: validImages,
                },
              }),
            });
            return { requestData, ...(repairedImages ? { images: repairedImages } : {}) };
          };
          const prepared = original ?? (await prepare());
          const { requestData } = prepared;
          const tags: string[] | undefined = JSON.parse(requestData).tags;
          if (legacy && !saved)
            await legacy.create({
              inputFingerprint,
              mediaId: subsplashId,
              prepared: JSON.parse(JSON.stringify(prepared)),
              state: 'prepared',
            });
          if (legacy && (saved?.state === 'sending' || saved?.state === 'acknowledged')) {
            if (saved.state === 'sending') {
              const fields = JSON.parse(requestData) as Record<string, unknown>;
              const target = {
                provider: 'subsplash' as const,
                account: 'app:9XTSHD',
                resourceType: 'media' as const,
                resourceId: subsplashId,
              };
              const item = await getSubsplashMediaItemDetails(subsplashId, bearerToken);
              if (item?.id !== subsplashId) throw new Error('PROVIDER_MUTATION_UNRESOLVED');
              verifyAcknowledgedProviderObservations(
                [{ ...target, expectedProviderFields: fields }],
                [{ ...target, state: 'present', body: item }]
              );
            }
            if (tags) return verifySubsplashTags(subsplashId, bearerToken, tags);
            return { updated: true };
          }
          await trustedOptions.onPrepared?.(prepared);
          logger.debug('editSubsplashSermon.request', { operationKey, subsplashId });
          const config = createAxiosConfig(
            `https://core.subsplash.com/media/v1/media-items/${subsplashId}`,
            bearerToken,
            'PATCH',
            requestData
          );
          if (isDurablePublishingOperation() && !trustedOptions.providerMutationOperation)
            throw new Error('PROVIDER_MUTATION_PLAN_CONTEXT_REQUIRED');
          await markPublishingCritical('PUBLISHING_METADATA_CRITICAL', {
            provider: 'subsplash',
            resourceType: 'media',
            resourceId: subsplashId,
            accountId: 'app:9XTSHD',
            method: 'PATCH',
          });
          const send = async () => {
            const response = await axios({ ...config, maxRedirects: 0, skipSubsplashEdgeRetry: true } as typeof config);
            if (trustedOptions.providerMutationOperation || tags !== undefined)
              assertSynchronousProviderMutationCompleted(response);
            return response;
          };
          if (legacy)
            await firebaseAdmin.firestore().runTransaction(async (tx) => {
              const before = await tx.get(legacy);
              if (
                before.get('state') !== 'prepared' ||
                before.get('inputFingerprint') !== inputFingerprint ||
                before.get('prepared.requestData') !== requestData
              )
                throw new Error('PROVIDER_MUTATION_UNRESOLVED');
              tx.update(legacy, { state: 'sending' });
            });
          const result = trustedOptions.providerMutationOperation
            ? await runPublishingProviderMutation({
                operation: trustedOptions.providerMutationOperation,
                target: {
                  provider: 'subsplash',
                  account: 'app:9XTSHD',
                  resourceType: 'media',
                  resourceId: subsplashId,
                },
                step: 'subsplash-metadata',
                method: 'PATCH',
                payload: requestData,
                send: async () => {
                  await send();
                  return { completion: 'acknowledged', result: { updated: true } };
                },
              })
            : (await send()).data;
          if (legacy) await legacy.update({ state: 'acknowledged' });
          if (tags !== undefined && trustedOptions.providerMutationOperation) {
            const target = {
              provider: 'subsplash' as const,
              account: 'app:9XTSHD',
              resourceType: 'media' as const,
              resourceId: subsplashId,
            };
            await verifyAcknowledgedTags(subsplashId, bearerToken, tags, {
              operation: trustedOptions.providerMutationOperation,
              step: 'subsplash-metadata',
              fingerprint: publishingMutationRequestFingerprint({ method: 'PATCH', target, payload: requestData }),
            });
          } else if (tags !== undefined) return verifySubsplashTags(subsplashId, bearerToken, tags);
          return result;
        },
        { operationKey }
      )
    );
  } catch (error) {
    if (
      error instanceof HttpsError &&
      (error.details as { code?: unknown } | undefined)?.code === 'PUBLISHING_TAG_READBACK_PENDING'
    )
      throw error;
    logger.error('editSubsplashSermon failed', {
      operationKey,
      subsplashId,
      message: error instanceof Error ? error.message : String(error),
    });
    await emitOperationalAlert({
      alertCode: 'PUBLISH_SUBSPLASH_EDIT_RUNTIME_FAILURE',
      summary: 'editSubsplashSermon callable failed during publish edit flow.',
      error,
      context: {
        functionName: 'editSubsplashSermon',
        operationKey,
        subsplashId,
      },
    });
    throw handleError(error);
  }
};

const editSubsplashSermon = onCall(
  { secrets: subsplashSecretsWithRuntimeAlerts },
  async (request: CallableRequest<EDIT_SUBSPLASH_SERMON_INCOMING_DATA>) => {
    if (!canUserRolePublish(request.auth?.token.role)) return editSubsplashSermonDomain(request);
    if (
      !request.data ||
      typeof request.data.operationKey !== 'string' ||
      !request.data.operationKey.trim() ||
      typeof request.data.subsplashId !== 'string' ||
      !request.data.subsplashId.trim()
    )
      throw new HttpsError('invalid-argument', 'A valid publishing request is required.');
    const { default: admin } = await import('@upperroom/shared/firebase/firebaseAdmin');
    const { withLegacyAdmissionLease } = await import('./temporal/legacyAdmissionLease');
    const projectId = admin.app().options.projectId ?? process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
    if (!projectId) throw new HttpsError('failed-precondition', 'Firebase project is not configured.');
    return withLegacyAdmissionLease(
      admin.firestore(),
      { domain: 'publishing', actorUid: request.auth!.uid, projectId, operation: 'editSubsplashSermon' },
      async (lease) => {
        await lease.markEffectsStarted();
        return editSubsplashSermonDomain(request);
      }
    );
  }
);

export default editSubsplashSermon;
