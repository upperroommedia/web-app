import type { Page } from '@playwright/test';
import { createMediaTest, expect } from './helpers/mediaTest';
import { installMediaProviderStatusFixture } from './helpers/providerStatusFixture';
import { getAdminDb, seedPlayableSermon, type SeededPlayableSermon } from './helpers/seedPlayableSermon';

const lists = ['Sunday Homilies', 'Father Anthony', 'Great Lent', 'Latest'];
const publishedTest = (mode: 'live' | 'sandbox') =>
  createMediaTest<SeededPlayableSermon>(async (page, usePrepared) => {
    await installMediaProviderStatusFixture(page, mode);
    const seeded = await seedPlayableSermon();
    const sermon = getAdminDb().collection('sermons').doc(seeded.id);
    const link = getAdminDb().collection('sermonLinks').doc(seeded.id);
    try {
      await sermon.update({
        subsplashId: 'fixture-media',
        numberOfLists: lists.length,
        numberOfListsUploadedTo: 3,
      });
      await link.set({ subsplashId: 'fixture-media', shortCode: 't3cm6f5' });
      await Promise.all(
        lists.map((name, index) =>
          sermon
            .collection('sermonLists')
            .doc(`${seeded.id}-${index}`)
            .set({
              id: `${seeded.id}-${index}`,
              name,
              type: 'topic-list',
              images: [],
              createdAtMillis: 1,
              overflowBehavior: 'ERROR',
              uploadStatus: index < 3 ? { status: 'UPLOADED', listItemId: 'fixture' } : { status: 'NOT_UPLOADED' },
            })
        )
      );
      await usePrepared({ callbackPath: '/admin/sermons', data: seeded });
    } finally {
      await link.delete();
      await Promise.all((await sermon.collection('sermonLists').listDocuments()).map((list) => list.delete()));
      await seeded.cleanup();
    }
  });
const liveTest = publishedTest('live');
const simulatedTest = publishedTest('sandbox');

/** A phone-sized run also uses a phone's user agent. */
const isPhone = (page: Page) => page.viewportSize()!.width < 600;

async function expectAppLink(page: Page, title: string) {
  const link = page.getByRole('link', { name: `View in app: ${title}`, exact: true });
  await expect(link).toBeVisible();
  if (isPhone(page)) {
    // The app's own address. Android also names the website to use when the app is missing.
    await expect(link).toHaveAttribute('href', /^(sap9xtshd|intent):\/\/sap\//);
    await expect(link).not.toHaveAttribute('target');
  } else {
    await expect(link).toHaveAttribute('href', 'https://subspla.sh/t3cm6f5');
    await expect(link).toHaveAttribute('target', '_blank');
  }
  await expect(link).toHaveAttribute('rel', /\bnoopener\b/);
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await expect(page.getByTestId('view-in-app')).toContainText('In 3 of 4 lists');
}

liveTest(
  'a published sermon opens in the app from its page and publishing dialog, but not its list row',
  async ({ authenticatedMedia: { page, data } }) => {
    const publishing = page.getByRole('button', { name: 'Published to 3 of 4 lists' });
    await expect(publishing).toBeVisible();
    await expect(page.locator('a[href*="subspla.sh"]')).toHaveCount(0);
    await publishing.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAppLink(page, data.title);

    // Hold the publishing mode back: the space is kept, so nothing below moves when the button appears.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/getProviderSandboxStatus', async (route) => {
      await held;
      await route.fallback();
    });
    await page.goto(`/admin/sermons/${data.id}`);
    const row = page.getByTestId('view-in-app');
    await expect(row).toBeHidden();
    await expect(row).toContainText('In 3 of 4 lists');
    const reserved = await row.boundingBox();
    release();
    await expectAppLink(page, data.title);
    expect(await row.boundingBox()).toEqual(reserved);

    if (isPhone(page)) {
      // On its own row: the button lines up with Edit, and its list status with Delete.
      const [link, edit, info] = await Promise.all(
        [
          page.getByRole('link', { name: /^View in app/ }),
          page.getByRole('button', { name: 'Edit', exact: true }),
          page.getByTestId('sermon-detail-info'),
        ].map(async (target) => (await target.boundingBox())!)
      );
      expect(Math.abs(link.x - edit.x)).toBeLessThan(2);
      expect(Math.abs(link.width - edit.width)).toBeLessThan(2);
      expect(link.y).toBeGreaterThanOrEqual(info.y + info.height);
      return;
    }

    // Following the link must leave the publishing page where it was.
    await page.context().route('https://subspla.sh/**', (route) => route.fulfill({ body: 'Public page' }));
    const [opened] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('link', { name: /^View in app/ }).click(),
    ]);
    await expect(opened).toHaveURL('https://subspla.sh/t3cm6f5');
    await expect(page).toHaveURL(new RegExp(`/admin/sermons/${data.id}$`));
  }
);

liveTest('a link saved for another Subsplash item is never offered', async ({ authenticatedMedia: { page, data } }) => {
  const link = getAdminDb().collection('sermonLinks').doc(data.id);
  await link.update({ subsplashId: 'earlier-media' });
  await page.goto(`/admin/sermons/${data.id}`);
  await expect(page.getByRole('heading', { name: data.title })).toBeVisible();
  await expect(page.getByTestId('view-in-app')).toHaveCount(0);
  await expect(page.locator('a[href*="subspla.sh"]')).toHaveCount(0);

  // A new publish saves the new item and its link together, and the open page follows.
  const batch = getAdminDb().batch();
  batch.update(getAdminDb().collection('sermons').doc(data.id), { subsplashId: 'next-media' });
  batch.set(link, { subsplashId: 'next-media', shortCode: 't3cm6f5' });
  await batch.commit();
  await expectAppLink(page, data.title);
});

simulatedTest('a simulated publish never offers the app', async ({ authenticatedMedia: { page, data } }) => {
  await page.goto(`/admin/sermons/${data.id}`);
  await expect(page.getByRole('heading', { name: data.title })).toBeVisible();
  await expect(page.getByText(/Subsplash and SoundCloud changes are simulated/)).toBeVisible();
  await expect(page.locator('a[href*="subspla.sh"]')).toHaveCount(0);
});
