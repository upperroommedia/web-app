import { publishedBundle } from './publishedBundle';
import type { BundleConfig } from '../shared/bundleConfigs';

const mockGet = jest.fn();
const mockLoad = jest.fn();
const mockDocs = jest.fn();
jest.mock('../firebase/firestore', () => ({
  loadBundle: (...args: unknown[]) => mockLoad(...args),
  namedQuery: async () => ({}),
  getDocsFromCache: () => mockDocs(),
}));
jest.mock('../firebase/database', () => ({ ref: jest.fn(), get: () => mockGet() }));
jest.mock('../shared/firebaseProjectConfig', () => ({
  getFirebaseFunctionsBaseUrl: () => 'https://example.test',
  getFirebaseDatabaseUrl: () => 'https://urm-app-staging-default-rtdb.firebaseio.com/',
}));
jest.mock('../../../packages/shared/firebase/demoEmulatorMode', () => ({ isDemoEmulatorMode: false }));

const path = 'bundles/durable/subtitles/job-' + 'a'.repeat(48) + '/12d5afc9-2262-485d-bae9-aef28f0b6ac5.bin';
const metadata = { storagePath: path, generation: 4, lastUpdated: 12345, 'subtitles-count': 1 };
const config = {
  bundleType: 'subtitles',
  cacheKeyPrefix: 'subtitle',
  metadataDocPath: 'bundle-metadata/subtitle-bundle',
  functionName: 'createsubtitlebundle',
} as BundleConfig<{ id: string }>;
const fetchMock = jest.fn();
const storage = new Map<string, string>();
const original = process.env;
const oldFetch = globalThis.fetch;
const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

const manager = async () => {
  jest.resetModules();
  return (await import('./bundleManager')).BundleManager.getInstance(config);
};

beforeEach(() => {
  process.env = { ...original, NODE_ENV: 'production', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'urm-app-staging' };
  storage.clear();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { hostname: 'staging.uploader.upperroommedia.org' } },
  });
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('https://urm-app-staging-default-rtdb.firebaseio.com/')) {
      const value = await mockGet(String(input), init);
      return Response.json(value.val());
    }
    return fetchMock(input, init);
  };
  fetchMock
    .mockReset()
    .mockImplementation(
      async () => new Response('bundle', { status: 200, headers: { 'X-Bundle-Timestamp': '11500' } })
    );
  mockGet.mockReset().mockResolvedValue({ val: () => metadata });
  mockLoad.mockReset().mockResolvedValue(undefined);
  mockDocs.mockReset().mockResolvedValue({ docs: [{ id: 'category', data: () => ({}) }] });
});
afterEach(() => {
  process.env = original;
  globalThis.fetch = oldFetch;
  if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
  if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

test('only accepts an immutable artifact of the expected type and generation', () => {
  expect(publishedBundle(metadata, 'subtitles')?.storagePath).toBe(path);
  expect(publishedBundle(metadata, 'topics')).toBeUndefined();
  for (const storagePath of [
    path + '?alt=media',
    path.replace('subtitles', '../images'),
    'https://example.org/',
    'bundles/subtitles.bin',
  ]) {
    expect(publishedBundle({ ...metadata, storagePath }, 'subtitles')).toBeUndefined();
  }
  expect(publishedBundle({ ...metadata, generation: 0 }, 'subtitles')).toBeUndefined();
});

test('coalesces reads, reuses an exact published version across reloads, and invalidates by path even at the same timestamp', async () => {
  const m = await manager();
  await Promise.all([m.getData(), m.getData()]);
  expect(mockGet).toHaveBeenCalledTimes(1);
  expect(mockGet).toHaveBeenCalledWith(
    'https://urm-app-staging-default-rtdb.firebaseio.com/bundle-metadata/subtitle-bundle.json',
    expect.objectContaining({
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    })
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe(
    'https://firebasestorage.googleapis.com/v0/b/urm-app-staging.firebasestorage.app/o/' +
      encodeURIComponent(path) +
      '?alt=media'
  );
  fetchMock.mockClear();
  const fresh = await manager();
  expect(await fresh.getData()).toEqual([{ id: 'category' }]);
  expect(fetchMock).not.toHaveBeenCalled();
  mockGet.mockResolvedValue({
    val: () => ({ ...metadata, generation: 5, storagePath: path.replace('12d5afc9', 'ab123456') }),
  });
  await fresh.getData();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fresh.clearCache();
  expect(storage.size).toBe(0);
});

test('a missing object and an incomplete bundle both use the canonical service, without caching unverified responses', async () => {
  const m = await manager();
  fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
  expect(await m.getData()).toHaveLength(1);
  mockDocs.mockResolvedValueOnce({ docs: [] });
  expect(await m.getData()).toHaveLength(1);
  expect(fetchMock.mock.calls.filter(([url]) => url === 'https://example.test/createsubtitlebundle')).toHaveLength(2);
  expect(storage.size).toBe(0);
});

test('a changed catalog cannot silently fall back to a stale default when both network paths fail', async () => {
  const m = await manager();
  await m.getData();
  mockGet.mockResolvedValue({
    val: () => ({ ...metadata, storagePath: path.replace('12d5afc9', 'acd12345'), generation: 5 }),
  });
  fetchMock.mockRejectedValue(new Error('offline'));
  await expect(m.getData()).rejects.toThrow('offline');
});

test('production never contacts staging storage', async () => {
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'urm-app';
  const m = await manager();
  await m.getData();
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://example.test/createsubtitlebundle']);
});

test('unavailable public metadata falls back to the canonical endpoint without a Storage guess', async () => {
  mockGet.mockRejectedValueOnce(new Error('unreachable'));
  const m = await manager();
  await expect(m.getData()).resolves.toEqual([{ id: 'category' }]);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://example.test/createsubtitlebundle']);
  expect(storage.size).toBe(0);
});
