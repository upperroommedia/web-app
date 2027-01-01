import sharp from 'sharp';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import {
  IMAGE_VARIANT_CACHE_CONTROL,
  IMAGE_VARIANT_WIDTHS,
  imageVariantPath,
} from '@upperroom/shared/shared/imageVariants';
import { deleteImageVariants, publishImageVariants, retireReplacedVariants } from '../../imageVariants';

const bucket = firebaseAdmin.storage().bucket('urm-app-images');
const path = 'speaker-images/cover-wide.jpeg';
const imageId = 'image-1';
const images = firebaseAdmin.firestore().collection('images');
const picture = (background: string, width = 1600, height = 900) =>
  sharp({ create: { width, height, channels: 3, background } })
    .jpeg()
    .toBuffer();
const names = async () => (await bucket.getFiles({ prefix: 'image-variants/' }))[0].map((file) => file.name).sort();
const expected = (stamp: number) => IMAGE_VARIANT_WIDTHS.map((width) => imageVariantPath(imageId, stamp, width)).sort();
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
async function upload(bytes: Buffer, name = path) {
  await bucket.file(name).save(bytes, { contentType: 'image/jpeg', resumable: false });
  await pause();
  return Date.now();
}
afterEach(async () => {
  await Promise.all((await images.listDocuments()).map((image) => image.delete()));
  await Promise.all((await bucket.getFiles())[0].map((file) => file.delete({ ignoreNotFound: true })));
});

test('stores every width without a token, once, with immutable caching', async () => {
  const stamp = await upload(await picture('green'));
  expect(await publishImageVariants({ bucket, imageId, path, stamp })).toMatchObject({ result: 'created' });
  expect(await names()).toEqual(expected(stamp));
  for (const width of IMAGE_VARIANT_WIDTHS) {
    const file = bucket.file(imageVariantPath(imageId, stamp, width));
    const [metadata] = await file.getMetadata();
    expect(metadata).toMatchObject({ contentType: 'image/webp', cacheControl: IMAGE_VARIANT_CACHE_CONTROL });
    expect(metadata.metadata?.firebaseStorageDownloadTokens).toBeUndefined();
    expect(await sharp((await file.download())[0]).metadata()).toMatchObject({ format: 'webp', width });
  }
  expect(await publishImageVariants({ bucket, imageId, path, stamp })).toMatchObject({ result: 'exists' });
});

test('finishes an interrupted run and never enlarges a small original', async () => {
  const stamp = await upload(await picture('green', 400, 225));
  await publishImageVariants({ bucket, imageId, path, stamp });
  await bucket.file(imageVariantPath(imageId, stamp, 640)).delete();
  expect(await publishImageVariants({ bucket, imageId, path, stamp })).toMatchObject({ result: 'created' });
  const [bytes] = await bucket.file(imageVariantPath(imageId, stamp, 640)).download();
  expect(await sharp(bytes).metadata()).toMatchObject({ width: 400 });
});

test('a replaced original never reuses the old URL and the old variants are retired', async () => {
  const first = await upload(await picture('green'));
  const link = (file: string) => 'https://storage.googleapis.com/urm-app-images/' + encodeURIComponent(file);
  await images.doc(imageId).set({ id: imageId, name: 'Imported title', downloadLink: link(path) });
  // Same file name in another folder: its variants must survive.
  await images
    .doc('other')
    .set({ id: 'other', name: 'cover-wide.jpeg', downloadLink: link('speaker-images/x/cover-wide.jpeg') });
  await upload(await picture('blue'), 'speaker-images/x/cover-wide.jpeg');
  const otherStamp = Date.now();
  await publishImageVariants({ bucket, imageId: 'other', path: 'speaker-images/x/cover-wide.jpeg', stamp: otherStamp });
  const others = (await names()).filter((name) => name.includes('/other/'));
  await publishImageVariants({ bucket, imageId, path, stamp: first });
  const second = await upload(await picture('red'));
  // The older record still says "first", but those bytes are gone.
  await bucket.file(imageVariantPath(imageId, first, 640)).delete();
  expect(await publishImageVariants({ bucket, imageId, path, stamp: first })).toMatchObject({ result: 'replaced' });
  await publishImageVariants({ bucket, imageId, path, stamp: second });
  const [current] = await bucket.file(path).getMetadata();
  await retireReplacedVariants({
    firestore: firebaseAdmin.firestore(),
    bucket,
    path,
    generation: String(current.generation),
  });
  expect(others).toHaveLength(4);
  expect(await names()).toEqual([...expected(second), ...others].sort());
});

