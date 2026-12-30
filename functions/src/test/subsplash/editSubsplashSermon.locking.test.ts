import { randomUUID } from 'node:crypto';
import type { AuthData } from '../helpers/callableAuth';
import { testCallableAuth } from '../helpers/callableAuth';
import axios from 'axios';
import { HttpsError } from 'firebase-functions/v2/https';
import { buildSubsplashLockBusyError } from '../../locks/contentionError';
import { withIdempotency } from '../../locks/withIdempotency';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import editSubsplashSermon from '../../editSubsplashSermon';
import { authenticateSubsplash } from '../../subsplashUtils';
import * as sentryModule from '../../sentry';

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
      (typeof optsOrHandler === 'function' ? optsOrHandler : maybeHandler)
    ),
  };
});

type EditHandler = (request: {
  auth?: AuthData;
  data: Record<string, unknown>;
}) => Promise<unknown>;

const editHandler = editSubsplashSermon as unknown as EditHandler;
const mockAxios = axios as jest.MockedFunction<typeof axios>;
const mockAuthenticateSubsplash = authenticateSubsplash as jest.MockedFunction<typeof authenticateSubsplash>;
const mockWithIdempotency = withIdempotency as jest.MockedFunction<typeof withIdempotency>;
const mockWithSubsplashLocks = withSubsplashLocks as jest.MockedFunction<typeof withSubsplashLocks>;

let editOperationKey: string;
const buildValidPayload = () => ({
  operationKey: editOperationKey,
  subsplashId: 'media-item-123',
  title: 'Updated title',
  subtitle: 'Updated subtitle',
  images: [],
  date: new Date(),
});

