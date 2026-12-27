export type PublishedBundle = { storagePath: string; lastUpdated: number; generation: number; count: number };

// Temporal publishes this public cache projection only after committing a
// fenced Firestore pointer. Never turn untrusted metadata into an arbitrary URL.
export function publishedBundle(value: unknown, type: string): PublishedBundle | undefined {
  if (!value || typeof value !== 'object') return;
  const { storagePath, lastUpdated, generation } = value as PublishedBundle;
  if (!Number.isSafeInteger(lastUpdated) || lastUpdated <= 0 || !Number.isSafeInteger(generation) || generation < 1)
    return;
  const count = (value as Record<string, unknown>)[type + '-count'];
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 10000) return;
  const match =
    typeof storagePath === 'string' &&
    /^bundles\/durable\/(latest-list|subtitles|topics|bible-chapters|sunday-homilies|holy-week)\/job-[0-9a-f]{48}\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.bin$/.exec(
      storagePath
    );
  if (!match || match[1] !== type) return;
  return { storagePath, lastUpdated, generation, count };
}

export async function fetchPublishedBundle(version: PublishedBundle) {
  const base = 'https://firebasestorage.googleapis.com/v0/b/urm-app-staging.firebasestorage.app/o/';
  const response = await fetch(base + encodeURIComponent(version.storagePath) + '?alt=media', {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Published catalog unavailable');
  return response.arrayBuffer();
}
