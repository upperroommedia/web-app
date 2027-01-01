import { createHash } from 'node:crypto';
import type { Bucket, File, FileMetadata } from '@google-cloud/storage';
import type { Firestore } from 'firebase-admin/firestore';
import {
  IMAGE_VARIANT_CACHE_CONTROL,
  IMAGE_VARIANT_WIDTHS,
  imageVariantFolder,
  imageVariantPath,
  imageVariantTarget,
  isImageId,
  isImageStamp,
  isPublicImagePath,
  isSubsplashImage,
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
/** An error's first line without links, which may carry a token. */
export const reasonOf = (error: unknown) =>
  String((error as Error)?.message ?? error)
    .replace(/https?:\/\/\S+/g, '[url]')
    .split('\n')[0]
    .slice(0, 160);

/** Subsplash's public CDN only: no redirects, no credentials, bounded size and type. */
export async function readSubsplashImage(link: string, get: typeof fetch = fetch): Promise<Buffer> {
  if (!isSubsplashImage(link)) throw new Error('Not a Subsplash CDN image');
  const response = await get(link, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200 || !/^image\/(jpeg|png|webp)$/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error(`Subsplash returned ${response.status} ${response.headers.get('content-type')}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new Error('larger than 25 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function renderImageVariants(
  bytes: Buffer,
  widths: readonly number[] = IMAGE_VARIANT_WIDTHS,
  maxPixels = 40_000_000
): Promise<Map<number, Buffer>> {
  // Loaded on demand so functions that never resize do not pay for the codec at startup.
  const { default: sharp } = await import('sharp');
  const rendered = new Map<number, Buffer>();
  // One at a time: a large interlaced image is decoded whole for each width, and
  // four of those at once do not fit in the function's memory.
  for (const width of widths)
    rendered.set(
      width,
      await sharp(bytes, { limitInputPixels: maxPixels, failOn: 'error' })
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer()
    );
  return rendered;
}

/** What a copy was made from: a file's path, or a Subsplash link, and its generation. */
export interface VariantSource {
  from: string;
  generation: string;
}
const SUBSPLASH = 'subsplash';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
/**
 * Whether a stored copy shows this source's present picture. Copies made before
 * `source` was recorded carry only the generation. That is enough for a file in
 * Storage, where each upload has its own. For Subsplash, accept such a copy only
 * if the record has not been written since the copy was made.
 */
export function isCopyOf(stored: FileMetadata | undefined, source: VariantSource, recordWritten: number): boolean {
  const made = stored?.metadata;
  if (!stored || !made || made.sourceGeneration !== source.generation) return false;
  if (made.source) return made.source === digest(source.from);
  return source.generation !== SUBSPLASH || Date.parse(String(stored.timeCreated)) > recordWritten;
}

/** Never overwrites: a published URL is cached as immutable. */
export async function storeImageVariants(
  bucket: Bucket,
  imageId: string,
  stamp: number,
  rendered: Map<number, Buffer>,
  sourceGeneration: string,
  from?: string
): Promise<void> {
  const made = { sourceGeneration, ...(from && { source: digest(from) }) };
  // Wait for every save, even after a failure, so none lands after the caller's final check.
  const saves = await Promise.allSettled(
    [...rendered].map(async ([width, bytes]) => {
      try {
        await bucket.file(imageVariantPath(imageId, stamp, width)).save(bytes, {
          resumable: false,
          contentType: 'image/webp',
          preconditionOpts: { ifGenerationMatch: 0 },
          metadata: { cacheControl: IMAGE_VARIANT_CACHE_CONTROL, metadata: made },
        });
      } catch (error) {
        if (status(error) !== 412) throw error;
      }
    })
  );
  const failed = saves.find((save) => save.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Delete an object that may already be gone. Google can answer 403 instead of 404
 * to an identity that may not list. Accept that only when the object cannot be read
 * and this identity does hold the permission, so a lost permission still fails.
 */
export async function deleteIfPresent(
  bucket: Bucket,
  file: File,
  options: { ifGenerationMatch?: string } = {}
): Promise<void> {
  try {
    await file.delete({ ignoreNotFound: true, ...options });
  } catch (error) {
    if (status(error) !== 403) throw error;
    const read = await file.getMetadata().then(() => 200, status);
    if (read === 404) return;
    if (read !== 403) throw error;
    const needed = ['storage.objects.delete', 'storage.objects.get'];
    const [held] = await bucket.iam.testPermissions(needed);
    if (!needed.every((permission) => held[permission])) throw error;
  }
}

/** The worker may delete objects but not list them, so name each one. */
export async function deleteImageVariants(bucket: Bucket, imageId: string, stamp: number): Promise<void> {
  if (!isImageId(imageId) || !isImageStamp(stamp)) return;
  await Promise.all(
    IMAGE_VARIANT_WIDTHS.map((width) => deleteIfPresent(bucket, bucket.file(imageVariantPath(imageId, stamp, width))))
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
  // Imported records are named after their title, and most links end in a token.
  const images = firestore.collection('images');
  const encoded = encodeURIComponent(path);
  // The plain form is found with its slashes encoded or not, and however much else is.
  const plain = [encoded, path.split('/').map(encodeURIComponent).join('/'), encodeURI(path), path];
  const links = [
    ...[...new Set(plain)].map((name) => `https://storage.googleapis.com/${bucket.name}/${name}`),
    `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encoded}`,
  ];
  const matches = await Promise.all([
    images.where('name', '==', path.split('/').pop()).get(),
    ...links.map((link) =>
      images
        .where('downloadLink', '>=', link)
        .where('downloadLink', '<', link + '\uf8ff')
        .get()
    ),
  ]);
  const ids = new Set(
    matches
      .flatMap((match) => match.docs)
      .filter((image) => publicImageSource(image.get('downloadLink'))?.path === path && isImageId(image.id))
      .map((image) => image.id)
  );
  if (!ids.size) return;
  const copies = (await Promise.all([...ids].map((id) => bucket.getFiles({ prefix: imageVariantFolder(id) })))).flatMap(
    ([files]) => files
  );
  const replaced = copies.filter((file) => file.metadata.metadata?.sourceGeneration !== generation);
  if (!replaced.length) return;
  // Events can arrive late or out of order. Look after listing: if this upload is
  // still the current one, nothing in the list can be a copy of a newer one.
  const [current] = await bucket
    .file(path)
    .getMetadata()
    .catch((error) => {
      if (status(error) === 404) return [undefined];
      throw error;
    });
  if (String(current?.generation) !== generation) return;
  await Promise.all(replaced.map((file) => file.delete({ ignoreNotFound: true })));
}

const total = (rendered: Map<number, Buffer>) => [...rendered.values()].reduce((sum, item) => sum + item.length, 0);
/** The widths still to make. Removes any copy of another picture, so its place is free. */
async function wantedWidths(
  bucket: Bucket,
  imageId: string,
  stamp: number,
  keep: (stored: FileMetadata) => boolean
): Promise<number[]> {
  const wanted = await Promise.all(
    IMAGE_VARIANT_WIDTHS.map(async (width) => {
      const file = bucket.file(imageVariantPath(imageId, stamp, width));
      const stored = await metadataOf(file);
      if (stored && keep(stored)) return false;
      if (stored)
        await file
          .delete({ ignoreNotFound: true, ifGenerationMatch: stored.generation })
          // Another run has just replaced it. The caller looks again after storing.
          .catch((error) => {
            if (status(error) !== 412) throw error;
          });
      return true;
    })
  );
  return IMAGE_VARIANT_WIDTHS.filter((_, index) => wanted[index]);
}
async function metadataOf(file: File): Promise<FileMetadata | undefined> {
  try {
    return (await file.getMetadata())[0];
  } catch (error) {
    if (status(error) === 404) return undefined;
    throw error;
  }
}

/** Safe to repeat: copies of this very picture are kept and only the others are made. */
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
  const original = await metadataOf(bucket.file(path));
  const replaced = original && !(Date.parse(String(original.timeCreated)) <= stamp);
  if (!original || replaced) {
    // Nothing can be made, but a copy of some other picture must not stay.
    await wantedWidths(bucket, imageId, stamp, ({ metadata }) => metadata?.source === digest(path));
    return { result: replaced ? 'replaced' : 'missing' };
  }
  const source = { from: path, generation: String(original.generation) };
  const wanted = await wantedWidths(bucket, imageId, stamp, (stored) => isCopyOf(stored, source, 0));
  if (!wanted.length) return { result: 'exists' };
  if (Number(original.size) > MAX_IMAGE_BYTES) return { result: 'unsupported', reason: 'larger than 25 MB' };

  let bytes: Buffer;
  try {
    [bytes] = await bucket.file(path, { generation: source.generation }).download();
  } catch (error) {
    if (status(error) === 404) return { result: 'replaced' };
    throw error;
  }
  let rendered: Map<number, Buffer>;
  try {
    rendered = await renderImageVariants(bytes, wanted, maxPixels);
  } catch (error) {
    return { result: 'unsupported', reason: reasonOf(error) };
  }
  let failure: unknown;
  try {
    await storeImageVariants(bucket, imageId, stamp, rendered, source.generation, path);
  } catch (error) {
    failure = error;
  }
  // The original may have been deleted or replaced while these were being written.
  if (String((await metadataOf(bucket.file(path)))?.generation) !== source.generation) {
    await deleteImageVariants(bucket, imageId, stamp);
    return { result: 'replaced' };
  }
  if (failure) throw failure;
  return { result: 'created', bytes: total(rendered) };
}

type ImageRecord = Parameters<typeof imageVariantTarget>[0];
/** Links to one picture can differ only in their token. */
const picture = (image: ImageRecord) => publicImageSource(image?.downloadLink)?.path ?? image?.downloadLink;
const samePicture = (one: ImageRecord, other: ImageRecord) =>
  one?.dateAddedMillis === other?.dateAddedMillis && picture(one) === picture(other);

/**
 * Make the stored copies match an `images` record as it is now. The trigger and the
 * batch both use this, so nothing else makes copies. `before` and `after` are the
 * event's record; decisions use a fresh read, because events can arrive late or
 * twice. A record's link never chooses what is fetched: only a public file in this
 * project's own images bucket or Subsplash's CDN is ever read.
 *
 * Runs for one image can overlap. Each ends by reading the record again and finding
 * only copies of its present picture, so whichever finishes last leaves them right.
 */
export async function syncImageVariants({
  firestore,
  bucket,
  imageId,
  before,
  after,
  stamp,
  maxPixels,
  get = fetch,
}: {
  firestore: Firestore;
  bucket: Bucket;
  imageId: string;
  before?: ImageRecord;
  after?: ImageRecord;
  /** Only for the batch: the date on a copy of the record embedded elsewhere. */
  stamp?: number;
  maxPixels?: number;
  get?: typeof fetch;
}): Promise<{ result: ImageVariantResult | 'unchanged' | 'deleted'; reason?: string; bytes?: number }> {
  if (!isImageId(imageId) || (before && after && samePicture(before, after))) return { result: 'unchanged' };
  const read = async () => {
    const record = await firestore.collection('images').doc(imageId).get();
    if (!record.exists) return undefined;
    const image: NonNullable<ImageRecord> = { ...record.data(), id: imageId };
    if (stamp) image.dateAddedMillis = stamp;
    return { image, written: record.updateTime!.toMillis() };
  };
  let made: Awaited<ReturnType<typeof syncImageVariants>> | undefined;
  let current = await read();
  for (let attempt = 0; attempt < 8; attempt++) {
    const image = current?.image;
    const target = imageVariantTarget(image, bucket.name);
    let done: Awaited<ReturnType<typeof syncImageVariants>>;
    if (!image) {
      // Whoever deleted the record, no copy may stay public, whatever its date or source.
      const [copies] = await bucket.getFiles({ prefix: imageVariantFolder(imageId) });
      await Promise.all(copies.map((copy) => copy.delete({ ignoreNotFound: true })));
      done = { result: 'deleted' };
    } else if (target?.bucket !== bucket.name) {
      // The copies of a picture that gave way to a private one under the same date.
      if (before && before.dateAddedMillis === image.dateAddedMillis)
        await deleteImageVariants(bucket, imageId, Number(before.dateAddedMillis));
      done = { result: 'private' };
    } else {
      const path = publicImageSource(image.downloadLink)?.path;
      const copies = { bucket, imageId, stamp: target.stamp, maxPixels };
      done = path
        ? await publishImageVariants({ ...copies, path })
        : await publishSubsplashVariants({ ...copies, link: image.downloadLink!, written: current!.written, get });
    }
    const now = await read();
    if (image ? now && samePicture(image, now.image) : !now) {
      if (done.result === 'exists' && made) return made;
      if (done.result !== 'created') return done;
      // Look once more: another run may have stored a copy of an older picture first.
      made = { ...done, bytes: (done.bytes ?? 0) + (made?.bytes ?? 0) };
    } else {
      made = undefined;
      if (image && target && now?.image.dateAddedMillis !== image.dateAddedMillis)
        await deleteImageVariants(bucket, imageId, target.stamp);
    }
    current = now;
  }
  throw new Error('The record or its copies kept changing');
}

async function publishSubsplashVariants({
  bucket,
  imageId,
  stamp,
  link,
  written,
  maxPixels,
  get,
}: {
  bucket: Bucket;
  imageId: string;
  stamp: number;
  link: string;
  written: number;
  maxPixels?: number;
  get: typeof fetch;
}): Promise<{ result: ImageVariantResult; reason?: string; bytes?: number }> {
  const source = { from: link, generation: SUBSPLASH };
  const wanted = await wantedWidths(bucket, imageId, stamp, (stored) => isCopyOf(stored, source, written));
  if (!wanted.length) return { result: 'exists' };
  const bytes = await readSubsplashImage(link, get);
  let rendered: Map<number, Buffer>;
  try {
    rendered = await renderImageVariants(bytes, wanted, maxPixels);
  } catch (error) {
    return { result: 'unsupported', reason: reasonOf(error) };
  }
  await storeImageVariants(bucket, imageId, stamp, rendered, SUBSPLASH, link);
  return { result: 'created', bytes: total(rendered) };
}
