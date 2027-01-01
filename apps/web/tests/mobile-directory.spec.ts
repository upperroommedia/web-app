import { getAdminDb } from './helpers/seedPlayableSermon';
import { installMediaProviderStatusFixture } from './helpers/providerStatusFixture';
import { createMediaTest, expect } from './helpers/mediaTest';
import { MEDIA_FIXTURE_ADMIN } from './helpers/mediaFixtureIdentity';
import type { Page } from '@playwright/test';

const address = 'a.very.long.account.name.for.the.directory@example.test';
const people = [
  { ...MEDIA_FIXTURE_ADMIN, email: 'admin@example.test' },
  ...Array.from({ length: 30 }, (_, index) => ({
    uid: 'synthetic-directory-' + index,
    email: index === 0 ? address : 'member' + index + '@example.test',
    displayName: index === 0 ? 'Alexandra Morgan' : 'Member ' + index,
    role: 'publisher',
    providerData: [{ providerId: 'google.com' }],
    metadata: { creationTime: '2026-01-01T00:00:00Z' },
  })),
];
const test = createMediaTest<string[]>(async (page, usePrepared) => {
  await installMediaProviderStatusFixture(page, 'sandbox');
  const calls: string[] = [];
  const base =
    'http://127.0.0.1:' + process.env.NEXT_PUBLIC_FIREBASE_FUNCTIONS_EMULATOR_PORT + '/demo-temporal-ci/us-central1/';
  const responses = {
    listusers: people,
    listspeakerrequests: { speakerRequests: [] },
    listinvites: {
      invites: [
        {
          inviteId: 'demo-invite',
          invitedRole: 'uploader',
          invitedEmail: address,
          createdAtMs: 1,
          expiresAtMs: 1000,
          lifecycleStatus: 'EXPIRED',
        },
      ],
    },
    listrolerequests: {
      roleRequests: [
        {
          roleRequestId: 'demo-request',
          requesterUid: people[1].uid,
          requesterEmail: address,
          requestedRole: 'admin',
          status: 'pending',
          createdAtMs: 1,
          reason: 'I help review uploaded sermons.',
        },
      ],
    },
  };
  for (const [name, data] of Object.entries(responses)) {
    await page.route(
      (url) => url.href === base + name,
      async (route) => {
        const request = route.request();
        const headers = {
          'access-control-allow-origin': 'http://127.0.0.1:3004',
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers':
            'authorization, content-type, x-firebase-appcheck, firebase-instance-id-token',
        };
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        expect(request.method()).toBe('POST');
        expect(request.headers().authorization).toMatch(/^Bearer .+/);
        calls.push(name);
        await route.fulfill({ headers, json: { result: { status: 'success', data } } });
      }
    );
  }
  await usePrepared({ callbackPath: '/', data: calls });
});

async function checkWidth(page: Page) {
  const area = page.getByTestId('main-content-scroll');
  await expect
    .poll(() =>
      area.evaluate((element) =>
        [element, ...element.querySelectorAll('.MuiTableContainer-root,.MuiTablePagination-root, .MuiCard-root,ul,li')]
          .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.tagName + ' ' + el.scrollWidth + '/' + el.clientWidth)
      )
    )
    .toEqual([]);
}

