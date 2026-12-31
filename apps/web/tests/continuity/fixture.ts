import { expect, test as base, type Page } from '@playwright/test';
import { recordFrames } from './frames';
import { PASSWORD, PROJECT, type Account, accounts, sermons } from './seed';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const headers = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization,content-type,x-algolia-api-key,x-algolia-application-id',
};
/** The Auth SDK's own persisted session, issued by the emulator for a seeded account. */
export async function session(account: Account) {
  const response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=k`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: accounts[account].email, password: PASSWORD, returnSecureToken: true }),
    }
  );
  const { localId: uid, email, displayName, refreshToken, idToken } = await response.json();
  const apiKey = 'synthetic-public-browser-test-key';
  return {
    name: `firebase:authUser:${apiKey}:[DEFAULT]`,
    value: JSON.stringify({
      uid,
      email,
      displayName,
      emailVerified: true,
      isAnonymous: false,
      providerData: [{ providerId: 'password', uid: email, displayName, email, phoneNumber: null, photoURL: null }],
      stsTokenManager: { refreshToken, accessToken: idToken, expirationTime: Date.now() + 3_500_000 },
      createdAt: String(Date.now()),
      lastLoginAt: String(Date.now()),
      apiKey,
      appName: '[DEFAULT]',
    }),
  };
}

class Search {
  /** How long the next search keys live. */
  keyLifetime = 300_000;
  denied = false;
}

export const test = base.extend<{ search: Search }>({
  storageState: async ({}, provide) => {
    const { name, value } = await session('admin');
    await provide({
      cookies: [],
      origins: [{ origin: 'http://127.0.0.1:3004', localStorage: [{ name, value }] }],
    });
  },
  search: [
    async ({ context, page }, provide) => {
      const search = new Search();
      await context.route(`http://127.0.0.1:5001/${PROJECT}/**`, async (route) => {
        const name = new URL(route.request().url()).pathname.split('/').pop();
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        const respond = (status: number, body: unknown) => route.fulfill({ status, headers, json: body });
        if (name === 'generatesecuredapikey') {
          await wait(200);
          if (search.denied)
            return respond(403, { error: { status: 'PERMISSION_DENIED', message: 'Not allowed to search' } });
          const token = route.request().headers().authorization?.split('.')[1] ?? '';
          const { user_id: uid } = JSON.parse(Buffer.from(token, 'base64url').toString() || '{}');
          return respond(200, {
            result: { apiKey: uid, sharedApiKey: uid, expiresAt: Date.now() + search.keyLifetime },
          });
        }
        if (name === 'getusersbyids') return respond(200, { result: { status: 'success', data: [] } });
        if (name === 'getProviderSandboxStatus')
          return respond(200, {
            result: { mode: 'live', ready: true, catalogReady: false, scenarioSelectionAllowed: false },
          });
        return respond(404, { error: { status: 'NOT_FOUND', message: 'Not part of this check' } });
      });
      await context.route(/^https:\/\/continuity(-dsn|-\d)\.algolia/, async (route) => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        await wait(80);
        const key =
          route.request().headers()['x-algolia-api-key'] ??
          new URL(route.request().url()).searchParams.get('x-algolia-api-key');
        const own = sermons.filter(({ uploaderId }) => key === accounts.admin.uid || uploaderId === key);
        const { requests } = route.request().postDataJSON() as { requests: Array<Record<string, unknown>> };
        await route.fulfill({
          headers,
          json: {
            results: requests.map(({ indexName, hitsPerPage = 20, page: index = 0 }) => ({
              index: indexName,
              query: '',
              params: '',
              hits: own
                .slice(Number(index) * Number(hitsPerPage), (Number(index) + 1) * Number(hitsPerPage))
                .map(({ id, at }) => ({ objectID: id, id, createdAtMillis: at, editedAtMillis: at })),
              nbHits: own.length,
              page: index,
              nbPages: Math.ceil(own.length / Math.max(1, Number(hitsPerPage))),
              hitsPerPage,
              processingTimeMS: 1,
              exhaustiveNbHits: true,
              facets: {},
            })),
          },
        });
      });
      await page.addInitScript(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => ((window as unknown as { __hidden?: boolean }).__hidden ? 'hidden' : 'visible'),
        });
      });
      await recordFrames(page);
      await provide(search);
    },
    { auto: true },
  ],
});
export { expect };

const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    (window as unknown as { __hidden: boolean }).__hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(value ? 'blur' : 'focus'));
  }, hidden);

/** Leaves for the home screen and comes back. The phone drops the live
 * connection meanwhile, so the page is offline for a moment after it returns. */
export async function leaveAndReturn(page: Page, { away = 500, reconnect = 1500, dropConnection = true } = {}) {
  await setHidden(page, true);
  await page.waitForTimeout(away);
  if (dropConnection) await page.context().setOffline(true);
  await setHidden(page, false);
  if (dropConnection) {
    await page.waitForTimeout(reconnect);
    await page.context().setOffline(false);
  }
}

export async function openSermons(page: Page) {
  await page.goto('/admin/sermons');
  await expect(page.locator('[data-sermon-id] img').first()).toBeVisible();
  await expect(page.getByText('List publishing needs review').first()).toBeVisible();
  await page.waitForTimeout(800);
}
