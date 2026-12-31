import { createHash } from 'node:crypto';
import type { DocumentData, DocumentReference, Firestore } from 'firebase-admin/firestore';
import { isEqual } from 'lodash';
import { prepareProviderUsageChange, PROVIDER_USAGE_CONTROL } from '@upperroom/orchestration/provider-usage';
import { getFirebaseProjectId } from '@upperroom/shared/shared/firebaseProjectConfig';
import type { SermonList } from '@upperroom/shared/types/SermonList';
import { uploadStatus } from '@upperroom/shared/types/SermonTypes';
import {
  PROVIDER_MUTATION_LOCKS,
  PROVIDER_MUTATION_SESSIONS,
  providerMutationResourceKey,
} from '../../temporal/publishing/providerMutationGuard';
import { deriveSubsplashStatus } from '../../utils/deriveSubsplashStatus';
import { captureFunctionsExceptionAndFlush } from '../../sentry';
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

/** Syncs that wait for the session above them to settle. */
export const MEMBERSHIP_SYNCS_OWED = 'membershipSyncsOwed';

/**
 * Find the provider mutation session that still owns this row's list. Such a
 * session writes the row and its membership in separate transactions, so until
 * it settles the membership can look older than the row.
 *
 * Call this on every attempt, after the transaction has read the membership and
 * then the row. A publish that wrote that row is then either still active here,
 * or has settled and so changed the membership after it was read, which restarts
 * the transaction. Read outside the transaction, so a publish never waits for a
 * lock on its own records.
 */
async function findOwningSession(
  db: Firestore,
  rootListId: string,
  projection: DocumentData
): Promise<DocumentReference | undefined> {
  const list = await db.doc(`lists/${rootListId}`).get();
  const remoteIds = new Set(
    [list.data()?.subsplashId, projection.physicalPlacement?.subsplashListId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    )
  );
  for (const resourceId of remoteIds) {
    const key = providerMutationResourceKey(
      { projectId: getFirebaseProjectId(), jobId: '', operation: '' },
      { provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId }
    );
    const sessionId = (await db.collection(PROVIDER_MUTATION_LOCKS).doc(key).get()).data()?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc(sessionId);
    if (await isActive(session)) return session;
  }
  return undefined;
}
/** A settled session never becomes active again, but leaves its lock record behind. */
const isActive = async (session: DocumentReference) => (await session.get()).data()?.state === 'active';

// Event payloads may be duplicated or arrive out of order. Read canonical state and
// its projection in one transaction so an old event cannot overwrite a newer status.
// A removal that has to wait for a publish is recorded, then done once that settles.
export async function syncMembershipInvariants(
  firestore: Firestore,
  sermonId: string,
  membershipId: string,
  fallbackRootListId: string = membershipId
): Promise<void> {
  const sermonRef = firestore.doc(`sermons/${sermonId}`);
  const membershipsRef = sermonRef.collection('sermonLists');
  const owner = await firestore.runTransaction(async (transaction) => {
    const sermon = await transaction.get(sermonRef);
    if (!sermon.exists) return undefined;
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
    let session: DocumentReference | undefined;
    if (projectionRef && projection && !(await sermonDeletionInProgress(transaction, firestore, sermonId))) {
      const upload = canonical?.uploadStatus ?? { status: uploadStatus.NOT_UPLOADED };
      const next: DocumentData = { ...projection, uploadStatus: upload };
      const demotes = upload.status !== uploadStatus.UPLOADED;
      if (demotes) delete next.physicalPlacement;
      const removesPublished =
        demotes &&
        (projection.physicalPlacement !== undefined || projection.uploadStatus?.status === uploadStatus.UPLOADED);
      if (removesPublished) session = await findOwningSession(firestore, rootListId, projection);
      if (!session && !isEqual(projection, next)) {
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
    return session;
  });
  if (!owner) return;
  const owed = owner
    .collection(MEMBERSHIP_SYNCS_OWED)
    .doc(createHash('sha256').update(`${sermonId}/${membershipId}`).digest('hex'));
  await owed.set({ sermonId, membershipId, rootListId: fallbackRootListId });
  // Recorded before this check, so either this call or the settled session does it.
  if (await isActive(owner)) return;
  await syncMembershipInvariants(firestore, sermonId, membershipId, fallbackRootListId);
  await owed.delete();
}

/**
 * Bring every row that waited for this session in line with its membership. Also
 * picks up what an earlier session left behind, after its retries ran out or when
 * nothing was listening yet. Safe to repeat.
 */
export async function runOwedMembershipSyncs(session: DocumentReference): Promise<void> {
  const owed = await session.firestore.collectionGroup(MEMBERSHIP_SYNCS_OWED).get();
  let retry: Error | undefined;
  for (const record of owed.docs) {
    const owner = record.ref.parent.parent!;
    const { sermonId, membershipId, rootListId } = record.data();
    try {
      if (await isActive(owner)) continue;
      await syncMembershipInvariants(session.firestore, sermonId, membershipId, rootListId);
      await record.ref.delete();
    } catch (cause) {
      // The original message can name documents, so report only its code.
      const code = (cause as { code?: unknown } | undefined)?.code ?? 'unknown';
      const error = new Error(`MEMBERSHIP_SYNC_STILL_OWED: ${code}`);
      // Only this session's own rows are worth retrying this event for.
      if (owner.path === session.path) retry = error;
      else await captureFunctionsExceptionAndFlush(error);
    }
  }
  if (retry) throw retry;
}
