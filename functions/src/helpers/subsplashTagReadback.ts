import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { HttpsError } from 'firebase-functions/v2/https';
import { getDurablePublishingJobId, runDurableTransaction } from '../temporal/publishing/durableOperationContext';
import { verifySubsplashTags } from './subsplashTags';

export const TAG_READBACK_PENDING = 'PUBLISHING_TAG_READBACK_PENDING';

/** Only call after an original positive PATCH acknowledgement. The durable marker is for joining
 * the owner; admission separately verifies the original mutation session and claim. */
export async function verifyAcknowledgedTags(
  id: string,
  token: string,
  expected: string[],
  request: { operation: string; step: string; fingerprint: string }
): Promise<void> {
  const jobId = getDurablePublishingJobId();
  if (!jobId) {
    await verifySubsplashTags(id, token, expected);
    return;
  }
  const db = firebaseAdmin.firestore();
  const marker = db.doc('durableJobIntents/' + jobId + '/publishingCheckpoints/tagReadback');
  try {
    await verifySubsplashTags(id, token, expected);
  } catch (error) {
    if (
      !(error instanceof HttpsError) ||
      (error.details as { code?: unknown } | undefined)?.code !== 'SUBSPLASH_TAGS_NOT_YET_VISIBLE'
    )
      throw error;
    await runDurableTransaction(db, async (tx) => {
      tx.set(marker, { ...request, mediaId: id, jobId, state: 'awaiting_readback' });
    });
    throw new HttpsError('unavailable', 'Subsplash acknowledged the tag update. Waiting for its readback.', {
      code: TAG_READBACK_PENDING,
    });
  }
  await runDurableTransaction(db, async (tx) => {
    const current = await tx.get(marker);
    if (
      current.exists &&
      current.get('operation') === request.operation &&
      current.get('fingerprint') === request.fingerprint
    )
      tx.update(marker, { state: 'verified' });
  });
}
