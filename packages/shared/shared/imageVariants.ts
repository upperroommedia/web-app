/**
 * Stored, smaller copies of public artwork: image-variants/v1/{imageId}/{stamp}/{width}.webp
 *
 * Public means the original is in the folder storage.rules lets anyone read, or
 * is served by Subsplash's public CDN. A download token or a bucket-wide grant
 * never makes an image public. Every other upload keeps its signed-in Firestore
 * preview (images/{id}/previews/card).
 *
 * The stamp is the image's dateAddedMillis, which every embedded copy carries.
 * It is written after the original is stored, so an original created later than
 * its stamp was replaced and gets no variant. One URL therefore only ever has
 * one picture, which is what makes immutable caching safe.
 */
export const IMAGE_VARIANT_WIDTHS = [160, 320, 640, 1080] as const;
/** A deleted image's variants can stay in browser and edge caches for this long. */
export const IMAGE_VARIANT_CACHE_CONTROL = 'public, max-age=2592000, immutable';

export const IMAGE_VARIANT_ROOT = 'image-variants/v1/';
const PUBLIC_FOLDER = 'speaker-images/';
const IMAGE_BUCKETS = ['urm-app-images', 'urm-app-staging-images'];

export const isPublicImagePath = (path: string): boolean =>
  path.startsWith(PUBLIC_FOLDER) &&
  // eslint-disable-next-line no-control-regex
  !/[\\\u0000-\u001f\u007f]/.test(path) &&
  path.split('/').every((part) => part && part !== '.' && part !== '..');

export const isImageStamp = (stamp: unknown): stamp is number => Number.isSafeInteger(stamp) && Number(stamp) > 0;

export const isImageId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

/** Every variant of one image, whatever its stamp. */
export const imageVariantFolder = (imageId: string): string => IMAGE_VARIANT_ROOT + imageId + '/';

export const imageVariantPath = (imageId: string, stamp: number, width: number): string =>
  imageVariantFolder(imageId) + stamp + '/' + width + '.webp';

/** This endpoint applies storage.rules, so it does not depend on bucket IAM. */
export const imageVariantUrl = (bucket: string, objectPath: string): string =>
  'https://firebasestorage.googleapis.com/v0/b/' + bucket + '/o/' + encodeURIComponent(objectPath) + '?alt=media';

/** The original's location, only when it is public artwork in one of our image buckets. */
export function publicImageSource(link?: string): { bucket: string; path: string } | undefined {
  try {
    const url = new URL(link ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
    const match =
      url.hostname === 'firebasestorage.googleapis.com'
        ? /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname)
        : url.hostname === 'storage.googleapis.com'
        ? /^\/([^/]+)\/(.+)$/.exec(url.pathname)
        : null;
    if (!match || !IMAGE_BUCKETS.includes(match[1])) return undefined;
    const path = decodeURIComponent(match[2]);
    return isPublicImagePath(path) ? { bucket: match[1], path } : undefined;
  } catch {
    return undefined;
  }
}

/** Some list covers still link to Subsplash's public CDN. Match that exact host only. */
export function isSubsplashImage(link?: string): boolean {
  try {
    const url = new URL(link ?? '');
    // A blob: link has the origin of the page inside it, so check the protocol as well.
    return url.protocol === 'https:' && url.origin === 'https://cdn.subsplash.com' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Where a record's variants live, or undefined when it cannot have any. The
 * browser and the batch both use this, so they always agree on eligibility.
 * Subsplash-hosted artwork is stored in the project's own images bucket.
 */
export function imageVariantTarget(
  image: { id?: string; downloadLink?: string; dateAddedMillis?: number } | undefined,
  ownBucket: string
): { bucket: string; imageId: string; stamp: number } | undefined {
  if (!image || !isImageId(image.id) || !isImageStamp(image.dateAddedMillis)) return undefined;
  const bucket =
    publicImageSource(image.downloadLink)?.bucket ??
    (isSubsplashImage(image.downloadLink) && IMAGE_BUCKETS.includes(ownBucket) ? ownBucket : undefined);
  return bucket ? { bucket, imageId: image.id, stamp: image.dateAddedMillis } : undefined;
}

export function imageVariantSet(
  image: Parameters<typeof imageVariantTarget>[0],
  ownBucket: string
): { key: string; src: string; srcSet: string } | undefined {
  const target = imageVariantTarget(image, ownBucket);
  if (!target) return undefined;
  const url = (width: number) => imageVariantUrl(target.bucket, imageVariantPath(target.imageId, target.stamp, width));
  return {
    key: target.bucket + '/' + target.imageId + '/' + target.stamp,
    src: url(640),
    srcSet: IMAGE_VARIANT_WIDTHS.map((width) => url(width) + ' ' + width + 'w').join(', '),
  };
}
