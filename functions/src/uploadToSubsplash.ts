import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { getSubsplashTagValidationError } from '@upperroom/shared/shared/subsplashTagValidation';
import { logger } from 'firebase-functions/v2';
import { onCall, CallableRequest, HttpsError } from 'firebase-functions/v2/https';
import axios, { AxiosError, AxiosResponse, isAxiosError } from 'axios';
import { authenticateSubsplash, createAxiosConfig } from './subsplashUtils';
import { ISpeaker } from '@upperroom/shared/types/Speaker';
import { ImageType } from '@upperroom/shared/types/Image';
import { canUserRolePublish } from '@upperroom/shared/types/User';
import handleError from './handleError';
import { withIdempotency } from './locks/withIdempotency';
import { withSubsplashLocks } from './locks/withSubsplashLocks';
import { emitOperationalAlert } from './notifications/emitOperationalAlert';
import { subsplashSecretsWithRuntimeAlerts } from './subsplashSecrets';
import { getSubsplashMediaItemDetails, type SubsplashMediaItemDetails } from './helpers/subsplashMediaItems';
import { buildSubsplashTags, hasSameSubsplashTags, readVerifiedSubsplashTags } from './helpers/subsplashTags';
import { repairMismatchedSubsplashImageRefs } from './helpers/subsplashImageRefs';

export interface UPLOAD_TO_SUBSPLASH_INCOMING_DATA {
  operationKey: string;
  lockKey: string;
  title: string;
  subtitle: string;
  speakers: ISpeaker[];
  autoPublish: boolean;
  audioTitle: string;
  audioUrl: string;
  topics?: string[];
  description?: string;
  images: ImageType[];
  date: Date;
}

const createAudioRef = async (title: string, bearerToken: string): Promise<string> => {
  const data = { app_key: '9XTSHD', title: title };
  const axiosConfig = createAxiosConfig('https://core.subsplash.com/files/v1/audios', bearerToken, 'POST', data);
  return (await axios(axiosConfig)).data.id;
};

const transcodeAudio = async (audioSrc: string, audioId: string, bearerToken: string): Promise<AxiosResponse> => {
  const data = {
    app_key: '9XTSHD',
    file_name: audioSrc,
    _embedded: {
      audio: {
        id: audioId,
      },
      source: {
        id: '1c2eb938-c8a9-4be3-9ad9-6cded7e63b59',
      },
    },
  };
  const axiosConfig = createAxiosConfig('https://core.subsplash.com/transcoder/v1/jobs', bearerToken, 'POST', data);
  return await axios(axiosConfig);
};

const createMediaItem = async (
  data: UPLOAD_TO_SUBSPLASH_INCOMING_DATA,
  bearerToken: string
): Promise<SubsplashMediaItemDetails> => {
  // Post the audio and retrieve the audio id
  const audioId = await createAudioRef(data.audioTitle, bearerToken);
  logger.info(`Audio ID: ${audioId}`);
  // transcode the audio from a public url tagged to the audio id
  const transcodeResponse = await transcodeAudio(data.audioUrl, audioId, bearerToken);
  logger.info(`Transcode status: ${transcodeResponse.data.status}`);
  const repairedImages = await repairMismatchedSubsplashImageRefs(data.images, bearerToken);

  const requestData = JSON.stringify({
    app_key: '9XTSHD',
    title: data.title,
    subtitle: data.subtitle,
    summary: data.description,
    date: data.date,
    auto_publish: data.autoPublish ?? false,
    _embedded: {
      images: repairedImages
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
        .filter((image): image is { id: string; type: ImageType['type'] } => image !== undefined),
      audio: { id: audioId },
    },
  });
  logger.log('request data', requestData);
  const config = createAxiosConfig(
    'https://core.subsplash.com/media/v1/media-items',
    bearerToken,
    'POST',
    requestData
  );
  return (await axios<SubsplashMediaItemDetails>(config)).data;
};

