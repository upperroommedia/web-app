import type { Bucket } from '@google-cloud/storage';
import type { Firestore } from 'firebase-admin/firestore';
import {
  IMAGE_VARIANT_CACHE_CONTROL,
  IMAGE_VARIANT_WIDTHS,
  imageVariantFolder,
  imageVariantPath,
  isImageId,
  isImageStamp,
  isPublicImagePath,
  publicImageSource,
} from '@upperroom/shared/shared/imageVariants';

export type ImageVariantResult =
  | 'created'
  | 'exists'
  /** Not in the folder storage.rules makes public. */
  | 'private'
  | 'missing'
  /** The original is newer than this record's stamp, so the record no longer describes it. */
  | 'replaced'
  | 'unsupported';

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const status = (error: unknown) => Number((error as { code?: unknown })?.code);

export async function renderImageVariants(
  bytes: Buffer,
  widths: readonly number[] = IMAGE_VARIANT_WIDTHS,
  maxPixels = 40_000_000
): Promise<Map<number, Buffer>> {
  // Loaded on demand so functions that never resize do not pay for the codec at startup.
  const { default: sharp } = await import('sharp');
  const rendered = await Promise.all(
    widths.map((width) =>
      sharp(bytes, { limitInputPixels: maxPixels, failOn: 'error' })
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer()
    )
  );
  return new Map(widths.map((width, index) => [width, rendered[index]]));
}

/** Never overwrites: a published URL is cached as immutable. */
export async function storeImageVariants(
  bucket: Bucket,
  imageId: string,
  stamp: number,
  rendered: Map<number, Buffer>,
  sourceGeneration: string
): Promise<void> {
  // Wait for every save, even after a failure, so none lands after the caller's final check.
  const saves = await Promise.allSettled(
    [...rendered].map(async ([width, bytes]) => {
      try {
        await bucket.file(imageVariantPath(imageId, stamp, width)).save(bytes, {
          resumable: false,
          contentType: 'image/webp',
          preconditionOpts: { ifGenerationMatch: 0 },
          metadata: { cacheControl: IMAGE_VARIANT_CACHE_CONTROL, metadata: { sourceGeneration } },
        });
      } catch (error) {
        if (status(error) !== 412) throw error;
      }
    })
  );
  const failed = saves.find((save) => save.status === 'rejected');
  if (failed) throw failed.reason;
}

/** The worker may delete objects but not list them, so name each one. */
export async function deleteImageVariants(bucket: Bucket, imageId: string, stamp: number): Promise<void> {
  if (!isImageId(imageId) || !isImageStamp(stamp)) return;
  await Promise.all(
    IMAGE_VARIANT_WIDTHS.map((width) =>
      bucket.file(imageVariantPath(imageId, stamp, width)).delete({ ignoreNotFound: true })
    )
  );
}

/** When an original is replaced in place, remove copies of its older picture. */
export async function retireReplacedVariants({
  firestore,
  bucket,
  path,
  generation,
}: {
  firestore: Firestore;
  bucket: Bucket;
  path: string;
  generation: string;
}): Promise<void> {
  if (!isPublicImagePath(path)) return;
  // Records are named after their file or link to it directly.
  const images = firestore.collection('images');
  const link = `https://storage.googleapis.com/${bucket.name}/${encodeURIComponent(path)}`;
  const matches = await Promise.all([
    images.where('name', '==', path.split('/').pop()).get(),
    images.where('downloadLink', '==', link).get(),
  ]);
  const ids = new Set(
    matches
      .flatMap((match) => match.docs)
      .filter((image) => publicImageSource(image.get('downloadLink'))?.path === path && isImageId(image.id))
      .map((image) => image.id)
  );
  for (const id of ids) {
    const [files] = await bucket.getFiles({ prefix: imageVariantFolder(id) });
    await Promise.all(
      files
        .filter((file) => file.metadata.metadata?.sourceGeneration !== generation)
        .map((file) => file.delete({ ignoreNotFound: true }))
    );
  }
}

/** Safe to repeat: finished variants are kept and only missing widths are made. */
export async function publishImageVariants({
  bucket,
  imageId,
  path,
  stamp,
  maxPixels,
}: {
  bucket: Bucket;
  imageId: string;
  path: string;
  stamp: number;
  maxPixels?: number;
}): Promise<{ result: ImageVariantResult; reason?: string; bytes?: number }> {
  if (!isPublicImagePath(path) || !isImageId(imageId) || !isImageStamp(stamp)) return { result: 'private' };
  const current = async () => {
    try {
      return (await bucket.file(path).getMetadata())[0];
    } catch (error) {
      if (status(error) === 404) return undefined;
      throw error;
    }
  };
  const source = await current();
  if (!source) return { result: 'missing' };
  if (!(Date.parse(String(source.timeCreated)) <= stamp)) return { result: 'replaced' };
  const stored = await Promise.all(
    IMAGE_VARIANT_WIDTHS.map(async (width) => (await bucket.file(imageVariantPath(imageId, stamp, width)).exists())[0])
  );
  const wanted = IMAGE_VARIANT_WIDTHS.filter((_, index) => !stored[index]);
  if (!wanted.length) return { result: 'exists' };
  if (Number(source.size) > MAX_IMAGE_BYTES) return { result: 'unsupported', reason: 'larger than 25 MB' };

  const generation = String(source.generation);
  let bytes: Buffer;
  try {
    [bytes] = await bucket.file(path, { generation }).download();
  } catch (error) {
    if (status(error) === 404) return { result: 'replaced' };
    throw error;
  }
  let rendered: Map<number, Buffer>;
  try {
    rendered = await renderImageVariants(bytes, wanted, maxPixels);
  } catch (error) {
    return { result: 'unsupported', reason: (error as Error).message };
  }
  let failure: unknown;
  try {
    await storeImageVariants(bucket, imageId, stamp, rendered, generation);
  } catch (error) {
    failure = error;
  }
  // The original may have been deleted or replaced while these were being written.
  if (String((await current())?.generation) !== generation) {
    await deleteImageVariants(bucket, imageId, stamp);
    return { result: 'replaced' };
  }
  if (failure) throw failure;
  return { result: 'created', bytes: [...rendered.values()].reduce((total, item) => total + item.length, 0) };
}
