import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { IMAGE_VARIANT_WIDTHS, imageVariantPath, imageVariantSet } from '@upperroom/shared/shared/imageVariants';
import { runImageVariantBatch } from '../../helpers/batchImageVariants';
import { readSubsplashImage, storeImageVariants } from '../../imageVariants';

const project = 'urm-app';
const firestore = firebaseAdmin.firestore();
const bucket = firebaseAdmin.storage().bucket('urm-app-images');
const endpoint =
  'http://' + (process.env.FIREBASE_STORAGE_EMULATOR_HOST ?? '127.0.0.1:19199').replace(/^https?:\/\//, '');
const collections = ['images', 'series', 'lists', 'sermons', 'speakers', 'topics'];
const tokenised = (path: string) =>
  'https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/' +
  encodeURIComponent(path) +
  '?alt=media&token=SECRET';
const plain = (path: string) => 'https://storage.googleapis.com/urm-app-images/' + encodeURIComponent(path);
const cdn = (name: string) => 'https://cdn.subsplash.com/images/9XTSHD/_source/' + name + '/image.png';
const picture = (background: string, width = 1200, height = 675) =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer();

let out: string;
let stamp: number;
const get = (async (input: string, options: RequestInit) => {
  if (!String(input).startsWith('https://cdn.subsplash.com/')) return fetch(input, options);
  expect(options).toMatchObject({ redirect: 'error', credentials: 'omit' });
  return new Response(new Uint8Array(await picture('orange')), { headers: { 'content-type': 'image/png' } });
}) as typeof fetch;
const run = (apply?: string) =>
  runImageVariantBatch({ firestore, bucket, project, apply, out, endpoint, get, log: () => undefined });
const names = async () => (await bucket.getFiles({ prefix: 'image-variants/' }))[0].map((file) => file.name).sort();
const wanted = (id: string, at = stamp) => IMAGE_VARIANT_WIDTHS.map((width) => imageVariantPath(id, at, width));
const save = async (path: string, bytes: Buffer) => {
  await bucket.file(path).save(bytes, { contentType: 'image/png', resumable: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
};
const clear = async () => {
  await Promise.all((await bucket.getFiles())[0].map((file) => file.delete({ ignoreNotFound: true })));
  for (const name of collections)
    await Promise.all((await firestore.collection(name).listDocuments()).map((document) => document.delete()));
};
/** Everything the batch must leave exactly as it found it. */
const untouched = async () => {
  const files = (await bucket.getFiles())[0].filter((file) => !file.name.startsWith('image-variants/'));
  const documents = [];
  for (const name of collections)
    for (const document of (await firestore.collection(name).get()).docs)
      documents.push([document.ref.path, document.updateTime.valueOf(), document.data()]);
  return JSON.stringify([
    files.map((file) => [file.name, file.metadata.generation, file.metadata.metageneration]),
    documents,
  ]);
};

beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), 'variant-batch-'));
  await clear();
  for (const name of ['green', 'blue', 'late', 'hosted'])
    await save(`speaker-images/${name}.png`, await picture(name === 'blue' ? 'blue' : 'green'));
  await save('speaker-images/huge.png', await picture('red', 9000, 5000));
  await save('speaker-images/corrupt.png', Buffer.from('not an image'));
  await save('durable-image-sources/uid/request/source', await picture('purple'));
  stamp = Date.now();
  await save('speaker-images/late.png', await picture('red'));
  const image = (id: string, downloadLink: string, dateAddedMillis: unknown = stamp) =>
    firestore.collection('images').doc(id).set({ id, downloadLink, dateAddedMillis, type: 'wide' });
  await Promise.all([
    image('green', plain('speaker-images/green.png')),
    image('blue', tokenised('speaker-images/blue.png')),
    image('hosted', plain('speaker-images/hosted.png')),
    image('late', plain('speaker-images/late.png')),
    image('huge', plain('speaker-images/huge.png')),
    image('corrupt', plain('speaker-images/corrupt.png')),
    image('missing', plain('speaker-images/missing.png')),
    image('subsplash-only', cdn('only')),
    image('private', tokenised('durable-image-sources/uid/request/source')),
    image('undated', plain('speaker-images/green.png'), null),
  ]);
  const copy = (id: string, downloadLink: string, dateAddedMillis = stamp) => ({ id, downloadLink, dateAddedMillis });
  await firestore
    .collection('lists')
    .doc('pascha')
    // Same image, but linked to Subsplash and stamped again on import.
    .set({ images: [copy('hosted', cdn('hosted'), stamp + 5000), copy('unknown', cdn('unknown'))] });
  await firestore
    .collection('sermons')
    .doc('sermon')
    .set({
      images: [copy('green', plain('speaker-images/green.png'))],
      seriesImage: copy('blue', tokenised('speaker-images/blue.png')),
    });
  await firestore
    .collection('speakers')
    .doc('speaker')
    .set({
      images: [copy('elsewhere', plain('speaker-images/x.png').replace('urm-app-images', 'urm-app-staging-images'))],
    });
});
afterEach(async () => {
  await clear();
  await rm(out, { recursive: true, force: true });
});

