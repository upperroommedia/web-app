/**
 * Stored, smaller copies of public artwork.
 *
 * Public means the original is in the folder storage.rules lets anyone read.
 * A download token or a bucket-wide grant never makes an image public. Every
 * other upload keeps its signed-in Firestore preview (images/{id}/previews/card).
 *
 * The stamp is the image's dateAddedMillis, which every embedded copy carries.
 * It is written after the original is stored, so an original created later than
 * its stamp was replaced and gets no variant. One URL therefore only ever has
 * one picture, which is what makes immutable caching safe.
 */
export const IMAGE_VARIANT_WIDTHS = [160, 320, 640, 1080] as const;
/** A deleted image's variants can stay in browser and edge caches for this long. */
export const IMAGE_VARIANT_CACHE_CONTROL = 'public, max-age=2592000, immutable';

const PUBLIC_FOLDER = 'speaker-images/';
const VARIANT_FOLDER = 'image-variants/v1/';
const IMAGE_BUCKETS = ['urm-app-images', 'urm-app-staging-images'];

export const isPublicImagePath = (path: string): boolean =>
  path.startsWith(PUBLIC_FOLDER) &&
  // Leave room for the variant's folder, stamp and width within Storage's 1,024-byte name limit.
  new TextEncoder().encode(path).length <= 900 &&
  // eslint-disable-next-line no-control-regex
  !/[\\\u0000-\u001f\u007f]/.test(path) &&
  path.split('/').every((part) => part && part !== '.' && part !== '..');

export const isImageStamp = (stamp: unknown): stamp is number => Number.isSafeInteger(stamp) && Number(stamp) > 0;

/** Every variant of one original, whatever its stamp. */
export const imageVariantFolder = (path: string): string => VARIANT_FOLDER + path + '/';

export const imageVariantPath = (path: string, stamp: number, width: number): string =>
  imageVariantFolder(path) + stamp + '/' + width + '.webp';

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

export function imageVariantSet(
  link?: string,
  stamp?: number
): { key: string; src: string; srcSet: string } | undefined {
  const source = publicImageSource(link);
  if (!source || !isImageStamp(stamp)) return undefined;
  const url = (width: number) => imageVariantUrl(source.bucket, imageVariantPath(source.path, stamp, width));
  return {
    key: source.bucket + '/' + source.path + '/' + stamp,
    src: url(640),
    srcSet: IMAGE_VARIANT_WIDTHS.map((width) => url(width) + ' ' + width + 'w').join(', '),
  };
}
