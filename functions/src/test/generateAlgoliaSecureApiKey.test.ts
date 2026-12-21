import generateSecuredApiKey from '../generateAlgoliaSecureApiKey';
import * as alerts from '../notifications/emitOperationalAlert';
import * as sentry from '../sentry';

const requestFor = (role?: string) =>
  ({
    data: { userId: 'claimed-user' },
    ...(role && { auth: { uid: 'verified-user', token: { role } } }),
  } as Parameters<typeof generateSecuredApiKey.run>[0]);

afterEach(() => jest.restoreAllMocks());

it('returns a recoverable 401 for a missing session without sending an operational alert', async () => {
  const capture = jest.spyOn(sentry, 'captureFunctionsExceptionAndFlush').mockResolvedValue(undefined);
  const alert = jest.spyOn(alerts, 'emitOperationalAlert').mockResolvedValue(undefined);

  await expect(Promise.resolve().then(() => generateSecuredApiKey.run(requestFor()))).rejects.toMatchObject({
    code: 'unauthenticated',
    httpErrorCode: { status: 401 },
  });
  expect(capture).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
});

it('still denies a valid session without an uploader role', async () => {
  jest.spyOn(sentry, 'captureFunctionsExceptionAndFlush').mockResolvedValue(undefined);
  jest.spyOn(alerts, 'emitOperationalAlert').mockResolvedValue(undefined);

  await expect(Promise.resolve().then(() => generateSecuredApiKey.run(requestFor('user')))).rejects.toMatchObject({
    code: 'permission-denied',
    httpErrorCode: { status: 403 },
  });
});
