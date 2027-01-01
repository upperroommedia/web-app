import axios from 'axios';
import { MockActivityEnvironment } from '@temporalio/testing';
import {
  createImageActivities,
  configuredImageProviderAccount,
  authorizeImageDeletionContinuation,
  imageDeletionIntentHash,
  type ImageDependencies,
} from './activities';
import type { ImageIntent } from './types';
jest.mock('axios', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../subsplashUtils', () => ({
  authenticateSubsplash: jest.fn(async () => 'private-token'),
  createAxiosConfig: jest.fn((url: string, _token: string, method: string) => ({ url, method })),
}));
jest.mock('../../computeMetadataForImage', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../storageDownloadUrl', () => ({ ensureFirebaseDownloadUrl: jest.fn() }));
const originalSubsplashEmail = process.env.SUBSPLASH_EMAIL;
afterAll(() => {
  if (originalSubsplashEmail === undefined) delete process.env.SUBSPLASH_EMAIL;
  else process.env.SUBSPLASH_EMAIL = originalSubsplashEmail;
});
const ref = { projectId: 'project', jobId: 'delete-job' };
const payload: ImageIntent = {
  operation: 'delete',
  imageId: 'image',
  remoteId: 'remote',
  name: 'Image',
  type: 'wide',
  source: { bucket: 'images', path: 'speaker-images/source', generation: '42', contentType: 'image/png' },
};
function merge(left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> {
  const output = { ...left };
  for (const [key, value] of Object.entries(right))
    output[key] =
      value && typeof value === 'object' && !Array.isArray(value)
        ? merge((output[key] ?? {}) as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  return output;
}
function harness() {
  const records = new Map<string, Record<string, unknown>>([
    [
      'durableJobs/delete-job',
      { ...ref, kind: 'image.delete', state: 'needs_attention', generation: 3, revision: 4, steps: [] },
    ],
    ['durableJobIntents/delete-job', { ...ref, payload, generation: 3 }],
    ['images/image', { id: 'image', subsplashId: 'remote', source: payload.source }],
  ]);
  let revoked = false,
    administratorActive = true;
  function document(path: string) {
    return {
      path,
      get: async () => snapshot(path),
      set: async (value: Record<string, unknown>, options?: { merge?: boolean }) => {
        records.set(path, options?.merge ? merge(records.get(path) ?? {}, value) : value);
      },
    };
  }
  function snapshot(path: string) {
    return {
      exists: records.has(path),
      ref: document(path),
      get: (field: string) => records.get(path)?.[field],
      data: () => records.get(path),
    };
  }
  const firestore = {
    collection(name: string) {
      return {
        doc(id: string) {
          return document(`${name}/${id}`);
        },
      };
    },
    async runTransaction(handler: (tx: unknown) => Promise<unknown>) {
      let written = false;
      const writes: (() => void)[] = [];
      const result = await handler({
        get: async (doc: { path: string }) => {
          expect(written).toBe(false);
          return snapshot(doc.path);
        },
        set(doc: { path: string }, value: Record<string, unknown>, options?: { merge?: boolean }) {
          written = true;
          writes.push(() => records.set(doc.path, options?.merge ? merge(records.get(doc.path) ?? {}, value) : value));
        },
        delete(doc: { path: string }) {
          written = true;
          writes.push(() => {
            records.delete(doc.path);
          });
        },
      });
      writes.forEach((write) => write());
      return result;
    },
  };
  const removeSource = jest.fn(async () => undefined);
  const deps = {
    firestore,
    imagesBucket: 'images',
    storage: { bucket: jest.fn(() => ({ file: jest.fn(() => ({ delete: removeSource })) })) },
    getActor: jest.fn(async () => ({
      disabled: false,
      customClaims: { role: administratorActive ? 'admin' : 'uploader' },
    })),
    loadIntent: async () => ({ payload }),
    loadJob: async () => records.get('durableJobs/delete-job'),
    assertCurrent: jest.fn(async () => {
      if (revoked) throw Object.assign(new Error('Permission changed'), { code: 'PERMISSION_CHANGED' });
    }),
    assertCurrentInTransaction: jest.fn(async () => undefined),
    recordStep: jest.fn(async () => undefined),
    project: jest.fn(async () => undefined),
  } as unknown as ImageDependencies;
  return {
    records,
    firestore: deps.firestore,
    deps,
    removeSource,
    setRevoked: () => {
      revoked = true;
    },
    revokeAdministrator: () => {
      administratorActive = false;
    },
    activities: createImageActivities(deps),
  };
}
beforeEach(() => {
  jest.clearAllMocks();
  process.env.SUBSPLASH_EMAIL = 'images-tests@example.invalid';
  payload.providerAccount = configuredImageProviderAccount();
  jest.mocked(axios).mockResolvedValue({ status: 404 });
});
test.each([
  'prepareImage', 'allocateImage', 'uploadImageBytes', 'commitImage', 'deleteImageProviders',
  'supersedeImage', 'reconcileImageReceipt', 'cancelImage', 'getImageDisposition',
] as const)('%s rejects a foreign bucket before storage, provider or cleanup effects', async (name) => {
  const h = harness();
  const foreign = { ...payload, source: { ...payload.source, bucket: 'other-project-images' } };
  h.deps.loadIntent = async () => ({ payload: foreign });
  const before = structuredClone([...h.records]);
  await expect(new MockActivityEnvironment().run(async () => { await h.activities[name](ref); }))
    .rejects.toMatchObject({ type: 'ImageSourceBucketInvalid', nonRetryable: true });
  expect(h.deps.storage.bucket).not.toHaveBeenCalled();
  expect(axios).not.toHaveBeenCalled();
  expect(h.removeSource).not.toHaveBeenCalled();
  expect([...h.records]).toEqual(before);
  expect(h.deps.project).not.toHaveBeenCalled();
});
test('foreign bucket cannot bypass validation through an already cleaned receipt', async () => {
  const h = harness();
  h.deps.loadIntent = async () => ({ payload: { ...payload, operation: 'reconcile', originalJobId: 'original',
    canonicalImageId: payload.imageId, source: { ...payload.source, bucket: 'other-project-images' } } });
  h.records.set('temporalImageReceipts/delete-job', { state: 'cleaned' });
  await expect(new MockActivityEnvironment().run(h.activities.reconcileImageReceipt, ref))
    .rejects.toMatchObject({ type: 'ImageSourceBucketInvalid', nonRetryable: true });
  expect(h.deps.project).not.toHaveBeenCalled();
  expect(h.records.get('temporalImageReceipts/delete-job')).toEqual({ state: 'cleaned' });
});
test('missing configured bucket is denied without falling back to source bucket', () => {
  const h = harness();
  expect(() => createImageActivities({ ...h.deps, imagesBucket: '' })).toThrow('Configured image bucket required');
});
test('a completed step cannot bypass the preserved source bucket fence', async () => {
  const h = harness(); const job = await h.deps.loadJob(ref);
  job.steps = [{ id: 'delete', label: 'Remove image destinations', state: 'succeeded', attempt: 1 }];
  h.deps.loadJob = async () => job;
  h.deps.loadIntent = async () => ({ payload: { ...payload, source: { ...payload.source, bucket: 'foreign-images' } } });
  await expect(new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref))
    .rejects.toMatchObject({ type: 'ImageSourceBucketInvalid', nonRetryable: true });
  expect(h.deps.storage.bucket).not.toHaveBeenCalled(); expect(axios).not.toHaveBeenCalled();
});
test('confirmed remote and storage deletion finalizes canonical consistency after original actor is revoked', async () => {
  const h = harness();
  h.removeSource.mockImplementation(async () => {
    h.setRevoked();
  });
  await new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref);
  expect(axios).toHaveBeenCalledTimes(1);
  expect(h.removeSource).toHaveBeenCalledTimes(1);
  expect(h.records.has('images/image')).toBe(false);
  expect(h.records.get('temporalImageReceipts/delete-job')).toMatchObject({
    deletion: {
      intentHash: imageDeletionIntentHash(payload),
      remoteState: 'confirmed',
      storageState: 'confirmed',
      canonicalState: 'confirmed',
    },
  });
});
test('deleting public artwork removes the original first, then its variants, and a failed variant delete is retried', async () => {
  const h = harness();
  h.records.set('images/image', { ...h.records.get('images/image'), dateAddedMillis: 1700000000000 });
  const removed: string[] = [];
  let failure: Error | undefined = new Error('storage unavailable');
  (h.deps.storage as unknown as { bucket: unknown }).bucket = () => ({
    file: (name: string) => ({
      delete: async () => {
        if (name.endsWith('/640.webp') && failure) {
          const error = failure;
          failure = undefined;
          throw error;
        }
        removed.push(name);
      },
    }),
  });
  await expect(new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref)).rejects.toMatchObject({
    type: 'ImageProviderFailure',
  });
  expect(removed[0]).toBe('speaker-images/source');
  expect(h.records.has('images/image')).toBe(true);
  removed.length = 0;
  await new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref);
  expect(removed.slice(1).sort()).toEqual(
    [1080, 160, 320, 640].map((width) => `image-variants/v1/image/1700000000000/${width}.webp`)
  );
  expect(h.records.has('images/image')).toBe(false);
});
describe('copies the worker cannot list', () => {
  const run = (h: ReturnType<typeof harness>) =>
    new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref);
  const refusal = () => Object.assign(new Error('forbidden'), { code: 403 });
  /** Google answers 403 for an object that is not there, because this identity may not list. */
  function storage(h: ReturnType<typeof harness>, readable: string[], permitted: boolean) {
    const removed: string[] = [];
    (h.deps.storage as unknown as { bucket: unknown }).bucket = () => ({
      iam: {
        testPermissions: async (names: string[]) => [Object.fromEntries(names.map((name) => [name, permitted]))],
      },
      file: (name: string) => ({
        delete: async () => {
          if (name.includes('/200/') || readable.includes(name)) throw refusal();
          removed.push(name);
        },
        getMetadata: async () => {
          if (!readable.includes(name)) throw refusal();
          return [{}];
        },
      }),
    });
    return removed;
  }
  function prepared() {
    const h = harness();
    h.records.set('images/image', { ...h.records.get('images/image'), dateAddedMillis: 100 });
    h.deps.loadIntent = (async () => ({
      payload: { ...payload, variantStamps: [100, 200, 300] },
    })) as unknown as typeof h.deps.loadIntent;
    return h;
  }
  test('every recorded date is removed, and one already gone does not block the deletion', async () => {
    const h = prepared();
    const removed = storage(h, [], true);
    await run(h);
    expect(new Set(removed.slice(1).map((name) => name.split('/')[3]))).toEqual(new Set(['100', '300']));
    expect(h.records.has('images/image')).toBe(false);
  });
  test.each([
    ['the permission is missing', [], false],
    ['the copy is still there', ['image-variants/v1/image/200/640.webp'], true],
  ])('a refusal is not mistaken for success when %s', async (_name, readable, permitted) => {
    const h = prepared();
    storage(h, readable, permitted);
    await expect(run(h)).rejects.toMatchObject({ type: 'ImageProviderFailure' });
    expect(h.records.has('images/image')).toBe(true);
  });
});
test('partial acknowledged deletion pauses on revocation; fresh admin continuation finishes without repeating confirmed remote effects', async () => {
  const h = harness();
  jest.mocked(axios).mockImplementationOnce(async () => {
    h.setRevoked();
    return { status: 404 };
  });
  await expect(new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref)).rejects.toMatchObject({
    type: 'ImageCleanupPermissionChanged',
  });
  expect(h.removeSource).not.toHaveBeenCalled();
  expect(h.records.has('images/image')).toBe(true);
  await h.firestore.runTransaction(async (tx) => {
    const commit = await authorizeImageDeletionContinuation(h.firestore, tx, ref, {
        imagesBucket: 'images',
      actorUid: 'admin',
      commandId: 'review',
      expectedRevision: 4,
      assertAdmin: async () => undefined,
    });
    commit();
  });
  await new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref);
  expect(axios).toHaveBeenCalledTimes(1);
  expect(h.removeSource).toHaveBeenCalledTimes(1);
  expect(h.records.has('images/image')).toBe(false);
});
test('cleanup grants do not authorize a wholly unstarted deletion', async () => {
  const h = harness();
  h.records.set('temporalImageReceipts/delete-job', {
    deletion: { intentHash: imageDeletionIntentHash(payload), remoteState: 'pending', storageState: 'pending' },
  });
  await expect(
    h.firestore.runTransaction((tx) =>
      authorizeImageDeletionContinuation(h.firestore, tx, ref, {
        imagesBucket: 'images',
        actorUid: 'admin',
        commandId: 'review',
        expectedRevision: 4,
        assertAdmin: async () => undefined,
      })
    )
  ).rejects.toThrow('partially confirmed');
  expect(h.records.has('temporalImageCleanupAuthorizations/delete-job')).toBe(false);
  expect(axios).not.toHaveBeenCalled();
  expect(h.removeSource).not.toHaveBeenCalled();
});
test('an administrator revoked after reviewing cannot authorize remaining provider effects', async () => {
  const h = harness();
  h.setRevoked();
  h.revokeAdministrator();
  h.records.set('temporalImageReceipts/delete-job', {
    deletion: { intentHash: imageDeletionIntentHash(payload), remoteState: 'confirmed', storageState: 'pending' },
  });
  h.records.set('temporalImageCleanupAuthorizations/delete-job', {
    actorUid: 'admin',
    intentHash: imageDeletionIntentHash(payload),
    generation: 3,
  });
  await expect(new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref)).rejects.toMatchObject({
    type: 'ImageCleanupPermissionChanged',
  });
  expect(axios).not.toHaveBeenCalled();
  expect(h.removeSource).not.toHaveBeenCalled();
  expect(h.records.has('images/image')).toBe(true);
});
test('manual resume keeps business-step attempt monotonic after an exhausted activity retry budget', async () => {
  const h = harness();
  const job = h.records.get('durableJobs/delete-job')!;
  h.records.set('durableJobs/delete-job', {
    ...job,
    steps: [{ id: 'delete', label: 'Remove image destinations', state: 'running', attempt: 8 }],
  });
  await new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref);
  expect(h.deps.recordStep).toHaveBeenNthCalledWith(1, ref, expect.objectContaining({ attempt: 9, state: 'running' }));
  expect(h.deps.recordStep).toHaveBeenLastCalledWith(ref, expect.objectContaining({ attempt: 9, state: 'succeeded' }));
});
test('an existing shared image pauses before local effects and never receives DELETE', async () => {
  const h = harness();
  jest.mocked(axios).mockResolvedValue({ status: 200, data: { id: 'remote', app_key: '9XTSHD' } });
  await expect(new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref)).rejects.toMatchObject({
    type: 'ImageSharedReferenceReviewRequired',
  });
  expect(h.removeSource).not.toHaveBeenCalled();
  expect(h.records.has('images/image')).toBe(true);
  expect(axios).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET' }));
  expect(
    jest.mocked(axios).mock.calls.every(([config]) => (config as unknown as { method?: string }).method !== 'DELETE')
  ).toBe(true);
});
test('legacy images without an original account binding cannot infer absence from a provider404', async () => {
  const h = harness();
  delete payload.providerAccount;
  await expect(new MockActivityEnvironment().run(h.activities.deleteImageProviders, ref)).rejects.toMatchObject({
    type: 'ImageSharedReferenceReviewRequired',
  });
  expect(axios).not.toHaveBeenCalled();
  expect(h.removeSource).not.toHaveBeenCalled();
});

test('a foreign saved bucket cannot be reported as succeeded or offer an unsafe retry', async () => {
  const h = harness();
  h.deps.loadIntent = async () => ({ payload: { ...payload, source: { ...payload.source, bucket: 'other-project-images' } } });
  const before = structuredClone([...h.records]);
  await new MockActivityEnvironment().run(async () => { await h.activities.finishImage(ref, 'succeeded'); });
  expect(h.deps.project).toHaveBeenCalledWith(ref, expect.objectContaining({
    state: 'needs_attention', actions: [], error: expect.objectContaining({ code: 'IMAGE_SOURCE_BUCKET_INVALID', retryable: false }),
  }));
  expect([...h.records]).toEqual(before);
  expect(h.deps.storage.bucket).not.toHaveBeenCalled();
  expect(axios).not.toHaveBeenCalled();
});
