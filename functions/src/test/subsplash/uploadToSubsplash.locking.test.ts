import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import axios from 'axios';
import { HttpsError } from 'firebase-functions/v2/https';
import { buildSubsplashLockBusyError } from '../../locks/contentionError';
import { withIdempotency } from '../../locks/withIdempotency';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import uploadToSubsplash from '../../uploadToSubsplash';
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
jest.mock('../../notifications/emitOperationalAlert', () => ({ emitOperationalAlert: jest.fn() }));
jest.mock('../../locks/withIdempotency', () => ({
  withIdempotency: jest.fn(async (_operationKey: string, run: () => Promise<unknown>) => run()),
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

type UploadHandler = (request: {
  auth?: { token?: { role?: string } };
  data: Record<string, unknown>;
}) => Promise<unknown>;

const uploadHandler = uploadToSubsplash as unknown as UploadHandler;
const mockAxios = axios as jest.MockedFunction<typeof axios>;
const mockAuthenticateSubsplash = authenticateSubsplash as jest.MockedFunction<typeof authenticateSubsplash>;
const mockWithIdempotency = withIdempotency as jest.MockedFunction<typeof withIdempotency>;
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
    mockWithIdempotency.mockImplementation(async (_operationKey, run) => run());
    mockWithSubsplashLocks.mockImplementation(async (_lockKeys, run) => run());
  });

  it('throws HttpsError for unauthorized callers', async () => {
    await expect(uploadHandler({ data: buildValidPayload() })).rejects.toBeInstanceOf(HttpsError);
  });

  it('requires a non-empty operation key', async () => {
    await expect(
      uploadHandler({
        auth: { token: { role: 'admin' } },
        data: { ...buildValidPayload(), operationKey: '   ' },
      })
    ).rejects.toBeInstanceOf(HttpsError);
  });

  it.each([
    { topics: Array.from({ length: 11 }, (_, index) => `Topic ${index}`) },
    { speakers: Array.from({ length: 4 }, (_, index) => ({ name: `Speaker ${index}` })) },
    { topics: null },
    { topics: [''] },
    { speakers: [null] },
  ])('rejects invalid tags before locks, authentication, or provider side effects: %j', async (tags) => {
    await expect(
      uploadHandler({
        auth: { token: { role: 'admin' } },
        data: { ...buildValidPayload(), ...tags },
      })
    ).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(mockWithIdempotency).not.toHaveBeenCalled();
    expect(mockWithSubsplashLocks).not.toHaveBeenCalled();
    expect(mockAuthenticateSubsplash).not.toHaveBeenCalled();
    expect(mockAxios).not.toHaveBeenCalled();
  });

  it('publishes all tags at the supported limits', async () => {
    const topics = Array.from({ length: 10 }, (_, index) => `Topic ${index}`);
    const speakers = Array.from({ length: 3 }, (_, index) => ({ name: `Speaker ${index}` }));
    const tags = [...speakers.map(({ name }) => `speaker:${name}`), ...topics.map((topic) => `topic:${topic}`)];
    mockAxios.mockResolvedValue({ data: { id: 'media-item-1', tags } } as never);
    await uploadHandler({ auth: { token: { role: 'admin' } }, data: { ...buildValidPayload(), topics, speakers } });
    const mediaUrl = 'https://core.subsplash.com/media/v1/media-items';
    const requests = mockAxios.mock.calls.map(([request]) => request);
    expect(requests.slice(2)).toEqual([
      expect.objectContaining({ method: 'POST', url: mediaUrl }),
      expect.objectContaining({ method: 'PATCH', url: mediaUrl + '/media-item-1', data: expect.objectContaining({ tags }) }),
      expect.objectContaining({ method: 'GET', url: mediaUrl + '/media-item-1' }),
    ]);
    expect(JSON.parse(String((requests[2] as unknown as { data: string }).data))).not.toHaveProperty('tags');
  });

  it('resumes an unconfirmed tag update on the same media item after a fresh publish click', async () => {
    const created = { id: 'remote-item' };
    const tags = ['speaker:Fr Michael Sorial', 'topic:Faith'];
    const request = {
      auth: { token: { role: 'admin' } },
      data: { ...buildValidPayload(), speakers: [{ name: 'Fr Michael Sorial' }], topics: ['Faith'] },
    };
    mockAxios
      .mockResolvedValueOnce({ data: { id: 'audio-1' } } as never)
      .mockResolvedValueOnce({ data: { status: 'queued' } } as never)
      .mockResolvedValueOnce({ data: created } as never)
      .mockResolvedValueOnce({ data: { ...created, tags } } as never)
      .mockResolvedValue({ data: created } as never);

    await expect(uploadHandler(request)).rejects.toThrow();
    mockAxios
      .mockResolvedValueOnce({ data: created } as never)
      .mockResolvedValueOnce({ data: { ...created, tags } } as never)
      .mockResolvedValueOnce({ data: { ...created, tags: [...tags].reverse() } } as never);
    await expect(uploadHandler({ ...request, data: { ...request.data, operationKey: 'retry' } }))
      .resolves.toMatchObject({ id: created.id, tags: [...tags].reverse() });

    const requests = mockAxios.mock.calls.map(([config]) => config);
    const mediaItemUrl = 'https://core.subsplash.com/media/v1/media-items/remote-item';
    const tagPatch = expect.objectContaining({
      method: 'PATCH', url: mediaItemUrl, data: { id: created.id, app_key: '9XTSHD', tags },
    });
    const getItem = expect.objectContaining({ method: 'GET', url: mediaItemUrl });
    expect(requests.slice(3)).toEqual([tagPatch, getItem, getItem, getItem, getItem, tagPatch, getItem]);
  });

  it('reconciles a changed selection on resume and preserves independently added tags', async () => {
    const lockKey = 'sermon-with-pending-tags';
    const mediaItemId = 'existing-media';
    const pending = firebaseAdmin.firestore().collection('subsplashPendingUploadTags').doc(lockKey);
    await pending.set({ mediaItemId, requestedTags: ['speaker:Previous'] });
    const expected = ['topic:Added on dashboard', 'speaker:Replacement'];
    mockAxios
      .mockResolvedValueOnce({ data: { id: mediaItemId, tags: ['speaker:Previous', expected[0]] } } as never)
      .mockResolvedValueOnce({ data: {} } as never)
      .mockResolvedValueOnce({ data: { id: mediaItemId, tags: expected } } as never);

    await uploadHandler({
      auth: { token: { role: 'admin' } },
      data: { ...buildValidPayload(), lockKey, speakers: [{ name: 'Replacement' }] },
    });

    expect(mockAxios.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ method: 'GET' }),
      expect.objectContaining({ method: 'PATCH', data: expect.objectContaining({ tags: expected }) }),
      expect.objectContaining({ method: 'GET' }),
    ]);
    expect((await pending.get()).exists).toBe(false);
  });

  it('wraps mutations with idempotency and media-item lock scope', async () => {
    await uploadHandler({
      auth: { token: { role: 'admin' } },
      data: buildValidPayload(),
    });

    expect(mockWithIdempotency).toHaveBeenCalledWith('upload-op-1', expect.any(Function));
    expect(mockWithSubsplashLocks).toHaveBeenCalledWith(
      ['media-item:sermon-1'],
      expect.any(Function),
      expect.objectContaining({ operationKey: 'upload-op-1' })
    );
  });

  it('replays terminal results when the same operation key is retried', async () => {
    let cached: unknown;
    mockWithIdempotency.mockImplementation(async (_operationKey, run) => {
      if (cached) {
        return cached as { id: string };
      }
      cached = await run();
      return cached as { id: string };
    });

    const request = {
      auth: { token: { role: 'admin' } },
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
        auth: { token: { role: 'admin' } },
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
      auth: { token: { role: 'admin' } },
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
});