test.each([
  [
    'its file name',
    'cover-wide.jpeg',
    'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/X?alt=media&token=T',
  ],
  [
    'a tokenised link',
    'Imported title',
    'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/X?alt=media&token=T',
  ],
  ['a plain link', 'Imported title', 'https://storage.googleapis.com/urm-app-images/X'],
  ['a plain link with its slash as it is', 'Imported title', 'https://storage.googleapis.com/urm-app-images/' + path],
])(
  'a replaced original is found by %s, and a late event for an older upload changes nothing',
  async (_by, name, link) => {
    await images.doc(imageId).set({ name, downloadLink: link.replace('X', encodeURIComponent(path)) });
    const retire = (generation: unknown) =>
      retireReplacedVariants({ firestore: firebaseAdmin.firestore(), bucket, path, generation: String(generation) });
    const generation = async () => (await bucket.file(path).getMetadata())[0].generation;
    const first = await upload(await picture('green'));
    const older = await generation();
    await publishImageVariants({ bucket, imageId, path, stamp: first });
    const second = await upload(await picture('red'));
    await publishImageVariants({ bucket, imageId, path, stamp: second });
    await retire(older);
    expect(await names()).toEqual([...expected(first), ...expected(second)].sort());
    await retire(await generation());
    expect(await names()).toEqual(expected(second));
  }
);

test.each(['durable-image-sources/uid/request/source', 'speaker-request-images/a.png'])(
  'a private original at %s is refused before it is read',
  async (name) => {
    const stamp = await upload(await picture('green'), name);
    const read = jest.spyOn(bucket, 'file');
    expect(await publishImageVariants({ bucket, imageId, path: name, stamp })).toMatchObject({ result: 'private' });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(await names()).toEqual([]);
  }
);

test('an original deleted while its variants are being made leaves nothing readable', async () => {
  const stamp = await upload(await picture('green'));
  const original = bucket.file.bind(bucket);
  let looks = 0;
  const spy = jest.spyOn(bucket, 'file').mockImplementation((name, options) => {
    const file = original(name, options);
    // The second look at the original's metadata is the check after writing.
    if (name === path && !options && ++looks === 2) {
      const read = file.getMetadata.bind(file) as () => Promise<never>;
      file.getMetadata = (async () => {
        expect(await names()).toHaveLength(4);
        await file.delete();
        return read();
      }) as typeof file.getMetadata;
    }
    return file;
  });
  expect(await publishImageVariants({ bucket, imageId, path, stamp })).toMatchObject({ result: 'replaced' });
  spy.mockRestore();
  expect(looks).toBe(2);
  expect(await names()).toEqual([]);
});

test('a missing or unreadable original reports why and stores nothing', async () => {
  expect(await publishImageVariants({ bucket, imageId, path, stamp: Date.now() })).toMatchObject({ result: 'missing' });
  const stamp = await upload(Buffer.from('not an image'));
  expect(await publishImageVariants({ bucket, imageId, path, stamp })).toMatchObject({ result: 'unsupported' });
  expect(await names()).toEqual([]);
});

test('deletion removes exactly one image, needs no listing and can be repeated', async () => {
  const stamp = await upload(await picture('green'));
  await publishImageVariants({ bucket, imageId, path, stamp });
  await publishImageVariants({ bucket, imageId, path, stamp: stamp + 1 });
  const list = jest.spyOn(bucket, 'getFiles');
  await deleteImageVariants(bucket, imageId, stamp);
  await deleteImageVariants(bucket, imageId, stamp);
  expect(list).not.toHaveBeenCalled();
  list.mockRestore();
  expect(await names()).toEqual(expected(stamp + 1));
});

test('saving a series keeps every field the browser needs to find a cover', async () => {
  const { normalizeCanonicalPublishingPatch } = await import('../../temporal/publishing/intent');
  const stored = { id: 'a'.repeat(64), downloadLink: 'link', dateAddedMillis: 1700000000000, cardPreview: true };
  await images.doc(stored.id).set(stored);
  // A search record may have dropped the flag; the save reads the canonical image again.
  const patch = await normalizeCanonicalPublishingPatch({
    patch: { images: [{ id: stored.id, downloadLink: 'link' }] },
    firestore: firebaseAdmin.firestore(),
  });
  expect(patch.images).toEqual([stored]);
});
