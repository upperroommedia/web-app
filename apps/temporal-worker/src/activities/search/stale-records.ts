import type { Firestore } from 'firebase-admin/firestore';
import type { AlgoliaSession } from '../../../../../function-kits/firestore-algolia-search/src/algolia-session';

type SearchClient = Pick<AlgoliaSession['client'], 'browse'>;

/** An index can hold an ID that Firestore would refuse. No document can exist for it. */
const canBeDocument = (id: string) =>
  id !== '' && !id.includes('/') && !['.', '..'].includes(id) && !/^__.*__$/.test(id) && Buffer.byteLength(id) <= 1500;

/** Read documents by ID, in order. Extra read options must not change that order. */
export async function readDocuments(
  firestore: Firestore,
  collectionPath: string,
  ids: readonly string[],
  existenceOnly = false
) {
  const collection = firestore.collection(collectionPath);
  const real = ids.filter(canBeDocument);
  const found = real.length
    ? await firestore.getAll(...real.map((id) => collection.doc(id)), ...(existenceOnly ? [{ fieldMask: [] }] : []))
    : [];
  const byId = new Map(found.map((snapshot) => [snapshot.id, snapshot]));
  return ids.map((id) => byId.get(id));
}

/** Index records whose document no longer exists, sorted. Read only. */
export async function findStaleRecords(
  firestore: Firestore,
  config: { indexName: string; collectionPath: string },
  client: SearchClient,
  check: () => void = () => {}
): Promise<{ indexed: number; stale: string[] }> {
  const stale: string[] = [];
  let indexed = 0;
  let cursor: string | undefined;
  do {
    check();
    const page = await client.browse<Record<string, unknown>>({
      indexName: config.indexName,
      browseParams: cursor ? { cursor } : { attributesToRetrieve: ['objectID'], hitsPerPage: 1000 },
    });
    const ids = page.hits.map((hit) => hit.objectID);
    indexed += ids.length;
    for (let i = 0; i < ids.length; i += 500) {
      check();
      const part = ids.slice(i, i + 500);
      const snapshots = await readDocuments(firestore, config.collectionPath, part, true);
      stale.push(...part.filter((_, position) => !snapshots[position]?.exists));
    }
    cursor = page.cursor;
  } while (cursor);
  return { indexed, stale: stale.sort() };
}

/**
 * More removals than this suggests a wrong target or an unreadable source, so a person decides.
 * 50 records or 5 percent, whichever is more, but never more than a fifth of the index: a small
 * index must not be emptied just because it is small.
 */
export const removalLimit = (indexed: number, approved?: number) =>
  approved ?? Math.min(Math.max(50, Math.floor(indexed / 20)), Math.floor(indexed / 5));
