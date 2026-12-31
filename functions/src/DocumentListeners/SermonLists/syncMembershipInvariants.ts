import type { DocumentData, Firestore, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { isEqual } from 'lodash';
import { prepareProviderUsageChange, PROVIDER_USAGE_CONTROL } from '@upperroom/orchestration/provider-usage';
import { getFirebaseProjectId } from '@upperroom/shared/shared/firebaseProjectConfig';
import type { SermonList } from '@upperroom/shared/types/SermonList';
import { uploadStatus } from '@upperroom/shared/types/SermonTypes';
import { MEMBERSHIP_SYNC_DEFERRED_CODE } from '../../expectedOperationalError';
import {
  PROVIDER_MUTATION_LOCKS,
  PROVIDER_MUTATION_SESSIONS,
  providerMutationResourceKey,
} from '../../temporal/publishing/providerMutationGuard';
import { deriveSubsplashStatus } from '../../utils/deriveSubsplashStatus';
import { sermonDeletionInProgress } from '../currentCanonicalMirrors';

export const deriveMembershipCounts = (memberships: ReadonlyArray<Pick<SermonList, 'uploadStatus'>>) => {
  const numberOfLists = memberships.length;
  const numberOfListsUploadedTo = memberships.filter(
    (membership) => membership.uploadStatus?.status === uploadStatus.UPLOADED
  ).length;
  return {
    numberOfLists,
    numberOfListsUploadedTo,
    'status.subsplash': deriveSubsplashStatus(numberOfLists, numberOfListsUploadedTo),
  };
};

/**
 * Find whether a provider mutation session still owns this row's list. Such a
 * session writes the row and its membership in separate transactions, so until
 * it settles the membership can look older than the row.
 */
async function findListOwner(
  tx: Transaction,
  db: Firestore,
  sermonId: string,
  rootListId: string,
  projection: DocumentData
): Promise<'none' | 'this_sermon' | 'other'> {
  const list = await tx.get(db.doc(`lists/${rootListId}`));
  const remoteIds = new Set(
    [list.data()?.subsplashId, projection.physicalPlacement?.subsplashListId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    )
  );
  let owner: 'none' | 'this_sermon' = 'none';
  for (const resourceId of remoteIds) {
    const key = providerMutationResourceKey(
      { projectId: getFirebaseProjectId(), jobId: '', operation: '' },
      { provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId }
    );
    const sessionId = (await tx.get(db.collection(PROVIDER_MUTATION_LOCKS).doc(key))).data()?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    const session = (await tx.get(db.collection(PROVIDER_MUTATION_SESSIONS).doc(sessionId))).data();
    // A settled session leaves its lock record behind.
    if (session?.state !== 'active') continue;
    const job = (await tx.get(db.doc(`durableJobs/${session.scope?.jobId}`))).data();
    if (job?.kind !== 'sermon.publish' || job.entity?.id !== sermonId) return 'other';
    owner = 'this_sermon';
  }
  return owner;
}

// Event payloads may be duplicated or arrive out of order. Read canonical state and
// its projection in one transaction so an old event cannot overwrite a newer status.
export async function syncMembershipInvariants(
  firestore: Firestore,
  sermonId: string,
  membershipId: string,
  fallbackRootListId: string = membershipId
): Promise<void> {
  const sermonRef = firestore.doc(`sermons/${sermonId}`);
  const membershipsRef = sermonRef.collection('sermonLists');
  const deferred = await firestore.runTransaction(async (transaction) => {
    const sermon = await transaction.get(sermonRef);
    if (!sermon.exists) return false;
    const [total, uploaded, canonicalDocument] = await Promise.all([
      transaction.get(membershipsRef.count()),
      transaction.get(membershipsRef.where('uploadStatus.status', '==', uploadStatus.UPLOADED).count()),
      transaction.get(membershipsRef.doc(membershipId)),
    ]);
    const canonical = canonicalDocument.data() as SermonList | undefined;
    const rootListId = canonical?.rootListId ?? fallbackRootListId;
    const projectionRef = rootListId?.trim() ? firestore.doc(`lists/${rootListId}/listItems/${sermonId}`) : undefined;
    const projection = projectionRef ? (await transaction.get(projectionRef)).data() : undefined;

    let writeProjection: (() => void) | undefined;
    let defer = false;
    if (projectionRef && projection && !(await sermonDeletionInProgress(transaction, firestore, sermonId))) {
      const upload = canonical?.uploadStatus ?? { status: uploadStatus.NOT_UPLOADED };
      const next: DocumentData = { ...projection, uploadStatus: upload };
      const demotes = upload.status !== uploadStatus.UPLOADED;
      if (demotes) delete next.physicalPlacement;
      const removesPublished =
        demotes &&
        (projection.physicalPlacement !== undefined || projection.uploadStatus?.status === uploadStatus.UPLOADED);
      const owner = removesPublished
        ? await findListOwner(transaction, firestore, sermonId, rootListId, projection)
        : 'none';
      if (owner !== 'none') {
        // This sermon's own publish still has to write the membership, which
        // starts this listener again. Nothing else promises a later event.
        defer = owner === 'other' || !canonical;
      } else if (!isEqual(projection, next)) {
        // The placement is a provider reference, so its index entry must go with it.
        const indexed =
          projection.physicalPlacement !== next.physicalPlacement &&
          (await transaction.get(firestore.doc(PROVIDER_USAGE_CONTROL))).exists;
        const commitIndex = indexed
          ? await prepareProviderUsageChange(transaction, firestore, {
              projectId: getFirebaseProjectId(),
              canonicalPath: projectionRef.path,
              before: projection,
              after: next,
            })
          : undefined;
        writeProjection = () => {
          commitIndex?.();
          transaction.set(projectionRef, next);
        };
      }
    }

    const numberOfLists = total.data().count;
    const numberOfListsUploadedTo = uploaded.data().count;
    transaction.update(sermonRef, {
      numberOfLists,
      numberOfListsUploadedTo,
      'status.subsplash': deriveSubsplashStatus(numberOfLists, numberOfListsUploadedTo),
    });
    writeProjection?.();
    return defer;
  });
  // The trigger retries, so a real removal is applied once the list is released.
  if (deferred)
    throw new HttpsError('aborted', 'This list is being published. The membership change will be retried.', {
      code: MEMBERSHIP_SYNC_DEFERRED_CODE,
    });
}