describe('editSubsplashSermon lock contract', () => {
  beforeEach(() => {
    editOperationKey = 'edit-' + randomUUID();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.spyOn(sentryModule, 'captureFunctionsExceptionAndFlush').mockResolvedValue(undefined);
    process.env.SUBSPLASH_EMAIL = 'test@example.com';
    process.env.SUBSPLASH_PASSWORD = 'test-password';
    mockAxios.mockResolvedValue({ status: 200, data: { id: 'media-item-123' } } as never);
    mockAuthenticateSubsplash.mockResolvedValue('fake-token');
    mockWithIdempotency.mockImplementation(async (_operationKey, run) => run());
    mockWithSubsplashLocks.mockImplementation(async (_lockKeys, run) => run());
  });

  it('throws HttpsError for unauthorized callers', async () => {
    await expect(editHandler({ data: buildValidPayload() })).rejects.toBeInstanceOf(HttpsError);
  });

  it('requires a non-empty operation key', async () => {
    await expect(
      editHandler({
        auth: testCallableAuth('admin'),
        data: { ...buildValidPayload(), operationKey: '' },
      })
    ).rejects.toBeInstanceOf(HttpsError);
  });

  it('wraps edit mutations with idempotency and media-item lock scope', async () => {
    await editHandler({
      auth: testCallableAuth('admin'),
      data: buildValidPayload(),
    });

    expect(mockWithIdempotency).toHaveBeenCalledWith(editOperationKey, expect.any(Function));
    expect(mockWithSubsplashLocks).toHaveBeenCalledWith(
      ['media-item:media-item-123'],
      expect.any(Function),
      expect.objectContaining({ operationKey: editOperationKey })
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
      auth: testCallableAuth('admin'),
      data: buildValidPayload(),
    };

    const first = await editHandler(request);
    const second = await editHandler(request);

    expect(first).toEqual(second);
    expect(mockAxios).toHaveBeenCalledTimes(1);
  });

  it('preserves standard busy lock details when contention occurs', async () => {
    const busyError = buildSubsplashLockBusyError({
      lockedKeys: ['media-item:media-item-123'],
      waitMs: 10_000,
      retryAfterMs: 250,
    });
    mockWithSubsplashLocks.mockRejectedValueOnce(busyError);

    await expect(
      editHandler({
        auth: testCallableAuth('admin'),
        data: buildValidPayload(),
      })
    ).rejects.toMatchObject({
      code: 'aborted',
      details: {
        code: 'SUBSPLASH_LOCK_BUSY',
        locked_keys: ['media-item:media-item-123'],
        wait_ms: 10_000,
        retry_after_ms: 250,
      },
    });
    expect(sentryModule.captureFunctionsExceptionAndFlush).not.toHaveBeenCalled();
  });

  it('omits blank subtitle while preserving clearable summary fields when metadata is removed', async () => {
    await editHandler({
      auth: testCallableAuth('admin'),
      data: {
        ...buildValidPayload(),
        subtitle: '',
        description: '',
        speakers: [],
        topics: [],
      },
    });

    const patchCall = mockAxios.mock.calls.find(
      ([config]) => (config as { method?: string; url?: string }).method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const requestConfig = patchCall?.[0] as unknown as { data: string };
    const requestData = JSON.parse(String(requestConfig.data));
    expect(requestData.tags).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(requestData, 'subtitle')).toBe(false);
    expect(requestData.summary).toBe('');
    expect(Object.prototype.hasOwnProperty.call(requestData._embedded ?? {}, 'audio')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(requestData._embedded ?? {}, 'media-series')).toBe(false);
  });

  it.each([
    [{ speakers: [{ name: ' New ' }] }, ['custom:Keep', 'topic:Old', 'speaker:New']],
    [{ topics: [] }, ['custom:Keep', 'speaker:Old']],
    [{ speakers: [], topics: ['New'] }, ['custom:Keep', 'topic:New']],
  ])('replaces only supplied categories and verifies persisted tags', async (edit, expected) => {
    let stored = ['speaker:Old', 'topic:Old', 'custom:Keep'];
    mockAxios.mockImplementation(async (config: any) => {
      if (config.method === 'PATCH') stored = JSON.parse(config.data).tags;
      return { status: 200, data: { id: 'media-item-123', tags: stored } } as never;
    });
    await editHandler({ auth: testCallableAuth('admin'), data: { ...buildValidPayload(), ...edit } });
    expect(stored).toEqual(expected);
    expect(mockAxios.mock.calls.map(([config]: any[]) => config.method)).toEqual(['GET', 'PATCH', 'GET']);
  });

  it('accepts a readback that omits tags after the last category was explicitly cleared', async () => {
    mockAxios.mockResolvedValueOnce({ status: 200, data: { id: 'media-item-123', tags: ['topic:Old'] } } as never);
    const readback = { id: 'media-item-123', title: 'Stored title', _embedded: { audio: { id: 'stored-audio' } } };
    mockAxios.mockResolvedValueOnce({ status: 200, data: { id: 'media-item-123', tags: [] } } as never);
    mockAxios.mockResolvedValue({ status: 200, data: readback } as never);
    await expect(editHandler({ auth: testCallableAuth('admin'), data: { ...buildValidPayload(), topics: [] } }))
      .resolves.toEqual(readback);
    const payload = JSON.parse((mockAxios.mock.calls[1][0] as any).data);
    expect(payload.tags).toEqual([]);
    expect(mockAxios).toHaveBeenCalledTimes(3);
  });

  it('rejects a successful PATCH echo when a fresh read still has the old tags', async () => {
    mockAxios.mockImplementation(async (config: any) => ({
      status: 200, data: { id: 'media-item-123', tags: config.method === 'PATCH' ? JSON.parse(config.data).tags : ['topic:Old'] },
    }) as never);
    await expect(editHandler({ auth: testCallableAuth('admin'), data: { ...buildValidPayload(), topics: [] } }))
      .rejects.toThrow('did not persist');
  });

  it('joins an acknowledged edit after stale reads without rebuilding the PATCH from a changed omitted category', async () => {
    const data = { ...buildValidPayload(), topics: ['New'] }, auth = testCallableAuth('admin');
    let reads = 0, patches = 0, original: string[] = [];
    const readback = { id: data.subsplashId, status: 'draft', _links: { self: { href: '/media/verified' } } };
    mockAxios.mockImplementation(async (input: any) => {
      if (input.method === 'PATCH') {
        patches++;
        original = JSON.parse(input.data).tags;
        return { status: 200, data: { id: data.subsplashId, tags: original } } as never;
      } else reads++;
      const tags = reads === 1 ? ['speaker:Original', 'topic:Old'] :
        reads <= 5 ? ['speaker:Different', 'topic:Old'] : original;
      return { status: 200, data: { ...readback, tags } } as never;
    });
    await expect(editHandler({ auth, data })).rejects.toThrow('did not persist');
    await expect(editHandler({ auth, data })).resolves.toEqual({ ...readback, tags: original });
    expect(original).toEqual(['speaker:Original', 'topic:New']);
    expect(patches).toBe(1);
  });

  it('uses the remote image id when present and falls back to the local id otherwise', async () => {
    await editHandler({
      auth: testCallableAuth('admin'),
      data: {
        ...buildValidPayload(),
        images: [
          { id: 'image-1', type: 'square', subsplashId: 'subsplash-image-1' },
          { id: 'image-2', type: 'wide' },
        ],
      },
    });

    const patchCall = mockAxios.mock.calls.find(
      ([config]) => (config as { method?: string; url?: string }).method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const requestConfig = patchCall?.[0] as unknown as { data: string };
    const requestData = JSON.parse(String(requestConfig.data));
    expect(requestData._embedded.images).toEqual([
      {
        id: 'subsplash-image-1',
        type: 'square',
      },
      {
        id: 'image-2',
        type: 'wide',
      },
    ]);
  });

  it('repairs mismatched remote image ids before patching the sermon', async () => {
    mockAxios.mockImplementation((config: unknown) => {
      const request = config as { method?: string; url?: string; data?: unknown };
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
      if (method === 'PATCH' && request.url === 'https://core.subsplash.com/media/v1/media-items/media-item-123') {
        return Promise.resolve({ data: { ok: true } } as never);
      }
      return Promise.reject(new Error(`Unhandled axios request: ${method} ${request.url}`));
    });

    await editHandler({
      auth: testCallableAuth('admin'),
      data: {
        ...buildValidPayload(),
        images: [
          { id: 'local-wide', type: 'wide', subsplashId: 'wide-remote', downloadLink: 'https://example.com/wide.jpg', name: 'Wide' },
        ],
      },
    });

    const patchCall = mockAxios.mock.calls.find(
      ([config]) => (config as { method?: string; url?: string }).method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const requestConfig = patchCall?.[0] as unknown as { data: string };
    const requestData = JSON.parse(String(requestConfig.data));
    expect(requestData._embedded.images).toEqual([{ id: 'wide-repaired', type: 'wide' }]);
  });
});
