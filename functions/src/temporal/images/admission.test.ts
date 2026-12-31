import { normalizeImageAdmission } from './admission';

const actorUid = 'editor';
const requestId = 'request-1';
const sourcePath = `durable-image-sources/${actorUid}/${requestId}/source`;
const valid = {
  generation: '42',
  contentType: 'image/png',
  size: '128',
  metadata: { ownerUID: actorUid, durableRequestId: requestId },
};
function dependencies(metadata = valid) {
  const getMetadata = jest.fn(async () => [metadata]);
  const file = jest.fn(() => ({ getMetadata }));
  const storage = { bucket: jest.fn(() => ({ file })) } as unknown as Parameters<
    typeof normalizeImageAdmission
  >[0]['storage'];
  const firestore = {} as Parameters<typeof normalizeImageAdmission>[0]['firestore'];
  return { storage, firestore, file, getMetadata };
}
function input(deps = dependencies()): Parameters<typeof normalizeImageAdmission>[0] {
  return {
    ...deps,
    kind: 'image.ingest',
    entityId: requestId,
    requestId,
    actorUid,
    imagesBucket: 'image-bucket',
    payload: {
      sourcePath,
      sourceGeneration: '42',
      contentType: 'image/png',
      type: 'wide',
      name: 'Image',
      remoteId: 'attacker-supplied',
    },
  };
}
test('image admission pins generation, derives identity, and ignores arbitrary browser provider IDs', async () => {
  const deps = dependencies();
  const first = await normalizeImageAdmission(input(deps));
  const second = await normalizeImageAdmission(input(deps));
  expect(first.imageId).toBe(second.imageId);
  expect(first.remoteId).toBeUndefined();
  expect(first.source.generation).toBe('42');
  expect(deps.file).toHaveBeenCalledWith(sourcePath, { generation: '42' });
});
test.each([
  { ...valid, metadata: { ownerUID: 'another-user', durableRequestId: requestId } },
  { ...valid, generation: '43' },
  { ...valid, contentType: 'text/html' },
  { ...valid, size: String(26 * 1024 * 1024) },
])('rejects foreign, changed, invalid, or oversized source', async (metadata) => {
  await expect(normalizeImageAdmission(input(dependencies(metadata)))).rejects.toThrow('ownership or content');
});
test('rejects shared mutable source paths before any provider or storage effect', async () => {
  const deps = dependencies();
  const request = input(deps);
  request.payload.sourcePath = 'speaker-images/reused.png';
  await expect(normalizeImageAdmission(request)).rejects.toThrow('Invalid image upload source');
  expect(deps.getMetadata).not.toHaveBeenCalled();
});
test('canonical deletion source must match configured image bucket without rewriting its identity', async () => {
  const original = { bucket: 'foreign-images', path: 'speaker-images/retained', generation: '42', contentType: 'image/png' };
  const deps = dependencies();
  const request = input(deps); request.kind = 'image.delete';
  const get = jest.fn(async () => ({ exists: true, id: 'image', data: () => ({ source: original }) }));
  request.firestore = { collection: jest.fn(() => ({ doc: jest.fn(() => ({ get })) })) } as unknown as typeof request.firestore;
  await expect(normalizeImageAdmission(request)).rejects.toThrow('unapproved bucket');
  expect(deps.storage.bucket).not.toHaveBeenCalled();
  expect(original).toEqual({ bucket: 'foreign-images', path: 'speaker-images/retained', generation: '42', contentType: 'image/png' });
});

describe('deleting public artwork', () => {
  const dated = (...dates: number[]) =>
    dates.flatMap((date) => [160, 1080].map((width) => ({ name: `image-variants/v1/image/${date}/${width}.webp` })));
  function deletion(source: Record<string, unknown> | undefined, files: { name: string }[]) {
    const getFiles = jest.fn(async () => [files]);
    const request = input();
    request.kind = 'image.delete';
    const image = { source, dateAddedMillis: 100, name: 'Image', type: 'wide' };
    const get = async () => ({ exists: true, id: 'image', data: () => image });
    request.firestore = { collection: () => ({ doc: () => ({ get }) }) } as unknown as typeof request.firestore;
    request.storage = { bucket: () => ({ getFiles }) } as unknown as typeof request.storage;
    return { getFiles, run: () => normalizeImageAdmission(request) };
  }
  const source = { bucket: 'image-bucket', path: 'speaker-images/a.png', generation: '42' };

  // The worker removes only the copies under the image's own date, and cannot list
  // the rest. Some covers have copies under a second date. Before allowing any of
  // these, record every date in the intent and have the worker remove them all.
  test.each([
    ['an older image without a source generation', { ...source, generation: undefined }],
    ['an older image whose source generation was filled in', source],
  ])('is refused while copies would stay readable: %s', async (_name, value) => {
    await expect(deletion(value, dated(100, 200)).run()).rejects.toThrow();
  });
  test('a second date alone is enough to refuse', async () => {
    const h = deletion(source, dated(200));
    await expect(h.run()).rejects.toThrow('more than one date');
    expect(h.getFiles).toHaveBeenCalledWith({ prefix: 'image-variants/v1/image/' });
  });
  test.each([[dated(100)], [[]]])('is allowed when the worker can remove every copy', async (files) => {
    await expect(deletion(source, files).run()).resolves.toMatchObject({ operation: 'delete', imageId: 'image' });
  });
  test('a private upload has no public copies to look for', async () => {
    const h = deletion({ ...source, path: 'durable-image-sources/uid/request/source' }, dated(200));
    await expect(h.run()).resolves.toMatchObject({ operation: 'delete' });
    expect(h.getFiles).not.toHaveBeenCalled();
  });
});
