import type { DocumentReference, DocumentSnapshot, Transaction } from 'firebase-admin/firestore';

// Preserve caller order and missing snapshots. Never share reads across attempts.
export async function readDocuments(tx: Transaction, refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
  const result: DocumentSnapshot[] = [];
  for (let start = 0; start < refs.length; start += 64) {
    const page = refs.slice(start, start + 64);
    result.push(
      ...(page.length > 1 && tx.getAll ? await tx.getAll(...page) : await Promise.all(page.map((ref) => tx.get(ref))))
    );
  }
  return result;
}
