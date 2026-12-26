import type { NextApiRequest, NextApiResponse } from 'next';
import youtubeAuth from '../pages/api/admin/youtube-auth';

const verifyIdToken = jest.fn();
const getUser = jest.fn();
jest.mock('../firebase/firebaseAdmin', () => ({
  __esModule: true,
  default: { auth: () => ({ verifyIdToken, getUser }),
    database: () => ({ ref: () => ({ get: async () => ({ numChildren: () => 2 }) }) }),
  },
}));
jest.mock('../shared/firebaseProjectConfig', () => ({ getFirebaseProjectId: () => 'urm-app' }));

const invoke = async (method = 'POST', action = 'code', authorization?: string) => {
  const req = { method, body: { action }, headers: { authorization } } as NextApiRequest;
  const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  await youtubeAuth(req, response as unknown as NextApiResponse);
  return {
    status: response.status.mock.calls[0][0],
    body: response.json.mock.calls[0][0],
    headers: response.setHeader.mock.calls,
  };
};

beforeEach(() => {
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
  const probe = jest.spyOn(global, 'fetch').mockResolvedValueOnce({
    ok: true, json: async () => ({ service: 'moses-guest', ready: true, busy: false, youtube: { checkedAt: 'now' } }),
  } as Response).mockRejectedValueOnce(new Error('offline'));
  expect((await invoke('GET', '', 'Bearer valid')).body).toEqual({ ready: true, busy: false, checkedAt: 'now', outstanding: 2 });
  expect(probe).toHaveBeenCalledWith('https://moses-guest.upperroommedia.org/readyz', expect.anything());
  expect((await invoke('GET', '', 'Bearer valid')).body).toEqual({ ready: false, busy: false, checkedAt: null, outstanding: 2 });
});

it.each(['credentials', 'code', 'recover'])('retires the old %s action', async action => {
  expect((await invoke('POST', action, 'Bearer valid')).status).toBe(410);
});
