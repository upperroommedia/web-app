import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { readPublishingAudioUrl } from '../../storageDownloadUrl';
jest.mock('../../storageDownloadUrl', () => ({ readPublishingAudioUrl: jest.fn() }));
jest.mock('../../temporal/legacyAdmissionLease', () => ({
  withLegacyAdmissionLease: async (
    _db: unknown,
    _options: unknown,
    run: (lease: { markEffectsStarted: () => Promise<void> }) => Promise<unknown>
  ) => run({ markEffectsStarted: async () => undefined }),
}));
import { randomUUID } from 'node:crypto';
import type { AuthData } from '../helpers/callableAuth';
import { testCallableAuth } from '../helpers/callableAuth';
import axios from 'axios';
import { HttpsError } from 'firebase-functions/v2/https';
import { buildSubsplashLockBusyError } from '../../locks/contentionError';
import { executeProviderCreate } from '../../temporal/publishing/providerReceipts';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import uploadToSubsplash, { uploadToSubsplashDomain } from '../../uploadToSubsplash';
import { authenticateSubsplash } from '../../subsplashUtils';

jest.mock('../../subsplashUtils', () => ({
  authenticateSubsplash: jest.fn().mockResolvedValue('fake-token'),
  createAxiosConfig: jest.fn((url: string, token: string, method: string, data?: unknown) => ({
    url,
    token,
    method,
    data,
    headers: {},
  })),
}));

jest.mock('axios');
jest.mock('../../temporal/publishing/providerReceipts', () => ({
  executeProviderCreate: jest.fn(async (options: { execute: () => Promise<unknown> }) => options.execute()),
}));
jest.mock('../../notifications/emitOperationalAlert', () => ({
  emitOperationalAlert: jest.fn(),
  hasOperationalAlertBeenEmitted: () => false,
}));
jest.mock('../../locks/withSubsplashLocks', () => ({
  withSubsplashLocks: jest.fn(async (_lockKeys: string[], run: () => Promise<unknown>) => run()),
}));

jest.mock('firebase-functions/v2/https', () => {
  const actual = jest.requireActual('firebase-functions/v2/https');
  return {
    ...actual,
    onCall: jest.fn((optsOrHandler: unknown, maybeHandler?: unknown) =>
      typeof optsOrHandler === 'function' ? optsOrHandler : maybeHandler
    ),
  };
});

type UploadHandler = (request: { auth?: AuthData; data: Record<string, unknown> }) => Promise<unknown>;

const uploadHandler = uploadToSubsplash as unknown as UploadHandler;
const mockAxios = axios as jest.MockedFunction<typeof axios>;
const mockAuthenticateSubsplash = authenticateSubsplash as jest.MockedFunction<typeof authenticateSubsplash>;
const mockCreate = executeProviderCreate as unknown as jest.Mock;
const mockWithSubsplashLocks = withSubsplashLocks as jest.MockedFunction<typeof withSubsplashLocks>;

const buildValidPayload = () => ({
  operationKey: 'upload-op-1',
  lockKey: 'sermon-1',
  title: 'Sermon title',
  subtitle: 'Sermon subtitle',
  speakers: [],
  autoPublish: false,
  audioTitle: 'Audio title',
  audioUrl: 'https://example.com/audio.mp3',
  topics: [],
  description: 'desc',
  images: [],
  date: new Date(),
});

