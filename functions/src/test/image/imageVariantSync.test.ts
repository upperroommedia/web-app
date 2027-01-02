import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Storage } from '@google-cloud/storage';
import sharp from 'sharp';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { IMAGE_VARIANT_WIDTHS, imageVariantPath } from '@upperroom/shared/shared/imageVariants';
import storeImageVariantsTrigger from '../../imageVariantTrigger';
import {
  MAX_IMAGE_BYTES,
  publishImageVariants,
  renderImageVariants,
  storeImageVariants,
  syncImageVariants,
} from '../../imageVariants';

const firestore = firebaseAdmin.firestore();
const bucket = firebaseAdmin.storage().bucket('urm-app-images');
const images = firestore.collection('images');
const imageId = 'image-1';
const path = 'speaker-images/cover-wide.jpeg';
const link = (file: string, name = 'urm-app-images') =>
  `https://firebasestorage.googleapis.com/v0/b/${name}/o/${encodeURIComponent(file)}?alt=media&token=SECRET`;
const cdn = 'https://cdn.subsplash.com/images/9XTSHD/_source/a/image.png';
const picture = (background: string, width = 1200, height = 675) =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer();
const names = async () => (await bucket.getFiles({ prefix: 'image-variants/' }))[0].map((file) => file.name).sort();
const wanted = (...stamps: number[]) =>
  stamps.flatMap((stamp) => IMAGE_VARIANT_WIDTHS.map((width) => imageVariantPath(imageId, stamp, width))).sort();
const color = async (stamp: number, width = 320) => {
  const [bytes] = await bucket.file(imageVariantPath(imageId, stamp, width)).download();
  const [r, g, b] = await sharp(bytes).resize(1, 1).removeAlpha().raw().toBuffer();
  return r > 120 ? 'red' : b > 120 ? 'blue' : g > 80 ? 'green' : 'other';
};
async function upload(name: string, bytes: Buffer) {
  await bucket.file(name).save(bytes, { contentType: 'image/png', resumable: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return Date.now();
}
const noFetch = jest.fn(async () => {
  throw new Error('nothing may be fetched');
}) as unknown as jest.MockedFunction<typeof fetch>;
const sync = (options: Partial<Parameters<typeof syncImageVariants>[0]> = {}) =>
  syncImageVariants({ firestore, bucket, imageId, get: noFetch, ...options });

afterEach(async () => {
  jest.restoreAllMocks();
  noFetch.mockClear();
  await Promise.all((await images.listDocuments()).map((image) => image.delete()));
  await Promise.all((await bucket.getFiles())[0].map((file) => file.delete({ ignoreNotFound: true })));
});

test('a new public record gets its copies, whoever wrote it, and repeating is harmless', async () => {
  const stamp = await upload(path, await picture('green'));
  await images.doc(imageId).set({ downloadLink: link(path), dateAddedMillis: stamp });
  expect(await sync()).toMatchObject({ result: 'created' });
  expect(await names()).toEqual(wanted(stamp));
  expect(await sync()).toMatchObject({ result: 'exists' });
  expect(noFetch).not.toHaveBeenCalled();
});

test('a record linked to the Subsplash CDN gets copies, and deleting it removes them', async () => {
  await images.doc(imageId).set({ downloadLink: cdn, dateAddedMillis: 100 });
  const bytes = await picture('blue');
  const get = jest.fn(
    async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } })
  ) as unknown as typeof fetch;
  expect(await sync({ get })).toMatchObject({ result: 'created' });
  expect(get).toHaveBeenCalledWith(cdn, expect.objectContaining({ redirect: 'error', credentials: 'omit' }));
  // Another date, as some imported covers have, and another image that must survive.
  const rendered = new Map([[640, bytes]]);
  await storeImageVariants(bucket, imageId, 200, rendered, 'subsplash');
  await storeImageVariants(bucket, 'image-10', 100, rendered, 'subsplash');
  await images.doc(imageId).delete();
  expect(await sync()).toEqual({ result: 'deleted' });
  expect(await names()).toEqual([imageVariantPath('image-10', 100, 640)]);
});

