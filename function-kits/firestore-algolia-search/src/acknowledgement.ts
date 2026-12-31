import { FieldValue, type DocumentSnapshot, type Firestore, type Transaction } from 'firebase-admin/firestore';

/**
 * New uploads carry `searchPending: true`, so that the app shows them before search can. The path
 * that confirms a sermon in the index records that here.
 *
 * The update is itself a sermon change, and is indexed like any other. That run finds nothing
 * pending and changes nothing, so it ends there.
 */
const INDEX_TIMEOUT = 'Timed out waiting for Algolia to index the latest sermon version.';

const isSermon = (path: string) => /^sermons\/[^/]+$/.test(path);

/** A sermon that is being deleted must keep its exact version. Same rule as sermonDeletionInProgress in functions. */
async function beingDeleted(tx: Transaction, db: Firestore, sermonId: string): Promise<boolean> {
  const jobId = (await tx.get(db.doc(`temporalMediaState/${sermonId}`))).get('deletionParentRef.jobId');
  if (!jobId) return false;
  const job = await tx.get(db.doc(`durableJobs/${jobId}`));
  return (
    job.get('kind') === 'sermon.delete' &&
    job.get('entity.id') === sermonId &&
    !['succeeded', 'failed', 'cancelled', 'superseded'].includes(job.get('state'))
  );
}

/** Call only once the index is confirmed to hold exactly this version. */
export async function acknowledgeSermon(db: Firestore, confirmed: DocumentSnapshot): Promise<void> {
  if (!confirmed.exists || !isSermon(confirmed.ref.path) || confirmed.get('searchPending') !== true) return;
  await db.runTransaction(async (tx) => {
    const current = await tx.get(db.doc(confirmed.ref.path));
    // A newer version, or a recreated sermon, is acknowledged by the run for that change.
    if (!current.exists || !current.updateTime!.isEqual(confirmed.updateTime!)) return;
    if (await beingDeleted(tx, db, current.id)) return;
    tx.update(current.ref, {
      searchPending: false,
      searchIndexedAtMillis: Date.now(),
      searchSyncError: FieldValue.delete(),
    });
  });
}

/** Written once per pending sermon. Repeating it would send another indexing event on every failure. */
export async function reportSermonDelay(db: Firestore, documentPath: string): Promise<void> {
  if (!isSermon(documentPath)) return;
  await db.runTransaction(async (tx) => {
    const current = await tx.get(db.doc(documentPath));
    if (current.get('searchPending') !== true || current.get('searchSyncError') === INDEX_TIMEOUT) return;
    if (await beingDeleted(tx, db, current.id)) return;
    tx.update(current.ref, { searchSyncError: INDEX_TIMEOUT });
  });
}
