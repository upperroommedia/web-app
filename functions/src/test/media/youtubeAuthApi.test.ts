import type { Request } from 'firebase-functions/v2/https';
import type { Response as ExpressResponse } from 'express';
import { youtubeAuth } from '../../youtubeAuthStatus';

let mockProject = 'urm-app';
const mockGetAll = jest.fn();
const mockActivation = jest.fn();
const verifyIdToken = jest.fn();
const getUser = jest.fn();
jest.mock('@upperroom/shared/firebase/firebaseAdmin', () => ({
  __esModule: true,
  default: {
    auth: () => ({ verifyIdToken, getUser }),
    firestore: () => ({ getAll: mockGetAll, doc: () => ({ get: mockActivation }) }),
    database: () => ({ ref: () => ({ get: async () => ({ numChildren: () => 2 }) }) }),
  },
}));
jest.mock('@upperroom/shared/shared/firebaseProjectConfig', () => ({ getFirebaseProjectId: () => mockProject }));

const invoke = async (method = 'POST', action = 'code', authorization?: string) => {
  const req = { method, body: { action }, headers: { authorization } } as unknown as Request;
  const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  await youtubeAuth(req, response as unknown as ExpressResponse);
  return {
    status: response.status.mock.calls[0][0],
    body: response.json.mock.calls[0][0],
    headers: response.setHeader.mock.calls,
  };
};

beforeEach(() => {
  mockProject = 'urm-app';
  verifyIdToken.mockReset().mockResolvedValue({ uid: 'admin' });
  getUser.mockReset().mockResolvedValue({ disabled: false, customClaims: { role: 'admin' } });
  process.env.YOUTUBE_LOGIN_EMAIL = 'shared-google@example.com';
  process.env.YOUTUBE_LOGIN_PASSWORD = 'test-only-password';
  process.env.TWO_FACTOR_GOOGLE_LOGIN = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
});
afterEach(() => {
  delete process.env.TWO_FACTOR_GOOGLE_LOGIN;
  delete process.env.YOUTUBE_LOGIN_EMAIL;
  delete process.env.YOUTUBE_LOGIN_PASSWORD;
  jest.restoreAllMocks();
});

it('requires authentication, checks revocation and uses current admin role', async () => {
  expect((await invoke()).status).toBe(401);
  expect(verifyIdToken).not.toHaveBeenCalled();
  getUser.mockResolvedValue({ disabled: false, customClaims: { role: 'publisher' } });
  expect((await invoke('POST', 'code', 'Bearer valid')).status).toBe(403);
  expect(verifyIdToken).toHaveBeenCalledWith('valid', true);
  getUser.mockResolvedValue({ disabled: true, customClaims: { role: 'admin' } });
  expect((await invoke('POST', 'code', 'Bearer valid')).status).toBe(403);
  verifyIdToken.mockRejectedValue(new Error('revoked'));
  expect((await invoke('POST', 'code', 'Bearer revoked')).status).toBe(401);
});

it('returns only Moses health and outstanding count, including while offline', async () => {
  const probe = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ service: 'moses-guest', ready: true, busy: false, youtube: { checkedAt: 'now' } }),
    } as Response)
    .mockRejectedValueOnce(new Error('offline'));
  expect((await invoke('GET', '', 'Bearer valid')).body).toEqual({
    ready: true,
    busy: false,
    checkedAt: 'now',
    outstanding: 2,
  });
  expect(probe).toHaveBeenCalledWith('https://moses-guest.upperroommedia.org/readyz', expect.anything());
  expect((await invoke('GET', '', 'Bearer valid')).body).toEqual({
    ready: false,
    busy: false,
    checkedAt: null,
    outstanding: 2,
  });
});

it.each(['credentials', 'code', 'recover'])('retires the old %s action', async (action) => {
  expect((await invoke('POST', action, 'Bearer valid')).status).toBe(410);
});

it('checks staging Temporal admission and the actual Moses renderer, without reporting the production queue', async () => {
  mockProject = 'urm-app-staging';
  const releaseId = '98f75345-abcd-4e11-8ecd-123456789abc';
  const commit = 'a'.repeat(40);
  const mockControl = {
    releaseId,
    revision: 5,
    admission: 'paused',
    domains: { media: { owner: 'temporal', admission: 'open' } },
  };
  const binding = { releaseId, compatibilityCommit: commit, workerBuildId: commit, youtubeRenderPolicy: 'moses-only' };
  mockGetAll.mockResolvedValue([
    { data: () => mockControl },
    { data: () => ({ releaseId, phase: 'complete', controlRevision: 5, mediaRenderBinding: binding }) },
  ]);
  mockActivation.mockResolvedValue({
    data: () => ({ releaseId, commit, target: 'moses', guestOnly: true, mode: 'enabled', runtimeId: 'active' }),
  });
  const probe = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    return {
      ok: true,
      json: async () => ({
        ok: true,
        service: 'process-audio',
        releaseChallenge: url.searchParams.get('releaseChallenge'),
        temporalYouTubeRenderTarget: 'moses',
        temporalYouTubeRenderMode: 'enabled',
        temporalYouTubeRenderPinProtocol: 1,
        temporalYouTubeRuntimeId: 'active',
        temporalYouTubeGuestOnly: true,
        sentryEnabled: true,
        sentryEnvironment: 'staging',
        sentryRelease: 'process-audio-hetzner@staging-' + commit,
      }),
    } as Response;
  });
  expect((await invoke('GET', '', 'Bearer valid')).body).toMatchObject({
    paused: true,
    outstanding: null,
    ready: false,
  });
  expect(probe).not.toHaveBeenCalled();
  mockControl.admission = 'open';
  expect((await invoke('GET', '', 'Bearer valid')).body).toMatchObject({
    source: 'temporal',
    outstanding: null,
    ready: true,
  });
  expect(String(probe.mock.calls[0][0])).toMatch(
    /^https:\/\/yt-moses-staging\.upperroommedia\.org\/healthz\?releaseChallenge=[a-f0-9]{64}$/
  );
});
