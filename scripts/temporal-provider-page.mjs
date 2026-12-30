// Only ordinary canonical records have no acknowledgement, retention or cleanup
// side effects. Keep all special sources on their ordered single-document path.
const canonical = new Set([
  'sermons',
  'lists',
  'series',
  'speakers',
  'images',
  'listItems',
  'sermonLists',
  'seriesItems',
]);
export const supportsProviderPage = (group) => canonical.has(group);
const fail = (code) => Object.assign(new Error(code), { code });

export async function indexProviderPage({
  db,
  frozen,
  marker,
  epoch,
  documents,
  projectId,
  extract,
  resourceKey,
  edgeKey,
  collection,
}) {
  let total = 0;
  const paths = new Set();
  const entries = documents.map((doc) => {
    if (paths.has(doc.path) || !canonical.has(doc.path.split('/').at(-2))) throw fail('PROVIDER_BACKFILL_INVALID_PAGE');
    paths.add(doc.path);
    return { doc, resources: extract(projectId, doc.path, doc.data) };
  });
  for (let offset = 0; offset < entries.length; ) {
    const chunk = [];
    let size = 0;
    while (offset < entries.length && chunk.length < 25) {
      const next = entries[offset];
      if (chunk.length && size + next.resources.length > 140) break;
      if (next.resources.length > 220) throw fail('PROVIDER_BACKFILL_OVERSIZED_DOCUMENT');
      chunk.push(next);
      size += next.resources.length;
      offset++;
    }
    await db.runTransaction(async (tx) => {
      // Re-read the immutable release and canonical versions on every retry.
      await frozen(tx);
      const refs = new Map();
      const aggregates = new Map();
      for (const { doc, resources } of chunk) {
        refs.set(doc.path, db.doc(doc.path));
        for (const resource of resources) {
          const key = resourceKey(resource);
          const ref = db.collection(collection).doc(key).collection('epochs').doc(epoch);
          const edge = ref.collection('edges').doc(edgeKey(doc.path));
          if (refs.has(edge.path)) throw fail('PROVIDER_BACKFILL_DUPLICATE_EDGE');
          refs.set(ref.path, ref);
          refs.set(edge.path, edge);
          if (!aggregates.has(key)) aggregates.set(key, { ref, resource, edges: [] });
          aggregates.get(key).edges.push({ edge, path: doc.path });
        }
      }
      const rows = await tx.getAll(marker, ...refs.values());
      const byPath = new Map(rows.map((row) => [row.ref.path, row]));
      const status = byPath.get(marker.path);
      if (status.get('epoch') !== epoch || status.get('status') !== 'building')
        throw fail('PROVIDER_BACKFILL_CANONICAL_CHANGED');
      for (const { doc } of chunk) {
        const current = byPath.get(doc.path);
        if (!current.exists || !current.updateTime.isEqual(doc.updateTime))
          throw fail('PROVIDER_BACKFILL_CANONICAL_CHANGED');
      }
      for (const { ref, resource, edges } of aggregates.values()) {
        const before = byPath.get(ref.path);
        const added = edges.filter(({ edge }) => !byPath.get(edge.path).exists);
        if (!added.length) continue;
        if (['reserved', 'deleted'].includes(before.get('state')))
          throw fail('PROVIDER_BACKFILL_RETAINED_RESOURCE_DELETED');
        const count = before.get('referenceCount') ?? 0;
        if (!Number.isSafeInteger(count) || count < 0) throw fail('PROVIDER_BACKFILL_INVALID_COUNT');
        tx.set(ref, { ...resource, epoch, state: 'active', referenceCount: count + added.length }, { merge: true });
        for (const { edge, path } of added) tx.create(edge, { projectId, canonicalPath: path });
      }
    });
    total += size;
  }
  return total;
}
