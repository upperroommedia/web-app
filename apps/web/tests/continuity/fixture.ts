import { expect, test as base, type Page } from '@playwright/test';
import { clearedReasons, listHistory, recordFrames } from './frames';
import { PASSWORD, PROJECT, type Account, accounts, linkedSeriesId, seriesSermons, sermons } from './seed';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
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
  /** No longer in the index. */
  removed = new Set<string>();
  /** Search keys cannot be renewed. */
  unreachable = false;
  /** Search answers wait for this. */
  hold: Promise<void> = Promise.resolve();
}

/** What Subsplash holds for the linked series, and what this page asked to change. */
class Remote {
  /** Shown order, first row first. */
  order = [...seriesSermons].reverse();
  hold: Promise<void> = Promise.resolve();
  submitted: Array<{ kind: string; payload: { input: Record<string, unknown> } }> = [];
  get hash() {
    return this.order.map((id) => `media-${id}:published`).join('|');
  }
}

/** When the server first answered each kind of request. */
type Answers = Map<string, { at: number; status: number }>;
const answersOf = new WeakMap<Page, Answers>();
function recordAnswers(page: Page): Answers {
  const answers: Answers = new Map();
  answersOf.set(page, answers);
  page.on('response', (response) => {
    const { host, pathname } = new URL(response.url());
    if (pathname.startsWith('/assets/') || response.request().method() === 'OPTIONS') return;
    const name = host.includes('algolia') ? 'search' : pathname.split('/').slice(-2).join('/');
    if (!answers.has(name)) answers.set(name, { at: Date.now(), status: response.status() });
  });
  return answers;
}
/** Prints how the list came and went, so a failure on another machine can be explained from its log. */
export async function reportList(page: Page, answers = answersOf.get(page), title = '') {
  const history = await Promise.race([listHistory(page), wait(5000)]).catch(() => undefined);
  if (!history) return console.warn(`List history of "${title}": the page did not answer`);
  const { origin, ...rest } = history;
  const firstAnswers = [...(answers ?? [])].map(([name, { at, status }]) => [Math.round(at - origin), name, status]);
  console.warn(
    `List history of "${title}" (ms): ${JSON.stringify({
      cleared: clearedReasons(rest.changes),
      ...rest,
      firstAnswers,
    })}`
  );
}

export const test = base.extend<{ account: Account; remote: Remote; search: Search }>({
  account: ['admin', { option: true }],
  storageState: async ({ account }, provide) => {
    const { name, value } = await session(account);
    await provide({
      cookies: [],
      origins: [{ origin: 'http://127.0.0.1:3004', localStorage: [{ name, value }] }],
    });
  },
  remote: async ({}, provide) => provide(new Remote()),
  search: [
    async ({ context, page, remote }, provide, info) => {
      const search = new Search();
      const answers = recordAnswers(page);
      await context.route(`http://127.0.0.1:5001/${PROJECT}/**`, async (route) => {
        const name = new URL(route.request().url()).pathname.split('/').pop();
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        const respond = (status: number, body: unknown) => route.fulfill({ status, headers, json: body });
        if (name === 'generatesecuredapikey') {
          await wait(200);
          if (search.denied)
            return respond(403, { error: { status: 'PERMISSION_DENIED', message: 'Not allowed to search' } });
          const token = route.request().headers().authorization?.split('.')[1] ?? '';
          if (search.unreachable) return respond(503, { error: { status: 'UNAVAILABLE', message: 'Unavailable' } });
          const { user_id: uid } = JSON.parse(Buffer.from(token, 'base64url').toString() || '{}');
          return respond(200, {
            result: { apiKey: uid, sharedApiKey: uid, expiresAt: Date.now() + search.keyLifetime },
          });
        }
        if (name === 'getseriesremotestate') {
          await remote.hold;
          const remoteItems = remote.order.map((id, index) => ({
            mediaItemId: `media-${id}`,
            logicalPosition: index + 1,
            remoteStatus: 'published',
            title: sermons.find((sermon) => sermon.id === id)?.title,
            matchedSermonId: id,
            matchedSeriesItemId: id,
            isTrackedInFirebase: true,
            publishedToSubsplashInFirebase: true,
            isSubsplashOnlyPlaceholder: false,
            canReorder: true,
            canUnpublish: true,
            canRemoveLocally: true,
          }));
          return respond(200, {
            result: {
              firestoreSeriesId: linkedSeriesId,
              subsplashSeriesId: 'continuity-remote',
              remoteMembershipHash: remote.hash,
              mediaItemMembershipHash: [...remote.order].sort().join('|'),
              totalRemoteItems: remoteItems.length,
              trackedFirebaseItems: remoteItems.length,
              remoteOnlyItemCount: 0,
              canReorder: true,
              remoteItems,
            },
          });
        }
        if (name?.toLowerCase() === 'submitdurablejob') {
          remote.submitted.push(route.request().postDataJSON().data);
          return respond(200, { result: { jobId: 'continuity-own-order', projectId: PROJECT, generation: 1 } });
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
        await search.hold;
        const key =
          route.request().headers()['x-algolia-api-key'] ??
          new URL(route.request().url()).searchParams.get('x-algolia-api-key');
        const own = sermons.filter(
          ({ id, uploaderId }) => (key === accounts.admin.uid || uploaderId === key) && !search.removed.has(id)
        );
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
      if (info.status !== info.expectedStatus) await reportList(page, answers, info.title);
    },
    { auto: true },
  ],
});
export { expect };

export const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    (window as unknown as { __hidden: boolean }).__hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(value ? 'blur' : 'focus'));
  }, hidden);

/** The browser says nothing when only the connection dies. */
export const muteNetworkEvents = (page: Page) =>
  page.addInitScript(() => {
    for (const type of ['online', 'offline'])
      window.addEventListener(type, (event) => event.stopImmediatePropagation(), true);
  });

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

export const titleOf = (id: string) => sermons.find((sermon) => sermon.id === id)!.title;
/** Titles in the open series, top first. Each row renders its title for both layouts. */
export const seriesOrder = async (page: Page) => [
  ...new Set(
    await page
      .locator('main')
      .getByText(/^Continuity Homily \d+$/)
      .allTextContents()
  ),
];
export async function moveFirstRowDown(page: Page) {
  await page.locator('main [aria-roledescription="sortable"]:visible').first().focus();
  for (const key of ['Space', 'ArrowDown', 'Space']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(300);
  }
}