test('account directory fits narrow screens and loads other sections only on demand', async ({
  authenticatedMedia: { page, data: calls },
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  let providerChecks = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/getProviderSandboxStatus'))
      providerChecks++;
  });
  await page.goto('/admin/users');
  const main = page.getByTestId('main-content-scroll');
  await expect(main.getByText(address, { exact: true })).toBeVisible();
  expect(calls).toEqual(['listusers']);
  await expect(main.getByText('admin (you)')).toBeVisible();
  await expect(main.getByRole('combobox', { name: 'Role for ' + address })).toBeEnabled();
  await checkWidth(page);
  await main.getByRole('button', { name: 'Details for Alexandra Morgan' }).click();
  await expect(main.getByText('Provider · Google')).toBeVisible();
  await expect(main.getByText(/synthetic-directory-/)).toHaveCount(0);
  await main.getByRole('button', { name: 'Go to next page' }).click();
  await expect(main.getByText(address, { exact: true })).toHaveCount(0);
  const issueInvite = main.getByRole('button', { name: 'Issue Invite' });
  await expect(issueInvite).toBeInViewport();
  const bar = page.getByRole('banner');
  await expect(bar).toBeVisible();
  const headerBottom = await bar.evaluate((el) => el.getBoundingClientRect().bottom);
  await expect
    .poll(() => issueInvite.evaluate((el) => el.getBoundingClientRect().top))
    .toBeGreaterThanOrEqual(headerBottom);
  await expect(main.getByRole('region', { name: 'Users', exact: true })).toBeFocused();
  await main.getByRole('searchbox', { name: 'Search users' }).fill('Alexandra');
  await expect(main.getByText(address, { exact: true })).toBeVisible();
  await main.getByRole('combobox', { name: 'Sort by' }).selectOption('name');
  await main.getByRole('button', { name: 'Sort descending' }).click();
  await expect(main.getByRole('button', { name: 'Sort ascending' })).toBeVisible();
  await main.getByRole('button', { name: 'Requests', exact: true }).click();
  await expect(main.getByText('I help review uploaded sermons.')).toBeVisible();
  await checkWidth(page);
  await main.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await main.getByRole('button', { name: 'Invites', exact: true }).click();
  await expect(main.getByText(address, { exact: true }).filter({ visible: true })).toBeVisible();
  await checkWidth(page);
  await main.getByRole('button', { name: 'Users', exact: true }).click();
  await expect(main.getByRole('searchbox', { name: 'Search users' })).toHaveValue('Alexandra');
  await main.getByRole('button', { name: 'Issue Invite' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  for (const width of [390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(main.getByText(address, { exact: true })).toBeVisible();
    await checkWidth(page);
  }
  await expect(main.getByRole('columnheader', { name: /^Name\b/ })).toBeVisible();
  expect(calls).toEqual(['listusers', 'listrolerequests', 'listinvites']);
  await main.getByRole('button', { name: 'Refresh users' }).click();
  await expect.poll(() => calls.length).toBe(4);
  expect(providerChecks).toBe(0);
  await page.getByRole('link', { name: 'Upload Sermon', exact: true }).click();
  await expect(page.getByText(/Subsplash and SoundCloud changes are simulated/)).toBeVisible();
  expect(providerChecks).toBe(1);
});

test('the account directory keeps its page and order after a refresh, but never a searched name', async ({
  authenticatedMedia: { page },
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/users');
  const main = page.getByTestId('main-content-scroll');
  await expect(main.getByText(address, { exact: true })).toBeVisible();
  await main.getByRole('button', { name: 'Sort descending' }).click();
  await main.getByRole('button', { name: 'Go to next page' }).click();
  await expect(page).toHaveURL(/\/admin\/users\?sort=email\.desc&page=2$/);
  await page.reload();
  await expect(main.getByText(address, { exact: true })).toBeVisible();
  await expect(main.getByText(/^26–/)).toBeVisible();
  await main.getByRole('searchbox', { name: 'Search users' }).fill('Alexandra');
  await expect(page).toHaveURL(/\/admin\/users\?sort=email\.desc$/);
});

test('speaker, topic and list directories keep artwork, sorting and actions usable on phones', async ({
  authenticatedMedia: { page },
}) => {
  expect(process.env.GCLOUD_PROJECT).toBe('demo-temporal-ci');
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^127\.0\.0\.1:\d+$/);
  const db = getAdminDb();
  const images = ['square', 'wide', 'banner'].map((type) => ({
    type,
    id: type,
    downloadLink: '/user.png',
    name: type,
  }));
  const title = 'Mobile Directory Sample With A Long Name';
  const id = 'mobile-directory-sample';
  const rows = [
    { path: 'speakers', value: { name: title, sermonCount: 2, listId: id, images } },
    { path: 'topics', value: { title, itemsCount: 2, listId: id, images } },
    { path: 'lists', value: { name: title, type: 'series', count: 2, isRootList: true, images } },
  ];
  const seed = db.batch();
  const cleanup = db.batch();
  for (const { path, value } of rows) {
    const ref = db.collection(path).doc(id);
    seed.create(ref, value);
    cleanup.delete(ref);
  }
  await seed.commit();
  try {
    const main = page.getByTestId('main-content-scroll');
    for (const { path } of rows) {
      await page.setViewportSize({ width: 320, height: 720 });
      await page.goto('/admin/' + path);
      await expect(main.getByText(title, { exact: true })).toBeVisible();
      const row = main.getByRole('listitem').filter({ hasText: title });
      await expect(row.locator('img')).toHaveCount(1);
      await expect(main.getByRole('combobox', { name: 'Sort by' })).toBeVisible();
      await checkWidth(page);
      await row.getByRole('button', { name: 'Details for ' + title }).click();
      await expect(row.locator('img')).toHaveCount(3);
      await checkWidth(page);
      if (path === 'topics')
        await expect(row.getByRole('link', { name: 'View list' })).toHaveAttribute('href', '/admin/lists/' + id);
      if (path === 'lists') {
        await expect(row.getByRole('button', { name: 'Edit ' + title })).toBeEnabled();
        await expect(row.getByRole('button', { name: 'Delete ' + title })).toBeEnabled();
        await expect(main.getByRole('combobox', { name: 'Type' })).toBeVisible();
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await expect(main.getByRole('table')).toBeVisible();
      await checkWidth(page);
    }
  } finally {
    await cleanup.commit();
  }
});