const isTransientUpstreamError = (error: unknown): error is AxiosError =>
  isAxiosError(error) &&
  typeof error.response?.status === 'number' &&
  error.response.status >= 500 &&
  error.response.status < 600;

const uploadToSubsplash = onCall({ secrets: subsplashSecretsWithRuntimeAlerts }, async (request: CallableRequest<UPLOAD_TO_SUBSPLASH_INCOMING_DATA>): Promise<unknown> => {
  logger.log('uploadToSubsplash called');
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
  if (!data.lockKey || !data.lockKey.trim()) {
    throw new HttpsError('invalid-argument', 'lockKey is required.');
  }
  const tagValidationError = getSubsplashTagValidationError(data);
  if (tagValidationError) {
    throw new HttpsError('invalid-argument', tagValidationError);
  }
  const operationKey = data.operationKey.trim();
  const lockKey = data.lockKey.trim();
  logger.log('data', data);
  try {
    return await withIdempotency(operationKey, async () =>
      withSubsplashLocks(
        [`media-item:${lockKey}`],
        async () => {
          const bearerToken = await authenticateSubsplash();
          const tags = buildSubsplashTags(data);
          // The UI can use a fresh operation key on retry. Recover by sermon while its media-item lock is held.
          const pending = firebaseAdmin.firestore().collection('subsplashPendingUploadTags').doc(lockKey);
          const checkpoint = await pending.get();
          const pendingId: string | undefined = checkpoint.get('mediaItemId');
          const previousTags: string[] = checkpoint.get('requestedTags') ?? [];
          let item: SubsplashMediaItemDetails | undefined;
          if (pendingId) {
            try {
              item = await getSubsplashMediaItemDetails(pendingId, bearerToken);
            } catch (error) {
              if (!isAxiosError(error) || error.response?.status !== 404) throw error;
            }
          }
          const resuming = item !== undefined;
          item ??= await createMediaItem(data, bearerToken);
          if (!item.id || (resuming && item.id !== pendingId)) throw new Error('Subsplash returned an invalid media ID.');

          // Tag PATCH replaces the whole array. Preserve unrelated tags, including ones added while retrying.
          const retained = (item.tags ?? []).filter((tag) => !resuming || !previousTags.includes(tag));
          const expected = [...new Set([...retained, ...tags])];
          if (resuming ? hasSameSubsplashTags(item.tags, expected) : !tags.length) {
            if (pendingId) await pending.delete();
            return item;
          }

          // Keep ownership of earlier attempts until verification so a changed selection can still remove them.
          const requestedTags = resuming ? [...new Set([...previousTags, ...tags])] : tags;
          await pending.set({ mediaItemId: item.id, requestedTags });
          const config = createAxiosConfig(
            `https://core.subsplash.com/media/v1/media-items/${item.id}`,
            bearerToken,
            'PATCH',
            { id: item.id, app_key: '9XTSHD', tags: expected }
          );
          await axios(config);
          const verified = await readVerifiedSubsplashTags(item.id, bearerToken, expected);
          await pending.delete();
          return verified;
        },
        { operationKey }
      )
    );
  } catch (error) {
    if (isTransientUpstreamError(error)) {
      logger.warn('uploadToSubsplash transient upstream failure', {
        status: error.response?.status,
        operationKey,
        lockKey,
      });
      throw handleError(error, {
        suppressReporting: true,
        context: {
          functionName: 'uploadToSubsplash',
          operationKey,
          lockKey,
        },
      });
    }

    logger.error('uploadToSubsplash failed', {
      operationKey,
      lockKey,
      status: isAxiosError(error) ? error.response?.status : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
    await emitOperationalAlert({
      alertCode: 'PUBLISH_SUBSPLASH_UPLOAD_RUNTIME_FAILURE',
      summary: 'uploadToSubsplash callable failed during publish upload flow.',
      error,
      context: {
        functionName: 'uploadToSubsplash',
        operationKey,
        lockKey,
      },
    });
    throw handleError(error);
  }
});

export default uploadToSubsplash;
