import { FieldValue, Timestamp, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import type { AlgoliaFailure } from './algolia-session';

/**
 * One row per document whose last indexing attempt failed. Once Eventarc stops retrying, after 24
 * hours, this is the only record that the document is still out of date in search.
 */
export const FAILURES = '_searchSyncFailures';
const row = (db: Firestore, instanceId: string, documentId: string) =>
  db.collection(FAILURES).doc(`${instanceId}:${documentId}`);

export async function listFailures(db: Firestore, instanceId: string): Promise<string[]> {
  const rows = await db.collection(FAILURES).where('instanceId', '==', instanceId).select('documentId').get();
  return rows.docs.map((each) => each.get('documentId') as string);
}
/** Read before indexing starts, so that clearing cannot remove a failure recorded since. */
export async function openFailures(
  db: Firestore,
  instanceId: string,
  documentIds: readonly string[]
): Promise<DocumentSnapshot[]> {
  // An index can hold an ID that no document could have, so no row can exist for it either.
  const possible = documentIds.filter((id) => !id.includes('/') && Buffer.byteLength(id) < 1000);
  if (!possible.length) return [];
  return (await db.getAll(...possible.map((id) => row(db, instanceId, id)))).filter((each) => each.exists);
}
/** A row that changed since it was read belongs to a newer failure, whose own retry will clear it. */
export async function clearFailures(rows: readonly DocumentSnapshot[]): Promise<void> {
  await Promise.all(
    rows.map((each) =>
      each.ref.delete({ lastUpdateTime: each.updateTime! }).catch((error: { code?: unknown }) => {
        const changed = error?.code === 9; // FAILED_PRECONDITION
        const gone = error?.code === 5; // NOT_FOUND
        if (!changed && !gone) throw error;
      })
    )
  );
}
export async function recordFailure(
  db: Firestore,
  input: { instanceId: string; documentId: string; documentPath: string; known: boolean; failure: AlgoliaFailure }
): Promise<void> {
  const now = Timestamp.now();
  await row(db, input.instanceId, input.documentId).set(
    {
      schemaVersion: 1,
      instanceId: input.instanceId,
      documentId: input.documentId,
      documentPath: input.documentPath,
      attempts: FieldValue.increment(1),
      lastFailedAt: now,
      code: input.failure.code,
      status: input.failure.status ?? null,
      ...(input.known ? {} : { firstFailedAt: now }),
    },
    { merge: true }
  );
}