test('a dry run converts everything in memory, explains every exception and writes nothing', async () => {
  const before = await untouched();
  const summary = await run();
  expect(await names()).toEqual([]);
  expect(await untouched()).toBe(before);
  expect(summary).toMatchObject({
    mode: 'dry run',
    imageDocuments: 10,
    versions: 9,
    objectsToWrite: 24,
    subsplashLinkedCopies: { copies: 2, images: 2, withOriginalInOurBucket: 1 },
    status: {
      'convertible (canonical, storage)': 4,
      'convertible (canonical, subsplash)': 1,
      'convertible (embedded, storage)': 1,
    },
    notEligible: {
      'canonical: private, third-party or no usable date': 2,
      'embedded: no images document': 1,
      'embedded: stored by the other project': 1,
    },
  });
  expect(summary.needsAttention.map((row) => [row.imageId, row.status]).sort()).toEqual([
    ['corrupt', 'unsupported'],
    ['late', 'replaced'],
    ['missing', 'missing'],
  ]);
  expect(summary.verified).toBeUndefined();
  const file = await readFile(summary.resultFile, 'utf8');
  expect(file.trim().split('\n')).toHaveLength(9);
  expect(file + JSON.stringify(summary)).not.toMatch(/SECRET|https?:/);
});

test('apply stores four readable widths per image, and the browser asks for exactly those files', async () => {
  const before = await untouched();
  const summary = await run(project);
  expect(await untouched()).toBe(before);
  const stored = await names();
  expect(stored).toEqual(
    [
      ...['green', 'blue', 'hosted', 'huge', 'subsplash-only'].flatMap((id) => wanted(id)),
      ...wanted('hosted', stamp + 5000),
    ].sort()
  );
  expect(summary.verified).toEqual({ versions: 6, incomplete: [], unreadable: [], originalsChanged: 0 });

  const copies = [];
  for (const name of collections)
    for (const document of (await firestore.collection(name).get()).docs)
      copies.push(
        ...(name === 'images' ? [document.data()] : [...document.get('images'), document.get('seriesImage')])
      );
  const requested = new Set<string>();
  for (const copy of copies.filter(Boolean))
    for (const entry of imageVariantSet(copy, bucket.name)?.srcSet.split(', ') ?? []) {
      const url = new URL(entry.split(' ')[0]);
      if (url.pathname.startsWith('/v0/b/urm-app-images/'))
        requested.add(decodeURIComponent(url.pathname.split('/o/')[1]));
    }
  const unconvertible = /\/(corrupt|late|missing|unknown)\//;
  expect([...requested].filter((name) => !unconvertible.test(name)).sort()).toEqual(stored);
});

test('a rerun writes nothing, then fills only what is missing or new', async () => {
  await run(project);
  const generations = async () =>
    new Map(
      (await bucket.getFiles({ prefix: 'image-variants/' }))[0].map((file) => [file.name, file.metadata.generation])
    );
  const first = await generations();
  expect(await run(project)).toMatchObject({ objectsToWrite: 0, verified: { versions: 6, incomplete: [] } });
  expect(await generations()).toEqual(first);

  await bucket.file(imageVariantPath('green', stamp, 640)).delete();
  await save('speaker-images/new.png', await picture('white'));
  const added = Date.now();
  await firestore
    .collection('images')
    .doc('new')
    .set({ downloadLink: plain('speaker-images/new.png'), dateAddedMillis: added });
  expect(await run(project)).toMatchObject({
    objectsToWrite: 5,
    verified: { versions: 7, incomplete: [], unreadable: [] },
  });
  const second = await generations();
  for (const [name, generation] of first)
    if (name !== imageVariantPath('green', stamp, 640)) expect(second.get(name)).toBe(generation);
});

