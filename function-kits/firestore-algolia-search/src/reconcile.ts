import type { DocumentSnapshot } from 'firebase-admin/firestore';
import { RecordRejected } from './records';

export interface SearchOperation {
  action: 'addObject' | 'deleteObject';
  body: Record<string, unknown> & { objectID: string };
}
export interface ReconcileIO {
  /** Current documents, one per ID and in the same order. Must be a strongly consistent read. */
  read(ids: readonly string[]): Promise<DocumentSnapshot[]>;
  extract(snapshot: DocumentSnapshot): Promise<SearchOperation['body']>;
  /** Send one Algolia batch and return its task ID. */
  write(operations: SearchOperation[]): Promise<number>;
  /** Resolve only once Algolia reports the task as `published`. */
  waitPublished(taskID: number): Promise<void>;
  /** Called for each version that the index is confirmed to hold. */
  confirmed?(snapshot: DocumentSnapshot): void;
}
export interface ReconcileResult {
  present: number;
  absent: number;
  /** Documents Algolia cannot store. Their index records were left as they were. */
  rejected: string[];
}

// Algolia advises batches under 10 MB.
const BATCH_BYTES = 8_000_000;
function batches(operations: SearchOperation[]): SearchOperation[][] {
  const output: SearchOperation[][] = [];
  let size = Infinity;
  for (const operation of operations) {
    const bytes = Buffer.byteLength(JSON.stringify(operation));
    if (size + bytes > BATCH_BYTES) {
      output.push([]);
      size = 0;
    }
    output.at(-1)!.push(operation);
    size += bytes;
  }
  return output;
}

/**
 * Make the index match Firestore for these document IDs, whatever changed them.
 *
 * Several runs may overlap on one document. The index still ends up current if every change gets
 * a run and a failed or interrupted run is retried WITH THE SAME IDS. The run whose write is
 * applied last also read Firestore after that write was published, and saw no newer version. A
 * later change has its own run, which can only write afterwards. So nothing newer is overwritten
 * and nothing deleted comes back. Both the wait and the second read are needed for this.
 *
 * Two cases depend on Algolia:
 * - If a run dies after its write was accepted but before it was published, the retry does not
 *   know that task. This relies on Algolia applying accepted writes to an index in order.
 * - A request that got no answer may still arrive. If the document changed after that request was
 *   built, and it reaches Algolia after the last write of every other run, the record stays stale
 *   until the document's next change or a rebuild. The caller should not resend an unanswered write itself: it should
 *   throw, so that the retry reads Firestore again.
 */
export async function reconcile(ids: readonly string[], io: ReconcileIO, attempts = 6): Promise<ReconcileResult> {
  const result: ReconcileResult = { present: 0, absent: 0, rejected: [] };
  let pending = [...new Set(ids)];
  if (!pending.length) return result;
  let snapshots = await io.read(pending);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const operations: SearchOperation[] = [];
    const rejected = new Set<string>();
    for (const [i, snapshot] of snapshots.entries()) {
      const id = pending[i];
      if (!snapshot.exists) {
        operations.push({ action: 'deleteObject', body: { objectID: id } });
        continue;
      }
      try {
        const body = await io.extract(snapshot);
        // A deleted document has no fields left to derive another identity from.
        if (body.objectID !== id) throw new Error('Search reconciliation needs the document ID as objectID');
        operations.push({ action: 'addObject', body });
      } catch (error) {
        if (!(error instanceof RecordRejected)) throw error;
        rejected.add(id);
      }
    }
    const tasks: number[] = [];
    for (const batch of batches(operations)) tasks.push(await io.write(batch));
    for (const task of tasks) await io.waitPublished(task);
    const current = await io.read(pending);
    const changed: number[] = [];
    for (const [i, snapshot] of snapshots.entries()) {
      const same =
        snapshot.exists === current[i].exists &&
        (!snapshot.exists || snapshot.updateTime!.isEqual(current[i].updateTime!));
      if (!same) changed.push(i);
      else if (rejected.has(pending[i])) result.rejected.push(pending[i]);
      else if (snapshot.exists) {
        result.present++;
        io.confirmed?.(snapshot);
      } else result.absent++;
    }
    if (!changed.length) return result;
    snapshots = changed.map((i) => current[i]);
    pending = changed.map((i) => pending[i]);
  }
  throw new Error('Documents kept changing during Algolia sync; retry required');
}
