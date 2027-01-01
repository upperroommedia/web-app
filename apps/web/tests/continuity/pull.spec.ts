import type { Page } from '@playwright/test';
import { expect, test } from './fixture';
import { sermons } from './seed';

test.skip(({ isMobile }) => !isMobile, 'A touch gesture');

const row = (page: Page, index: number) => page.locator(`main [data-sermon-id="${sermons[index].id}"]`);
const indicator = (page: Page) => page.getByTestId('pull-indicator');
/** One finger, from the middle of the list. */
async function drag(page: Page, x: number, y: number, release = true) {
  await page.getByTestId('main-content-scroll').evaluate(
    async (area, { x, y, release }) => {
      const target = area.querySelector('[data-sermon-id]') ?? area;
      const send = (type: string, left: number, top: number) => {
        const touches = type === 'touchend' ? [] : [{ clientX: left, clientY: top }];
        const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches });
        target.dispatchEvent(event);
      };
      send('touchstart', 200, 300);
      for (let step = 1; step <= 10; step++) {
        send('touchmove', 200 + (x * step) / 10, 300 + (y * step) / 10);
        await new Promise((done) => setTimeout(done, 10));
      }
      if (release) send('touchend', 0, 0);
    },
    { x, y, release }
  );
}

test('pulling Sermons down refreshes the results in place', async ({ page, search }) => {
  await page.goto('/admin/sermons');
  await expect(row(page, 0)).toBeVisible();
  search.removed.add(sermons[5].id);
  await expect(row(page, 5)).toBeVisible();
  await drag(page, 0, 250, false);
  await expect(indicator(page)).toHaveCSS('opacity', '1');
  await drag(page, 0, 250);
  await expect(page.getByRole('status', { name: 'Refreshing' })).toBeVisible();
  await expect(row(page, 5)).toHaveCount(0);
  await expect(row(page, 0)).toBeVisible();
  await expect(indicator(page)).toHaveCSS('opacity', '0');
});

test('a short pull, a sideways move and a list that is scrolled do not refresh', async ({ page, search }) => {
  await page.goto('/admin/sermons');
  await expect(row(page, 0)).toBeVisible();
  search.removed.add(sermons[5].id);
  await drag(page, 0, 40);
  await drag(page, 200, 60);
  await page.getByTestId('main-content-scroll').evaluate((area) => area.scrollTo(0, 200));
  await drag(page, 0, 250);
  await expect(page.getByRole('status', { name: 'Refreshing' })).toHaveCount(0);
  await page.waitForTimeout(700);
  await expect(row(page, 5)).toHaveCount(1);
  await expect(indicator(page)).toHaveCSS('opacity', '0');
});

test('the app can be installed, with its own icon and a status bar that matches the theme', async ({ page }) => {
  await page.goto('/admin/sermons');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  const manifest = await (await page.request.get(href!)).json();
  expect(manifest).toMatchObject({ display: 'standalone', start_url: '/admin/sermons' });
  const touchIcon = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
  for (const path of [touchIcon!, ...manifest.icons.map(({ src }: { src: string }) => src)]) {
    const response = await page.request.get(path);
    expect(response.headers()['content-type'], path).toBe('image/png');
  }
  const color = page.locator('meta[name="theme-color"]');
  await expect(row(page, 0)).toBeVisible();
  const before = await color.getAttribute('content');
  await page.getByRole('button', { name: /^Switch to (light|dark) mode$/ }).click();
  await expect(color).not.toHaveAttribute('content', before!);
});
