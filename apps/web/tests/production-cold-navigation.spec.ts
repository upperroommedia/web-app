import { expect, test } from '@playwright/test';

test('production cold navigation preserves the login callback without loading protected page dependencies', async ({
  page,
  baseURL,
}) => {
  test.skip(process.env.PLAYWRIGHT_PRODUCTION_SMOKE !== '1', 'Run against the compiled production server.');
  test.setTimeout(30_000);
  if (!baseURL) throw new Error('A local production server base URL is required.');
  const server = new URL(baseURL);
  if (!['localhost', '127.0.0.1'].includes(server.hostname)) {
    throw new Error('Production browser smoke tests require a local server.');
  }
  const errors: string[] = [];
  const privateChunks: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (
      /\/assets\/(?:_sermonId_|WorkspaceProviders|VerifiedUserUploaderComponent|sentryReplay)-[^/]+\.js(?:\?|$)/.test(
        response.url()
      )
    ) {
      privateChunks.push(response.url());
    }
  });
  // This includes Firebase, Sentry and publishing providers. An empty browser
  // session can initialize and resolve as signed out without contacting them.
  await page.route('**/*', (route) => {
    return new URL(route.request().url()).origin === server.origin ? route.continue() : route.abort();
  });
  await page.goto('/login');
  await expect(page.getByRole('button', { name: /google/i }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /dev login/i })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('urm_login_ready', 'mark').length)).toBe(1);
  expect(privateChunks).toEqual([]);
  const response = await page.goto('/admin/sermons/pw-production-cold-navigation');
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
  await expect(page.getByRole('button', { name: /google/i }).first()).toBeVisible();
  expect(new URL(page.url()).searchParams.get('callbackurl')).toBe('/admin/sermons/pw-production-cold-navigation');
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('urm_login_ready', 'mark').length)).toBe(1);
  expect(privateChunks).toEqual([]);
  expect(errors).toEqual([]);
});
