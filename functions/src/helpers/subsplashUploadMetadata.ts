import { createHash } from 'node:crypto';

const fingerprint = (fields: unknown) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

type EditorialInput = {
  title: string;
  subtitle?: string;
  description?: string;
  images: { id: string; type: string; subsplashId?: string; downloadLink?: string }[];
};

/** The immutable non-tag input to the original upload, before image repair. */
export function uploadEditorialFingerprint(input: EditorialInput, date: Date) {
  return fingerprint([
    input.title,
    input.subtitle ?? '',
    input.description ?? '',
    new Date(date).toISOString(),
    input.images.map((image) => [image.id, image.type, image.subsplashId ?? null, image.downloadLink ?? null]),
  ]);
}

/** Match only provider media fields owned by allocation. Tags are repaired separately.
 * Embedded images use the exact post-repair IDs sent on the original request. */
export function uploadProviderMetadataFingerprint(media: {
  title?: unknown;
  subtitle?: unknown;
  summary?: unknown;
  date?: unknown;
  _embedded?: { images?: { id?: unknown; type?: unknown }[] };
}): string | undefined {
  const images = media?._embedded?.images ?? [];
  if (
    typeof media?.title !== 'string' ||
    typeof media.date !== 'string' ||
    !Number.isFinite(Date.parse(media.date)) ||
    (media.subtitle != null && typeof media.subtitle !== 'string') ||
    (media.summary != null && typeof media.summary !== 'string') ||
    !Array.isArray(images) ||
    !images.every((image) => typeof image?.id === 'string' && typeof image.type === 'string')
  )
    return;
  return fingerprint([
    media.title,
    media.subtitle ?? '',
    media.summary ?? '',
    new Date(media.date).toISOString(),
    images.map(({ id, type }) => JSON.stringify([id, type])).sort(),
  ]);
}
