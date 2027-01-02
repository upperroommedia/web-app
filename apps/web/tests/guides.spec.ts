import { createMediaTest, expect } from './helpers/mediaTest';
import { MEDIA_FIXTURE_ADMIN } from './helpers/mediaFixtureIdentity';
import { getAdminDb, seedPlayableSermon } from './helpers/seedPlayableSermon';

const test = createMediaTest<void>(async (_page, usePrepared) => {
  if (process.env.GCLOUD_PROJECT !== 'demo-temporal-ci') throw new Error('The guide fixture requires demo emulators');
  const preference = getAdminDb().doc('walkthroughPreferences/' + MEDIA_FIXTURE_ADMIN.uid + '/roles/admin');
  await preference.delete();
  const seeded = await seedPlayableSermon();
  try {
    await usePrepared({ callbackPath: '/', data: undefined });
  } finally {
    await seeded.cleanup();
    await preference.delete();
  }
});

test('welcome can be dismissed, reopened and replayed without changing the upload', async ({
  authenticatedMedia: { page },
}) => {
  const welcome = page.getByRole('region', { name: 'Welcome tour' });
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await expect(welcome).toBeVisible();
  await welcome.getByRole('button', { name: 'Dismiss invitation' }).click();
  await expect(welcome).toHaveCount(0);
  const preference = getAdminDb().doc('walkthroughPreferences/' + MEDIA_FIXTURE_ADMIN.uid + '/roles/admin');
  await expect.poll(async () => (await preference.get()).get('dismissedThrough')).toBe(2);
  await page.reload();
  await expect(title).toBeVisible();
  await expect(welcome).toHaveCount(0);
  await title.fill('Keep this draft');
  const menu = page.getByRole('button', { name: 'open drawer' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Guides & updates' }).click();
  const dialog = page.getByRole('dialog', { name: 'Guides & updates' });
  await expect(dialog.getByLabel('Preview as')).toHaveCount(0);
  await dialog.getByRole('tab', { name: 'What’s new' }).click();
  await expect(dialog.getByText(/Request accepted/)).toBeVisible();
  const tour = page.locator('.urm-tour');
  await dialog.getByRole('button', { name: 'Walk me through it' }).first().click();
  await expect(tour.getByText('Add the uploader to your Home Screen')).toBeVisible();
  await tour.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(tour.getByText('See a sermon in the app')).toBeVisible();
  await tour.getByRole('button', { name: 'Finish', exact: true }).click();
  await dialog.getByRole('button', { name: 'Walk me through it' }).last().click();
  await expect(tour.getByText('Choose whether to publish')).toBeVisible();
  await expect(page.locator('[data-guide="automatic"].driver-active-element')).toBeVisible();
  await tour.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(tour.getByText('Wait for “Source received”')).toBeVisible();
  await tour.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(tour.getByText('Choose whether to publish')).toBeVisible();
  const mobile = await menu.isVisible();
  const next = async (target: string) => {
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    const focused = page.locator('[data-guide="' + target + '"].driver-active-element');
    await expect(focused).toBeInViewport({ ratio: 0.6 });
  };
  await next('upload');
  if (mobile) await next('menu');
  await next('sermons');
  await next('search');
  await next('ready-sermon');
  await next('publish');
  await next('progress');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('tab', { name: 'Walkthroughs' }).click();
  await dialog.getByRole('button', { name: /Upload a sermon/ }).click();
  await expect(tour.getByText('Start with the sermon details')).toBeVisible();
  await tour.getByRole('button', { name: 'Dismiss walkthrough' }).click();
  await dialog.getByRole('button', { name: 'Close guides' }).click();
  await expect(title).toHaveValue('Keep this draft');
  await expect(page.getByRole('switch', { name: 'Publish automatically' })).not.toBeChecked();
});

test('debug previews restrict the library by role without acknowledging the admin invitation', async ({
  authenticatedMedia: { page },
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/advanced');
  const toggle = page.getByRole('switch', { name: 'Debug mode' });
  await expect(toggle).toBeEnabled();
  try {
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.getByRole('button', { name: 'Guides & updates' }).click();
    const preview = page.getByLabel('Preview as');
    await preview.selectOption('user');
    await expect(page.getByRole('button', { name: /Request access/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Upload a sermon/ })).toHaveCount(0);
    await page.getByRole('button', { name: /Request access/ }).click();
    await expect(page.locator('[data-guide="role"].driver-active-element')).toBeInViewport();
    await page.keyboard.press('Escape');
    await preview.selectOption('uploader');
    await expect(page.getByRole('button', { name: /Upload a sermon/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Publish a sermon/ })).toHaveCount(0);
    await preview.selectOption('publisher');
    await page.getByRole('button', { name: /Publish a sermon/ }).click();
    const tour = page.locator('.urm-tour');
    await expect(tour.getByText('Walkthrough preview')).toBeVisible();
    await expect(page.locator('[data-guide="upload-link"].driver-active-element')).toBeInViewport();
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.locator('[data-guide="automatic"].driver-active-element')).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(preview).toHaveValue('publisher');
    await preview.selectOption('admin');
    await expect(page.getByRole('button', { name: /Get to know your workspace/ })).toBeVisible();
    await page.getByRole('button', { name: 'Close guides' }).click();
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'Welcome tour' })).toBeVisible();
  } finally {
    await page.goto('/admin/advanced');
    await expect(toggle).toBeEnabled();
    if (await toggle.isChecked()) await toggle.click();
    await expect(toggle).not.toBeChecked();
  }
});

test('light mobile header stays opaque above the scrolling sermon list', async ({ authenticatedMedia: { page } }) => {
  await page.setViewportSize({ width: 375, height: 540 });
  const more = await Promise.all(Array.from({ length: 6 }, () => seedPlayableSermon()));
  try {
    await page.goto('/admin/sermons');
    const toggle = page.getByRole('button', { name: 'Switch to light mode' });
    await expect(page.getByRole('button', { name: /Switch to (light|dark) mode/ }).first()).toBeVisible();
    if (await toggle.isVisible()) await toggle.click();
    const header = page.getByRole('banner');
    await expect(header).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    const list = page.getByTestId('main-content-scroll');
    await expect(list.locator('[data-guide="ready-sermon"]').first()).toBeVisible();
    await expect
      .poll(() =>
        list.evaluate((node) => {
          node.scrollTop = 250;
          return node.scrollTop;
        })
      )
      .toBeGreaterThan(0);
    const bounds = await header.boundingBox();
    expect(bounds?.y).toBe(0);
    expect((await list.boundingBox())!.y).toBeGreaterThanOrEqual(bounds!.height - 1);
    await expect(header).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  } finally {
    await Promise.all(more.map((item) => item.cleanup()));
  }
});