describe('uploadToSubsplash lock contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SUBSPLASH_EMAIL = 'test@example.com';
    process.env.SUBSPLASH_PASSWORD = 'test-password';
    mockAxios.mockResolvedValue({ data: { id: 'media-item-1' } } as never);
    mockAuthenticateSubsplash.mockResolvedValue('fake-token');
    mockCreate.mockImplementation(async (options: { execute: () => Promise<unknown> }) => options.execute());
    mockWithSubsplashLocks.mockImplementation(async (_lockKeys, run) => run());
  });

  it('throws HttpsError for unauthorized callers', async () => {
    await expect(uploadHandler({ data: buildValidPayload() })).rejects.toBeInstanceOf(HttpsError);
  });

  it('requires a non-empty operation key', async () => {
    await expect(
      uploadHandler({
        auth: testCallableAuth('admin'),
        data: { ...buildValidPayload(), operationKey: '   ' },
      })
    ).rejects.toBeInstanceOf(HttpsError);
  });

  it('guards each provider creation step and retains the media-item lock scope', async () => {
    await uploadHandler({
      auth: testCallableAuth('admin'),
      data: buildValidPayload(),
    });

    expect(mockCreate.mock.calls.map(([options]) => options.step)).toEqual([
      'subsplash-audio',
      'subsplash-transcode',
      'subsplash-media-item',
    ]);
    for (const [options] of mockCreate.mock.calls) expect(options.operationKey).toBe('upload-op-1');
    for (const [config] of mockAxios.mock.calls) expect(config).toMatchObject({ skipSubsplashEdgeRetry: true });
    expect(mockWithSubsplashLocks).toHaveBeenCalledWith(
      ['media-item:sermon-1'],
      expect.any(Function),
      expect.objectContaining({ operationKey: 'upload-op-1' })
    );
  });

  it('replays terminal results when the same operation key is retried', async () => {
    const results = new Map<string, unknown>();
    mockCreate.mockImplementation(
      async (options: { operationKey: string; step: string; execute: () => Promise<unknown> }) => {
        const key = `${options.operationKey}:${options.step}`;
        if (results.has(key)) return results.get(key);
        const result = await options.execute();
        results.set(key, result);
        return result;
      }
    );

    const request = {
      auth: testCallableAuth('admin'),
      data: buildValidPayload(),
    };
    const first = await uploadHandler(request);
    const second = await uploadHandler(request);

    expect(first).toEqual(second);
    expect(mockAxios).toHaveBeenCalledTimes(3);
  });

  it('preserves standard busy lock details when contention occurs', async () => {
    const busyError = buildSubsplashLockBusyError({
      lockedKeys: ['media-item:sermon-1'],
      waitMs: 10_000,
      retryAfterMs: 250,
    });
    mockWithSubsplashLocks.mockRejectedValueOnce(busyError);

    await expect(
      uploadHandler({
        auth: testCallableAuth('admin'),
        data: buildValidPayload(),
      })
    ).rejects.toMatchObject({
      code: 'aborted',
      details: {
        code: 'SUBSPLASH_LOCK_BUSY',
        locked_keys: ['media-item:sermon-1'],
        wait_ms: 10_000,
        retry_after_ms: 250,
      },
    });
  });

  it('repairs mismatched remote image ids before creating the media item', async () => {
    mockAxios.mockImplementation((config: unknown) => {
      const request = config as { method?: string; url?: string; data?: unknown; responseType?: string };
      const method = request.method?.toUpperCase();
      if (method === 'GET' && request.url === 'https://core.subsplash.com/files/v1/images/wide-remote') {
        return Promise.resolve({ data: { id: 'wide-remote', type: 'square' } } as never);
      }
      if (method === 'GET' && request.url === 'https://example.com/wide.jpg') {
        return Promise.resolve({
          data: Buffer.from('fake-image'),
          headers: { 'content-type': 'image/jpeg' },
        } as never);
      }
      if (method === 'POST' && request.url === 'https://core.subsplash.com/files/v1/images') {
        return Promise.resolve({
          data: {
            id: 'wide-repaired',
            _links: { presigned_upload_url: { href: 'https://upload.test/wide-repaired' } },
          },
        } as never);
      }
      if (method === 'PUT' && request.url === 'https://upload.test/wide-repaired') {
        return Promise.resolve({ data: null, status: 200 } as never);
      }
      if (method === 'POST' && request.url === 'https://core.subsplash.com/files/v1/audios') {
        return Promise.resolve({ data: { id: 'audio-1' } } as never);
      }
      if (method === 'POST' && request.url === 'https://core.subsplash.com/transcoder/v1/jobs') {
        return Promise.resolve({ data: { status: 'queued' } } as never);
      }
      if (method === 'POST' && request.url === 'https://core.subsplash.com/media/v1/media-items') {
        return Promise.resolve({ data: { id: 'media-item-1' } } as never);
      }
      return Promise.reject(new Error(`Unhandled axios request: ${method} ${request.url}`));
    });

    await uploadHandler({
      auth: testCallableAuth('admin'),
      data: {
        ...buildValidPayload(),
        images: [
          {
            id: 'local-wide',
            subsplashId: 'wide-remote',
            type: 'wide',
            downloadLink: 'https://example.com/wide.jpg',
            name: 'Wide',
          },
        ],
      },
    });

    const mediaItemCall = mockAxios.mock.calls.find(
      ([config]) => (config as { url?: string }).url === 'https://core.subsplash.com/media/v1/media-items'
    );
    expect(mediaItemCall).toBeDefined();
    const requestConfig = mediaItemCall?.[0] as unknown as { data: string };
    const requestData = JSON.parse(String(requestConfig.data));
    expect(requestData._embedded.images).toEqual([{ id: 'wide-repaired', type: 'wide' }]);
  });
  it('reuses the confirmed item with changed selections after stale readbacks and preserves unrelated tags', async () => {
    const localId = 'tag-retry-' + randomUUID();
    const id = 'media-tag-retry';
    let stored = ['custom:Independent'];
    let patches = 0;
    let staleReads = 0;
    const details = { status: 'draft', title: 'Verified title', _links: { self: { href: '/media/' + id } } };
    mockAxios.mockImplementation(async (input: any) => {
      if (input.method === 'GET') {
        if (staleReads > 0) {
          staleReads--;
          return { status: 200, data: { id, tags: ['topic:Original'] } } as never;
        }
        return { status: 200, data: { id, ...details, tags: stored } } as never;
      }
      if (input.method === 'PATCH') {
        patches++;
        stored = input.data.tags;
        staleReads = patches === 1 ? 3 : 1;
      }
      return { status: 200, data: { id } } as never;
    });
    const data = { ...buildValidPayload(), lockKey: localId, topics: ['Original'] };
    const auth = testCallableAuth('admin');
    await expect(uploadHandler({ auth, data })).rejects.toThrow('did not persist');
    expect(patches).toBe(1);
    stored.push('speaker:Added independently');
    const changed = { ...data, operationKey: 'new-click', topics: ['Changed'] };
    staleReads = 3;
    await expect(uploadHandler({ auth, data: changed })).rejects.toThrow('did not persist');
    expect(patches).toBe(1);
    const expected = { id, ...details, tags: ['custom:Independent', 'speaker:Added independently', 'topic:Changed'] };
    await expect(uploadHandler({ auth, data: changed })).resolves.toEqual(expected);
    await expect(uploadHandler({ auth, data: { ...changed, operationKey: 'verified-click' } })).resolves.toEqual(expected);
    expect(patches).toBe(2);
    const posts = mockAxios.mock.calls.map(([call]: any[]) => call).filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(3);
    expect(JSON.parse(posts[2].data)).not.toHaveProperty('tags');
    expect(mockCreate).toHaveBeenCalledTimes(3);
  });

  it('binds the original provider audio ID to the canonical generation actually supplied to the transcoder', async () => {
    const sermonId = 'pinned-tags-' + randomUUID(), bucket = firebaseAdmin.storage().bucket().name;
    const path = 'audio/' + sermonId, generation = '90071992547409931';
    await firebaseAdmin.firestore().collection('sermons').doc(sermonId).set({ audioArtifacts: { finalPath: path, finalGeneration: generation } });
    const audioUrl = 'https://firebasestorage.googleapis.com/v0/b/' + bucket + '/o/' + encodeURIComponent(path) + '?alt=media&token=legacy';
    const pinnedUrl = 'https://storage.googleapis.com/' + bucket + '/' + path + '?generation=' + generation;
    jest.mocked(readPublishingAudioUrl).mockResolvedValueOnce(pinnedUrl);
    let tags: string[] = [];
    mockAxios.mockImplementation(async (input: any) => {
      if (input.method === 'PATCH') tags = input.data.tags;
      const id = input.url.endsWith('/audios') ? 'pinned-provider-audio' : 'pinned-provider-media';
      return { status: 200, data: { id, tags } } as never;
    });
    await uploadHandler({ auth: testCallableAuth('admin'), data: { ...buildValidPayload(), lockKey: sermonId, audioUrl, topics: ['One'] } });
    const checkpoint = await firebaseAdmin.firestore().collection('subsplashPendingUploadTags').doc(sermonId).get();
    expect(checkpoint.data()).toMatchObject({ mediaItemId: 'pinned-provider-media', providerAudioId: 'pinned-provider-audio',
      audioSource: { bucket, path, generation }, state: 'verified',
      editorialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      providerMetadataFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const transcode = mockAxios.mock.calls.map(([c]: any[]) => c).find((c) => c.url.includes('/transcoder/'));
    expect(transcode.data.file_name).toBe(pinnedUrl);
    expect(mockCreate.mock.calls.map(([call]) => call.payload.pinnedAudio)).toEqual(Array(3).fill({ bucket, path, generation }));
  });

  it('keeps verified media ownership across a 404 and never allocates on that read', async () => {
    const data = { ...buildValidPayload(), lockKey: 'tag-404-' + randomUUID(), topics: ['One'] };
    const id = 'confirmed-media';
    const auth = testCallableAuth('admin');
    let tags: string[] = [];
    mockAxios.mockImplementation(async (input: any) => {
      if (input.method === 'PATCH') tags = input.data.tags;
      return { status: 200, data: { id, tags } } as never;
    });
    await uploadHandler({ auth, data });
    mockAxios.mockRejectedValueOnce(Object.assign(new Error('readback unavailable'), { isAxiosError: true, response: { status: 404 } }));
    await expect(uploadHandler({ auth, data: { ...data, operationKey: 'new-click-404' } })).rejects.toThrow();
    expect(await uploadHandler({ auth, data: { ...data, operationKey: 'later-click' } })).toMatchObject({ id });
    expect(mockCreate).toHaveBeenCalledTimes(3);
  });

  it('reads back a lost legacy PATCH response across different publish clicks without resending', async () => {
    const data = { ...buildValidPayload(), lockKey: 'tag-lost-' + randomUUID(), topics: ['One'] };
    const id = 'confirmed-media', auth = testCallableAuth('admin');
    let stored: string[] = [], patches = 0;
    mockAxios.mockImplementation(async (input: any) => {
      if (input.method === 'PATCH') {
        patches++;
        throw new Error('Response lost');
      }
      return { status: 200, data: { id, tags: stored } } as never;
    });
    await expect(uploadHandler({ auth, data })).rejects.toThrow();
    await expect(uploadHandler({ auth, data: { ...data, operationKey: 'fresh' } })).rejects.toThrow('did not persist');
    expect(patches).toBe(1);
    stored = ['topic:One'];
    await expect(uploadHandler({ auth, data: { ...data, operationKey: 'fresh-again' } })).resolves.toMatchObject({ id, tags: stored });
    expect(patches).toBe(1);
    expect(mockCreate).toHaveBeenCalledTimes(3);
  });

  it('commits canonical media inside the lock so distinct publishing jobs reuse one provider allocation', async () => {
    let canonicalId: string | undefined;
    let held = false;
    let tail = Promise.resolve();
    const events: string[] = [];
    mockWithSubsplashLocks.mockImplementation(async (_keys, run) => {
      const previous = tail;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      tail = previous.then(() => gate);
      await previous;
      held = true;
      try {
        return await run();
      } finally {
        events.push('release');
        held = false;
        release();
      }
    });
    const options = {
      readExistingMedia: async () => {
        expect(held).toBe(true);
        events.push('read');
        return canonicalId;
      },
      commitCreatedMedia: async (result: { id: string }) => {
        expect(held).toBe(true);
        events.push('commit');
        canonicalId = result.id;
      },
    };
    const [sermonResult, listResult] = await Promise.all([
      uploadToSubsplashDomain({ ...buildValidPayload(), operationKey: 'sermon-publish-1' }, options),
      uploadToSubsplashDomain({ ...buildValidPayload(), operationKey: 'list-publish-2' }, options),
    ]);
    expect(sermonResult).toEqual({ id: 'media-item-1' });
    expect(listResult).toEqual(sermonResult);
    expect(mockAxios).toHaveBeenCalledTimes(3);
    expect(mockCreate.mock.calls.map(([input]) => input.step)).toEqual([
      'subsplash-audio',
      'subsplash-transcode',
      'subsplash-media-item',
    ]);
    expect(events).toEqual(['read', 'commit', 'release', 'read', 'release']);
  });
});

it('keeps pinned provider receipt identity stable when the authorized audio transport changes', async () => {
  jest.clearAllMocks();
  mockAxios.mockResolvedValue({ data: { id: 'media-item-1' } } as never);
  const input = buildValidPayload();
  const pinnedAudio = { path: 'workflow-audio/sermon/final.mp3', generation: '90071992547409931' };
  const options = {
    pinnedAudio,
    readExistingMedia: async () => undefined,
    commitCreatedMedia: async () => undefined,
  };
  await uploadToSubsplashDomain({ ...input, audioUrl: 'https://storage.example/first' }, options);
  const first = mockCreate.mock.calls.map(([call]) => call.payload);
  mockCreate.mockClear();
  await uploadToSubsplashDomain({ ...input, audioUrl: 'https://storage.example/renewed' }, options);
  expect(mockCreate.mock.calls.map(([call]) => call.payload)).toEqual(first);
  expect(first).toHaveLength(3);
  for (const payload of first) {
    expect(payload.pinnedAudio).toEqual(pinnedAudio);
    expect(payload.audioUrl).toBeUndefined();
  }
});
