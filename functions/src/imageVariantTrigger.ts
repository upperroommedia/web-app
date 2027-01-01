import { logger } from 'firebase-functions/v2';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { getFirebaseImagesBucket } from '@upperroom/shared/shared/firebaseProjectConfig';
import { reasonOf, syncImageVariants } from './imageVariants';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stores the smaller public copies of an image whenever its record appears, gets a
 * new picture or date, or is deleted. It writes only to Storage, so it cannot
 * trigger itself. One image at a time per instance: a large one can need hundreds
 * of megabytes. A burst of records waits for one of the few instances.
 *
 * No retry policy: a failure is tried again here a few times and then logged. The
 * app shows the original meanwhile, and the image variant batch fills any gap.
 */
const storeImageVariants = onDocumentWritten(
  {
    document: 'images/{imageId}',
    memory: '1GiB',
    timeoutSeconds: 300,
    concurrency: 1,
    minInstances: 0,
    maxInstances: 5,
  },
  async (event) => {
    const { imageId } = event.params;
    for (let attempt = 1; ; attempt++) {
      try {
        const { result, reason } = await syncImageVariants({
          firestore: firebaseAdmin.firestore(),
          bucket: firebaseAdmin.storage().bucket(getFirebaseImagesBucket()),
          imageId,
          before: event.data?.before.data(),
          after: event.data?.after.data(),
        });
        if (result === 'unchanged' || result === 'private') return;
        if (result === 'missing' || result === 'unsupported' || result === 'replaced')
          logger.warn('Smaller image copies were not stored', { imageId, result, reason });
        else logger.info('Smaller image copies are up to date', { imageId, result });
        return;
      } catch (error) {
        if (attempt === 3) {
          logger.error('Smaller image copies need the image variant batch or manual cleanup', {
            imageId,
            deleted: !event.data?.after.exists,
            reason: reasonOf(error),
          });
          return;
        }
        await wait(attempt * 2000);
      }
    }
  }
);

export default storeImageVariants;