test.each([
  ['a private upload', link('durable-image-sources/uid/request/source')],
  ['a speaker request', link('speaker-request-images/a.png')],
  ['an audio upload source', link('durable-upload-sources/uid/job/source')],
  ['a path that climbs out of the public folder', link('speaker-images/../durable-image-sources/a')],
  ['another project', link(path, 'urm-app-staging-images')],
  ['another bucket', link(path, 'attacker-images')],
  ['any other address', 'https://example.test/a.png'],
  ['the metadata service', 'http://169.254.169.254/computeMetadata/v1/'],
  ['Subsplash without https', cdn.replace('https:', 'http:')],
  ['a blob link that borrows the Subsplash origin', 'blob:' + cdn],
  ['a lookalike host', 'https://cdn.subsplash.com.example.test/a.png'],
  ['a host hidden behind a user name', 'https://cdn.subsplash.com@example.test/a.png'],
  ['another port', 'https://cdn.subsplash.com:8443/a.png'],
])('%s is refused before anything is read', async (_name, downloadLink) => {
  await images.doc(imageId).set({ downloadLink, dateAddedMillis: 100 });
  const file = jest.spyOn(bucket, 'file');
  expect(await sync()).toEqual({ result: 'private' });
  expect(file).not.toHaveBeenCalled();
  expect(noFetch).not.toHaveBeenCalled();
});

test.each([
  ['a redirect', () => Promise.reject(new TypeError('redirect mode is set to error'))],
  ['a page instead of a picture', async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })],
  [
    'more than 25 MB',
    async () => new Response(new Uint8Array(MAX_IMAGE_BYTES + 1), { headers: { 'content-type': 'image/png' } }),
  ],
])('Subsplash answering with %s stores nothing', async (_name, get) => {
  await images.doc(imageId).set({ downloadLink: cdn, dateAddedMillis: 100 });
  await expect(sync({ get: get as unknown as typeof fetch })).rejects.toThrow();
  expect(await names()).toEqual([]);
});

test('a file over 25 MB or 40 megapixels is reported once and never downloaded or stored', async () => {
  const original = bucket.file.bind(bucket);
  const stamp = await upload(path, await picture('green'));
  await images.doc(imageId).set({ downloadLink: link(path), dateAddedMillis: stamp });
  const download = jest.fn();
  jest.spyOn(bucket, 'file').mockImplementation((name, options) => {
    const file = original(name, options);
    if (name === path) {
      file.getMetadata = (async () => [
        { ...(await original(path).getMetadata())[0], size: MAX_IMAGE_BYTES + 1 },
      ]) as never;
      file.download = download as never;
    }
    return file;
  });
  expect(await sync()).toMatchObject({ result: 'unsupported', reason: 'larger than 25 MB' });
  expect(download).not.toHaveBeenCalled();
  jest.restoreAllMocks();
  const large = await upload(path, await picture('green', 8000, 5001));
  await images.doc(imageId).set({ downloadLink: link(path), dateAddedMillis: large });
  expect(await sync()).toMatchObject({ result: 'unsupported' });
  expect(await names()).toEqual([]);
});

test('an unrelated change to a record does no work, and neither does a new token for the same picture', async () => {
  const before = { downloadLink: link(path), dateAddedMillis: 100 };
  const read = jest.spyOn(firestore, 'collection');
  expect(await sync({ before, after: { ...before, subsplashId: 'x' } as typeof before })).toEqual({
    result: 'unchanged',
  });
  expect(await sync({ before, after: { ...before, downloadLink: before.downloadLink + '2' } })).toEqual({
    result: 'unchanged',
  });
  expect(read).not.toHaveBeenCalled();
});

test('a new picture under the old date does not keep the old copies', async () => {
  await upload('speaker-images/red.png', await picture('red'));
  const stamp = await upload(path, await picture('blue'));
  const before = { downloadLink: link('speaker-images/red.png'), dateAddedMillis: stamp };
  const after = { downloadLink: link(path), dateAddedMillis: stamp };
  await images.doc(imageId).set(before);
  await sync();
  await images.doc(imageId).set(after);
  expect(await sync({ before, after })).toMatchObject({ result: 'created' });
  expect(await color(stamp)).toBe('blue');
});