test('a copy of another picture is replaced, and copies from before their source was recorded are kept', async () => {
  const red = await picture('red', 40, 40);
  const copies = new Map(IMAGE_VARIANT_WIDTHS.map((width) => [width, red]));
  const generation = async (path: string) => String((await bucket.file(path).getMetadata())[0].generation);
  const existing = async (id: string) =>
    (await bucket.getFiles({ prefix: `image-variants/v1/${id}/` }))[0].map((file) => file.metadata.generation);
  await storeImageVariants(bucket, 'green', stamp, copies, await generation('speaker-images/green.png'));
  await storeImageVariants(bucket, 'blue', stamp, copies, await generation('speaker-images/green.png'));
  const kept = await existing('green');
  expect((await run()).status).toMatchObject({
    'complete (canonical, storage)': 1,
    'convertible (canonical, storage)': 3,
  });
  expect((await run(project)).status).toMatchObject({
    'complete (canonical, storage)': 1,
    'created (canonical, storage)': 3,
  });
  expect(await existing('green')).toEqual(kept);
  const [bytes] = await bucket.file(imageVariantPath('blue', stamp, 160)).download();
  const [, , blue] = await sharp(bytes).raw().toBuffer();
  expect(blue).toBeGreaterThan(200);
});

test('newer content under the same image ID gets a new URL and never the old one', async () => {
  await run(project);
  await save('speaker-images/green.png', await picture('red'));
  const again = Date.now();
  await firestore.collection('images').doc('green').update({ dateAddedMillis: again });
  const summary = await run(project);
  // The sermon's copy still has the old date, so it is reported and shows the original.
  expect(summary.needsAttention).toContainEqual(
    expect.objectContaining({ imageId: 'green', stamp, status: 'replaced', record: 'embedded' })
  );
  const [bytes] = await bucket.file(imageVariantPath('green', again, 160)).download();
  const [red, green] = await sharp(bytes).raw().toBuffer();
  expect(red).toBeGreaterThan(200);
  expect(green).toBeLessThan(50);
});

test('one failed image does not stop the batch, and a rerun finishes it', async () => {
  const failing = (async (input: string, options: RequestInit) => {
    if (String(input).startsWith('https://cdn.subsplash.com/')) throw new Error('reset by ' + input);
    return fetch(input, options);
  }) as typeof fetch;
  const summary = await runImageVariantBatch({
    firestore,
    bucket,
    project,
    apply: project,
    out,
    endpoint,
    get: failing,
    log: () => undefined,
  });
  expect(summary.needsAttention).toContainEqual(
    expect.objectContaining({ imageId: 'subsplash-only', status: 'failed', reason: 'reset by [url]' })
  );
  expect(summary.verified).toMatchObject({ versions: 5, incomplete: [], unreadable: [] });
  expect(await run(project)).toMatchObject({ objectsToWrite: 4, verified: { versions: 6 } });
});

test('nothing is read or written for a wrong project, an inexact apply or unexpected rules', async () => {
  const base = { firestore, bucket, project, out, endpoint, get, log: () => undefined };
  const collection = jest.spyOn(firestore, 'collection');
  for (const change of [
    { apply: 'urm-app-staging' },
    { apply: '' },
    { project: 'other' },
    { project: 'urm-app-staging' },
    { concurrency: 0 },
    // A grant or rules change that exposed private uploads must stop the batch.
    { get: (async () => new Response('', { status: 200 })) as typeof fetch },
  ])
    await expect(runImageVariantBatch({ ...base, ...change })).rejects.toThrow();
  expect(collection).not.toHaveBeenCalled();
  collection.mockRestore();
  expect(await names()).toEqual([]);
});

test('Subsplash reads refuse other hosts, other types and oversized bodies', async () => {
  const reply = (body: BodyInit, type = 'image/png', status = 200) =>
    (async () => new Response(body, { status, headers: { 'content-type': type } })) as typeof fetch;
  await expect(readSubsplashImage('https://cdn.subsplash.com.evil.test/a.png', reply('x'))).rejects.toThrow('Not a');
  await expect(readSubsplashImage(cdn('a'), reply('<svg/>', 'image/svg+xml'))).rejects.toThrow('svg');
  await expect(readSubsplashImage(cdn('a'), reply('no', 'image/png', 403))).rejects.toThrow('403');
  await expect(readSubsplashImage(cdn('a'), reply(new Uint8Array(26 * 1024 * 1024)))).rejects.toThrow('25 MB');
});
