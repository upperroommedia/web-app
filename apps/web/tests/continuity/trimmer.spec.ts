import type { Page } from '@playwright/test';
import { expect, test } from './fixture';

test.skip(({ isMobile }) => !isMobile, 'Touch trimming');

async function openVideo(page: Page) {
  await page.goto('/');
  await page.getByRole('switch', { name: 'Upload from Youtube Url' }).click();
  await page.getByLabel('Youtube Link').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await page.getByRole('button', { name: 'Tap to load video' }).click();
  await expect(page.getByTestId('trim-slider')).toBeAttached();
}

test('a loaded video never makes the upload page scroll sideways', async ({ page }) => {
  await openVideo(page);
  for (const width of [430, 390, 375, 360]) {
    await page.setViewportSize({ width, height: 740 });
    const sideways = await page.getByTestId('main-content-scroll').evaluate((area) => {
      area.scrollLeft = 200;
      return area.scrollLeft;
    });
    expect(sideways, `${width} px wide`).toBe(0);
  }
});

test('the trim handles start away from the edge and keep the touch from the browser', async ({ page }) => {
  await openVideo(page);
  const start = page.getByTestId('trim-handle-start');
  // iPhones go back to the previous page when a swipe starts beside the edge of the screen.
  expect((await start.boundingBox())!.x).toBeGreaterThanOrEqual(30);
  for (const id of ['trim-handle-start', 'trim-handle-end', 'trim-slider']) {
    const kept = await page.getByTestId(id).evaluate((element) => {
      const touches = [{ clientX: 40, clientY: 10 }];
      const event = Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), { touches });
      element.dispatchEvent(event);
      window.dispatchEvent(new Event('touchend', { cancelable: true }));
      return event.defaultPrevented;
    });
    expect(kept, id).toBe(true);
  }
});