test.each(['date', 'picture', 'deleted'])(
  'a record whose %s changes while its copies are made ends with the right ones only',
  async (change) => {
    await upload('speaker-images/red.png', await picture('red'));
    const stamp = await upload(path, await picture('blue'));
    const record = images.doc(imageId);
    await record.set({ downloadLink: link(path), dateAddedMillis: stamp });
    const original = bucket.file.bind(bucket);
    let changed = false;
    jest.spyOn(bucket, 'file').mockImplementation((name, options) => {
      const file = original(name, options);
      if (name === path && options && !changed) {
        const download = file.download.bind(file) as () => Promise<[Buffer]>;
        file.download = (async () => {
          changed = true;
          if (change === 'deleted') await record.delete();
          else if (change === 'date') await record.update({ dateAddedMillis: stamp + 5 });
          else await record.update({ downloadLink: link('speaker-images/red.png') });
          return download();
        }) as typeof file.download;
      }
      return file;
    });
    await sync();
    expect(changed).toBe(true);
    expect(await names()).toEqual(change === 'deleted' ? [] : wanted(change === 'date' ? stamp + 5 : stamp));
    if (change !== 'deleted')
      expect(await color(change === 'date' ? stamp + 5 : stamp)).toBe(change === 'date' ? 'blue' : 'red');
  }
);

const every = async (background: string) => {
  const bytes = await picture(background, 40, 40);
  return new Map(IMAGE_VARIANT_WIDTHS.map((width) => [width, bytes]));
};
const generationOf = async (name: string) => String((await bucket.file(name).getMetadata())[0].generation);
const stored = async () =>
  new Map((await bucket.getFiles({ prefix: 'image-variants/' }))[0].map((f) => [f.name, f.metadata.generation]));

test('the widths are made one after another, so a large image fits in memory', async () => {
  const bytes = await picture('green', 3000, 2000);
  let most = 0;
  const timer = setInterval(() => {
    // Only "process": one image moving from the queue to processing between the two reads counts twice.
    most = Math.max(most, sharp.counters().process);
  }, 1);
  const rendered = await renderImageVariants(bytes);
  clearInterval(timer);
  expect([...rendered.keys()]).toEqual([...IMAGE_VARIANT_WIDTHS]);
  expect(most).toBe(1);
});

test.each(['another file', 'an older upload', 'another file with the same generation'])(
  'copies left from %s are replaced, and the right ones are kept',
  async (left) => {
    const stamp = await upload(path, await picture('blue'));
    await images.doc(imageId).set({ downloadLink: link(path), dateAddedMillis: stamp });
    const generation = await generationOf(path);
    await storeImageVariants(
      bucket,
      imageId,
      stamp,
      await every('red'),
      left === 'another file with the same generation' ? generation : '1',
      left === 'an older upload' ? path : 'speaker-images/red.png'
    );
    await bucket.file(imageVariantPath(imageId, stamp, 160)).delete();
    expect(await sync()).toMatchObject({ result: 'created' });
    for (const width of IMAGE_VARIANT_WIDTHS) expect(await color(stamp, width)).toBe('blue');
    const first = await stored();
    expect(await sync()).toMatchObject({ result: 'exists' });
    expect(await stored()).toEqual(first);
  }
);

test('copies made before their source was recorded are kept if they name the current upload', async () => {
  const stamp = await upload(path, await picture('blue'));
  await images.doc(imageId).set({ downloadLink: link(path), dateAddedMillis: stamp });
  await storeImageVariants(bucket, imageId, stamp, await every('blue'), await generationOf(path));
  const first = await stored();
  expect(await sync()).toMatchObject({ result: 'exists' });
  expect(await stored()).toEqual(first);
});

