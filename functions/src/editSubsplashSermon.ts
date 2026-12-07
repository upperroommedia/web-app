import { getSubsplashTagValidationError } from '@upperroom/shared/shared/subsplashTagValidation';
import { logger } from 'firebase-functions/v2';
import { onCall, CallableRequest, HttpsError } from 'firebase-functions/v2/https';
import axios from 'axios';
import { authenticateSubsplash, createAxiosConfig } from './subsplashUtils';
import { UPLOAD_TO_SUBSPLASH_INCOMING_DATA } from './uploadToSubsplash';
import { canUserRolePublish } from '@upperroom/shared/types/User';
import { ImageType } from '@upperroom/shared/types/Image';
import handleError from './handleError';
import { withIdempotency } from './locks/withIdempotency';
import { withSubsplashLocks } from './locks/withSubsplashLocks';
import { emitOperationalAlert } from './notifications/emitOperationalAlert';
import { subsplashSecretsWithRuntimeAlerts } from './subsplashSecrets';
import { getSubsplashMediaItemDetails } from './helpers/subsplashMediaItems';
import { buildSubsplashTags, readVerifiedSubsplashTags } from './helpers/subsplashTags';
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

const editSubsplashSermon = onCall(
  { secrets: subsplashSecretsWithRuntimeAlerts },
  async (request: CallableRequest<EDIT_SUBSPLASH_SERMON_INCOMING_DATA>): Promise<unknown> => {
    if (!canUserRolePublish(request.auth?.token.role)) {
      throw new HttpsError('unauthenticated', 'The function must be called while authenticated with publish permissions.');
    }
    if (process.env.SUBSPLASH_EMAIL == undefined || process.env.SUBSPLASH_PASSWORD == undefined) {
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
    const tagValidationError = getSubsplashTagValidationError(data);
    if (tagValidationError) {
      throw new HttpsError('invalid-argument', tagValidationError);
    }
    const operationKey = data.operationKey.trim();
    const subsplashId = data.subsplashId.trim();
    logger.log('data', data);
    try {
      return await withIdempotency(operationKey, async () =>
        withSubsplashLocks(
          [`media-item:${subsplashId}`],
          async () => {
            const bearerToken = await authenticateSubsplash();
            let tags: string[] | undefined;
            if (data.speakers !== undefined || data.topics !== undefined) {
              tags = buildSubsplashTags(data);
              if (data.speakers === undefined || data.topics === undefined) {
                const current = await getSubsplashMediaItemDetails(subsplashId, bearerToken);
                const replacedPrefix = data.speakers === undefined ? 'topic:' : 'speaker:';
                tags = [...(current.tags ?? []).filter((tag) => !tag.startsWith(replacedPrefix)), ...tags];
              }
            }

            const repairedImages = Array.isArray(data.images)
              ? await repairMismatchedSubsplashImageRefs(data.images, bearerToken)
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
              tags,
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
            logger.log('request data', requestData);
            const config = createAxiosConfig(
              `https://core.subsplash.com/media/v1/media-items/${subsplashId}`,
              bearerToken,
              'PATCH',
              requestData
            );
            const result = (await axios(config)).data;
            return tags === undefined ? result : await readVerifiedSubsplashTags(subsplashId, bearerToken, tags);
          },
          { operationKey }
        )
      );
    } catch (error) {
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
  }
);

export default editSubsplashSermon;
