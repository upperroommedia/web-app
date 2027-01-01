import type { Page } from '@playwright/test';
import { expect, test } from './fixture';
import { sermons } from './seed';

const rows = (page: Page) => page.locator('main [data-sermon-id]:not([inert] *)');
const shown = (page: Page, index: number) => page.locator(`main [data-sermon-id="${sermons[index].id}"]`);
const query = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

test('a refresh and the back button return to the same page of Sermons', async ({ page }) => {
  await page.goto('/admin/sermons');
  await expect(shown(page, 0)).toBeVisible();
  expect(query(page)).toEqual({});
  const steps = await page.evaluate(() => history.length);
  await page.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(shown(page, 20)).toBeVisible();
  expect(query(page)).toEqual({ page: '2' });
  await page.reload();
  await expect(shown(page, 20)).toBeVisible();
  // The search box answers a moment after it opens, and must not return to page 1.
  await page.waitForTimeout(600);
  expect(query(page)).toEqual({ page: '2' });
  await expect(shown(page, 0)).toHaveCount(0);
  // Paging adds no steps of its own to the back button.
  expect(await page.evaluate(() => history.length)).toBe(steps);

  await page
    .getByRole('link', { name: 'Series', exact: true })
    .or(page.locator('a[href="/admin/series"]'))
    .first()
    .evaluate((link: HTMLElement) => link.click());
  await expect(page).toHaveURL(/\/admin\/series$/);
  await page.goBack();
  await expect(shown(page, 20)).toBeVisible();
  expect(query(page)).toEqual({ page: '2' });
});

test('leaving Sermons and coming straight back keeps the page', async ({ page }) => {
  await page.goto('/admin/sermons?page=2');
  for (let visit = 0; visit < 6; visit++) {
    await expect(shown(page, 20)).toBeVisible();
    // The view that closes reports an empty search a moment later, when the address is this page again.
    await page.evaluate(async (wait) => {
      document.querySelector<HTMLElement>('a[href="/admin/series"]')!.click();
      while (location.pathname !== '/admin/series') await new Promise((done) => setTimeout(done));
      await new Promise((done) => setTimeout(done, wait));
      history.back();
    }, visit * 15);
    await expect(page).toHaveURL(/\/admin\/sermons/);
    await page.waitForTimeout(400);
    expect(query(page)).toEqual({ page: '2' });
  }
});

test('a search is kept with its words, and Sermons in the menu starts over', async ({ page }) => {
  await page.goto('/admin/sermons?page=2');
  await expect(shown(page, 20)).toBeVisible();
  await page.getByRole('searchbox').first().fill('homily');
  await expect.poll(() => query(page)).toEqual({ q: 'homily' });
  await expect(shown(page, 0)).toBeVisible();
  await page.reload();
  await expect(rows(page).first()).toBeVisible();
  await expect(page.getByRole('searchbox').first()).toHaveValue('homily');
  expect(query(page)).toEqual({ q: 'homily' });
  await page
    .locator('a[href="/admin/sermons"]')
    .first()
    .evaluate((link: HTMLElement) => link.click());
  await expect(page.getByRole('searchbox').first()).toHaveValue('');
  expect(query(page)).toEqual({});
  await expect(shown(page, 0)).toBeVisible();
});

test('an address past the last page shows the last page', async ({ page }) => {
  await page.goto('/admin/sermons?page=9');
  await expect(shown(page, 20)).toBeVisible();
  expect(query(page)).toEqual({ page: '2' });
});