test('a Subsplash copy follows its link, and an older one is kept only if the record has not changed since', async () => {
  const get = (async (url: string) =>
    new Response(new Uint8Array(await picture(url === cdn ? 'blue' : 'red')), {
      headers: { 'content-type': 'image/png' },
    })) as unknown as typeof fetch;
  await images.doc(imageId).set({ downloadLink: cdn, dateAddedMillis: 100 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await storeImageVariants(bucket, imageId, 100, await every('blue'), 'subsplash');
  expect(await sync({ get })).toMatchObject({ result: 'exists' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await images.doc(imageId).set({ downloadLink: cdn.replace('/a/', '/b/'), dateAddedMillis: 100 });
  expect(await sync({ get })).toMatchObject({ result: 'created' });
  expect(await color(100)).toBe('red');
  await images.doc(imageId).set({ downloadLink: cdn, dateAddedMillis: 100 });
  expect(await sync({ get })).toMatchObject({ result: 'created' });
  expect(await color(100)).toBe('blue');
});

test('a picture that gives way to a private one under the same date loses its public copies', async () => {
  const stamp = await upload(path, await picture('blue'));
  const before = { downloadLink: link(path), dateAddedMillis: stamp };
  const after = { downloadLink: link('durable-image-sources/uid/request/source'), dateAddedMillis: stamp };
  await images.doc(imageId).set(before);
  await sync();
  await images.doc(imageId).set(after);
  expect(await sync({ before, after })).toEqual({ result: 'private' });
  expect(await names()).toEqual([]);
});

test('a record deleted and made again with another picture gets that picture, even from late events', async () => {
  await upload('speaker-images/red.png', await picture('red'));
  const stamp = await upload(path, await picture('blue'));
  const before = { downloadLink: link('speaker-images/red.png'), dateAddedMillis: stamp };
  const after = { downloadLink: link(path), dateAddedMillis: stamp };
  await images.doc(imageId).set(before);
  await sync({ after: before });
  await images.doc(imageId).set(after);
  await sync({ before });
  await sync({ after });
  expect(await names()).toEqual(wanted(stamp));
  for (const width of IMAGE_VARIANT_WIDTHS) expect(await color(stamp, width)).toBe('blue');
});

test('a record made again while its copies are being deleted gets them back', async () => {
  const stamp = await upload(path, await picture('blue'));
  const record = { downloadLink: link(path), dateAddedMillis: stamp };
  await images.doc(imageId).set(record);
  await sync();
  await images.doc(imageId).delete();
  const list = bucket.getFiles.bind(bucket) as unknown as (query: object) => Promise<unknown>;
  const spy = jest.spyOn(bucket, 'getFiles').mockImplementationOnce((async (query: object) => {
    const copies = await list(query);
    await images.doc(imageId).set(record);
    expect(await sync()).toMatchObject({ result: 'exists' });
    return copies;
  }) as never);
  expect(await sync({ before: record })).toMatchObject({ result: 'created' });
  spy.mockRestore();
  expect(await names()).toEqual(wanted(stamp));
});

test('a photo stored sideways is turned upright', async () => {
  const bytes = await sharp(await picture('green', 900, 600))
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const stamp = await upload(path, bytes);
  await publishImageVariants({ bucket, imageId, path, stamp });
  const [copy] = await bucket.file(imageVariantPath(imageId, stamp, 320)).download();
  expect(await sharp(copy).metadata()).toMatchObject({ width: 320, height: 480 });
});

// The Storage emulator ignores preconditions, so look at what the client sends.
test.each([
  [412, undefined],
  [403, 403],
])('a published copy is never overwritten: Google answering %i', async (code, thrown) => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!);
    request.resume().on('end', () => {
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code, message: 'refused' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const client = new Storage({ projectId: 'test', apiEndpoint: `http://127.0.0.1:${port}` });
    const stored = storeImageVariants(client.bucket('b'), imageId, 100, new Map([[320, Buffer.from('x')]]), '1');
    if (thrown) await expect(stored).rejects.toMatchObject({ code: thrown });
    else await stored;
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0], 'http://x').searchParams.get('ifGenerationMatch')).toBe('0');
  } finally {
    server.close();
  }
});

test('the trigger handles its event, and a lasting failure ends after three tries instead of repeating', async () => {
  const stamp = await upload(path, await picture('green'));
  const record = { downloadLink: link(path), dateAddedMillis: stamp };
  await images.doc(imageId).set(record);
  const snapshot = (data?: object) => ({ exists: Boolean(data), data: () => data });
  const event = { params: { imageId }, data: { before: snapshot(), after: snapshot(record) } };
  const run = () =>
    storeImageVariantsTrigger.run(event as unknown as Parameters<typeof storeImageVariantsTrigger.run>[0]);
  await run();
  expect(await names()).toEqual(wanted(stamp));
  const failing = jest.spyOn(firestore, 'collection').mockImplementation(() => {
    throw new Error('unavailable');
  });
  await run();
  expect(failing).toHaveBeenCalledTimes(3);
}, 20_000);
